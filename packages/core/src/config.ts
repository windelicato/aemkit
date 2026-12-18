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

const Instance = z.strictObject({
  port: Port,
  debugPort: Port.optional(),
  /** Always start with the JVM debug agent. Requires debugPort. */
  debug: z.boolean().default(false),
  /** Extra JVM options for this instance, appended to sdk.java.opts. */
  jvmOpts: z.array(z.string()).default([]),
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
});

export const ConfigSchema = z.strictObject({
  $schema: z.string().optional(),
  sdk: z
    .strictObject({
      /** Directory holding one sub-directory per instance (a single, unnamed SDK; see `sdks` for several). */
      home: z.string().default(""),
      /** Which entry of `sdks` the commands use when none is given (--sdk, AEM_SDK). */
      default: SdkName.optional(),
      /** Starting an instance stops the instances of the other SDKs that are running. */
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
      instances: z.record(InstanceName, Instance).default(DEFAULT_INSTANCES),
    })
    .default({
      home: "",
      exclusive: true,
      java: { home: "", bin: "", version: 21, opts: ["-Djava.awt.headless=true"] },
      instances: DEFAULT_INSTANCES,
    }),
  /**
   * Named SDKs, for example one per project or per SDK version. Commands use one at a time:
   * `--sdk <name>`, `AEM_SDK`, `sdk.default`, or the only one. `sdk.home` alone is an SDK named "default".
   */
  sdks: z.record(SdkName, SdkDef).default({}),
  maven: z
    .strictObject({
      goals: z.array(z.string()).min(1).default(["clean", "install"]),
      args: z.array(z.string()).default([]),
      skipTests: z.boolean().default(false),
      /** Explicit path to mvn, used when the project has no mvnw. Default: mvn on PATH. */
      bin: z.string().default(""),
    })
    .default({ goals: ["clean", "install"], args: [], skipTests: false, bin: "" }),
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
});

export type Config = z.infer<typeof ConfigSchema> & {
  /** The SDK in `sdk.home`/`sdk.instances` (set by loadConfig when SDKs are named). */
  selectedSdk?: string;
  /** Several SDKs exist and none was chosen: SDK commands then ask for --sdk. */
  ambiguousSdks?: string[];
};
export type InstanceConfig = Config["sdk"]["instances"][string] & { name: string };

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
}

export function parseConfig(raw: unknown, origin = "configuration"): Config {
  const result = ConfigSchema.safeParse(raw);
  if (!result.success) {
    const problems = result.error.issues.map(
      (i) => `${i.path.join(".") || "(root)"}: ${i.message}`,
    );
    throw new AemError("CONFIG_INVALID", `Invalid ${origin}:\n  ${problems.join("\n  ")}`, {
      hint: "Run `aem config schema` for the full schema.",
      details: { problems },
    });
  }
  const config = result.data;
  const sets: [string, typeof config.sdk.instances][] = [
    ["sdk.instances", config.sdk.instances],
    ...Object.entries(config.sdks).map(([n, d]): [string, typeof d.instances] => [
      `sdks.${n}.instances`,
      d.instances,
    ]),
  ];
  for (const [where, instances] of sets) {
    for (const [name, inst] of Object.entries(instances)) {
      if (inst.debug && inst.debugPort === undefined) {
        throw new AemError(
          "CONFIG_INVALID",
          `${where}.${name}.debug is true but debugPort is not set.`,
        );
      }
    }
  }
  if (config.defaultEnvironment !== undefined && config.defaultEnvironment !== "local") {
    const known = Object.keys(config.environments);
    const d = config.defaultEnvironment;
    if (!known.includes(d) && !/^local:/.test(d)) {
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
    raw = mergeRaw(raw, fileRaw);
  }
  raw = mergeRaw(raw, envOverrides(env));
  if (opts.overrides) {
    raw = mergeRaw(raw, opts.overrides);
  }
  const config = parseConfig(raw, files.length ? files.join(", ") : "configuration");
  for (const def of Object.values(config.sdks)) {
    def.home = expandHome(def.home);
  }
  config.sdk.home = expandHome(config.sdk.home);
  selectSdk(config, opts.sdk ?? (env.AEM_SDK || undefined), Boolean(env.AEM_SDK_HOME));
  config.sdk.java.home = expandHome(config.sdk.java.home);
  config.sdk.java.bin = expandHome(config.sdk.java.bin);
  config.maven.bin = expandHome(config.maven.bin);
  return { config, sources: files, projectEnvironments: [...projectEnvironments] };
}

/** Points `sdk.home` and `sdk.instances` at one named SDK (a copy; the input is not changed). */
export function withSdk(config: Config, name: string): Config {
  const def = config.sdks[name] ?? (name === "default" ? config.sdks.default : undefined);
  if (!def) {
    const known = Object.keys(config.sdks);
    throw new AemError("UNKNOWN_SDK", `Unknown SDK "${name}".`, {
      hint: `Configured SDKs: ${known.join(", ") || "(none)"}`,
      details: { sdk: name, configured: known },
    });
  }
  return {
    ...config,
    sdk: { ...config.sdk, home: def.home, instances: def.instances },
    selectedSdk: name,
    ambiguousSdks: undefined,
  };
}

function selectSdk(config: Config, requested: string | undefined, homeFromEnv: boolean): void {
  // A bare sdk.home is the SDK named "default" (unless one of that name is defined in `sdks`).
  if (config.sdk.home && !config.sdks.default) {
    config.sdks.default = { home: config.sdk.home, instances: config.sdk.instances };
  }
  const names = Object.keys(config.sdks);
  const want = requested ?? (homeFromEnv && config.sdks.default ? "default" : config.sdk.default);
  let chosen = want ?? (names.length === 1 ? names[0] : undefined);
  if (requested !== undefined && !config.sdks[requested]) {
    chosen = requested; // withSdk throws UNKNOWN_SDK with the list
  }
  if (chosen !== undefined) {
    Object.assign(config, withSdk(config, chosen));
    return;
  }
  if (names.length > 1) {
    config.sdk.home = "";
    config.sdk.instances = {};
    config.ambiguousSdks = names;
  }
}

function assertSdkSelected(config: Config): void {
  if (config.ambiguousSdks) {
    throw new AemError(
      "SDK_NOT_SELECTED",
      `Several SDKs are configured: ${config.ambiguousSdks.join(", ")}.`,
      {
        hint: "Pass --sdk <name> (MCP: `sdk`), set AEM_SDK, or set sdk.default in the config.",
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
