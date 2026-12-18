import type { Config } from "../config.js";
import { AemError } from "../errors.js";
import { CredentialStore, envVarName } from "./credentials.js";
import { resolveEnvironment, type ConnectOptions } from "./environments.js";
import { testEnvironment, type EnvironmentTest } from "./probe.js";

export type SecretField = "token" | "password" | "clientSecret";

/** Which secret an environment's auth type stores, or undefined if none (local, command). */
export function secretFieldFor(type: string): SecretField | undefined {
  return (
    { token: "token", basic: "password", "oauth-s2s": "clientSecret" } as Record<
      string,
      SecretField
    >
  )[type];
}

export interface StoreSecretOptions extends ConnectOptions {
  /** Verify against the environment before storing (default true). */
  test?: boolean;
  /** Verify only. */
  noStore?: boolean;
  signal?: AbortSignal;
}

/**
 * Verifies a secret with the environment (in memory only) and then stores it in the user-level
 * credentials file, so a typo never replaces a working credential.
 */
export async function storeSecret(
  config: Config,
  name: string,
  secret: string,
  opts: StoreSecretOptions = {},
): Promise<{ stored: boolean; file: string; test?: EnvironmentTest }> {
  const e = resolveEnvironment(config, name, opts);
  const field = e.kind === "remote" ? secretFieldFor(e.auth.type) : undefined;
  if (!field) {
    throw new AemError("USAGE", `"${name}" does not use a stored secret.`);
  }
  if (!secret) {
    throw new AemError("USAGE", "No credential given.");
  }
  const env = opts.env ?? process.env;
  let test: EnvironmentTest | undefined;
  if (opts.test !== false) {
    const kind = field === "token" ? "TOKEN" : field === "password" ? "PASSWORD" : "CLIENT_SECRET";
    test = await testEnvironment(config, name, {
      ...opts,
      env: { ...env, [envVarName(name, kind)]: secret },
    });
  }
  const store = opts.store ?? new CredentialStore(env);
  if (!opts.noStore) {
    const prior = store.get(name, e.origin);
    store.set(name, { ...(prior ?? {}), origin: e.origin, [field]: secret, cached: undefined });
  }
  return { stored: !opts.noStore, file: store.file, ...(test ? { test } : {}) };
}
