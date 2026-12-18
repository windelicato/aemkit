import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Config } from "./config.js";
import { AemError } from "./errors.js";
import { run, which } from "./exec.js";

export function parseJavaMajor(output: string): number | undefined {
  const m = /version "(\d+)(?:\.(\d+))?/.exec(output);
  if (!m) {
    return undefined;
  }
  return m[1] === "1" ? Number(m[2]) : Number(m[1]);
}

/** Runs `java -version`. Undefined for missing, broken or stub launchers (e.g. macOS /usr/bin/java with no JDK). */
export async function javaMajorVersion(bin: string): Promise<number | undefined> {
  try {
    const r = await run(bin, ["-version"], { timeoutMs: 15_000 });
    return r.code === 0 ? parseJavaMajor(r.stderr || r.stdout) : undefined;
  } catch {
    return undefined;
  }
}

/** Read-only lookup of SDKMAN JDKs, newest patch of the wanted major first, then `current`. */
export function sdkmanJavaBins(wantMajor: number, env: NodeJS.ProcessEnv = process.env): string[] {
  const root = path.join(
    env.SDKMAN_DIR || path.join(os.homedir(), ".sdkman"),
    "candidates",
    "java",
  );
  const exe = process.platform === "win32" ? "java.exe" : "java";
  let names: string[];
  try {
    names = fs.readdirSync(root).filter((n) => n !== "current");
  } catch {
    return [];
  }
  const sameMajor = names
    .filter((n) => n === String(wantMajor) || n.startsWith(`${wantMajor}.`))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  return [...sameMajor, "current"].map((n) => path.join(root, n, "bin", exe));
}

export interface JavaCandidate {
  bin: string;
  source: string;
}

export interface JavaInfo extends JavaCandidate {
  major: number;
}

export async function javaCandidates(
  config: Config,
  env: NodeJS.ProcessEnv = process.env,
): Promise<JavaCandidate[]> {
  const exe = process.platform === "win32" ? "java.exe" : "java";
  const out: JavaCandidate[] = [];
  if (config.sdk.java.bin) {
    out.push({ bin: config.sdk.java.bin, source: "sdk.java.bin" });
  }
  if (config.sdk.java.home) {
    out.push({ bin: path.join(config.sdk.java.home, "bin", exe), source: "sdk.java.home" });
  }
  if (env.JAVA_HOME) {
    out.push({ bin: path.join(env.JAVA_HOME, "bin", exe), source: "JAVA_HOME" });
  }
  for (const bin of sdkmanJavaBins(config.sdk.java.version, env)) {
    out.push({ bin, source: "SDKMAN" });
  }
  const onPath = which("java", env);
  if (onPath) {
    out.push({ bin: onPath, source: "PATH" });
  }
  // An explicitly passed environment is an isolated one (tests): do not consult the machine.
  if (process.platform === "darwin" && env === process.env) {
    const r = await run("/usr/libexec/java_home", ["-v", String(config.sdk.java.version)], {
      timeoutMs: 5000,
    }).catch(() => undefined);
    const home = r?.code === 0 ? r.stdout.trim() : "";
    if (home) {
      out.push({ bin: path.join(home, "bin", exe), source: "java_home" });
    }
  }
  return out;
}

/**
 * Picks a working JDK, preferring one whose major version equals sdk.java.version.
 * Every candidate is executed, so launcher stubs and broken installs are skipped.
 */
export async function findJava(
  config: Config,
  env: NodeJS.ProcessEnv = process.env,
): Promise<JavaInfo & { versionMatches: boolean }> {
  const candidates = await javaCandidates(config, env);
  // An explicitly configured executable is a promise: never silently use another JDK instead.
  if (config.sdk.java.bin) {
    const major = await javaMajorVersion(config.sdk.java.bin);
    if (major === undefined) {
      throw new AemError(
        "JAVA_NOT_FOUND",
        `sdk.java.bin (${config.sdk.java.bin}) is not a working java executable.`,
        { hint: "Fix the path, or clear sdk.java.bin to search automatically." },
      );
    }
    return {
      bin: config.sdk.java.bin,
      source: "sdk.java.bin",
      major,
      versionMatches: major === config.sdk.java.version,
    };
  }
  let firstWorking: JavaInfo | undefined;
  for (const c of candidates) {
    const major = await javaMajorVersion(c.bin);
    if (major === undefined) {
      continue;
    }
    if (major === config.sdk.java.version) {
      return { ...c, major, versionMatches: true };
    }
    firstWorking ??= { ...c, major };
  }
  if (firstWorking) {
    return { ...firstWorking, versionMatches: false };
  }
  throw new AemError(
    "JAVA_NOT_FOUND",
    `No working Java found (need JDK ${config.sdk.java.version}).`,
    {
      hint: "Install a JDK, or set sdk.java.bin, sdk.java.home or AEM_JAVA_HOME.",
      details: { tried: candidates.map((c) => `${c.source}: ${c.bin}`) },
    },
  );
}
