/** Pure helpers (no `vscode` import) so they can be unit-tested with node:test. */
import { describeExpiry, type InstanceStatus } from "@aemkit/core";

export interface InstanceView {
  label: string;
  description: string;
  /** codicon id */
  icon: string;
  /** theme colour id, if any */
  color?: string;
  contextValue: string;
  tooltip: string;
}

const ICONS: Record<InstanceStatus["state"], { icon: string; color?: string }> = {
  running: { icon: "circle-filled", color: "testing.iconPassed" },
  starting: { icon: "loading~spin" },
  stopping: { icon: "loading~spin" },
  crashed: { icon: "error", color: "testing.iconFailed" },
  stopped: { icon: "circle-outline" },
};

export function describeInstance(s: InstanceStatus): InstanceView {
  const bits: string[] = [s.state];
  if (s.pid) {
    bits.push(`PID ${s.pid}`);
  }
  bits.push(`:${s.port}`);
  if (!s.installed) {
    bits[0] = "not installed";
  }
  if (!s.managed) {
    bits.push("external");
  }
  if (s.portBusy) {
    bits.push("port in use by another program");
  }
  const notInstalled = !s.installed;
  return {
    label: s.name,
    description: notInstalled
      ? `SDK not installed · click to install · :${s.port}${s.portBusy ? " (in use by another program)" : ""}`
      : bits.join(" · "),
    ...(notInstalled
      ? { icon: "package", color: "problemsWarningIcon.foreground" }
      : ICONS[s.state]),
    contextValue: `instance.${s.installed ? s.state : "uninstalled"}${s.managed ? "" : ".external"}`,
    tooltip: [
      s.url,
      s.debugPort ? `debug port ${s.debugPort}` : "",
      s.startedAt ? `started ${s.startedAt}` : "",
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

/** One-line summary for notifications. */
export function summarize(states: InstanceStatus[]): string {
  const running = states.filter((s) => s.state === "running").length;
  return `${running}/${states.length} running`;
}

/** Splits user input for content paths (commas, spaces, newlines). */
export function splitPaths(input: string): string[] {
  return input.split(/[\s,]+/).filter(Boolean);
}

import type { EnvironmentSummary, NodeEntry } from "@aemkit/core";

export interface EnvironmentView {
  label: string;
  description: string;
  icon: string;
  color?: string;
  contextValue: string;
  tooltip: string;
}

export function describeEnvironment(e: EnvironmentSummary): EnvironmentView {
  const bits: string[] = [e.access === "write" ? "read/write" : "read-only", e.auth];
  if (e.protected) {
    bits.push("protected");
  }
  if (e.expiresAt && !e.problem) {
    bits.push(describeExpiry(e.expiresAt));
  }
  if (e.problem) {
    bits.unshift(e.problem.code === "ENVIRONMENT_UNTRUSTED" ? "not trusted" : "problem");
  } else if (e.credential === "missing") {
    bits.unshift("no credential (use the key button to log in)");
  }
  const problemSuffix = e.problem ? `.problem.${e.problem.code}` : "";
  return {
    label: e.name,
    description: bits.join(" · "),
    icon: e.problem ? "warning" : e.kind === "local" ? "server-environment" : "cloud",
    ...(e.problem || e.credential === "missing" ? { color: "problemsWarningIcon.foreground" } : {}),
    contextValue: `env.${e.kind}${e.credential === "missing" ? ".nocredential" : ""}${problemSuffix}`,
    tooltip: [e.url, e.problem?.message, e.problem?.hint].filter(Boolean).join("\n"),
  };
}

const FILE_TYPES = new Set(["nt:file", "nt:resource"]);

export function describeRepoNode(n: NodeEntry): {
  label: string;
  description: string;
  icon: string;
  contextValue: string;
  collapsible: boolean;
} {
  const isFile = n.primaryType === "nt:file";
  return {
    label: n.name,
    description: n.primaryType ?? "",
    icon: isFile ? "file" : n.primaryType === "cq:Page" ? "browser" : "symbol-folder",
    contextValue: isFile ? "crx.file" : "crx.node",
    collapsible: !(n.primaryType && FILE_TYPES.has(n.primaryType)),
  };
}

/** Pre-fills the query box for "Run query here". */
export function defaultQuery(path: string): string {
  return `path=${path}&type=nt:base&p.limit=20`;
}

const ENV_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const INSTANCE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

/** Input-box validation: undefined means valid, otherwise the message to show. */
export function validateEnvironmentName(
  name: string,
  existing: Iterable<string>,
): string | undefined {
  if (name === "local" || name.startsWith("local:") || name.startsWith("local@")) {
    return '"local" is reserved for your SDK instances.';
  }
  if (!ENV_NAME.test(name)) {
    return "Lower-case letters, digits and -, starting with a letter (max 32), e.g. dev or stage-eu.";
  }
  return new Set(existing).has(name) ? `"${name}" already exists.` : undefined;
}

export function validateInstanceName(name: string, existing: Iterable<string>): string | undefined {
  if (!INSTANCE_NAME.test(name)) {
    return "Letters, digits, - or _, starting with a letter or digit (max 32), e.g. author2.";
  }
  return new Set(existing).has(name) ? `"${name}" is already configured.` : undefined;
}

export function validatePort(text: string, used: Iterable<number>): string | undefined {
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    return "A port number between 1 and 65535.";
  }
  return new Set(used).has(n) ? `Port ${n} is already used by another instance.` : undefined;
}

/** Scopes typed as "a b" or "a, b" or one per line. */
export function parseScopes(text: string): string[] {
  return text.split(/[\s,]+/).filter(Boolean);
}

/** A program and its arguments from one line (split on whitespace; no shell, no quoting). */
export function parseCommandLine(text: string): string[] {
  return text.split(/\s+/).filter(Boolean);
}

export type ShellKind = "posix" | "powershell" | "cmd";

/** Which quoting rules a shell executable needs (by its file name). */
export function shellKind(
  shellPath: string | undefined,
  platform: string = process.platform,
): ShellKind {
  const base =
    (shellPath ?? "")
      .split(/[\\/]/)
      .pop()
      ?.toLowerCase()
      .replace(/\.exe$/, "") ?? "";
  if (base === "pwsh" || base === "powershell") {
    return "powershell";
  }
  if (base === "cmd") {
    return "cmd";
  }
  if (base) {
    return "posix";
  }
  return platform === "win32" ? "powershell" : "posix";
}

/**
 * One line to type into a terminal: change to `cwd`, then run the program with each argument
 * quoted for that shell. Only used when the user asks to run builds in their own terminal; the
 * default path runs through VS Code tasks, which quote for us.
 */
export function terminalCommandLine(
  kind: ShellKind,
  cwd: string,
  command: string,
  args: readonly string[],
): string {
  if (kind === "powershell") {
    const q = (v: string) => `'${v.replace(/'/g, "''")}'`;
    return `Set-Location -LiteralPath ${q(cwd)}; & ${q(command)} ${args.map(q).join(" ")}`.trimEnd();
  }
  if (kind === "cmd") {
    const q = (v: string) => `"${v.replace(/"/g, '""')}"`;
    return `cd /d ${q(cwd)} && ${q(command)} ${args.map(q).join(" ")}`.trimEnd();
  }
  const q = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
  return `cd ${q(cwd)} && ${q(command)} ${args.map(q).join(" ")}`.trimEnd();
}
