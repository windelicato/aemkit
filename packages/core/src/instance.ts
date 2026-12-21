import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { requireSdkHome, withSdk, type Config, type InstanceConfig } from "./config.js";
import { AemError } from "./errors.js";
import { readJsonIfExists, writeFileAtomic } from "./fsx.js";
import { findJava } from "./java.js";
import { acquireLock } from "./lock.js";
import { listLogFiles, assertLogName, readLogTail, type LogTail } from "./logs.js";
import { instanceEnv } from "./sdk-env.js";
import { isPortFree } from "./ports.js";
import { commandLineContains, isTreeAlive, killTree, sleep, waitForExit } from "./process.js";

export type InstanceState = "stopped" | "starting" | "running" | "stopping" | "crashed";

export interface InstanceLayout {
  name: string;
  dir: string;
  jarName: string;
  jar: string;
  quickstart: string;
  installDir: string;
  logDir: string;
  stdoutLog: string;
  stateDir: string;
  stateFile: string;
  lockFile: string;
}

export function layout(config: Config, inst: InstanceConfig): InstanceLayout {
  const dir = path.join(requireSdkHome(config), inst.name);
  const jarName = `aem-${inst.name}-p${inst.port}.jar`;
  const quickstart = path.join(dir, "crx-quickstart");
  const stateDir = path.join(dir, ".aemkit");
  return {
    name: inst.name,
    dir,
    jarName,
    jar: path.join(dir, jarName),
    quickstart,
    installDir: path.join(quickstart, "install"),
    logDir: path.join(quickstart, "logs"),
    stdoutLog: path.join(quickstart, "logs", "stdout.log"),
    stateDir,
    stateFile: path.join(stateDir, "state.json"),
    lockFile: path.join(stateDir, "lock"),
  };
}

interface StateFile {
  pid: number;
  startedAt: string;
  jar: string;
  java: string;
  /** Set when a stop has begun, so status can report "stopping" while the JVM winds down. */
  stopping?: boolean;
}

export interface InstanceStatus {
  name: string;
  state: InstanceState;
  installed: boolean;
  port: number;
  debugPort?: number;
  url: string;
  /** PID of the process we started. Absent if stopped, or if something else owns the port. */
  pid?: number;
  startedAt?: string;
  /** False when the instance answers but was not started by aem (we will not stop it). */
  managed: boolean;
  /** Colour tag from the config. */
  color?: string;
  /** The port answers, but not because of this instance (another program or SDK uses it). */
  portBusy?: boolean;
}

export const instanceUrl = (inst: Pick<InstanceConfig, "port">) => `http://localhost:${inst.port}`;

/** True once the instance serves its login page. */
export async function isReady(
  inst: Pick<InstanceConfig, "port">,
  timeoutMs = 2000,
): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${inst.port}/libs/granite/core/content/login.html`, {
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    await res.body?.cancel();
    return res.status === 200;
  } catch {
    return false;
  }
}

async function ownedPid(l: InstanceLayout): Promise<{ state?: StateFile; pid?: number }> {
  let state: StateFile | undefined;
  try {
    state = readJsonIfExists<StateFile>(l.stateFile);
  } catch {
    state = undefined; // corrupt state is treated as absent
  }
  if (!state || !isTreeAlive(state.pid) || !(await commandLineContains(state.pid, l.jarName))) {
    return { state };
  }
  return { state, pid: state.pid };
}

/**
 * A quickstart writes its own PID to crx-quickstart/conf/cq.pid however it was started. This
 * tells whether a live process belongs to this very directory (so a same-port instance in
 * another SDK is not mistaken for it).
 */
async function quickstartPid(l: InstanceLayout): Promise<number | undefined> {
  try {
    const pid = Number.parseInt(
      fs.readFileSync(path.join(l.quickstart, "conf", "cq.pid"), "utf8"),
      10,
    );
    if (
      Number.isInteger(pid) &&
      pid > 0 &&
      isTreeAlive(pid) &&
      ((await commandLineContains(pid, l.jarName)) ||
        (await commandLineContains(pid, "cq-quickstart")))
    ) {
      return pid;
    }
  } catch {
    // no pid file
  }
  return undefined;
}

export async function getStatus(config: Config, inst: InstanceConfig): Promise<InstanceStatus> {
  const l = layout(config, inst);
  const { state, pid } = await ownedPid(l);
  const answering = await isReady(inst);
  const installed = fs.existsSync(l.jar);
  // Something answers on the port, but neither aem nor this directory's own cq.pid vouches for
  // it: it belongs to someone else (often another SDK using the same port).
  const ready = answering && (pid !== undefined || (await quickstartPid(l)) !== undefined);
  const instState: InstanceState =
    state?.stopping && pid
      ? "stopping"
      : ready
        ? "running"
        : pid
          ? "starting"
          : state
            ? "crashed"
            : "stopped";
  return {
    name: inst.name,
    state: instState,
    installed,
    port: inst.port,
    ...(inst.debugPort ? { debugPort: inst.debugPort } : {}),
    url: instanceUrl(inst),
    ...(pid ? { pid, startedAt: state?.startedAt } : {}),
    managed: pid !== undefined || !ready,
    ...(answering && !ready ? { portBusy: true } : {}),
    ...(inst.color ? { color: inst.color } : {}),
  };
}

export function readInstanceLogTail(
  config: Config,
  inst: InstanceConfig,
  file: string,
  lines: number,
): LogTail & { file: string } {
  const l = layout(config, inst);
  const name = assertLogName(file);
  return { file: name, ...readLogTail(path.join(l.logDir, name), lines) };
}

export function instanceLogFiles(config: Config, inst: InstanceConfig): string[] {
  return listLogFiles(layout(config, inst).logDir);
}

export interface Progress {
  (message: string): void;
}

export interface StartOptions {
  debug?: boolean;
  onProgress?: Progress;
  env?: NodeJS.ProcessEnv;
}

export interface StartResult {
  name: string;
  pid: number;
  debug: boolean;
  java: { bin: string; major: number; source: string };
  warnings: string[];
}

/** Launches the quickstart jar directly with java (no start script) and records its PID. */
export async function startInstance(
  config: Config,
  inst: InstanceConfig,
  opts: StartOptions = {},
): Promise<StartResult> {
  const l = layout(config, inst);
  const say = opts.onProgress ?? (() => undefined);
  if (!fs.existsSync(l.jar)) {
    throw new AemError(
      "NOT_INSTALLED",
      `Instance "${inst.name}" is not installed (${l.jarName} missing).`,
      {
        hint: "Run `aem sdk install --quickstart <zip>` first.",
        details: { instance: inst.name, expected: l.jar },
      },
    );
  }
  const lock = await acquireLock(l.lockFile, `instance "${inst.name}"`);
  try {
    const status = await getStatus(config, inst);
    if (status.state === "starting" || status.state === "running") {
      throw new AemError("ALREADY_RUNNING", `Instance "${inst.name}" is already ${status.state}.`, {
        details: { instance: inst.name, state: status.state, pid: status.pid },
      });
    }
    const debug = opts.debug === true || inst.debug;
    if (debug && !inst.debugPort) {
      throw new AemError("CONFIG_INVALID", `Instance "${inst.name}" has no debugPort configured.`);
    }
    for (const [label, port] of [
      ["http", inst.port],
      ...(debug ? ([["debug", inst.debugPort as number]] as const) : []),
    ] as const) {
      if (!(await isPortFree(port))) {
        throw new AemError("PORT_IN_USE", `Port ${port} (${label}) is already in use.`, {
          hint: `Stop whatever is using it, or change sdk.instances.${inst.name}.${label === "http" ? "port" : "debugPort"}.`,
          details: { instance: inst.name, port, kind: label },
        });
      }
    }
    const configured = instanceEnv(config, inst).env;
    const java = await findJava(config, opts.env);
    const warnings: string[] = [];
    if (!java.versionMatches) {
      warnings.push(
        `Using Java ${java.major}, but sdk.java.version is ${config.sdk.java.version}.`,
      );
    }
    const jvm = [...config.sdk.java.opts, ...inst.jvmOpts];
    if (debug) {
      jvm.push(`-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=*:${inst.debugPort}`);
    }
    fs.mkdirSync(l.logDir, { recursive: true });
    const out = fs.openSync(l.stdoutLog, "a");
    try {
      const child = spawn(java.bin, [...jvm, "-jar", l.jarName], {
        cwd: l.dir,
        detached: true,
        stdio: ["ignore", out, out],
        windowsHide: true,
        env: { ...process.env, ...configured, ...opts.env },
      });
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
      child.unref();
      const pid = child.pid as number;
      writeFileAtomic(
        l.stateFile,
        JSON.stringify({
          pid,
          startedAt: new Date().toISOString(),
          jar: l.jarName,
          java: java.bin,
        } satisfies StateFile),
      );
      say(`Started ${inst.name} (PID ${pid}, Java ${java.major} from ${java.source})`);
      return {
        name: inst.name,
        pid,
        debug,
        java: { bin: java.bin, major: java.major, source: java.source },
        warnings,
      };
    } finally {
      fs.closeSync(out);
    }
  } finally {
    lock.release();
  }
}

export interface WaitOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: Progress;
}

/** Waits until the instance serves HTTP. Fails fast, with the log tail, if the process dies. */
export async function waitUntilReady(
  config: Config,
  inst: InstanceConfig,
  opts: WaitOptions = {},
): Promise<{ elapsedMs: number }> {
  const { timeoutMs = 15 * 60_000 } = opts;
  const l = layout(config, inst);
  const t0 = Date.now();
  let lastNote = 0;
  for (;;) {
    if (await isReady(inst)) {
      return { elapsedMs: Date.now() - t0 };
    }
    const { state, pid } = await ownedPid(l);
    if (state?.stopping && pid) {
      throw new AemError("STARTUP_FAILED", `Instance "${inst.name}" is shutting down.`, {
        details: { instance: inst.name, pid },
      });
    }
    if (!pid) {
      let tail: string[] = [];
      try {
        tail = readLogTail(l.stdoutLog, 25).lines;
      } catch {
        /* no log */
      }
      throw new AemError(
        "STARTUP_FAILED",
        state
          ? `Instance "${inst.name}" exited during startup.`
          : `Instance "${inst.name}" is not running.`,
        {
          hint: `Inspect ${l.stdoutLog}`,
          details: { instance: inst.name, logTail: tail },
        },
      );
    }
    if (Date.now() - t0 > timeoutMs) {
      throw new AemError(
        "TIMEOUT",
        `Instance "${inst.name}" was not ready after ${Math.round(timeoutMs / 1000)}s.`,
        {
          hint: "It may still be starting; run `aem instance wait` again or check the logs.",
          details: { instance: inst.name, pid },
        },
      );
    }
    if (Date.now() - lastNote > 15_000) {
      lastNote = Date.now();
      opts.onProgress?.(
        `${inst.name}: still starting (${Math.round((Date.now() - t0) / 1000)}s)...`,
      );
    }
    await sleep(2000, opts.signal);
  }
}

export interface StopOptions {
  timeoutMs?: number;
  onProgress?: Progress;
  env?: NodeJS.ProcessEnv;
}

export interface StopResult {
  name: string;
  /** False if there was nothing to stop. */
  wasRunning: boolean;
  forced: boolean;
}

async function requestOsgiStop(inst: InstanceConfig, env: NodeJS.ProcessEnv): Promise<void> {
  const password = env.AEM_LOCAL_PASSWORD || "admin";
  await fetch(`http://127.0.0.1:${inst.port}/system/console/vmstat`, {
    method: "POST",
    headers: {
      Authorization: "Basic " + Buffer.from(`admin:${password}`).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "shutdown_type=Stop",
    signal: AbortSignal.timeout(5000),
  }).catch(() => undefined);
}

/** SIGTERM (JVM shutdown hooks), then SIGKILL after the timeout. Only ever stops a process aem started. */
export async function stopInstance(
  config: Config,
  inst: InstanceConfig,
  opts: StopOptions = {},
): Promise<StopResult> {
  const l = layout(config, inst);
  const say = opts.onProgress ?? (() => undefined);
  const timeout = opts.timeoutMs ?? 90_000;
  const lock = await acquireLock(l.lockFile, `instance "${inst.name}"`);
  try {
    const { state, pid } = await ownedPid(l);
    if (!pid) {
      if (await isReady(inst)) {
        throw new AemError(
          "NOT_MANAGED",
          `Instance "${inst.name}" is answering on port ${inst.port} but was not started by aem.`,
          {
            hint: "Stop it with the tool that started it.",
            details: { instance: inst.name, port: inst.port },
          },
        );
      }
      if (state) {
        fs.rmSync(l.stateFile, { force: true }); // clear stale state after a crash
      }
      return { name: inst.name, wasRunning: false, forced: false };
    }
    if (state) {
      writeFileAtomic(
        l.stateFile,
        JSON.stringify({ ...state, stopping: true } satisfies StateFile),
      );
    }
    if (process.platform === "win32") {
      say(`Asking ${inst.name} to shut down...`);
      await requestOsgiStop(inst, opts.env ?? process.env);
      if (await waitForExit(pid, Math.min(timeout, 30_000))) {
        fs.rmSync(l.stateFile, { force: true });
        return { name: inst.name, wasRunning: true, forced: false };
      }
    }
    say(`Stopping ${inst.name} (PID ${pid})...`);
    await killTree(pid, false);
    let forced = false;
    if (!(await waitForExit(pid, timeout))) {
      say(`${inst.name} did not exit in ${Math.round(timeout / 1000)}s, forcing...`);
      forced = true;
      await killTree(pid, true);
      if (!(await waitForExit(pid, 15_000))) {
        throw new AemError("TIMEOUT", `Could not stop instance "${inst.name}" (PID ${pid}).`, {
          details: { instance: inst.name, pid },
        });
      }
    }
    fs.rmSync(l.stateFile, { force: true });
    return { name: inst.name, wasRunning: true, forced };
  } finally {
    lock.release();
  }
}

/**
 * The named SDKs that have an instance process of ours alive right now (read from the state
 * files, no network). Used to let plain `local` follow whichever SDK is running.
 */
export function liveSdkNames(config: Config): string[] {
  const live: string[] = [];
  for (const name of Object.keys(config.sdk.installs)) {
    const c = withSdk(config, name);
    if (!c.sdk.home) {
      continue;
    }
    const running = Object.entries(c.sdk.instances).some(([n, i]) => {
      try {
        const state = readJsonIfExists<StateFile>(layout(c, { name: n, ...i }).stateFile);
        return Boolean(state && isTreeAlive(state.pid));
      } catch {
        return false;
      }
    });
    if (running) {
      live.push(name);
    }
  }
  return live;
}
