import * as os from "node:os";
import * as path from "node:path";
import { run, which } from "./exec.js";

/** Compares dotted numeric versions ("0.4.1" vs "0.10.0"); a pre-release suffix is ignored. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const parts = (v: string): number[] =>
    v
      .replace(/^v/, "")
      .split(/[-+]/)[0]!
      .split(".")
      .map((n) => Number.parseInt(n, 10) || 0);
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length, 3); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) {
      return d < 0 ? -1 : 1;
    }
  }
  return 0;
}

export type CliState =
  /** no `aem` command found */
  | "missing"
  /** found, same version as the extension */
  | "ok"
  /** found, older than the extension */
  | "older"
  /** found, newer than the extension */
  | "newer"
  /** found but `--version` gave nothing usable */
  | "unknown";

export interface CliStatus {
  state: CliState;
  /** Where the command was found. */
  bin?: string;
  version?: string;
  /** The version being compared with (the extension's). */
  expected: string;
}

/** Directories a GUI-launched editor often lacks on PATH but where npm puts global commands. */
export function commonCliDirs(home = os.homedir(), platform = process.platform): string[] {
  return platform === "win32"
    ? [path.join(process.env.APPDATA ?? path.join(home, "AppData", "Roaming"), "npm")]
    : [
        "/opt/homebrew/bin",
        "/usr/local/bin",
        path.join(home, ".npm-global", "bin"),
        path.join(home, ".volta", "bin"),
        path.join(home, ".local", "bin"),
      ];
}

/**
 * Finds the `aem` command line tool and compares its version with `expected` (the version of the
 * program asking, e.g. the VS Code extension). Never throws: a broken install is `unknown`.
 */
export async function checkCli(
  expected: string,
  opts: { bin?: string; env?: NodeJS.ProcessEnv; extraDirs?: string[]; timeoutMs?: number } = {},
): Promise<CliStatus> {
  const env = opts.env ?? process.env;
  const name = opts.bin?.trim() || "aem";
  let found = which(name, env);
  if (!found && !/[\\/]/.test(name)) {
    const sep = process.platform === "win32" ? ";" : ":";
    const dirs = [...(opts.extraDirs ?? commonCliDirs())].join(sep);
    found = which(name, { ...env, PATH: dirs, Path: dirs });
  }
  if (!found) {
    return { state: "missing", expected };
  }
  try {
    const r = await run(found, ["--version"], { env, timeoutMs: opts.timeoutMs ?? 15_000 });
    const version = /\d+\.\d+\.\d+\S*/.exec(r.stdout)?.[0];
    if (r.code !== 0 || !version) {
      return { state: "unknown", bin: found, expected };
    }
    const c = compareVersions(version, expected);
    return { state: c === 0 ? "ok" : c < 0 ? "older" : "newer", bin: found, version, expected };
  } catch {
    return { state: "unknown", bin: found, expected };
  }
}

/** The command that installs (or updates) the CLI globally, as a program and arguments. */
export function cliInstallCommand(version = "latest"): { command: string; args: string[] } {
  return { command: "npm", args: ["install", "-g", `aemkit-cli@${version}`] };
}
