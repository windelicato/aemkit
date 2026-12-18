import { AemError } from "./errors.js";
import { run } from "./exec.js";

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AemError("CANCELLED", "Cancelled."));
      return;
    }
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new AemError("CANCELLED", "Cancelled."));
      },
      { once: true },
    );
  });

/** True if a process with this PID exists (EPERM counts: it exists but is not ours). */
export function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * True while any process in the group led by `pgid` is alive. AEM's quickstart launcher forks the
 * real JVM into the same group and may exit first, so liveness of the leader alone is not enough.
 * (Windows has no process groups here; `taskkill /T` handles the tree instead.)
 */
export function isGroupAlive(pgid: number): boolean {
  if (process.platform === "win32" || !Number.isInteger(pgid) || pgid <= 0) {
    return false;
  }
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The launched process or anything it spawned is still running. */
export const isTreeAlive = (pid: number): boolean => isAlive(pid) || isGroupAlive(pid);

/**
 * Best-effort guard against PID reuse: on POSIX, checks that the process command line
 * contains `needle`. Returns true when the OS gives no way to check (e.g. Windows) or the
 * check itself fails, so a flaky `ps` can never make us abandon a live instance.
 */
export async function commandLineContains(pid: number, needle: string): Promise<boolean> {
  if (process.platform === "win32") {
    return true;
  }
  try {
    const r = await run("ps", ["-p", String(pid), "-o", "args="], { timeoutMs: 3000 });
    if (r.code !== 0 || !r.stdout.trim()) {
      return true;
    }
    return r.stdout.includes(needle);
  } catch {
    return true;
  }
}

/** Resolves true once the process is gone, false if it outlives `timeoutMs`. */
export async function waitForExit(pid: number, timeoutMs: number, pollMs = 200): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isTreeAlive(pid)) {
    if (Date.now() >= deadline) {
      return false;
    }
    await sleep(pollMs);
  }
  return true;
}

/**
 * Terminates a process tree. POSIX: signals the process group (children are spawned detached,
 * so the pid is the group id). Windows: `taskkill /T /F` (there is no graceful signal).
 */
export async function killTree(pid: number, force: boolean): Promise<void> {
  if (process.platform === "win32") {
    await run("taskkill", ["/PID", String(pid), "/T", "/F"], { timeoutMs: 15_000 }).catch(
      () => undefined,
    );
    return;
  }
  const sig = force ? "SIGKILL" : "SIGTERM";
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {
      /* already gone */
    }
  }
}
