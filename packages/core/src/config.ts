import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import { AemError } from "./errors.js";
import { expandHome } from "./fsx.js";

const Port = z.number().int().min(1).max(65535);
const InstanceName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/, "letters, digits, - or _");

/** Colour tags for the VS Code view (environments, SDKs, instances). */
export const TAG_COLORS = ["red", "orange", "yellow", "green", "blue", "purple"] as const;
export const TagColor = z.enum(TAG_COLORS);
export type TagColorName = z.infer<typeof TagColor>;

/** Skips tests and the usual static checks: for local development, not for releases. */
export const FAST_BUILD_ARGS = [
  "-DskipTests",
  "-Dcheckstyle.skip=true",
  "-Dspotbugs.skip=true",
  "-Drat.skip=true",
  "-Djacoco.skip=true",
  "-Dmaven.javadoc.skip=true",
] as const;

/** Per-module Maven settings: `args` and `fastArgs` are added to the global ones, goals replace them. */
const MavenModuleSettings = z.strictObject({
  goals: z.array(z.string()).min(1).optional(),
  args: z.array(z.string()).optional(),
  fastGoals: z.array(z.string()).min(1).optional(),
  fastArgs: z.array(z.string()).optional(),
  skipTests: z.boolean().optional(),
});

const EnvVarName = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "a valid environment variable name");

const Instance = z.strictObject({
  port: Port,
  debugPort: Port.optional(),
  /** Always start with the JVM debug agent. Requires debugPort. */
  debug: z.boolean().default(false),
  /** Extra JVM options for this instance, appended to sdk.java.opts. */
  jvmOpts: z.array(z.string()).default([]),
  /** A colour tag for the VS Code view. */
  color: TagColor.optional(),
  /** Environment variables for this instance's JVM (override the SDK's). */
  env: z.record(EnvVarName, z.string()).optional(),
  /** A dotenv file of variables (NAME=value per line), relative to the SDK directory. */
  envFile: z.string().min(1).optional(),
});

const EnvironmentName = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,31}$/, "lower-case letters, digits and -, starting with a letter")
  .refine((n) => n !== "local", "local is reserved for the SDK instances");

const Auth = z.discriminatedUnion("type", [
  /** Bearer token (e.g. a Local Development Access Token); secret from env var / credentials file. */
  z.strictObject({ type: z.literal("token") }),
  z.strictObject({ type: z.literal("basic"), user: z.string().min(1) }),
  /** OAuth server-to-server (client credentials). The client secret is never stored in config. */
  z.strictObject({
    type: z.literal("oauth-s2s"),
    clientId: z.string().min(1),
    scopes: z.array(z.string().min(1)).min(1),
    imsUrl: z.string().default("https://ims-na1.adobelogin.com"),
  }),
  /** External program that prints a token (or {"token","expiresAt"} JSON). User-level config only. */
  z.strictObject({ type: z.literal("command"), command: z.array(z.string()).min(1) }),
]);

const Environment = z.strictObject({
  url: z.string().min(1),
  auth: Auth,
  /** Writes (content sync/install) need "write". */
  access: z.enum(["read", "write"]).default("read"),
  /** Additionally require --confirm-env <name> for writes. */
  protected: z.boolean().default(false),
  /** Experience Cloud org slug (the `@name` in the Developer Console address), used to open the right console page. */
  consoleOrg: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,64}$/)
    .optional(),
  /** A folder to show the environment in (VS Code view, `aem env list`), for example "Site 1". */
  group: z
    .string()
    .regex(/^[\p{L}\p{N} ._&()+-]{1,48}$/u, "1-48 letters, digits, spaces or . _ & ( ) + -")
    .optional(),
  /** A colour tag for the VS Code view. */
  color: TagColor.optional(),
});

export type EnvironmentConfig = z.infer<typeof Environment>;
export type AuthConfig = z.infer<typeof Auth>;

const SdkName = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/,
    "1-32 letters, digits, . _ - (starting with a letter or digit)",
  );

const DEFAULT_INSTANCES = {
  author: { port: 4502, debugPort: 5005, debug: false, jvmOpts: [] },
  publish: { port: 4503, debugPort: 5006, debug: false, jvmOpts: [] },
};

/** One SDK: a directory with one sub-directory per instance. Usually just author and publish. */
const SdkDef = z.strictObject({
  /** Directory holding one sub-directory per instance. */
  home: z.string().min(1),
  instances: z.record(InstanceName, Instance).default(DEFAULT_INSTANCES),
  /** A colour tag for the VS Code view. */
  color: TagColor.optional(),
  /** Environment variables for every instance's JVM (read once at start: restart to apply). */
  env: z.record(EnvVarName, z.string()).optional(),
  /** A dotenv file of variables (NAME=value per line), relative to the SDK directory. */
  envFile: z.string().min(1).optional(),
});

const ContentSetName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, "use letters, digits, - _ .");
const JcrPathString = z
  .string()
  .regex(/^\/\S*$/, "must be an absolute repository path like /content/mysite");

const ContentPart = z.strictObject({
  description: z.string().optional(),
  /** Repository paths in this part. */
  paths: z.array(JcrPathString).min(1),
  /** Regexes of paths to leave out (added to the set's). */
  exclude: z.array(z.string()).default([]),
  /** Sync each path in several packages: its direct children, this many per package. For content too big for one package. */
  split: z.number().int().positive().optional(),
  /** Source for this part instead of the set's (for example assets from stage). */
  from: z.string().min(1).optional(),
  /** Target for this part instead of the set's. */
  to: z.string().min(1).optional(),
});

const ContentSet = z
  .strictObject({
    description: z.string().optional(),
    /** Default source environment. */
    from: z.string().min(1).optional(),
    /** Default target environment. Default: local. */
    to: z.string().min(1).optional(),
    /** Sync each path in several packages: its direct children, this many per package. For content too big for one package. */
    split: z.number().int().positive().optional(),
    /** Regexes of paths to leave out of every part. */
    exclude: z.array(z.string()).default([]),
    /** Shorthand for a single part named "all". */
    paths: z.array(JcrPathString).default([]),
    /** Named parts that can be synced on their own. */
    parts: z.record(ContentSetName, ContentPart).default({}),
  })
  .refine((s) => s.paths.length > 0 || Object.keys(s.parts).length > 0, {
    message: "give `paths` or at least one entry in `parts`",
  })
  .refine((s) => s.paths.length === 0 || Object.keys(s.parts).length === 0, {
    message: "use either `paths` or `parts`, not both",
  });

export const ConfigSchema = z.strictObject({
  $schema: z.string().optional(),
  /** Everything about local SDKs: which one is the default, how they behave, and the SDKs themselves. */
  sdk: z
    .strictObject({
      /** The SDK commands use when none is given (--sdk, AEM_SDK). Default: the only one. */
      default: SdkName.optional(),
      /** Starting an instance stops the managed instances of the other SDKs. */
      exclusive: z.boolean().default(true),
      java: z
        .strictObject({
          /** Explicit JDK. Otherwise: AEM_JAVA_HOME, JAVA_HOME, SDKMAN, PATH, macOS java_home. */
          home: z.string().default(""),
          /** Explicit path to the java executable. Wins over home and every automatic lookup. */
          bin: z.string().default(""),
          version: z.number().int().positive().default(21),
          opts: z.array(z.string()).default(["-Djava.awt.headless=true"]),
        })
        .default({ home: "", bin: "", version: 21, opts: ["-Djava.awt.headless=true"] }),
      /** Named SDKs, for example one per project or per SDK version. */
      installs: z.record(SdkName, SdkDef).default({}),
      /** Shorthand for a single SDK named "default": its directory (and instances). */
      home: z.string().optional(),
      instances: z.record(InstanceName, Instance).optional(),
    })
    .default({
      exclusive: true,
      java: { home: "", bin: "", version: 21, opts: ["-Djava.awt.headless=true"] },
      installs: {},
    }),
  maven: z
    .strictObject({
      goals: z.array(z.string()).min(1).default(["clean", "install"]),
      args: z.array(z.string()).default([]),
      skipTests: z.boolean().default(false),
      /** Explicit path to mvn, used when the project has no mvnw. Default: mvn on PATH. */
      bin: z.string().default(""),
      /** Goals for a fast build (`aem build --fast`). Default: the same as goals. */
      fastGoals: z.array(z.string()).min(1).optional(),
      /** Extra arguments for a fast build, added after args: skip tests and static checks. */
      fastArgs: z.array(z.string()).default([...FAST_BUILD_ARGS]),
      /** Settings for one module, keyed by its path ("core", "ui.apps"; "all" = the project root). */
      modules: z.record(z.string().min(1), MavenModuleSettings).default({}),
    })
    .default({
      goals: ["clean", "install"],
      args: [],
      skipTests: false,
      bin: "",
      fastArgs: [...FAST_BUILD_ARGS],
      modules: {},
    }),
  project: z
    .strictObject({
      archetypeVersion: z.string().default("58"),
      pluginVersion: z.string().default("3.4.1"),
      /** Extra/overriding archetype properties (-Dkey=value). {packageName} and {appTitle} are substituted. */
      properties: z.record(z.string(), z.string()).default({}),
    })
    .default({ archetypeVersion: "58", pluginVersion: "3.4.1", properties: {} }),
  content: z
    .strictObject({
      /** Package group used for temporary packages. */
      group: z
        .string()
        .regex(/^[A-Za-z0-9_.-]+$/)
        .default("aemkit"),
      /** Refuse packages bigger than this (MiB). */
      maxPackageMb: z.number().int().positive().default(500),
    })
    .default({ group: "aemkit", maxPackageMb: 500 }),
  /** Named remote AEM instances. `local` is implicit (the SDK instances). */
  environments: z.record(EnvironmentName, Environment).default({}),
  /** Environment used when none is given. Default: local. */
  defaultEnvironment: z.string().optional(),
  /** Named, shareable groups of content paths to pull or sync (commit them with the project). */
  contentSets: z.record(ContentSetName, ContentSet).default({}),
});

type Parsed = z.infer<typeof ConfigSchema>;
type InstanceDef = z.infer<typeof Instance>;
export type Config = Omit<Parsed, "sdk"> & {
  sdk: Omit<Parsed["sdk"], "home" | "instances"> & {
    /** The selected SDK's directory ("" when none). Derived when loading; not part of the file. */
    home: string;
    /** The selected SDK's instances. Derived when loading; not part of the file. */
    instances: Record<string, InstanceDef>;
  };
  /** The SDK in `sdk.home`/`sdk.instances` (derived). */
  selectedSdk?: string;
  /** Several SDKs exist and none was chosen: SDK commands then ask for --sdk (derived). */
  ambiguousSdks?: string[];
  /** Keys this version does not know (dotted paths), ignored when loading; usually from a newer aemkit. Derived; not part of the file. */
  unknownKeys?: string[];
  /** The SDK was chosen explicitly (--sdk or AEM_SDK), so `local` must not guess (derived). */
  sdkRequested?: boolean;
};
export type InstanceConfig = InstanceDef & { name: string };

export function configJsonSchema(): unknown {
  return z.toJSONSchema(ConfigSchema, { io: "input" });
}

export const CONFIG_FILE_NAME = "aem.config.json";

/** `$XDG_CONFIG_HOME/aemkit` (Linux/macOS) or `%APPDATA%\aemkit` (Windows). */
export function userConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
): string {
  if (platform === "win32") {
    return path.join(env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "aemkit");
  }
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "aemkit");
}

export function findUp(start: string, name: string): string | undefined {
  let dir = path.resolve(start);
  for (;;) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

type Raw = Record<string, unknown>;
const isObj = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);

/** Deep-merges plain objects; arrays and scalars from `over` replace. */
export function mergeRaw(base: Raw, over: Raw): Raw {
  const out: Raw = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const b = out[k];
    out[k] = isObj(b) && isObj(v) ? mergeRaw(b, v) : v;
  }
  return out;
}

function readConfigFile(file: string): Raw {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  } catch (e) {
    throw new AemError(
      "CONFIG_UNREADABLE",
      `Cannot read config file ${file}: ${(e as Error).message}`,
      {
        details: { file },
      },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new AemError("CONFIG_INVALID", `${file} is not valid JSON: ${(e as Error).message}`, {
      details: { file },
    });
  }
  if (!isObj(parsed)) {
    throw new AemError("CONFIG_INVALID", `${file} must contain a JSON object.`, {
      details: { file },
    });
  }
  return parsed;
}

function envOverrides(env: NodeJS.ProcessEnv): Raw {
  const sdk: Raw = {};
  if (env.AEM_SDK_HOME) {
    sdk.home = env.AEM_SDK_HOME;
  }
  if (env.AEM_JAVA_HOME) {
    sdk.java = { home: env.AEM_JAVA_HOME };
  }
  if (env.AEM_JAVA_BIN) {
    sdk.java = { ...(sdk.java as Raw | undefined), bin: env.AEM_JAVA_BIN };
  }
  const out: Raw = Object.keys(sdk).length ? { sdk } : {};
  if (env.AEM_MAVEN_BIN) {
    out.maven = { bin: env.AEM_MAVEN_BIN };
  }
  return out;
}

export interface LoadOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Explicit file (from --config). Disables the user/project lookup. */
  file?: string;
  /** Extra highest-priority overrides, e.g. from CLI flags. */
  overrides?: Raw;
  /** Which named SDK to use (--sdk); else AEM_SDK, `sdk.default`, or the only one. */
  sdk?: string;
}

export interface LoadedConfig {
  config: Config;
  /** Files that contributed, lowest priority first. */
  sources: string[];
  /** Environments (partly) defined by a project file; they need `aem env trust` before use. */
  projectEnvironments: string[];
  /** Keys in the files that this version of aemkit does not know and ignored (see `Config.unknownKeys`). */
  unknownKeys: string[];
}

/**
 * Moves the 0.2.0 layout (a top-level `sdks` map) into `sdk.installs`, in place. Config edits call
 * this first, so a file written by an older version is upgraded the next time aemkit changes it.
 */
/**
 * A plain `sdk.home` (with `sdk.instances`) is an SDK named "default": give it its own entry in
 * `sdk.installs` so it can be renamed, coloured or removed. Used by the SDK edits only.
 */
export function promoteShorthandSdk(raw: Raw): Raw {
  if (isObj(raw.sdk) && typeof raw.sdk.home === "string" && raw.sdk.home) {
    const sdk = raw.sdk;
    const installs = isObj(sdk.installs) ? sdk.installs : {};
    installs.default = {
      home: sdk.home,
      ...(isObj(sdk.instances) ? { instances: sdk.instances } : {}),
      ...(isObj(installs.default) ? installs.default : {}),
    };
    sdk.installs = installs;
    delete sdk.home;
    delete sdk.instances;
  }
  return raw;
}

export function migrateRaw(raw: Raw): Raw {
  if (isObj(raw.sdks)) {
    const sdk = isObj(raw.sdk) ? raw.sdk : {};
    sdk.installs = { ...(raw.sdks as Raw), ...(isObj(sdk.installs) ? sdk.installs : {}) };
    raw.sdk = sdk;
    delete raw.sdks;
  }
  return raw;
}

function checkDebugPorts(where: string, instances: Record<string, InstanceDef>): void {
  for (const [name, inst] of Object.entries(instances)) {
    if (inst.debug && inst.debugPort === undefined) {
      throw new AemError(
        "CONFIG_INVALID",
        `${where}.${name}.debug is true but debugPort is not set.`,
      );
    }
  }
}

/** `sdk.home`/`sdk.instances` in a file are shorthand for an SDK named "default". */
function foldShorthand(config: Config): void {
  const raw = config.sdk as unknown as { home?: string; instances?: Record<string, InstanceDef> };
  const { home, instances } = raw;
  if (instances) {
    checkDebugPorts("sdk.instances", instances);
  }
  delete raw.home;
  if (home) {
    delete raw.instances;
    const own = config.sdk.installs.default;
    config.sdk.installs.default = {
      ...own,
      home,
      instances: instances ?? own?.instances ?? DEFAULT_INSTANCES,
    } as (typeof config.sdk.installs)[string];
  } else if (instances) {
    raw.instances = instances; // instances before any directory is set: they stay as written
  }
}

const define = (o: object, key: string, value: unknown): void => {
  Object.defineProperty(o, key, { value, writable: true, enumerable: false, configurable: true });
};

/** Sets the derived (not serialised) fields: the selected SDK's home and instances. */
function setSelection(
  config: Config,
  name: string | undefined,
  home: string,
  instances: Record<string, InstanceDef>,
  ambiguous?: string[],
): void {
  define(config.sdk, "home", home);
  define(config.sdk, "instances", instances);
  define(config, "selectedSdk", name);
  define(config, "ambiguousSdks", ambiguous);
}

/** Removes the value at `keyPath` from `raw` (a deep copy is made along the way). */
function dropKey(raw: Raw, keyPath: readonly PropertyKey[]): void {
  let at: unknown = raw;
  for (const k of keyPath.slice(0, -1)) {
    at = isObj(at) ? at[String(k)] : undefined;
  }
  if (isObj(at)) {
    delete at[String(keyPath[keyPath.length - 1])];
  }
}

function cloneRaw(v: unknown): unknown {
  return Array.isArray(v) ? v.map(cloneRaw) : isObj(v) ? mapValues(v) : v;
}
function mapValues(o: Raw): Raw {
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, cloneRaw(v)]));
}

/**
 * Parses and validates. Keys this version does not know are not an error: a config written by a
 * newer aemkit (the CLI and the VS Code extension can be on different versions) must still load,
 * so they are ignored and listed in `config.unknownKeys` for `aem doctor` and `aem config validate`
 * to report. Anything else that is wrong (a bad value, a missing reference) is still an error.
 */
export function parseConfig(raw: unknown, origin = "configuration"): Config {
  if (isObj(raw)) {
    raw = migrateRaw({ ...raw });
  }
  const unknown: string[] = [];
  let result = ConfigSchema.safeParse(raw);
  for (let round = 0; !result.success && round < 20; round++) {
    const issues = result.error.issues;
    if (!isObj(raw) || !issues.every((i) => i.code === "unrecognized_keys")) {
      break;
    }
    raw = cloneRaw(raw);
    for (const issue of issues) {
      if (issue.code !== "unrecognized_keys") {
        continue;
      }
      for (const key of issue.keys) {
        unknown.push([...issue.path, key].join("."));
        dropKey(raw as Raw, [...issue.path, key]);
      }
    }
    result = ConfigSchema.safeParse(raw);
  }
  if (!result.success) {
    const problems = result.error.issues
      .filter((i) => i.code !== "unrecognized_keys")
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new AemError("CONFIG_INVALID", `Invalid ${origin}:\n  ${problems.join("\n  ")}`, {
      hint: "Run `aem config schema` for the full schema. If this file was written by a newer aemkit, update the CLI (`npm install -g aemkit-cli@latest`) and the VS Code extension so they match.",
      details: { problems },
    });
  }
  const config = result.data as unknown as Config;
  define(config, "unknownKeys", unknown);
  foldShorthand(config);
  for (const [name, def] of Object.entries(config.sdk.installs)) {
    checkDebugPorts(`sdk.installs.${name}.instances`, def.instances);
  }
  if (config.sdk.default !== undefined && !config.sdk.installs[config.sdk.default]) {
    throw new AemError(
      "CONFIG_INVALID",
      `sdk.default "${config.sdk.default}" is not a configured SDK.`,
      {
        details: { sdks: Object.keys(config.sdk.installs) },
      },
    );
  }
  selectSdk(config, undefined, false);
  if (config.defaultEnvironment !== undefined && config.defaultEnvironment !== "local") {
    const known = Object.keys(config.environments);
    const d = config.defaultEnvironment;
    if (!known.includes(d) && !/^local([:@]|$)/.test(d)) {
      throw new AemError(
        "CONFIG_INVALID",
        `defaultEnvironment "${d}" is not a configured environment.`,
        {
          details: { environments: known },
        },
      );
    }
  }
  return config;
}

export function loadConfig(opts: LoadOptions = {}): LoadedConfig {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const files: string[] = [];
  const explicit = opts.file ?? env.AEM_CONFIG;
  if (explicit) {
    const f = path.resolve(cwd, explicit);
    if (!fs.existsSync(f)) {
      throw new AemError("CONFIG_UNREADABLE", `Config file not found: ${f}`, {
        details: { file: f },
      });
    }
    files.push(f);
  } else {
    const user = path.join(userConfigDir(env), "config.json");
    if (fs.existsSync(user)) {
      files.push(user);
    }
    const project = findUp(cwd, CONFIG_FILE_NAME);
    if (project) {
      files.push(project);
    }
  }
  let raw: Raw = {};
  const projectEnvironments = new Set<string>();
  const userFile = path.join(userConfigDir(env), "config.json");
  for (const f of files) {
    const fileRaw = readConfigFile(f);
    // Files named explicitly (--config / AEM_CONFIG) and the user-level file are trusted.
    if (!explicit && path.resolve(f) !== path.resolve(userFile) && isObj(fileRaw.environments)) {
      for (const name of Object.keys(fileRaw.environments)) {
        projectEnvironments.add(name);
      }
    }
    raw = mergeRaw(raw, migrateRaw(fileRaw));
  }
  raw = mergeRaw(raw, envOverrides(env));
  if (opts.overrides) {
    raw = mergeRaw(raw, opts.overrides);
  }
  const config = parseConfig(raw, files.length ? files.join(", ") : "configuration");
  for (const def of Object.values(config.sdk.installs)) {
    def.home = expandHome(def.home);
  }
  const requested = opts.sdk ?? (env.AEM_SDK || undefined);
  selectSdk(config, requested, Boolean(env.AEM_SDK_HOME));
  define(config, "sdkRequested", requested !== undefined);
  config.sdk.java.home = expandHome(config.sdk.java.home);
  config.sdk.java.bin = expandHome(config.sdk.java.bin);
  config.maven.bin = expandHome(config.maven.bin);
  return {
    config,
    sources: files,
    projectEnvironments: [...projectEnvironments],
    unknownKeys: config.unknownKeys ?? [],
  };
}

/** The same config with one named SDK selected (a copy; the input is not changed). */
export function withSdk(config: Config, name: string): Config {
  const def = config.sdk.installs[name];
  if (!def) {
    const known = Object.keys(config.sdk.installs);
    throw new AemError("UNKNOWN_SDK", `Unknown SDK "${name}".`, {
      hint: `Configured SDKs: ${known.join(", ") || "(none)"}`,
      details: { sdk: name, configured: known },
    });
  }
  const out: Config = { ...config, sdk: { ...config.sdk } };
  setSelection(out, name, def.home, def.instances);
  return out;
}

/** Picks the SDK in effect: the requested one, else AEM_SDK_HOME's, `sdk.default`, or the only one. */
function selectSdk(config: Config, requested: string | undefined, homeFromEnv: boolean): void {
  const names = Object.keys(config.sdk.installs);
  const want =
    requested ??
    (homeFromEnv && config.sdk.installs.default ? "default" : undefined) ??
    config.sdk.default ??
    (names.length === 1 ? names[0] : undefined);
  if (want !== undefined) {
    const chosen = withSdk(config, want);
    setSelection(config, want, chosen.sdk.home, chosen.sdk.instances);
    return;
  }
  if (names.length > 1) {
    setSelection(config, undefined, "", {}, names);
    return;
  }
  // no SDK configured yet: the built-in author and publish, no directory
  const own = config.sdk as unknown as { instances?: Record<string, InstanceDef> };
  const written = Object.prototype.propertyIsEnumerable.call(config.sdk, "instances");
  setSelection(config, undefined, "", own.instances ?? DEFAULT_INSTANCES);
  if (written) {
    Object.defineProperty(config.sdk, "instances", { enumerable: true });
  }
}

function assertSdkSelected(config: Config): void {
  if (config.ambiguousSdks) {
    throw new AemError(
      "SDK_NOT_SELECTED",
      `Several SDKs are configured: ${config.ambiguousSdks.join(", ")}.`,
      {
        hint: "Pass --sdk <name> (MCP: `sdk`), set AEM_SDK, or run `aem sdk use <name>`.",
        details: { sdks: config.ambiguousSdks },
      },
    );
  }
}

export function listInstances(config: Config): InstanceConfig[] {
  assertSdkSelected(config);
  return Object.entries(config.sdk.instances).map(([name, i]) => ({ name, ...i }));
}

/** Resolves names to instances; empty/undefined means all. */
export function selectInstances(config: Config, names?: readonly string[]): InstanceConfig[] {
  const all = listInstances(config);
  if (!names || names.length === 0) {
    return all;
  }
  return [...new Set(names)].map((n) => {
    const found = all.find((i) => i.name === n);
    if (!found) {
      throw new AemError("UNKNOWN_INSTANCE", `Unknown instance "${n}".`, {
        hint: `Configured instances: ${all.map((i) => i.name).join(", ") || "(none)"}`,
        details: { instance: n, configured: all.map((i) => i.name) },
      });
    }
    return found;
  });
}

export function requireSdkHome(config: Config): string {
  assertSdkSelected(config);
  if (!config.sdk.home) {
    throw new AemError("SDK_HOME_UNSET", "sdk.home is not set.", {
      hint: "Set sdk.home in aem.config.json, or export AEM_SDK_HOME.",
    });
  }
  return path.resolve(config.sdk.home);
}
