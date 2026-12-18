import * as fs from "node:fs";
import * as path from "node:path";
import { AemError } from "./errors.js";
import { isAlive, sleep } from "./process.js";

export interface Lock {
  release(): void;
}

/**
 * Exclusive lock file. A lock whose holder has died is stolen. Used so two concurrent
 * `aem` invocations (or an agent and an IDE) cannot start/stop the same instance at once.
 */
export async function acquireLock(file: string, what: string, waitMs = 0): Promise<Lock> {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = fs.openSync(file, "wx");
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      let released = false;
      return {
        release() {
          if (!released) {
            released = true;
            fs.rmSync(file, { force: true });
          }
        },
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") {
        throw e;
      }
    }
    let holder = NaN;
    try {
      holder = Number(fs.readFileSync(file, "utf8"));
    } catch {
      /* released between our attempts: retry */
      continue;
    }
    if (!isAlive(holder)) {
      fs.rmSync(file, { force: true });
      continue;
    }
    if (Date.now() >= deadline) {
      throw new AemError(
        "LOCKED",
        `Another aem process (PID ${holder}) is already working on ${what}.`,
        {
          details: { pid: holder },
          hint: "Wait for it to finish, then retry.",
        },
      );
    }
    await sleep(100);
  }
}
