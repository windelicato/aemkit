import type { SerializedError } from "@aemkit/core";

export interface OutputOptions {
  json: boolean;
  quiet: boolean;
  verbose: boolean;
  color: boolean;
}

const wrap = (open: number, close: number, on: boolean) => (s: string) =>
  on ? `\u001b[${open}m${s}\u001b[${close}m` : s;

export function makeStyle(on: boolean) {
  return {
    bold: wrap(1, 22, on),
    dim: wrap(2, 22, on),
    red: wrap(31, 39, on),
    green: wrap(32, 39, on),
    yellow: wrap(33, 39, on),
    cyan: wrap(36, 39, on),
  };
}
export type Style = ReturnType<typeof makeStyle>;

export function detectColor(env: NodeJS.ProcessEnv, noColorFlag: boolean, isTTY: boolean): boolean {
  if (noColorFlag || env.NO_COLOR) {
    return false;
  }
  if (env.FORCE_COLOR && env.FORCE_COLOR !== "0") {
    return true;
  }
  return isTTY && env.TERM !== "dumb";
}

/** stdout carries results only; everything else (progress, warnings, logs) goes to stderr. */
export class Output {
  readonly style: Style;
  constructor(
    readonly opts: OutputOptions,
    private readonly stdout: NodeJS.WritableStream = process.stdout,
    private readonly stderr: NodeJS.WritableStream = process.stderr,
  ) {
    this.style = makeStyle(opts.color);
  }

  get json(): boolean {
    return this.opts.json;
  }

  /** Progress and status chatter. Suppressed by --quiet. */
  progress = (msg: string): void => {
    if (!this.opts.quiet) {
      this.stderr.write(`${msg}\n`);
    }
  };

  debug(msg: string): void {
    if (this.opts.verbose) {
      this.stderr.write(`${this.style.dim(msg)}\n`);
    }
  }

  /** Raw text to stderr (e.g. Maven output while in --json mode). */
  raw = (text: string): void => {
    this.stderr.write(text);
  };

  /** Writes the final result: one JSON document, or the human rendering. */
  result(
    envelope: { ok: boolean; data?: unknown; error?: SerializedError },
    human?: string,
  ): Promise<void> {
    const text = this.opts.json ? JSON.stringify(envelope, null, 2) : (human ?? "");
    return new Promise((resolve) => {
      if (!text) {
        resolve();
        return;
      }
      this.stdout.write(text.endsWith("\n") ? text : `${text}\n`, () => resolve());
    });
  }

  /** One NDJSON event (streaming commands in --json mode) or one human line. */
  event(obj: Record<string, unknown>, human: string): void {
    this.stdout.write(this.opts.json ? `${JSON.stringify(obj)}\n` : `${human}\n`);
  }

  failure(error: SerializedError): Promise<void> {
    if (this.opts.json) {
      return this.result({ ok: false, error });
    }
    const s = this.style;
    let text = `${s.red(s.bold("error"))} ${error.message}`;
    if (error.hint) {
      text += `\n${s.dim("hint:")} ${error.hint}`;
    }
    text += `\n${s.dim(`(${error.code})`)}`;
    return new Promise((r) => this.stderr.write(`${text}\n`, () => r()));
  }
}

export function table(rows: string[][], header: string[], style: Style): string {
  const all = [header, ...rows];
  const widths = header.map((_, i) => Math.max(...all.map((r) => stripAnsi(r[i] ?? "").length)));
  const line = (r: string[], head = false) =>
    r
      .map((c, i) => {
        const pad = widths[i]! - stripAnsi(c).length;
        return (head ? style.bold(c) : c) + (i === r.length - 1 ? "" : " ".repeat(pad + 2));
      })
      .join("");
  return [line(header, true), ...rows.map((r) => line(r))].join("\n");
}

// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, "");
