import { parseArgs } from "node:util";
import { AemError } from "@aemkit/core";
import type { Style } from "./output.js";

export interface OptionSpec {
  type: "boolean" | "string";
  short?: string;
  multiple?: boolean;
  /** Shown as --name <value>. */
  value?: string;
  description: string;
}

export interface Positional {
  name: string;
  description: string;
  variadic?: boolean;
  required?: boolean;
}

export interface Parsed {
  values: Record<string, string | boolean | (string | boolean)[] | undefined>;
  positionals: string[];
  /** Tokens after a bare `--`. */
  rest: string[];
}

export const str = (v: Parsed["values"][string]): string | undefined =>
  typeof v === "string" ? v : undefined;
export const bool = (v: Parsed["values"][string]): boolean => v === true;
export const list = (v: Parsed["values"][string]): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

export interface CommandResult {
  data?: unknown;
  /** Human rendering of `data`. */
  human?: string;
  /** Overrides success; with `error` produces `ok:false` while still carrying `data`. */
  error?: AemError;
  /** Command already streamed its own output (NDJSON); print no envelope. */
  streamed?: boolean;
}

export interface Context {
  cwd: string;
  configFile?: string;
  /** Value of --sdk: which named SDK the instance and sdk commands use. */
  sdk?: string;
  yes: boolean;
  /** Value of -e/--env, or the environment word peeled off the command line. */
  environment?: string;
  signal: AbortSignal;
  env: NodeJS.ProcessEnv;
  style: Style;
  progress: (msg: string) => void;
  raw: (text: string) => void;
  json: boolean;
  quiet: boolean;
  /** Streams one event (NDJSON in --json mode, a line otherwise). */
  event: (obj: Record<string, unknown>, human: string) => void;
  isInteractive: boolean;
}

export interface Command {
  path: string[];
  summary: string;
  options?: Record<string, OptionSpec>;
  positionals?: Positional[];
  /** Allow `-- extra args`. */
  rest?: string;
  examples?: string[];
  /** Command works without a loadable config (config/doctor). */
  run(ctx: Context, args: Parsed): Promise<CommandResult>;
}

export const GLOBAL_OPTIONS: Record<string, OptionSpec> = {
  json: { type: "boolean", description: "Print one JSON document on stdout (machine-readable)" },
  quiet: { type: "boolean", short: "q", description: "Suppress progress output" },
  verbose: { type: "boolean", short: "v", description: "Print diagnostic output to stderr" },
  "no-color": { type: "boolean", description: "Disable colors (also: NO_COLOR)" },
  cwd: { type: "string", short: "C", value: "dir", description: "Run as if started in <dir>" },
  config: { type: "string", value: "file", description: "Use this config file (also: AEM_CONFIG)" },
  sdk: {
    type: "string",
    value: "name",
    description: "Named SDK to use when several are configured (also: AEM_SDK); see `aem sdk list`",
  },
  env: {
    type: "string",
    short: "e",
    value: "name",
    description:
      "Environment (local, local:publish, local@<sdk>, or one from aem.config.json); see `aem env list`",
  },
  yes: {
    type: "boolean",
    short: "y",
    description: "Confirm destructive operations without prompting",
  },
  help: { type: "boolean", short: "h", description: "Show help" },
  version: { type: "boolean", description: "Show version" },
};

const GLOBAL_WITH_VALUE = new Set(
  Object.entries(GLOBAL_OPTIONS)
    .filter(([, o]) => o.type === "string")
    .flatMap(([k, o]) => [`--${k}`, ...(o.short ? [`-${o.short}`] : [])]),
);
const GLOBAL_FLAGS = new Set(
  Object.entries(GLOBAL_OPTIONS).flatMap(([k, o]) => [
    `--${k}`,
    ...(o.short ? [`-${o.short}`] : []),
  ]),
);

/** Splits `argv` into the command words (matched against the registry) and the remaining flag/positional tokens. */
export function resolveCommand(
  argv: string[],
  commands: Command[],
): { words: string[]; command?: Command; groupPrefix: boolean; remaining: string[] } {
  const words: string[] = [];
  const remaining: string[] = [];
  const known = (w: string[]) => commands.some((c) => w.every((x, i) => c.path[i] === x));
  let i = 0;
  let inWords = true;
  while (i < argv.length) {
    const t = argv[i]!;
    if (t === "--") {
      remaining.push(...argv.slice(i));
      break;
    }
    if (inWords && GLOBAL_FLAGS.has(t.split("=")[0]!)) {
      remaining.push(t);
      if (GLOBAL_WITH_VALUE.has(t) && !t.includes("=")) {
        remaining.push(argv[++i] ?? "");
      }
    } else if (inWords && !t.startsWith("-") && known([...words, t])) {
      words.push(t);
    } else {
      inWords = false;
      remaining.push(t);
    }
    i++;
  }
  const command = commands.find(
    (c) => c.path.length === words.length && c.path.every((x, j) => x === words[j]),
  );
  return { words, command, groupPrefix: !command && words.length > 0, remaining };
}

export function parseCommandArgs(cmd: Command, tokens: string[]): Parsed {
  const rest: string[] = [];
  const dash = tokens.indexOf("--");
  let own = tokens;
  if (dash !== -1) {
    rest.push(...tokens.slice(dash + 1));
    own = tokens.slice(0, dash);
    if (!cmd.rest) {
      throw new AemError("USAGE", `"${cmd.path.join(" ")}" does not accept arguments after --.`);
    }
  }
  const options: Record<
    string,
    { type: "boolean" | "string"; short?: string; multiple?: boolean }
  > = {};
  for (const [k, o] of Object.entries({ ...GLOBAL_OPTIONS, ...cmd.options })) {
    options[k] = {
      type: o.type,
      ...(o.short ? { short: o.short } : {}),
      ...(o.multiple ? { multiple: true } : {}),
    };
  }
  let parsed;
  try {
    parsed = parseArgs({ args: own, options, allowPositionals: true, strict: true });
  } catch (e) {
    throw new AemError(
      "USAGE",
      (e as Error).message.replace(/^.*?: /, (m) => m),
      {
        hint: `Run \`aem ${cmd.path.join(" ")} --help\` for usage.`,
      },
    );
  }
  const positionals = parsed.positionals;
  const spec = cmd.positionals ?? [];
  const required = spec.filter((p) => p.required).length;
  const variadic = spec.some((p) => p.variadic);
  if (positionals.length < required) {
    throw new AemError("USAGE", `Missing argument <${spec[positionals.length]?.name}>.`, {
      hint: `Run \`aem ${cmd.path.join(" ")} --help\`.`,
    });
  }
  if (!variadic && positionals.length > spec.length) {
    throw new AemError("USAGE", `Unexpected argument "${positionals[spec.length]}".`, {
      hint: `Run \`aem ${cmd.path.join(" ")} --help\`.`,
    });
  }
  return { values: parsed.values as Parsed["values"], positionals, rest };
}

function optionLine(name: string, o: OptionSpec): string {
  const flag = `${o.short ? `-${o.short}, ` : "    "}--${name}${o.type === "string" ? ` <${o.value ?? "value"}>` : ""}`;
  return `  ${flag.padEnd(30)}${o.description}`;
}

export function commandHelp(cmd: Command, style: Style): string {
  const pos = (cmd.positionals ?? []).map((p) =>
    p.required ? `<${p.name}${p.variadic ? "..." : ""}>` : `[${p.name}${p.variadic ? "..." : ""}]`,
  );
  const out = [
    `${style.bold(`aem ${cmd.path.join(" ")}`)} - ${cmd.summary}`,
    "",
    `${style.bold("Usage")}\n  aem ${cmd.path.join(" ")}${pos.length ? " " + pos.join(" ") : ""} [options]${cmd.rest ? ` [-- ${cmd.rest}]` : ""}`,
  ];
  if (cmd.positionals?.length) {
    out.push(
      "",
      style.bold("Arguments"),
      ...cmd.positionals.map((p) => `  ${p.name.padEnd(28)}${p.description}`),
    );
  }
  if (cmd.options && Object.keys(cmd.options).length) {
    out.push(
      "",
      style.bold("Options"),
      ...Object.entries(cmd.options).map(([k, o]) => optionLine(k, o)),
    );
  }
  out.push(
    "",
    style.bold("Global options"),
    ...Object.entries(GLOBAL_OPTIONS).map(([k, o]) => optionLine(k, o)),
  );
  if (cmd.examples?.length) {
    out.push("", style.bold("Examples"), ...cmd.examples.map((e) => `  ${e}`));
  }
  return out.join("\n");
}

export function groupHelp(prefix: string[], commands: Command[], style: Style): string {
  const inGroup = commands.filter((c) => prefix.every((x, i) => c.path[i] === x));
  const title = prefix.length ? `aem ${prefix.join(" ")}` : "aem";
  const out = [`${style.bold(title)}`, "", style.bold("Commands")];
  for (const c of inGroup) {
    out.push(`  ${c.path.join(" ").padEnd(26)}${c.summary}`);
  }
  out.push(
    "",
    `Run \`${title} <command> --help\` for details. Add --json for machine-readable output.`,
  );
  return out.join("\n");
}

const ENV_WORD = /^(local(@[A-Za-z0-9][A-Za-z0-9._-]*)?(:[A-Za-z0-9_-]+)?|[a-z][a-z0-9-]*)$/;

/**
 * Supports `aem crx stage ls /content` and `aem query stage 'path=/x'` next to `-e stage`:
 * an environment word directly after the group word is moved into `--env <name>`.
 * Paths contain `/`, query parameters contain `=`, verbs are known, so none of them can be mistaken for an environment.
 */
export function peelEnvironment(argv: string[], commands: Command[]): string[] {
  const first = argv.findIndex(
    (t, i) => !t.startsWith("-") && !(i > 0 && GLOBAL_WITH_VALUE.has(argv[i - 1]!)),
  );
  const group = argv[first];
  if (first === -1 || (group !== "crx" && group !== "query")) {
    return argv;
  }
  const next = first + 1;
  const word = argv[next];
  if (word === undefined || word.startsWith("-") || !ENV_WORD.test(word)) {
    return argv;
  }
  const verbs = new Set(commands.filter((c) => c.path[0] === group).map((c) => c.path[1]));
  if (verbs.has(word)) {
    return argv;
  }
  if (argv.includes("--env") || argv.includes("-e")) {
    throw new AemError("USAGE", `Environment given twice ("${word}" and -e).`);
  }
  return [...argv.slice(0, next), ...argv.slice(next + 1), "--env", word];
}
