import type { Config } from "../config.js";
import { liveSdkNames } from "../instance.js";
import { AemError, toAemError } from "../errors.js";
import { jwtExpiry } from "./auth.js";
import { PackMgr } from "./packmgr.js";
import { CredentialStore, envVarName } from "./credentials.js";
import {
  connect,
  environmentNames,
  resolveEnvironment,
  type ConnectOptions,
} from "./environments.js";

export interface EnvironmentSummary {
  name: string;
  kind: "local" | "remote";
  url: string;
  access: "read" | "write";
  protected: boolean;
  /** Display folder from the config, if any. */
  group?: string;
  color?: string;
  auth: string;
  /** Where a credential was found; never the credential itself. */
  credential: "env" | "stored" | "missing" | "n/a";
  source: string;
  /** ISO time the access token stops working (token environments with a readable JWT). */
  expiresAt?: string;
  /** Present when the environment cannot be used yet. */
  problem?: { code: string; message: string; hint?: string };
}

/**
 * `local` first, then ungrouped environments, then each folder (folders in the order their first
 * environment appears). Within each the order is the config's own, so it can be arranged by hand
 * (`aem env move`, drag and drop in VS Code) or sorted with `aem env sort`.
 */
export function sortEnvironments<T extends { name: string; kind: string; group?: string }>(
  list: T[],
): T[] {
  const rank = (e: T) => (e.kind === "local" ? 0 : e.group ? 2 : 1);
  const folderOrder = new Map<string, number>();
  list.forEach((e, i) => e.group && !folderOrder.has(e.group) && folderOrder.set(e.group, i));
  return [...list].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (a.group ? folderOrder.get(a.group)! : 0) - (b.group ? folderOrder.get(b.group)! : 0),
  );
}

/** Lists the environments with their credential status. Offline. */
export function describeEnvironments(
  config: Config,
  opts: ConnectOptions = {},
): EnvironmentSummary[] {
  const env = opts.env ?? process.env;
  const store = opts.store ?? new CredentialStore(env);
  // With several SDKs and none running or chosen, plain `local` has no target: the per-SDK
  // `local@<name>` rows stand in for it instead of an error row.
  const names = environmentNames(config).filter(
    (n) => !(n === "local" && config.ambiguousSdks && !liveSdkNames(config).length),
  );
  return sortEnvironments(
    names.map((name) => {
      try {
        const e = resolveEnvironment(config, name, opts);
        let credential: EnvironmentSummary["credential"] = "n/a";
        let expiresAt: string | undefined;
        if (e.auth.type === "token" || e.auth.type === "basic" || e.auth.type === "oauth-s2s") {
          const kind =
            e.auth.type === "token"
              ? "TOKEN"
              : e.auth.type === "basic"
                ? "PASSWORD"
                : "CLIENT_SECRET";
          const field =
            e.auth.type === "token"
              ? "token"
              : e.auth.type === "basic"
                ? "password"
                : "clientSecret";
          let stored = false;
          try {
            stored = Boolean(store.get(name, e.origin)?.[field]);
          } catch {
            stored = false;
          }
          credential = env[envVarName(name, kind)] ? "env" : stored ? "stored" : "missing";
          if (e.auth.type === "token" && credential !== "missing") {
            try {
              const tok = env[envVarName(name, kind)] || store.get(name, e.origin)?.token;
              const exp = tok ? jwtExpiry(tok) : undefined;
              if (exp) {
                expiresAt = exp.toISOString();
              }
            } catch {
              /* an unreadable store is reported elsewhere */
            }
          }
        }
        return {
          name,
          kind: e.kind,
          url: e.origin,
          access: e.access,
          protected: e.protected,
          ...(e.group ? { group: e.group } : {}),
          ...(e.color ? { color: e.color } : {}),
          auth: e.auth.type,
          credential,
          source: e.source,
          ...(expiresAt ? { expiresAt } : {}),
        };
      } catch (err) {
        const ae = toAemError(err);
        const def = config.environments[name];
        return {
          name,
          kind: "remote" as const,
          url: def?.url ?? "",
          access: def?.access ?? "read",
          protected: def?.protected ?? false,
          ...(def?.group ? { group: def.group } : {}),
          ...(def?.color ? { color: def.color } : {}),
          auth: def?.auth.type ?? "",
          credential: "n/a" as const,
          source: "project",
          problem: { code: ae.code, message: ae.message, ...(ae.hint ? { hint: ae.hint } : {}) },
        };
      }
    }),
  );
}

export interface Capability {
  ok: boolean;
  error?: { code: string; message: string; hint?: string };
}

export interface EnvironmentTest {
  environment: string;
  url: string;
  user?: string;
  capabilities: { sling: Capability; querybuilder: Capability; packmgr: Capability };
  /** Advice that does not fail the test, for example a token that expires soon. */
  warnings: string[];
  /** ISO time the access token expires, when known. */
  tokenExpiresAt?: string;
}

/** "expires in 5h", "expires in 20m", "expired 2h ago". */
export function describeExpiry(expiresAt: string, now = Date.now()): string {
  const ms = Date.parse(expiresAt) - now;
  const span = (n: number) => {
    const m = Math.round(Math.abs(n) / 60_000);
    return m >= 2880 ? `${Math.round(m / 1440)}d` : m >= 120 ? `${Math.round(m / 60)}h` : `${m}m`;
  };
  return ms <= 0 ? `expired ${span(ms)} ago` : `expires in ${span(ms)}`;
}

export const TOKEN_WARN_MS = 60 * 60_000;

async function probe(fn: () => Promise<unknown>): Promise<Capability> {
  try {
    await fn();
    return { ok: true };
  } catch (e) {
    const err = toAemError(e);
    // LIMIT_EXCEEDED means the endpoint answered, with more data than we wanted.
    return err.code === "LIMIT_EXCEEDED"
      ? { ok: true }
      : {
          ok: false,
          error: { code: err.code, message: err.message, ...(err.hint ? { hint: err.hint } : {}) },
        };
  }
}

/** Authenticates and probes which endpoints this environment lets us use. */
export async function testEnvironment(
  config: Config,
  name: string | undefined,
  opts: ConnectOptions & { signal?: AbortSignal } = {},
): Promise<EnvironmentTest> {
  const { environment, http } = connect(config, name, opts);
  let user: string | undefined;
  try {
    const info = await http.json<{ userID?: string; userName?: string }>(
      "/libs/cq/security/userinfo.json",
      256 * 1024,
      { signal: opts.signal },
    );
    user = info.userID ?? info.userName;
  } catch (e) {
    const err = toAemError(e);
    if (
      err.code === "AUTH_FAILED" ||
      err.code === "AUTH_EXPIRED" ||
      err.code === "UNREACHABLE" ||
      err.code === "TIMEOUT"
    ) {
      throw err;
    }
    // userinfo itself may be blocked; the capability probes below tell the rest.
  }
  const [sling, querybuilder, packmgr] = await Promise.all([
    probe(() => http.json("/content.0.json", 1024 * 1024, { signal: opts.signal })),
    probe(() =>
      http.json("/bin/querybuilder.json?path=/content&p.limit=1", 1024 * 1024, {
        signal: opts.signal,
      }),
    ),
    probe(() => new PackMgr(http).list().then(() => undefined)),
  ]);
  if (!sling.ok && !querybuilder.ok && !packmgr.ok && user === undefined) {
    throw new AemError(
      "REMOTE_ERROR",
      `${environment.name} answered, but none of the repository, Query Builder or Package Manager endpoints are usable.`,
      {
        details: { capabilities: { sling, querybuilder, packmgr } },
      },
    );
  }
  const warnings: string[] = [];
  const summary = describeEnvironments(config, opts).find((s) => s.name === environment.name);
  if (summary?.expiresAt) {
    const left = Date.parse(summary.expiresAt) - Date.now();
    if (left < TOKEN_WARN_MS) {
      warnings.push(
        `The token for ${environment.name} ${describeExpiry(summary.expiresAt)}. Get a new one with \`aem env login ${environment.name}\`.`,
      );
    }
  }
  return {
    environment: environment.name,
    url: environment.origin,
    ...(user ? { user } : {}),
    capabilities: { sling, querybuilder, packmgr },
    warnings,
    ...(summary?.expiresAt ? { tokenExpiresAt: summary.expiresAt } : {}),
  };
}
