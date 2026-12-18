import { spawn } from "node:child_process";
import * as path from "node:path";
import {
  AemError,
  addInstance,
  nextFreePort,
  failureOf,
  followLog,
  instanceList,
  instanceLogs,
  instanceRestart,
  instanceStart,
  instanceStop,
  instanceWait,
  instanceUrl,
  selectInstances,
  type InstanceStatus,
  type ItemResult,
  type MultiResult,
} from "@aemkit/core";
import { instanceRename, layout, setInstanceColor } from "@aemkit/core";
import { bool, str, type Command, type CommandResult } from "../framework.js";
import { table, type Style } from "../output.js";
import { loadFor, tagColor } from "../runtime.js";

const names = {
  name: "name",
  description: "Instance name(s); default: all configured",
  variadic: true,
} as const;

const timeoutOpt = {
  type: "string",
  value: "seconds",
  description: "Give up after this many seconds",
} as const;

function seconds(v: string | undefined, label = "--timeout"): number | undefined {
  if (v === undefined) {
    return undefined;
  }
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) {
    throw new AemError("USAGE", `${label} must be a positive number of seconds.`);
  }
  return n * 1000;
}

const dot = (state: string, s: Style) =>
  state === "running"
    ? s.green("●")
    : state === "starting"
      ? s.yellow("◐")
      : state === "crashed"
        ? s.red("✖")
        : s.dim("○");

export function statusTable(list: InstanceStatus[], s: Style): string {
  if (list.length === 0) {
    return "No instances configured.";
  }
  return table(
    list.map((i) => [
      `${dot(i.state, s)} ${i.name}`,
      i.state,
      i.installed ? "yes" : s.dim("no"),
      String(i.port),
      i.pid ? String(i.pid) : "-",
      i.url,
    ]),
    ["INSTANCE", "STATE", "INSTALLED", "PORT", "PID", "URL"],
    s,
  );
}

function multi<T>(
  r: MultiResult<T>,
  line: (i: ItemResult<T>, s: Style) => string,
  s: Style,
): CommandResult {
  const err = failureOf(r);
  return {
    data: { results: r.results },
    human: r.results.map((i) => line(i, s)).join("\n"),
    ...(err ? { error: err } : {}),
  };
}

const fail = (i: ItemResult<unknown>, s: Style) =>
  `${s.red("✖")} ${i.name}: ${i.error?.message}${i.error?.hint ? `\n    ${s.dim(i.error.hint)}` : ""}`;

export const instanceCommands: Command[] = [
  {
    path: ["instance", "add"],
    summary: "Add a local instance to the project's aem.config.json (then `aem sdk install`)",
    positionals: [
      { name: "name", description: "Instance name, e.g. author2 or publish-eu", required: true },
    ],
    options: {
      port: {
        type: "string",
        value: "port",
        description: "HTTP port (default: the next free port above the configured ones)",
      },
      "debug-port": {
        type: "string",
        value: "port",
        description: "JVM debug port (default: the next free one; 'none' to leave it unset)",
      },
    },
    examples: ["aem instance add publish2 --port 4504 --debug-port 5007"],
    async run(ctx, a) {
      const { config } = loadFor(ctx);
      const num = (v: string | undefined, label: string): number | undefined => {
        if (v === undefined) {
          return undefined;
        }
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1 || n > 65535) {
          throw new AemError("USAGE", `${label} must be a port number (1-65535).`);
        }
        return n;
      };
      const debugRaw = str(a.values["debug-port"]);
      const r = addInstance(
        {
          name: a.positionals[0]!,
          sdk: ctx.sdk,
          port: num(str(a.values.port), "--port") ?? nextFreePort(config),
          debugPort:
            debugRaw === "none"
              ? undefined
              : (num(debugRaw, "--debug-port") ?? nextFreePort(config, "debug")),
        },
        { cwd: ctx.cwd, env: ctx.env, file: ctx.configFile },
      );
      return {
        data: r,
        human: `Added instance "${r.instance.name}" (port ${r.instance.port}) to ${r.file}.\nNext: \`aem sdk install --quickstart <zip>\` to create it, then \`aem instance start ${r.instance.name}\`.`,
      };
    },
  },
  {
    path: ["instance", "rename"],
    summary: "Rename a local instance (its directory is renamed too; it must be stopped)",
    positionals: [
      { name: "old", description: "Current name", required: true },
      { name: "new", description: "New name", required: true },
    ],
    async run(ctx, a) {
      const { config } = loadFor(ctx);
      const r = await instanceRename(
        config,
        { from: a.positionals[0]!, to: a.positionals[1]! },
        { cwd: ctx.cwd, env: ctx.env, file: ctx.configFile },
      );
      return {
        data: r,
        human: `Renamed "${r.from}" to "${r.to}"${r.movedDirectory ? " (directory moved)" : ""} in ${r.file}.`,
      };
    },
  },
  {
    path: ["instance", "color"],
    summary: "Set a colour tag for an instance in the VS Code view (or clear it with --none)",
    positionals: [
      { name: "name", description: "Instance name", required: true },
      { name: "color", description: "red, orange, yellow, green, blue or purple" },
    ],
    options: { none: { type: "boolean", description: "Clear the colour" } },
    async run(ctx, a) {
      const name = a.positionals[0]!;
      const { config } = loadFor(ctx);
      const r = setInstanceColor(
        config.selectedSdk,
        name,
        tagColor(a.positionals[1], bool(a.values.none)),
        { cwd: ctx.cwd, env: ctx.env, file: ctx.configFile },
      );
      return {
        data: { instance: name, ...r },
        human: r.color ? `"${name}" is now ${r.color}.` : `"${name}" has no colour.`,
      };
    },
  },
  {
    path: ["instance", "list"],
    summary: "List configured instances and their state",
    examples: ["aem instance list", "aem instance list --json"],
    async run(ctx) {
      const { config } = loadFor(ctx);
      const data = await instanceList(config);
      return { data, human: statusTable(data.instances, ctx.style) };
    },
  },
  {
    path: ["instance", "status"],
    summary: "Show the state of one or more instances",
    positionals: [names],
    async run(ctx, a) {
      const { config } = loadFor(ctx);
      const data = await instanceList(config, a.positionals);
      return { data, human: statusTable(data.instances, ctx.style) };
    },
  },
  {
    path: ["instance", "start"],
    summary: "Start instances and wait until they respond",
    positionals: [names],
    options: {
      debug: { type: "boolean", description: "Open the JVM debug port" },
      "no-wait": { type: "boolean", description: "Return as soon as the process is launched" },
      timeout: { ...timeoutOpt, description: "Max seconds to wait for readiness (default 900)" },
    },
    examples: [
      "aem instance start",
      "aem instance start author --debug",
      "aem instance start --no-wait --json",
    ],
    async run(ctx, a) {
      const { config } = loadFor(ctx);
      const r = await instanceStart(
        config,
        {
          names: a.positionals,
          debug: bool(a.values.debug),
          wait: !bool(a.values["no-wait"]),
          timeoutMs: seconds(str(a.values.timeout)),
        },
        { onProgress: ctx.progress, signal: ctx.signal, env: ctx.env },
      );
      return multi(
        r,
        (i, s) =>
          i.ok
            ? `${s.green("✔")} ${i.name} ${i.data!.ready ? `ready at ${i.data!.url} (${Math.round((i.data!.elapsedMs ?? 0) / 1000)}s)` : `launched (PID ${i.data!.pid})`}${i.data!.warnings.map((w) => `\n    ${s.yellow("warning:")} ${w}`).join("")}`
            : fail(i, s),
        ctx.style,
      );
    },
  },
  {
    path: ["instance", "stop"],
    summary: "Stop instances (only ones started by aem)",
    positionals: [names],
    options: {
      timeout: { ...timeoutOpt, description: "Seconds to wait before forcing (default 90)" },
    },
    async run(ctx, a) {
      const { config } = loadFor(ctx);
      const r = await instanceStop(
        config,
        { names: a.positionals, timeoutMs: seconds(str(a.values.timeout)) },
        { onProgress: ctx.progress, env: ctx.env },
      );
      return multi(
        r,
        (i, s) =>
          i.ok
            ? `${s.green("✔")} ${i.name} ${i.data!.wasRunning ? (i.data!.forced ? "stopped (forced)" : "stopped") : "was not running"}`
            : fail(i, s),
        ctx.style,
      );
    },
  },
  {
    path: ["instance", "restart"],
    summary: "Stop then start instances",
    positionals: [names],
    options: {
      debug: { type: "boolean", description: "Open the JVM debug port" },
      "no-wait": { type: "boolean", description: "Do not wait for readiness" },
      timeout: { ...timeoutOpt, description: "Max seconds to wait for readiness" },
    },
    async run(ctx, a) {
      const { config } = loadFor(ctx);
      const r = await instanceRestart(
        config,
        {
          names: a.positionals,
          debug: bool(a.values.debug),
          wait: !bool(a.values["no-wait"]),
          timeoutMs: seconds(str(a.values.timeout)),
        },
        { onProgress: ctx.progress, signal: ctx.signal, env: ctx.env },
      );
      return multi(
        r,
        (i, s) =>
          i.ok
            ? `${s.green("✔")} ${i.name} ${i.data!.ready ? "ready" : "launched"} at ${i.data!.url}`
            : fail(i, s),
        ctx.style,
      );
    },
  },
  {
    path: ["instance", "wait"],
    summary: "Block until instances respond (exit 6 on timeout)",
    positionals: [names],
    options: { timeout: { ...timeoutOpt, description: "Max seconds to wait (default 900)" } },
    async run(ctx, a) {
      const { config } = loadFor(ctx);
      const r = await instanceWait(
        config,
        { names: a.positionals, timeoutMs: seconds(str(a.values.timeout)) },
        { onProgress: ctx.progress, signal: ctx.signal },
      );
      return multi(r, (i, s) => (i.ok ? `${s.green("✔")} ${i.name} ready` : fail(i, s)), ctx.style);
    },
  },
  {
    path: ["instance", "logs"],
    summary: "Print (or follow) an instance log file",
    positionals: [{ name: "name", description: "Instance name", required: true }],
    options: {
      file: {
        type: "string",
        short: "f",
        value: "name",
        description: "Log file (default error.log; stdout.log has JVM output)",
      },
      lines: {
        type: "string",
        short: "n",
        value: "count",
        description: "Number of lines (default 100, max 10000)",
      },
      follow: { type: "boolean", description: "Keep streaming new lines (Ctrl+C to stop)" },
      list: { type: "boolean", description: "List available log files instead" },
    },
    examples: [
      "aem instance logs author -n 50",
      "aem instance logs author --file stdout.log --follow",
    ],
    async run(ctx, a) {
      const { config } = loadFor(ctx);
      const name = a.positionals[0]!;
      const n = str(a.values.lines);
      const lines = n === undefined ? 100 : Number(n);
      if (!Number.isInteger(lines) || lines < 0) {
        throw new AemError("USAGE", "--lines must be a non-negative integer.");
      }
      const file = str(a.values.file) ?? "error.log";
      const r = instanceLogs(config, { name, file, lines, list: bool(a.values.list) });
      if ("files" in r) {
        return { data: r, human: r.files.join("\n") || "(no log files yet)" };
      }
      if (!bool(a.values.follow)) {
        return { data: r, human: r.lines.join("\n") };
      }
      r.lines.forEach((l) => ctx.event({ type: "line", instance: name, file: r.file, line: l }, l));
      const inst = selectInstances(config, [name])[0]!;
      const f = followLog(path.join(layout(config, inst).logDir, r.file), (l) =>
        ctx.event({ type: "line", instance: name, file: r.file, line: l }, l),
      );
      await new Promise<void>((resolve) =>
        ctx.signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      f.stop();
      return { streamed: true };
    },
  },
  {
    path: ["instance", "open"],
    summary: "Print an instance URL, or open it in the browser",
    positionals: [{ name: "name", description: "Instance name", required: true }],
    options: {
      path: { type: "string", value: "path", description: "URL path (default /aem/start.html)" },
      launch: { type: "boolean", description: "Open in the default browser" },
    },
    async run(ctx, a) {
      const { config } = loadFor(ctx);
      const inst = selectInstances(config, [a.positionals[0]!])[0]!;
      const p = str(a.values.path) ?? "/aem/start.html";
      if (!p.startsWith("/")) {
        throw new AemError("USAGE", "--path must start with /.");
      }
      const url = `${instanceUrl(inst)}${p}`;
      if (bool(a.values.launch)) {
        launchBrowser(url);
      }
      return { data: { url }, human: url };
    },
  },
];

function launchBrowser(url: string): void {
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  const child = spawn(cmd as string, args as string[], {
    stdio: "ignore",
    detached: true,
    windowsHide: true,
  });
  child.on("error", () => undefined);
  child.unref();
}
