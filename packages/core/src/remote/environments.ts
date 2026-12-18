import * as path from "node:path";
import { listInstances, userConfigDir, withSdk, type AuthConfig, type Config } from "../config.js";
import { AemError } from "../errors.js";
import { readJsonIfExists, writeFileAtomic } from "../fsx.js";
import { instanceUrl, liveSdkNames } from "../instance.js";
import { buildAuth, localAuth, type CredentialSources } from "./auth.js";
import { CredentialStore } from "./credentials.js";
import { AemHttp } from "./http.js";

export interface Environment {
  /** `local`, `local:publish`, `local@my-sdk`, `local@my-sdk:publish`, or a configured name. */
  name: string;
  kind: "local" | "remote";
  origin: string;
  auth: AuthConfig | { type: "local" };
  access: "read" | "write";
  protected: boolean;
  /** Org slug for the AEM Developer Console link, if configured. */
  consoleOrg?: string;
  /** Display folder, if configured. */
  group?: string;
  color?: string;
  /** Where the definition came from. */
  source: "sdk" | "user" | "project";
  /** Local SDK instance name, for kind "local". */
  instance?: string;
  /** The named SDK a local environment points at. */
  sdk?: string;
}

export interface ResolveContext {
  /** From LoadedConfig.projectEnvironments. */
  projectEnvironments?: readonly string[];
  env?: NodeJS.ProcessEnv;
}

interface TrustFile {
  version: 1;
  trusted: Record<string, string>;
}

const trustFile = (env: NodeJS.ProcessEnv) => path.join(userConfigDir(env), "trust.json");

export function isTrusted(
  name: string,
  origin: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return readJsonIfExists<TrustFile>(trustFile(env))?.trusted?.[name] === origin;
}

export function trustEnvironment(
  name: string,
  origin: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const f = trustFile(env);
  const cur = readJsonIfExists<TrustFile>(f) ?? { version: 1, trusted: {} };
  cur.trusted[name] = origin;
  writeFileAtomic(f, JSON.stringify(cur, null, 2) + "\n", 0o600);
}

/** Keeps an approval when an environment is renamed. */
export function renameTrust(from: string, to: string, env: NodeJS.ProcessEnv = process.env): void {
  const f = trustFile(env);
  const cur = readJsonIfExists<TrustFile>(f);
  const origin = cur?.trusted?.[from];
  if (!cur || origin === undefined) {
    return;
  }
  cur.trusted[to] = origin;
  delete cur.trusted[from];
  writeFileAtomic(f, JSON.stringify(cur, null, 2) + "\n", 0o600);
}

export function validateRemoteUrl(name: string, url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new AemError("CONFIG_INVALID", `environments.${name}.url is not a valid URL: ${url}`);
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) {
    throw new AemError(
      "CONFIG_INVALID",
      `environments.${name}.url must be https:// (credentials are never sent in clear text to a remote host).`,
    );
  }
  if (u.username || u.password) {
    throw new AemError("CONFIG_INVALID", `Do not put credentials in environments.${name}.url.`);
  }
  return u.origin;
}

const LOCAL_NAME =
  /^local(?:@([A-Za-z0-9][A-Za-z0-9._-]{0,31}))?(?::([A-Za-z0-9][A-Za-z0-9_-]{0,31}))?$/;

/** `local`, `local:<instance>`, `local@<sdk>` or `local@<sdk>:<instance>`. */
export function parseLocalName(name: string): { sdk?: string; instance?: string } | undefined {
  const m = LOCAL_NAME.exec(name);
  return m ? { ...(m[1] ? { sdk: m[1] } : {}), ...(m[2] ? { instance: m[2] } : {}) } : undefined;
}

/**
 * Local instance addressed by the name. Without `@<sdk>`, an SDK given with --sdk/AEM_SDK wins;
 * otherwise the SDK that is running; otherwise the configured default.
 */
function localInstance(config: Config, name: string) {
  const p = parseLocalName(name)!;
  let c = config;
  if (p.sdk) {
    c = withSdk(config, p.sdk);
  } else if (!config.sdkRequested && Object.keys(config.sdk.installs).length > 1) {
    const running = liveSdkNames(config);
    if (running[0]) {
      c = withSdk(config, running[0]);
    }
  }
  const all = listInstances(c);
  const want = p.instance ?? (all.find((i) => i.name === "author") ?? all[0])?.name;
  const inst = all.find((i) => i.name === want);
  if (!inst) {
    throw new AemError("UNKNOWN_INSTANCE", `Unknown local instance "${want ?? ""}".`, {
      hint: `Configured instances: ${all.map((i) => i.name).join(", ") || "(none)"}`,
    });
  }
  return { inst, sdk: c.selectedSdk };
}

export function isLocalName(name: string): boolean {
  return parseLocalName(name) !== undefined;
}

/**
 * `local` (the running SDK, else the default), then one `local@<sdk>` per SDK when there are
 * several (every SDK you add shows up by itself), then the configured remote environments.
 */
export function environmentNames(config: Config): string[] {
  const sdks = Object.keys(config.sdk.installs);
  return [
    "local",
    ...(sdks.length > 1 ? sdks.map((n) => `local@${n}`) : []),
    ...Object.keys(config.environments),
  ];
}

export function resolveEnvironment(
  config: Config,
  name: string | undefined,
  ctx: ResolveContext = {},
): Environment {
  const wanted = name ?? config.defaultEnvironment ?? "local";
  if (isLocalName(wanted)) {
    const { inst, sdk } = localInstance(config, wanted);
    const color = (sdk && config.sdk.installs[sdk]?.color) || inst.color;
    return {
      name: wanted,
      kind: "local",
      ...(sdk ? { sdk } : {}),
      ...(color ? { color } : {}),
      origin: new URL(instanceUrl(inst)).origin,
      auth: { type: "local" },
      access: "write",
      protected: false,
      source: "sdk",
      instance: inst.name,
    };
  }
  const def = config.environments[wanted];
  if (!def) {
    throw new AemError("UNKNOWN_ENVIRONMENT", `Unknown environment "${wanted}".`, {
      hint: `Configured: ${environmentNames(config).join(", ")}. Add it under "environments" in aem.config.json.`,
      details: { environment: wanted, configured: environmentNames(config) },
    });
  }
  const origin = validateRemoteUrl(wanted, def.url);
  const fromProject = ctx.projectEnvironments?.includes(wanted) ?? false;
  if (fromProject) {
    if (def.auth.type === "command") {
      throw new AemError(
        "CONFIG_INVALID",
        `environments.${wanted}: auth type "command" is only allowed in the user-level config.`,
      );
    }
    if (!isTrusted(wanted, origin, ctx.env)) {
      throw new AemError(
        "ENVIRONMENT_UNTRUSTED",
        `Environment "${wanted}" is defined by a project file and has not been approved (${origin}).`,
        {
          hint: `Review the URL, then run: aem env trust ${wanted}`,
          details: { environment: wanted, origin },
        },
      );
    }
  }
  return {
    name: wanted,
    kind: "remote",
    origin,
    auth: def.auth,
    access: def.access,
    protected: def.protected,
    ...(def.consoleOrg ? { consoleOrg: def.consoleOrg } : {}),
    ...(def.group ? { group: def.group } : {}),
    ...(def.color ? { color: def.color } : {}),
    source: fromProject ? "project" : "user",
  };
}

export interface ConnectOptions
  extends ResolveContext, Partial<Pick<CredentialSources, "extra" | "fetchImpl">> {
  userAgent?: string;
  store?: CredentialStore;
}

export interface Connection {
  environment: Environment;
  http: AemHttp;
}

/** Resolves credentials and returns an HTTP client pinned to the environment's origin. */
export function connect(
  config: Config,
  name: string | undefined,
  opts: ConnectOptions = {},
): Connection {
  const environment = resolveEnvironment(config, name, opts);
  const env = opts.env ?? process.env;
  const resolved =
    environment.auth.type === "local"
      ? localAuth(env)
      : buildAuth(environment.name, environment.origin, environment.auth, {
          env,
          store: opts.store ?? new CredentialStore(env),
          extra: opts.extra,
          fetchImpl: opts.fetchImpl,
        });
  const http = new AemHttp({
    origin: environment.origin,
    label: environment.name,
    auth: resolved.provider,
    secrets: resolved.secrets,
    userAgent: opts.userAgent ?? "aemkit",
    fetchImpl: opts.fetchImpl,
  });
  return { environment, http };
}

/** Throws unless the environment may be written to and the caller confirmed. */
export function assertWritable(
  e: Environment,
  opts: { confirm?: boolean; confirmEnv?: string; what: string },
): void {
  if (e.access !== "write") {
    throw new AemError("READ_ONLY_ENVIRONMENT", `Environment "${e.name}" is read-only.`, {
      hint: `Set environments.${e.name}.access to "write" in your user-level config to allow this.`,
      details: { environment: e.name },
    });
  }
  if (!opts.confirm) {
    throw new AemError("CONFIRMATION_REQUIRED", `${opts.what} on "${e.name}" (${e.origin}).`, {
      hint: "Pass --yes (CLI) or confirm: true (MCP) to proceed.",
      details: { environment: e.name, origin: e.origin },
    });
  }
  if (e.protected && opts.confirmEnv !== e.name) {
    throw new AemError("CONFIRM_ENV_MISMATCH", `"${e.name}" is a protected environment.`, {
      hint: `Repeat the name to confirm: --confirm-env ${e.name}`,
      details: { environment: e.name },
    });
  }
}
