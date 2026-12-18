import * as fs from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { AemError } from "./errors.js";

const LOG_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.log$/;

/** Accepts only a bare `*.log` file name; rejects separators and traversal. */
export function assertLogName(name: string): string {
  if (!LOG_NAME.test(name) || name.includes("..")) {
    throw new AemError(
      "USAGE",
      `Invalid log file name "${name}" (use a bare name such as error.log).`,
    );
  }
  return name;
}

export function listLogFiles(logDir: string): string[] {
  try {
    return fs
      .readdirSync(logDir, { withFileTypes: true })
      .filter((e) => e.isFile() && LOG_NAME.test(e.name))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

export interface LogTail {
  lines: string[];
  /** True if older lines were dropped because of the line or byte cap. */
  truncated: boolean;
}

/** Reads the last `lines` lines (bounded by `maxBytes`). Never loads the whole file. */
export function readLogTail(file: string, lines: number, maxBytes = 1024 * 1024): LogTail {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      throw new AemError("NOT_FOUND", `Log file not found: ${file}`, {
        hint: "The instance may not have started yet.",
        details: { file },
      });
    }
    throw e;
  }
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const all = buf.toString("utf8").split(/\r?\n/);
    if (start > 0) {
      all.shift(); // first line may be cut in half
    }
    if (all.at(-1) === "") {
      all.pop();
    }
    const out = lines > 0 ? all.slice(-lines) : [];
    return { lines: out, truncated: start > 0 || out.length < all.length };
  } finally {
    fs.closeSync(fd);
  }
}

export interface Follower {
  stop(): void;
}

/**
 * Follows a file like `tail -F`, in pure Node: survives late creation, truncation and rotation.
 * Calls `onLine` for each complete line appended after the initial `initialLines`.
 */
export function followLog(
  file: string,
  onLine: (line: string) => void,
  opts: { initialLines?: number; pollMs?: number } = {},
): Follower {
  const { initialLines = 0, pollMs = 500 } = opts;
  let pos = -1;
  let ino: number | bigint | undefined;
  let pending = "";
  let stopped = false;
  let busy = false;
  const decoder = new StringDecoder("utf8");

  const feed = (text: string) => {
    pending += text;
    const parts = pending.split(/\r?\n/);
    pending = parts.pop() ?? "";
    parts.forEach(onLine);
  };

  const tick = async () => {
    if (stopped || busy) {
      return;
    }
    busy = true;
    try {
      const st = await fs.promises.stat(file).catch(() => undefined);
      if (!st) {
        pos = 0;
        ino = undefined;
        return;
      }
      if (pos === -1) {
        const tail = readLogTail(file, initialLines);
        tail.lines.forEach(onLine);
        pos = st.size;
        ino = st.ino;
        return;
      }
      if ((ino !== undefined && st.ino !== ino) || st.size < pos) {
        pos = 0; // rotated or truncated
        pending = "";
      }
      ino = st.ino;
      if (st.size === pos) {
        return;
      }
      const fh = await fs.promises.open(file, "r");
      try {
        const buf = Buffer.alloc(Math.min(st.size - pos, 1024 * 1024));
        const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
        pos += bytesRead;
        feed(decoder.write(buf.subarray(0, bytesRead)));
      } finally {
        await fh.close();
      }
    } catch {
      /* transient (locked/removed mid-read): retry next tick */
    } finally {
      busy = false;
    }
  };

  const timer = setInterval(() => void tick(), pollMs);
  void tick();
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
