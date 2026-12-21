import * as path from "node:path";
import { AemError, toAemError, type SerializedError } from "@aemkit/core";
import { instanceCommands } from "./commands/instance.js";
import {
  buildCommands,
  configCommands,
  doctorCommands,
  agentCommands,
  projectCommands,
  sdkCommands,
} from "./commands/other.js";
import {
  contentCommands,
  contentSetCommands,
  crxCommands,
  envCommands,
  queryCommands,
} from "./commands/remote.js";
import {
  commandHelp,
  groupHelp,
  parseCommandArgs,
  peelEnvironment,
  resolveCommand,
  bool,
  str,
  type Command,
  type Context,
} from "./framework.js";
import { SHELLS, completionScript, type Shell } from "./completion.js";
import { Output, detectColor, type Style } from "./output.js";
import { VERSION } from "./version.js";

const mcpCommand: Command = {
  path: ["mcp"],
  summary: "Run the MCP server on stdio (for AI agents and MCP clients)",
  examples: [
    "claude mcp add aem -- npx -y aemkit-cli mcp",
    '{ "command": "npx", "args": ["-y", "aemkit-cli", "mcp"] }',
  ],
  async run() {
    const { runMcpServer } = await import("./mcp.js");
    await runMcpServer();
    return { streamed: true };
  },
};

const completionCommand: Command = {
  path: ["completion"],
  summary: "Print a shell completion script (bash, zsh, fish or powershell)",
  positionals: [{ name: "shell", description: SHELLS.join(" | "), required: true }],
  examples: [
    "aem completion bash > ~/.local/share/bash-completion/completions/aem",
    "source <(aem completion zsh)",
    "aem completion powershell | Out-String | Invoke-Expression",
  ],
  async run(ctx, a) {
    const shell = a.positionals[0]!;
    if (!(SHELLS as readonly string[]).includes(shell)) {
      throw new AemError("USAGE", `Unknown shell "${shell}".`, {
        hint: `Use one of: ${SHELLS.join(", ")}.`,
      });
    }
    const script = completionScript(shell as Shell, COMMANDS);
    // The script is the output; wrapping it in an envelope would make it unusable.
    // Wait for the flush: the process exits right after, and a pipe holds only 64 KiB.
    await new Promise<void>((done) => process.stdout.write(script, () => done()));
    return { streamed: true };
  },
};

export const COMMANDS: Command[] = [
  ...instanceCommands,
  ...sdkCommands,
  ...buildCommands,
  ...projectCommands,
  ...envCommands,
  ...crxCommands,
  ...queryCommands,
  ...contentCommands,
  ...contentSetCommands,
  ...doctorCommands,
  ...agentCommands,
  ...configCommands,
  completionCommand,
  mcpCommand,
];

const TOP_LEVEL_HELP = (s: Style) =>
  [
    `${s.bold("aem")} ${VERSION} - local AEM development toolkit`,
    "",
    s.bold("Usage"),
    "  aem <command> [options]",
    "",
    s.bold("Commands"),
    "  instance list|status|start|stop|restart|wait|logs|open",
    "                          Manage local AEM SDK instances",
    "  sdk download            Open Adobe's SDK download page in your browser",
    "  sdk install             Unpack the quickstart / Forms add-on into instances",
    "  build [module]          Run Maven with the right AEM profile",
    "  project create          Create a project from the Adobe archetype",
    "  env list|show|test|login|logout|trust",
    "                          Configured AEM environments (dev, stage, prod, local)",
    "  crx <env> ls|tree|get|cat|stat|open <path>",
    "                          Browse the repository over HTTP (CRXDE-like, no browser)",
    "  query <env> <params>    Run a Query Builder query",
    "  content package|sync|pull|push|diff",
    "                          Create packages and sync content between any environments",
    "  doctor                  Check Java, Maven, config, disk and instances",
    "  config show|path|validate|schema|init",
    "  audit                   Log of content writes made with this tool",
    "  completion <shell>      Shell completion script (bash, zsh, fish, powershell)",
    "  mcp                     MCP server on stdio (for AI agents)",
    "",
    s.bold("Global options"),
    "  --json            Machine-readable output (one JSON document on stdout)",
    "  -q, --quiet       No progress output       -v, --verbose   Diagnostics",
    "  -C, --cwd <dir>   Working directory         --config <file> Config file",
    "  -y, --yes         Confirm destructive operations",
    "  --no-color        Disable colors           --version       Print version",
    "",
    `Run \`aem <command> --help\` for details. Exit codes: 0 ok, 1 error, 2 usage, 3 config,`,
    `4 environment, 5 conflict, 6 timeout/cancelled, 7 remote. See DESIGN.md.`,
  ].join("\n");

function peekFlag(argv: string[], ...names: string[]): boolean {
  const end = argv.indexOf("--");
  return (end === -1 ? argv : argv.slice(0, end)).some((t) => names.includes(t));
}

export interface RunResult {
  exitCode: number;
}

/** Entry point. Never throws; always resolves with an exit code. */
export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const wantJson = peekFlag(argv, "--json");
  const noColor = peekFlag(argv, "--no-color");
  const out = new Output({
    json: wantJson,
    quiet: peekFlag(argv, "-q", "--quiet"),
    verbose: peekFlag(argv, "-v", "--verbose"),
    color: detectColor(env, noColor, process.stdout.isTTY === true),
  });
  const s = out.style;
  const abort = new AbortController();
  let sigints = 0;
  const onSigint = () => {
    if (++sigints > 1) {
      process.exit(130);
    }
    abort.abort();
  };
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigint);

  const fail = async (e: unknown): Promise<number> => {
    const err = toAemError(e);
    if (err.code === "INTERNAL") {
      out.debug(String((err.cause as Error | undefined)?.stack ?? err.stack));
    }
    await out.failure(err.toJSON());
    return err.exitCode;
  };

  try {
    if (peekFlag(argv, "--version") && !argv.some((t) => !t.startsWith("-"))) {
      await out.result({ ok: true, data: { version: VERSION } }, VERSION);
      return 0;
    }
    argv = peelEnvironment(argv, COMMANDS);
    const { words, command, groupPrefix, remaining } = resolveCommand(argv, COMMANDS);
    const helpAsked = peekFlag(argv, "-h", "--help");
    if (!command) {
      if (words.length === 0 && argv.filter((t) => !t.startsWith("-")).length > 0 && !helpAsked) {
        const bad = argv.find((t) => !t.startsWith("-"));
        throw new AemError("USAGE", `Unknown command "${bad}".`, {
          hint: "Run `aem --help` to list commands.",
        });
      }
      if (words.length === 0 && !helpAsked && argv.length === 0) {
        await out.result({ ok: true, data: { version: VERSION } }, TOP_LEVEL_HELP(s));
        return 0;
      }
      const text = groupPrefix ? groupHelp(words, COMMANDS, s) : TOP_LEVEL_HELP(s);
      process.stdout.write(`${text}\n`);
      return groupPrefix && !helpAsked ? 2 : 0;
    }
    if (helpAsked) {
      process.stdout.write(`${commandHelp(command, s)}\n`);
      return 0;
    }
    const args = parseCommandArgs(command, remaining);
    const cwd = path.resolve(str(args.values.cwd) ?? process.cwd());
    const ctx: Context = {
      cwd,
      configFile: str(args.values.config),
      sdk: str(args.values.sdk),
      yes: bool(args.values.yes),
      environment: str(args.values.env),
      signal: abort.signal,
      env,
      style: s,
      progress: out.progress,
      raw: out.raw,
      json: out.json,
      quiet: out.opts.quiet,
      event: (obj, human) => out.event(obj, human),
      isInteractive: process.stdin.isTTY === true && process.stdout.isTTY === true,
    };
    const res = await command.run(ctx, args);
    if (res.streamed) {
      return 0;
    }
    const error: SerializedError | undefined = res.error?.toJSON();
    await out.result(
      error ? { ok: false, data: res.data, error } : { ok: true, data: res.data },
      res.human,
    );
    if (error && !out.json) {
      await out.failure(error);
    }
    return res.error?.exitCode ?? 0;
  } catch (e) {
    return await fail(e);
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigint);
  }
}
