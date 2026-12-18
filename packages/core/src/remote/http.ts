import * as fs from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { AemError } from "../errors.js";

/** Supplies the Authorization header value; may refresh. */
export interface AuthProvider {
  readonly kind: string;
  header(signal?: AbortSignal): Promise<string>;
  /** Called after a 401 so a cached token is dropped. */
  invalidate(): void;
}

export interface HttpOptions {
  /** `https://host[:port]` — the only origin this client talks to. */
  origin: string;
  /** Human name for messages, e.g. `stage`. */
  label: string;
  auth: AuthProvider;
  userAgent?: string;
  /** Strings that must never appear in errors (secrets). */
  secrets?: readonly string[];
  fetchImpl?: typeof fetch;
}

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: RequestInit["body"];
  timeoutMs?: number;
  /** Extra attempts for transient failures. Only honoured for GET/HEAD. */
  retries?: number;
  signal?: AbortSignal;
}

export const DEFAULT_TIMEOUT = 30_000;
export const LONG_TIMEOUT = 15 * 60_000;
const MAX_REDIRECTS = 5;

export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) {
    if (s.length >= 4) {
      out = out.split(s).join("***");
    }
  }
  return out.replace(/(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 ***");
}

/**
 * HTTP client pinned to one origin: timeouts on every call, bounded retries for idempotent
 * requests, auth refresh on 401, redirects only within the origin, typed errors, no secrets in messages.
 */
export class AemHttp {
  readonly origin: string;
  readonly label: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: HttpOptions) {
    this.origin = new URL(opts.origin).origin;
    this.label = opts.label;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  url(pathAndQuery: string): string {
    if (!pathAndQuery.startsWith("/")) {
      throw new AemError("INTERNAL", `Request path must start with /: ${pathAndQuery}`);
    }
    return this.origin + pathAndQuery;
  }

  private fail(e: unknown, timeoutMs: number): AemError {
    if (e instanceof AemError) {
      return e;
    }
    const err = e as Error;
    if (
      err.name === "AbortError" &&
      !(err.cause instanceof Error && err.cause.name === "TimeoutError")
    ) {
      return new AemError("CANCELLED", "Cancelled.", { cause: e });
    }
    if (
      err.name === "TimeoutError" ||
      (err.cause instanceof Error && err.cause.name === "TimeoutError")
    ) {
      return new AemError(
        "TIMEOUT",
        `${this.label} did not answer within ${Math.round(timeoutMs / 1000)}s.`,
        {
          cause: e,
          details: { target: this.label },
        },
      );
    }
    const code = (err.cause as NodeJS.ErrnoException | undefined)?.code ?? "";
    return new AemError(
      "UNREACHABLE",
      redact(
        `Cannot reach ${this.label}: ${err.message}${code ? ` (${code})` : ""}`,
        this.opts.secrets ?? [],
      ),
      { cause: e, details: { target: this.label } },
    );
  }

  /** Performs a request and returns the (ok) Response. Caller must consume or cancel the body. */
  async request(pathAndQuery: string, init: RequestOptions = {}): Promise<Response> {
    const method = init.method ?? "GET";
    const timeoutMs = init.timeoutMs ?? DEFAULT_TIMEOUT;
    const idempotent = method === "GET" || method === "HEAD";
    const retries = idempotent ? (init.retries ?? 1) : 0;
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      try {
        let url = this.url(pathAndQuery);
        for (let hop = 0; ; hop++) {
          const res = await this.fetchImpl(url, {
            method,
            body: init.body,
            redirect: "manual",
            headers: {
              "User-Agent": this.opts.userAgent ?? "aemkit",
              Authorization: await this.opts.auth.header(init.signal),
              ...init.headers,
            },
            signal: init.signal
              ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)])
              : AbortSignal.timeout(timeoutMs),
          } as RequestInit);
          if (res.status >= 300 && res.status < 400 && res.headers.has("location")) {
            await res.body?.cancel();
            const next = new URL(res.headers.get("location")!, url);
            if (next.origin !== this.origin) {
              throw new AemError(
                "AUTH_FAILED",
                `${this.label} redirected to another origin (${next.origin}); credentials were not sent there. This usually means a login page: the credential is missing, expired or not accepted.`,
                { details: { target: this.label, status: res.status } },
              );
            }
            if (hop >= MAX_REDIRECTS) {
              throw new AemError("REMOTE_ERROR", `${this.label}: too many redirects.`);
            }
            if (/\/(login|libs\/granite\/core\/content\/login)/.test(next.pathname)) {
              throw new AemError(
                "AUTH_FAILED",
                `${this.label} redirected to its login page (HTTP ${res.status}).`,
                {
                  hint: "The credential is missing, expired or not accepted. Run `aem env test`.",
                  details: { target: this.label, status: res.status },
                },
              );
            }
            url = next.toString();
            continue;
          }
          if (res.status === 401) {
            await res.body?.cancel();
            if (!refreshed && this.opts.auth.kind !== "basic") {
              refreshed = true;
              this.opts.auth.invalidate();
              attempt--;
              break;
            }
            throw new AemError(
              "AUTH_FAILED",
              `${this.label} rejected the credentials (HTTP 401).`,
              {
                hint: `Check the credential with \`aem env test\`; tokens expire (Local Development Access Tokens after 24 h).`,
                details: { target: this.label, status: 401 },
              },
            );
          }
          if (res.status === 403) {
            await res.body?.cancel();
            throw new AemError(
              "AUTH_FAILED",
              `${this.label} denied access (HTTP 403): the user lacks permission, or this endpoint is blocked on this environment.`,
              { details: { target: this.label, status: 403 } },
            );
          }
          if ((res.status === 429 || res.status >= 500) && attempt < retries) {
            const wait = Math.min(
              Number(res.headers.get("retry-after")) * 1000 || 500 * 2 ** attempt,
              10_000,
            );
            await res.body?.cancel();
            await new Promise((r) => setTimeout(r, wait));
            break;
          }
          if (!res.ok) {
            const snippet = redact(
              (await res.text().catch(() => "")).slice(0, 200),
              this.opts.secrets ?? [],
            );
            throw new AemError(
              res.status === 404 ? "NOT_FOUND" : "REMOTE_ERROR",
              `${this.label} returned HTTP ${res.status} for ${pathAndQuery.split("?")[0]}.`,
              {
                details: {
                  target: this.label,
                  status: res.status,
                  ...(snippet ? { body: snippet } : {}),
                },
              },
            );
          }
          return res;
        }
      } catch (e) {
        const err = this.fail(e, timeoutMs);
        if (err.code === "UNREACHABLE" && attempt < retries) {
          continue;
        }
        throw err;
      }
    }
  }

  /** GET and read at most `maxBytes`; fails with LIMIT_EXCEEDED beyond that. */
  async buffer(pathAndQuery: string, maxBytes: number, init: RequestOptions = {}): Promise<Buffer> {
    const res = await this.request(pathAndQuery, init);
    const declared = Number(res.headers.get("content-length"));
    if (declared > maxBytes) {
      await res.body?.cancel();
      throw tooBig(this.label, pathAndQuery, maxBytes);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of Readable.fromWeb(res.body as never) as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > maxBytes) {
          throw tooBig(this.label, pathAndQuery, maxBytes);
        }
        chunks.push(chunk);
      }
    } catch (e) {
      throw this.fail(e, init.timeoutMs ?? DEFAULT_TIMEOUT);
    }
    return Buffer.concat(chunks);
  }

  async json<T>(
    pathAndQuery: string,
    maxBytes = 5 * 1024 * 1024,
    init: RequestOptions = {},
  ): Promise<T> {
    const buf = await this.buffer(pathAndQuery, maxBytes, init);
    try {
      return JSON.parse(buf.toString("utf8")) as T;
    } catch {
      throw new AemError(
        "REMOTE_ERROR",
        `${this.label} sent a non-JSON reply for ${pathAndQuery.split("?")[0]} (wrong URL, a login page, or the endpoint is blocked).`,
        { details: { target: this.label } },
      );
    }
  }

  /** Streams the response to a file (mode 0600) with a size cap; removes the file on failure. */
  async download(
    pathAndQuery: string,
    file: string,
    maxBytes: number,
    init: RequestOptions = {},
  ): Promise<number> {
    const res = await this.request(pathAndQuery, { retries: 2, timeoutMs: LONG_TIMEOUT, ...init });
    const declared = Number(res.headers.get("content-length"));
    if (declared > maxBytes) {
      await res.body?.cancel();
      throw tooBig(this.label, pathAndQuery, maxBytes);
    }
    let size = 0;
    const out = fs.createWriteStream(file, { mode: 0o600 });
    try {
      const source = Readable.fromWeb(res.body as never);
      source.on("data", (c: Buffer) => {
        size += c.length;
        if (size > maxBytes) {
          source.destroy(tooBig(this.label, pathAndQuery, maxBytes));
        }
      });
      await pipeline(source, out);
    } catch (e) {
      fs.rmSync(file, { force: true });
      throw this.fail(e, LONG_TIMEOUT);
    }
    return size;
  }
}

function tooBig(label: string, p: string, max: number): AemError {
  return new AemError(
    "LIMIT_EXCEEDED",
    `${label}: response for ${p.split("?")[0]} is larger than ${max >= 1048576 ? `${(max / 1048576).toFixed(0)} MiB` : max >= 1024 ? `${(max / 1024).toFixed(0)} KiB` : `${max} bytes`}.`,
    { hint: "Narrow the request (smaller path, `aem query`, or a limit)." },
  );
}
