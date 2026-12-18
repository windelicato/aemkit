import { AemError } from "../errors.js";
import { run } from "../exec.js";
import type { AuthConfig } from "../config.js";
import type { CredentialStore } from "./credentials.js";
import { envVarName } from "./credentials.js";
import type { AuthProvider } from "./http.js";

export interface CredentialSources {
  env: NodeJS.ProcessEnv;
  store: CredentialStore;
  /** Extra secrets supplied by the caller (e.g. VS Code secret storage). Lowest precedence. */
  extra?: { token?: string; password?: string; clientSecret?: string };
  fetchImpl?: typeof fetch;
}

export interface ResolvedAuth {
  provider: AuthProvider;
  /** Secrets to redact from messages. */
  secrets: string[];
}

const SKEW_MS = 5 * 60_000;

/** Reads `exp` from a JWT without verifying it; undefined if it is not a JWT. */
export function jwtExpiry(token: string): Date | undefined {
  const parts = token.split(".");
  if (parts.length !== 3) {
    return undefined;
  }
  try {
    const claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as {
      exp?: unknown;
      created_at?: unknown;
      expires_in?: unknown;
    };
    if (typeof claims.exp === "number") {
      return new Date(claims.exp * 1000);
    }
    // Adobe IMS access tokens (including Local Development Access Tokens) carry no `exp`; they
    // state created_at and expires_in instead, both as numeric strings in milliseconds.
    const created = Number(claims.created_at);
    const lifetime = Number(claims.expires_in);
    if (Number.isFinite(created) && Number.isFinite(lifetime) && created > 0 && lifetime > 0) {
      return new Date(created + (lifetime > 100_000 ? lifetime : lifetime * 1000));
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function required(name: string, what: string, hint: string): never {
  throw new AemError("AUTH_REQUIRED", `No ${what} for environment "${name}".`, { hint });
}

class StaticBearer implements AuthProvider {
  readonly kind = "token";
  constructor(
    private readonly name: string,
    private readonly token: string,
  ) {}
  async header(): Promise<string> {
    const exp = jwtExpiry(this.token);
    if (exp && exp.getTime() < Date.now()) {
      throw new AemError(
        "AUTH_EXPIRED",
        `The token for "${this.name}" expired on ${exp.toISOString()}.`,
        {
          hint: `Local Development Access Tokens last at most 24 hours. Get a new one and run \`aem env login ${this.name}\`.`,
          details: { expiredAt: exp.toISOString() },
        },
      );
    }
    return `Bearer ${this.token}`;
  }
  invalidate(): void {}
}

class Basic implements AuthProvider {
  readonly kind = "basic";
  constructor(
    private readonly user: string,
    private readonly password: string,
  ) {}
  async header(): Promise<string> {
    return "Basic " + Buffer.from(`${this.user}:${this.password}`).toString("base64");
  }
  invalidate(): void {}
}

type Minted = { value: string; expiresAt?: number };

/** Mints and caches a token from a function; serialises concurrent refreshes. */
class Refreshing implements AuthProvider {
  private cached?: Minted;
  private inflight?: Promise<string>;
  constructor(
    readonly kind: string,
    private readonly mint: (signal?: AbortSignal) => Promise<Minted>,
    seed?: Minted,
    private readonly onMint?: (t: Minted) => void,
  ) {
    this.cached = seed;
  }
  async header(signal?: AbortSignal): Promise<string> {
    if (this.cached && (!this.cached.expiresAt || this.cached.expiresAt - SKEW_MS > Date.now())) {
      return `Bearer ${this.cached.value}`;
    }
    this.inflight ??= this.mint(signal)
      .then((t) => {
        this.cached = t;
        this.onMint?.(t);
        return t.value;
      })
      .finally(() => {
        this.inflight = undefined;
      });
    return `Bearer ${await this.inflight}`;
  }
  invalidate(): void {
    this.cached = undefined;
  }
}

export interface ClientCredentialsInput {
  imsUrl: string;
  clientId: string;
  clientSecret: string;
  scopes: string[];
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

/** OAuth 2.0 client-credentials grant against Adobe IMS. */
export async function requestClientCredentialsToken(
  i: ClientCredentialsInput,
): Promise<{ value: string; expiresAt: number }> {
  const url = new URL("/ims/token/v3", i.imsUrl);
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname)) {
    throw new AemError("CONFIG_INVALID", "imsUrl must be https.");
  }
  let res: Response;
  try {
    res = await (i.fetchImpl ?? fetch)(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "aemkit" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: i.clientId,
        client_secret: i.clientSecret,
        scope: i.scopes.join(","),
      }),
      signal: i.signal
        ? AbortSignal.any([i.signal, AbortSignal.timeout(30_000)])
        : AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw new AemError(
      "UNREACHABLE",
      `Cannot reach the Adobe IMS token endpoint: ${(e as Error).message}`,
      { cause: e },
    );
  }
  const text = await res.text();
  let body: {
    access_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  } = {};
  try {
    body = JSON.parse(text);
  } catch {
    /* handled below */
  }
  if (!res.ok || !body.access_token) {
    throw new AemError(
      "AUTH_FAILED",
      `IMS refused the client credentials (HTTP ${res.status}${body.error ? `, ${body.error}` : ""}).`,
      {
        hint: "Check client id, secret and scopes in the Developer Console credential.",
        details: {
          status: res.status,
          ...(body.error_description ? { reason: body.error_description } : {}),
        },
      },
    );
  }
  // IMS reports expires_in in seconds (older endpoints used milliseconds).
  const expiresIn = body.expires_in ?? 3600;
  const ms = expiresIn > 100_000 ? expiresIn : expiresIn * 1000;
  return { value: body.access_token, expiresAt: Date.now() + ms };
}

async function commandToken(
  name: string,
  argv: string[],
  signal?: AbortSignal,
): Promise<{ value: string; expiresAt?: number }> {
  const [cmd, ...args] = argv;
  const r = await run(cmd!, args, { timeoutMs: 60_000, signal, maxOutput: 64 * 1024 });
  if (r.code !== 0) {
    throw new AemError("AUTH_FAILED", `The token command for "${name}" failed (exit ${r.code}).`, {
      details: { stderr: r.stderr.trim().slice(0, 200) },
    });
  }
  const out = r.stdout.trim();
  if (out.startsWith("{")) {
    try {
      const j = JSON.parse(out) as { token?: string; accessToken?: string; expiresAt?: string };
      const token = j.token ?? j.accessToken;
      if (token) {
        return {
          value: token,
          expiresAt: j.expiresAt ? Date.parse(j.expiresAt) : jwtExpiry(token)?.getTime(),
        };
      }
    } catch {
      /* fall through */
    }
  }
  if (!out || /\s/.test(out)) {
    throw new AemError("AUTH_FAILED", `The token command for "${name}" did not print a token.`);
  }
  return { value: out, expiresAt: jwtExpiry(out)?.getTime() };
}

/** Builds the auth provider for a remote environment from its config and the credential sources. */
export function buildAuth(
  name: string,
  origin: string,
  auth: AuthConfig,
  src: CredentialSources,
): ResolvedAuth {
  const entry = () => src.store.get(name, origin);
  switch (auth.type) {
    case "token": {
      const token = src.env[envVarName(name, "TOKEN")] || entry()?.token || src.extra?.token;
      if (!token) {
        required(
          name,
          "access token",
          `Set ${envVarName(name, "TOKEN")} or run \`aem env login ${name}\`.`,
        );
      }
      return { provider: new StaticBearer(name, token), secrets: [token] };
    }
    case "basic": {
      const password =
        src.env[envVarName(name, "PASSWORD")] || entry()?.password || src.extra?.password;
      if (!password) {
        required(
          name,
          `password for ${auth.user}`,
          `Set ${envVarName(name, "PASSWORD")} or run \`aem env login ${name}\`.`,
        );
      }
      return { provider: new Basic(auth.user, password), secrets: [password] };
    }
    case "oauth-s2s": {
      const secret =
        src.env[envVarName(name, "CLIENT_SECRET")] ||
        entry()?.clientSecret ||
        src.extra?.clientSecret;
      if (!secret) {
        required(
          name,
          "client secret",
          `Set ${envVarName(name, "CLIENT_SECRET")} or run \`aem env login ${name}\`.`,
        );
      }
      const cached = entry()?.cached;
      const seed = cached
        ? { value: cached.accessToken, expiresAt: Date.parse(cached.expiresAt) }
        : undefined;
      const provider = new Refreshing(
        "oauth-s2s",
        (signal) =>
          requestClientCredentialsToken({
            imsUrl: auth.imsUrl,
            clientId: auth.clientId,
            clientSecret: secret,
            scopes: auth.scopes,
            fetchImpl: src.fetchImpl,
            signal,
          }),
        seed,
        (t) => {
          try {
            src.store.update(name, origin, {
              cached: {
                accessToken: t.value,
                expiresAt: new Date(t.expiresAt ?? Date.now()).toISOString(),
              },
            });
          } catch {
            /* cache is best effort */
          }
        },
      );
      return { provider, secrets: [secret, ...(cached ? [cached.accessToken] : [])] };
    }
    case "command": {
      const provider = new Refreshing("command", (signal) =>
        commandToken(name, auth.command, signal),
      );
      return { provider, secrets: [] };
    }
  }
}

export function localAuth(env: NodeJS.ProcessEnv): ResolvedAuth {
  const password = env.AEM_LOCAL_PASSWORD || "admin";
  return {
    provider: new Basic("admin", password),
    secrets: password === "admin" ? [] : [password],
  };
}
