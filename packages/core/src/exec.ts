import { spawn, type SpawnOptions } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { AemError } from "./errors.js";

/** Finds an executable on PATH (honouring PATHEXT on Windows). */
export function which(
  cmd: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const win = platform === "win32";
  const exts = win ? (env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
  const hasDir = cmd.includes("/") || cmd.includes("\\");
  const dirs = hasDir ? [""] : (env.PATH || env.Path || "").split(path.delimiter).filter(Boolean);
  const names = win && path.extname(cmd) ? [cmd] : exts.map((e) => cmd + e);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = dir ? path.join(dir, name) : name;
      try {
        if (fs.statSync(candidate).isFile()) {
          if (!win) {
            fs.accessSync(candidate, fs.constants.X_OK);
          }
          return candidate;
        }
      } catch {
        /* keep looking */
      }
    }
  }
  return undefined;
}

export interface SpawnPlan {
  command: string;
  args: string[];
  options: SpawnOptions;
}

/** Quotes one argument for cmd.exe; throws for characters that cannot be quoted safely. */
export function quoteForCmd(arg: string): string {
  if (/["%\r\n\0]/.test(arg)) {
    throw new AemError(
      "USAGE",
      `Argument cannot be passed safely to a .cmd/.bat file on Windows: ${JSON.stringify(arg)}`,
    );
  }
  return arg === "" || /[\s&|<>^()]/.test(arg) ? `"${arg}"` : arg;
}

/**
 * Builds spawn() input without a shell, except where Windows requires cmd.exe to run a
 * .cmd/.bat file (Node refuses to spawn those directly since the CVE-2024-27980 fix).
 */
export function planSpawn(
  file: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): SpawnPlan {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(file)) {
    const line = [file, ...args].map(quoteForCmd).join(" ");
    return {
      command: env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", `"${line}"`],
      options: { windowsVerbatimArguments: true },
    };
  }
  return { command: file, args: [...args], options: {} };
}

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Connect the child to our stdio instead of capturing output. */
  inherit?: boolean;
  /** Kill the child after this many ms (rejects with TIMEOUT). */
  timeoutMs?: number;
  signal?: AbortSignal;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  /** Cap on captured output per stream, in bytes. Default 4 MiB. */
  maxOutput?: number;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs a program (no shell) and resolves with its exit code and captured output. */
export function run(
  cmd: string,
  args: readonly string[],
  opts: RunOptions = {},
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...opts.env };
    const file = which(cmd, env);
    if (!file) {
      reject(
        new AemError("COMMAND_FAILED", `Command not found: ${cmd}`, { details: { command: cmd } }),
      );
      return;
    }
    let plan: SpawnPlan;
    try {
      plan = planSpawn(file, args, process.platform, env);
    } catch (e) {
      reject(e);
      return;
    }
    const child = spawn(plan.command, plan.args, {
      ...plan.options,
      cwd: opts.cwd,
      env,
      stdio: opts.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
      windowsHide: true,
      signal: opts.signal,
    });
    const cap = opts.maxOutput ?? 4 * 1024 * 1024;
    let stdout = "";
    let stderr = "";
    const append = (cur: string, d: string) => (cur.length + d.length > cap ? cur : cur + d);
    child.stdout?.setEncoding("utf8").on("data", (d: string) => {
      stdout = append(stdout, d);
      opts.onStdout?.(d);
    });
    child.stderr?.setEncoding("utf8").on("data", (d: string) => {
      stderr = append(stderr, d);
      opts.onStderr?.(d);
    });
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    if (opts.timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, opts.timeoutMs);
    }
    child.once("error", (e) => {
      clearTimeout(timer);
      reject(e.name === "AbortError" ? new AemError("CANCELLED", "Cancelled.") : e);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new AemError("TIMEOUT", `${cmd} did not finish within ${opts.timeoutMs}ms.`));
      } else {
        resolve({ code, stdout, stderr });
      }
    });
  });
}
