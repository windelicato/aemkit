import * as fs from "node:fs";
import * as path from "node:path";
import {
  CONFIG_FILE_NAME,
  findUp,
  migrateRaw,
  promoteShorthandSdk,
  loadConfig,
  parseConfig,
  userConfigDir,
  type AuthConfig,
  type Config,
  type TagColorName,
} from "./config.js";
import { AemError } from "./errors.js";
import { expandHome, writeFileAtomic } from "./fsx.js";
import { CredentialStore } from "./remote/credentials.js";
import { renameTrust, validateRemoteUrl } from "./remote/environments.js";

export type ConfigScope = "user" | "project";

export interface ConfigTarget {
  file: string;
  scope: ConfigScope;
}

export interface EditOptions {
  /** Where the project file is searched from (default: the process working directory). */
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** An explicit project config file (the CLI's --config, VS Code's aem.configFile). */
  file?: string;
}

type Raw = Record<string, unknown>;
const isObj = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);

/** The file an edit goes to: a pinned file if one is given, else the user-level file, or the nearest aem.config.json (created in `cwd` if none). */
export function configTarget(scope: ConfigScope, opts: EditOptions = {}): ConfigTarget {
  // A pinned file (--config, aem.configFile) is the only file that is read, so it is the only one written.
  if (opts.file) {
    return { file: path.resolve(path.resolve(opts.cwd ?? process.cwd()), opts.file), scope };
  }
  if (scope === "user") {
    return { file: path.join(userConfigDir(opts.env ?? process.env), "config.json"), scope };
  }
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  if (opts.file) {
    return { file: path.resolve(cwd, opts.file), scope };
  }
  return { file: findUp(cwd, CONFIG_FILE_NAME) ?? path.join(cwd, CONFIG_FILE_NAME), scope };
}

function readRaw(file: string): Raw {
  if (!fs.existsSync(file)) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (e) {
    throw new AemError("CONFIG_INVALID", `${file} is not valid JSON: ${(e as Error).message}`, {
      details: { file },
      hint: "Fix the file by hand first; aemkit will not overwrite a file it cannot parse.",
    });
  }
  if (!isObj(parsed)) {
    throw new AemError("CONFIG_INVALID", `${file} must contain a JSON object.`, {
      details: { file },
    });
  }
  return parsed;
}

/** Reads, mutates, validates against the schema and atomically writes a config file. */
function editFile(file: string, mutate: (raw: Raw) => void): void {
  const raw = migrateRaw(readRaw(file));
  mutate(raw);
  parseConfig(raw, file); // throws CONFIG_INVALID with every problem; nothing is written then
  writeFileAtomic(file, JSON.stringify(raw, null, 2) + "\n");
}

// ---------------------------------------------------------------- environments

function fileDefines(file: string, name: string): boolean {
  try {
    const envs = readRaw(file).environments;
    return isObj(envs) && name in envs;
  } catch {
    return false;
  }
}

export interface AddEnvironmentInput {
  name: string;
  /** Any URL on the instance (a pasted browser address is fine); only its origin is stored. */
  url: string;
  auth: AuthConfig;
  access?: "read" | "write";
  protected?: boolean;
  consoleOrg?: string;
  /** Display folder, e.g. "Site 1". */
  group?: string;
  /** Also make it the default environment. */
  setDefault?: boolean;
  scope?: ConfigScope;
  /** Replace an existing definition of the same name in the target file. */
  force?: boolean;
}

export interface AddEnvironmentResult {
  file: string;
  scope: ConfigScope;
  environment: { name: string; url: string; auth: AuthConfig["type"]; access: "read" | "write" };
  replaced: boolean;
  /** Project-defined environments must be approved with `aem env trust` before use. */
  needsTrust: boolean;
}

/** Adds (or with `force` replaces) an environment in the user-level config, or the project file. */
export function addEnvironment(
  input: AddEnvironmentInput,
  opts: EditOptions = {},
): AddEnvironmentResult {
  const scope = input.scope ?? "user";
  if (scope === "project" && input.auth.type === "command") {
    throw new AemError(
      "CONFIG_INVALID",
      'auth type "command" is only allowed in the user-level config.',
      {
        hint: "Drop --project: a repository must not be able to define a program that runs on your machine.",
      },
    );
  }
  const url = validateRemoteUrl(input.name, input.url);
  const target = configTarget(scope, opts);
  let replaced = false;
  if (!input.force) {
    // Files are merged key by key, so the same name in the user and project file would blend
    // two different definitions into one. Folders (groups) do not make names distinct.
    let known: Config["environments"] | undefined;
    try {
      known = loadConfig({ cwd: opts.cwd, env: opts.env, file: opts.file }).config.environments;
    } catch {
      known = undefined; // an invalid config is reported by the edit below
    }
    if (known?.[input.name] && !fileDefines(target.file, input.name)) {
      throw new AemError(
        "ALREADY_EXISTS",
        `Environment "${input.name}" already exists in another config file.`,
        {
          hint: "Environment names are unique across your user and project config, whatever the folder. Choose another name (for example stage-2), or pass --force to define it here as well.",
        },
      );
    }
  }
  editFile(target.file, (raw) => {
    const envs = isObj(raw.environments) ? raw.environments : {};
    replaced = input.name in envs;
    if (replaced && !input.force) {
      throw new AemError(
        "ALREADY_EXISTS",
        `Environment "${input.name}" already exists in ${target.file}.`,
        { hint: "Choose another name, or pass --force to replace it." },
      );
    }
    envs[input.name] = {
      url,
      auth: input.auth,
      access: input.access ?? "read",
      ...(input.protected ? { protected: true } : {}),
      ...(input.consoleOrg ? { consoleOrg: input.consoleOrg } : {}),
      ...(input.group ? { group: input.group } : {}),
    };
    raw.environments = envs;
    if (input.setDefault) {
      raw.defaultEnvironment = input.name;
    }
  });
  return {
    ...target,
    environment: {
      name: input.name,
      url,
      auth: input.auth.type,
      access: input.access ?? "read",
    },
    replaced,
    needsTrust: scope === "project",
  };
}

export interface RemoveEnvironmentResult {
  file: string;
  scope: ConfigScope;
  removedCredential: boolean;
}

/** Removes an environment definition (user file first, then the project file) and, by default, its stored credential. */
export function removeEnvironment(
  name: string,
  opts: EditOptions & { keepCredential?: boolean } = {},
): RemoveEnvironmentResult {
  for (const scope of ["user", "project"] as const) {
    const target = configTarget(scope, opts);
    const raw = fs.existsSync(target.file) ? readRaw(target.file) : {};
    if (!isObj(raw.environments) || !(name in raw.environments)) {
      continue;
    }
    editFile(target.file, (r) => {
      delete (r.environments as Raw)[name];
      if (r.defaultEnvironment === name) {
        delete r.defaultEnvironment;
      }
    });
    let removedCredential = false;
    if (!opts.keepCredential) {
      removedCredential = new CredentialStore(opts.env ?? process.env).remove(name);
    }
    return { ...target, removedCredential };
  }
  throw new AemError(
    "UNKNOWN_ENVIRONMENT",
    `Environment "${name}" is not defined in a config file.`,
    {
      hint: "`aem env list` shows what is configured and `aem config show` where it came from. Local instances (local, local:<name>) cannot be removed here.",
    },
  );
}

export interface SetGroupResult {
  file: string;
  scope: ConfigScope;
  group?: string;
}

/**
 * Puts an environment in a display folder (`group`), or takes it out of one when `group` is
 * undefined. Edits whichever config file defines the environment (user file first, then project).
 */
export function setEnvironmentGroup(
  name: string,
  group: string | undefined,
  opts: EditOptions = {},
): SetGroupResult {
  for (const scope of ["user", "project"] as const) {
    const target = configTarget(scope, opts);
    const raw = fs.existsSync(target.file) ? readRaw(target.file) : {};
    if (!isObj(raw.environments) || !isObj(raw.environments[name])) {
      continue;
    }
    const wanted = group?.trim() || undefined;
    editFile(target.file, (r) => {
      const env = (r.environments as Record<string, Raw>)[name]!;
      if (wanted) {
        env.group = wanted;
      } else {
        delete env.group;
      }
    });
    return { ...target, ...(wanted ? { group: wanted } : {}) };
  }
  throw new AemError(
    "UNKNOWN_ENVIRONMENT",
    `Environment "${name}" is not defined in a config file.`,
    { hint: "`aem env list` shows what is configured. The local instances cannot be grouped." },
  );
}

/**
 * Moves an environment before or after another one in the config file that defines it (the order
 * in the file is the order shown). Both must be defined in the same file.
 */
export function moveEnvironment(
  name: string,
  to: { before?: string; after?: string },
  opts: EditOptions = {},
): { file: string; order: string[] } {
  const anchor = to.before ?? to.after;
  if (!anchor || anchor === name) {
    throw new AemError("USAGE", "Give another environment to move before or after.");
  }
  for (const scope of ["user", "project"] as const) {
    const target = configTarget(scope, opts);
    const raw = fs.existsSync(target.file) ? readRaw(target.file) : {};
    if (!isObj(raw.environments) || !isObj(raw.environments[name])) {
      continue;
    }
    if (!isObj(raw.environments[anchor])) {
      throw new AemError(
        "USAGE",
        `"${anchor}" is not defined in the same file as "${name}" (${target.file}).`,
        { hint: "Environments can be ordered next to others from the same config file." },
      );
    }
    let order: string[] = [];
    editFile(target.file, (r) => {
      const envs = r.environments as Record<string, unknown>;
      const entries = Object.entries(envs).filter(([k]) => k !== name);
      const at = entries.findIndex(([k]) => k === anchor) + (to.after ? 1 : 0);
      entries.splice(at, 0, [name, envs[name]]);
      r.environments = Object.fromEntries(entries);
      order = entries.map(([k]) => k);
    });
    return { file: target.file, order };
  }
  throw new AemError(
    "UNKNOWN_ENVIRONMENT",
    `Environment "${name}" is not defined in a config file.`,
  );
}

/** Sorts the environments A-Z in every config file that defines some (folders keep their members together). */
export function sortEnvironmentsAlphabetically(opts: EditOptions = {}): { files: string[] } {
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  const files: string[] = [];
  for (const scope of ["user", "project"] as const) {
    const target = configTarget(scope, opts);
    const raw = fs.existsSync(target.file) ? readRaw(target.file) : {};
    if (!isObj(raw.environments) || Object.keys(raw.environments).length < 2) {
      continue;
    }
    editFile(target.file, (r) => {
      const envs = r.environments as Record<string, unknown>;
      r.environments = Object.fromEntries(
        Object.entries(envs).sort(([a], [b]) => collator.compare(a, b)),
      );
    });
    files.push(target.file);
  }
  return { files };
}

// ---------------------------------------------------------------- instances

/** A port above every configured instance's HTTP and debug port, for the next instance. */
export function nextFreePort(
  config: Config,
  kind: "http" | "debug" = "http",
  /** Ports taken elsewhere, for example by other projects' SDKs open in the same window. */
  extraUsed: Iterable<number> = [],
): number {
  const used = new Set<number>(extraUsed);
  for (const i of Object.values(config.sdk.instances)) {
    used.add(i.port);
    if (i.debugPort) {
      used.add(i.debugPort);
    }
  }
  const base = kind === "http" ? 4500 : 5000;
  const own = [
    ...Object.values(config.sdk.instances).map((i) => (kind === "http" ? i.port : i.debugPort)),
    ...used,
  ].filter((p): p is number => typeof p === "number" && (kind === "http" ? p < 5000 : p >= 5000));
  let port = Math.max(base, ...own) + 1;
  while (used.has(port)) {
    port += 1;
  }
  return port;
}

export interface AddInstanceInput {
  name: string;
  port: number;
  debugPort?: number;
  /** Which named SDK gets the instance (default: the selected one). */
  sdk?: string;
}

export interface AddInstanceResult {
  file: string;
  instance: { name: string; port: number; debugPort?: number };
  /** True when the SDK has to be installed for it (`aem sdk install`). */
  installNeeded: true;
}

/**
 * Adds a local instance to an SDK: the named one (in whichever file defines it), or the project's
 * own `sdk` block (aem.config.json is created if there is none).
 */
export function addInstance(input: AddInstanceInput, opts: EditOptions = {}): AddInstanceResult {
  const effective = loadConfig({
    cwd: opts.cwd,
    env: opts.env,
    file: opts.file,
    sdk: input.sdk,
  }).config;
  const sdkName = input.sdk ?? effective.selectedSdk;
  // Named SDKs are edited where they are defined; a bare sdk.home lives in the project file.
  const candidates = [configTarget("project", opts), configTarget("user", opts)];
  const defined = sdkName
    ? candidates.find((t) => {
        const sdk = promoteShorthandSdk(migrateRaw(readRaw(t.file))).sdk;
        return isObj(sdk) && isObj(sdk.installs) && isObj(sdk.installs[sdkName]);
      })
    : undefined;
  const target = defined ?? configTarget("project", opts);
  for (const [n, i] of Object.entries(effective.sdk.instances)) {
    if (n === input.name) {
      throw new AemError("ALREADY_EXISTS", `Instance "${input.name}" is already configured.`, {
        hint: "Choose another name; `aem instance list` shows the configured instances.",
      });
    }
    for (const [label, mine] of [
      ["port", input.port],
      ["debugPort", input.debugPort],
    ] as const) {
      if (mine !== undefined && (i.port === mine || i.debugPort === mine)) {
        throw new AemError(
          "CONFIG_INVALID",
          `${label} ${mine} is already used by instance "${n}".`,
          {
            hint: `Use another port (the next free one is ${nextFreePort(effective, label === "port" ? "http" : "debug")}).`,
          },
        );
      }
    }
  }
  if (input.debugPort !== undefined && input.debugPort === input.port) {
    throw new AemError("CONFIG_INVALID", "port and debugPort must differ.");
  }
  editFile(target.file, (raw) => {
    if (defined) {
      promoteShorthandSdk(raw);
    }
    const top = isObj(raw.sdk) ? raw.sdk : {};
    const installs = isObj(top.installs) ? top.installs : {};
    const sdk = defined && sdkName && isObj(installs[sdkName]) ? (installs[sdkName] as Raw) : top;
    // Defining sdk.instances replaces the built-in author and publish, so keep what is in effect.
    const instances: Raw = isObj(sdk.instances)
      ? sdk.instances
      : Object.fromEntries(
          Object.entries(effective.sdk.instances).map(([n, i]) => [
            n,
            { port: i.port, ...(i.debugPort ? { debugPort: i.debugPort } : {}) },
          ]),
        );
    instances[input.name] = {
      port: input.port,
      ...(input.debugPort ? { debugPort: input.debugPort } : {}),
    };
    sdk.instances = instances;
    if (!(defined && sdkName)) {
      raw.sdk = sdk;
    }
  });
  return {
    file: target.file,
    instance: {
      name: input.name,
      port: input.port,
      ...(input.debugPort ? { debugPort: input.debugPort } : {}),
    },
    installNeeded: true,
  };
}

// ---------------------------------------------------------------- named SDKs

export interface AddSdkInput {
  /** A short name, for example the project or the SDK version: "my-site", "2026.11". */
  name: string;
  /** Directory for the instances (~ is expanded when used). */
  home: string;
  /** Author HTTP port (publish is the next one); default 4502. Only one SDK runs at a time by default, so ports may repeat. */
  port?: number;
  /** Author debug port (publish is the next one); default 5005. */
  debugPort?: number;
  /** user (default: available in every project) or project (this aem.config.json). */
  scope?: ConfigScope;
  /** Replace an SDK of the same name in the target file. */
  force?: boolean;
}

export interface AddSdkResult {
  file: string;
  scope: ConfigScope;
  sdk: {
    name: string;
    home: string;
    instances: Record<string, { port: number; debugPort: number }>;
  };
  replaced: boolean;
  /** The instances were found in an existing directory (not the default author and publish). */
  discovered: boolean;
  /** The directory exists now; when false it is created by `aem sdk install`. */
  homeExists: boolean;
}

/**
 * Finds the instances of an SDK that is already installed: sub-directories of `home` holding an
 * `aem-<name>-p<port>.jar` (the layout `aem sdk install` and Adobe's own scripts produce).
 */
export function discoverInstances(home: string): { name: string; port: number }[] {
  const dir = path.resolve(expandHome(home));
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: { name: string; port: number }[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) {
      continue;
    }
    for (const f of fs.readdirSync(path.join(dir, e.name))) {
      const m = /^aem-.+-p(\d{2,5})\.jar$/.exec(f);
      if (m) {
        found.push({ name: e.name, port: Number(m[1]) });
        break;
      }
    }
  }
  // author first, then publish, then the rest
  const rank = (n: string) => (n === "author" ? 0 : n === "publish" ? 1 : 2);
  return found.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
}

/** Adds a named SDK with an author and a publish instance. */
export function addSdk(input: AddSdkInput, opts: EditOptions = {}): AddSdkResult {
  const home = input.home.trim();
  if (!home) {
    throw new AemError("USAGE", "Give the directory for this SDK's instances.");
  }
  const target = configTarget(input.scope ?? "user", opts);
  // An SDK that is already installed there brings its own instances and ports.
  const found = input.port === undefined ? discoverInstances(home) : [];
  const port = input.port ?? 4502;
  const debugPort = input.debugPort ?? 5005;
  const instances: Record<string, { port: number; debugPort: number }> = found.length
    ? Object.fromEntries(found.map((f, i) => [f.name, { port: f.port, debugPort: debugPort + i }]))
    : {
        author: { port, debugPort },
        publish: { port: port + 1, debugPort: debugPort + 1 },
      };
  let replaced = false;
  editFile(target.file, (raw) => {
    const top = isObj(raw.sdk) ? raw.sdk : {};
    const sdks = isObj(top.installs) ? top.installs : {};
    if (sdks[input.name] !== undefined) {
      if (!input.force) {
        throw new AemError(
          "ALREADY_EXISTS",
          `SDK "${input.name}" is already defined in ${target.file}.`,
          {
            hint: "Pass --force to replace it, or choose another name.",
          },
        );
      }
      replaced = true;
    }
    sdks[input.name] = { home, instances };
    top.installs = sdks;
    raw.sdk = top;
  });
  return {
    file: target.file,
    scope: target.scope,
    sdk: { name: input.name, home, instances },
    replaced,
    discovered: found.length > 0,
    homeExists: fs.existsSync(path.resolve(expandHome(home))),
  };
}

/** The config file that defines a named SDK (project file first, then the user file). */
function sdkFile(name: string, opts: EditOptions): ConfigTarget | undefined {
  for (const scope of ["project", "user"] as const) {
    const target = configTarget(scope, opts);
    if (!fs.existsSync(target.file)) {
      continue;
    }
    const sdk = promoteShorthandSdk(migrateRaw(readRaw(target.file))).sdk;
    if (isObj(sdk) && isObj(sdk.installs) && sdk.installs[name] !== undefined) {
      return target;
    }
  }
  return undefined;
}

function unknownSdk(name: string, opts: EditOptions): AemError {
  if (name === "default" && (opts.env ?? process.env).AEM_SDK_HOME) {
    return new AemError(
      "UNKNOWN_SDK",
      'The SDK named "default" comes from the AEM_SDK_HOME environment variable, not from a config file.',
      {
        hint: "Save it under a name with `aem sdk add <name> --home $AEM_SDK_HOME`, then remove AEM_SDK_HOME from your shell profile.",
      },
    );
  }
  const known = Object.keys(
    loadConfig({ cwd: opts.cwd, env: opts.env, file: opts.file }).config.sdk.installs,
  );
  return new AemError("UNKNOWN_SDK", `No SDK "${name}" is defined in your config files.`, {
    hint:
      name === "default"
        ? 'The SDK named "default" comes from a plain sdk.home; change that setting by hand.'
        : `Configured SDKs: ${known.join(", ") || "(none)"}`,
  });
}

/** Removes a named SDK from the config (its files on disk are not touched). */
export function removeSdk(name: string, opts: EditOptions = {}): { file: string; removed: string } {
  const target = sdkFile(name, opts);
  if (!target) {
    throw unknownSdk(name, opts);
  }
  editFile(target.file, (r) => {
    promoteShorthandSdk(r);
    const sdk = r.sdk as Raw;
    const installs = sdk.installs as Raw;
    delete installs[name];
    if (Object.keys(installs).length === 0) {
      delete sdk.installs;
    }
    if (sdk.default === name) {
      delete sdk.default;
    }
  });
  return { file: target.file, removed: name };
}

/** Renames a named SDK (the key, and `sdk.default` when it points at it). Its directory is not moved. */
export function renameSdk(
  from: string,
  to: string,
  opts: EditOptions = {},
): { file: string; from: string; to: string } {
  const target = sdkFile(from, opts);
  if (!target) {
    throw unknownSdk(from, opts);
  }
  if (from === to) {
    return { file: target.file, from, to };
  }
  if (loadConfig({ cwd: opts.cwd, env: opts.env, file: opts.file }).config.sdk.installs[to]) {
    throw new AemError("ALREADY_EXISTS", `An SDK named "${to}" already exists.`);
  }
  editFile(target.file, (r) => {
    promoteShorthandSdk(r);
    const sdk = r.sdk as Raw;
    // rebuild so the SDK keeps its place in the file
    sdk.installs = Object.fromEntries(
      Object.entries(sdk.installs as Raw).map(([k, v]) => [k === from ? to : k, v]),
    );
    if (sdk.default === from) {
      sdk.default = to;
    }
  });
  return { file: target.file, from, to };
}

/** Sets (or with undefined clears) an SDK's colour tag. */
export function setSdkColor(
  name: string,
  color: TagColorName | undefined,
  opts: EditOptions = {},
): { file: string; color?: TagColorName } {
  const target = sdkFile(name, opts);
  if (!target) {
    throw unknownSdk(name, opts);
  }
  editFile(target.file, (r) => {
    promoteShorthandSdk(r);
    const def = ((r.sdk as Raw).installs as Record<string, Raw>)[name]!;
    if (color) {
      def.color = color;
    } else {
      delete def.color;
    }
  });
  return { file: target.file, ...(color ? { color } : {}) };
}

/** Sets (or with undefined clears) an instance's colour tag, in whichever file defines it. */
export function setInstanceColor(
  sdk: string | undefined,
  instance: string,
  color: TagColorName | undefined,
  opts: EditOptions = {},
): { file: string; color?: TagColorName } {
  const effective = loadConfig({ cwd: opts.cwd, env: opts.env, file: opts.file, sdk }).config;
  const name = sdk ?? effective.selectedSdk;
  if (!effective.sdk.instances[instance]) {
    throw new AemError("UNKNOWN_INSTANCE", `Unknown instance "${instance}".`, {
      hint: `Configured instances: ${Object.keys(effective.sdk.instances).join(", ") || "(none)"}`,
    });
  }
  const target = (name ? sdkFile(name, opts) : undefined) ?? configTarget("project", opts);
  editFile(target.file, (r) => {
    if (name) {
      promoteShorthandSdk(r);
    }
    const top = isObj(r.sdk) ? r.sdk : {};
    const holder =
      name && isObj(top.installs) && isObj(top.installs[name]) ? (top.installs[name] as Raw) : top;
    const instances = isObj(holder.instances)
      ? holder.instances
      : Object.fromEntries(
          Object.entries(effective.sdk.instances).map(([n, i]) => [
            n,
            { port: i.port, ...(i.debugPort ? { debugPort: i.debugPort } : {}) },
          ]),
        );
    const inst = (isObj(instances[instance]) ? instances[instance] : {}) as Raw;
    if (color) {
      inst.color = color;
    } else {
      delete inst.color;
    }
    instances[instance] = inst;
    holder.instances = instances;
    r.sdk = top;
  });
  return { file: target.file, ...(color ? { color } : {}) };
}

/**
 * Renames an instance of an SDK. The instance's directory under the SDK home is renamed too, so
 * the instance must not be running (and a half-started one is refused by the caller's status check).
 */
export function renameInstance(
  sdk: string | undefined,
  from: string,
  to: string,
  opts: EditOptions = {},
): { file: string; from: string; to: string; movedDirectory: boolean } {
  const effective = loadConfig({ cwd: opts.cwd, env: opts.env, file: opts.file, sdk }).config;
  const name = sdk ?? effective.selectedSdk;
  if (!effective.sdk.instances[from]) {
    throw new AemError("UNKNOWN_INSTANCE", `Unknown instance "${from}".`);
  }
  if (effective.sdk.instances[to]) {
    throw new AemError("ALREADY_EXISTS", `Instance "${to}" already exists.`);
  }
  const target = (name ? sdkFile(name, opts) : undefined) ?? configTarget("project", opts);
  let movedDirectory = false;
  const dirOf = (n: string) => path.join(effective.sdk.home, n);
  if (effective.sdk.home && fs.existsSync(dirOf(from))) {
    if (fs.existsSync(dirOf(to))) {
      throw new AemError("ALREADY_EXISTS", `${dirOf(to)} already exists.`);
    }
    fs.renameSync(dirOf(from), dirOf(to));
    movedDirectory = true;
  }
  try {
    editFile(target.file, (r) => {
      if (name) {
        promoteShorthandSdk(r);
      }
      const top = isObj(r.sdk) ? r.sdk : {};
      const holder =
        name && isObj(top.installs) && isObj(top.installs[name])
          ? (top.installs[name] as Raw)
          : top;
      const instances = isObj(holder.instances)
        ? holder.instances
        : Object.fromEntries(
            Object.entries(effective.sdk.instances).map(([n, i]) => [
              n,
              { port: i.port, ...(i.debugPort ? { debugPort: i.debugPort } : {}) },
            ]),
          );
      holder.instances = Object.fromEntries(
        Object.entries(instances).map(([k, v]) => [k === from ? to : k, v]),
      );
      r.sdk = top;
    });
  } catch (e) {
    if (movedDirectory) {
      fs.renameSync(dirOf(to), dirOf(from)); // keep config and disk consistent
    }
    throw e;
  }
  return { file: target.file, from, to, movedDirectory };
}

// ---------------------------------------------------------------- rename / colour for environments

/** Renames an environment: its key, defaultEnvironment, its stored credential and its trust. */
export function renameEnvironment(
  from: string,
  to: string,
  opts: EditOptions = {},
): { file: string; scope: ConfigScope; from: string; to: string; movedCredential: boolean } {
  const effective = loadConfig({ cwd: opts.cwd, env: opts.env, file: opts.file }).config;
  if (effective.environments[to]) {
    throw new AemError("ALREADY_EXISTS", `Environment "${to}" already exists.`);
  }
  for (const scope of ["user", "project"] as const) {
    const target = configTarget(scope, opts);
    const raw = fs.existsSync(target.file) ? readRaw(target.file) : {};
    if (!isObj(raw.environments) || !isObj(raw.environments[from])) {
      continue;
    }
    editFile(target.file, (r) => {
      r.environments = Object.fromEntries(
        Object.entries(r.environments as Raw).map(([k, v]) => [k === from ? to : k, v]),
      );
      if (r.defaultEnvironment === from) {
        r.defaultEnvironment = to;
      }
    });
    const env = opts.env ?? process.env;
    const movedCredential = new CredentialStore(env).rename(from, to);
    renameTrust(from, to, env);
    return { ...target, from, to, movedCredential };
  }
  throw new AemError(
    "UNKNOWN_ENVIRONMENT",
    `Environment "${from}" is not defined in a config file.`,
    {
      hint: "`aem env list` shows what is configured. The local instances cannot be renamed here.",
    },
  );
}

/** Sets (or with undefined clears) an environment's colour tag. */
export function setEnvironmentColor(
  name: string,
  color: TagColorName | undefined,
  opts: EditOptions = {},
): { file: string; scope: ConfigScope; color?: TagColorName } {
  for (const scope of ["user", "project"] as const) {
    const target = configTarget(scope, opts);
    const raw = fs.existsSync(target.file) ? readRaw(target.file) : {};
    if (!isObj(raw.environments) || !isObj(raw.environments[name])) {
      continue;
    }
    editFile(target.file, (r) => {
      const env = (r.environments as Record<string, Raw>)[name]!;
      if (color) {
        env.color = color;
      } else {
        delete env.color;
      }
    });
    return { ...target, ...(color ? { color } : {}) };
  }
  throw new AemError(
    "UNKNOWN_ENVIRONMENT",
    `Environment "${name}" is not defined in a config file.`,
  );
}

/** Chooses (or with undefined clears) the SDK commands use when none is given. */
export function setDefaultSdk(
  name: string | undefined,
  opts: EditOptions & { scope?: ConfigScope } = {},
): { file: string; default?: string } {
  if (name !== undefined) {
    const known = Object.keys(
      loadConfig({ cwd: opts.cwd, env: opts.env, file: opts.file }).config.sdk.installs,
    );
    if (!known.includes(name)) {
      throw new AemError("UNKNOWN_SDK", `Unknown SDK "${name}".`, {
        hint: `Configured SDKs: ${known.join(", ") || "(none)"}`,
      });
    }
  }
  const target = configTarget(opts.scope ?? "user", opts);
  editFile(target.file, (raw) => {
    const sdk = isObj(raw.sdk) ? raw.sdk : {};
    if (name === undefined) {
      delete sdk.default;
    } else {
      sdk.default = name;
    }
    raw.sdk = sdk;
  });
  return { file: target.file, ...(name ? { default: name } : {}) };
}

export interface SdkEnvEdit {
  /** Variables to set. */
  set?: Record<string, string>;
  /** Variables to remove. */
  unset?: string[];
  /** Dotenv file (relative to the SDK directory); "" removes it. */
  envFile?: string;
  /** Edit one instance's variables instead of the whole SDK's. */
  instance?: string;
}

const ENV_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Sets or removes environment variables (and the dotenv file) of an SDK, or of one of its instances. */
export function editSdkEnv(
  sdk: string,
  edit: SdkEnvEdit,
  opts: EditOptions = {},
): { file: string; env: Record<string, string>; envFile?: string } {
  const target = sdkFile(sdk, opts);
  if (!target) {
    throw unknownSdk(sdk, opts);
  }
  for (const name of [...Object.keys(edit.set ?? {}), ...(edit.unset ?? [])]) {
    if (!ENV_VAR_RE.test(name)) {
      throw new AemError("USAGE", `"${name}" is not a valid environment variable name.`);
    }
  }
  let result: { env: Record<string, string>; envFile?: string } = { env: {} };
  editFile(target.file, (r) => {
    promoteShorthandSdk(r);
    const def = ((r.sdk as Raw).installs as Record<string, Raw>)[sdk]!;
    let holder = def;
    if (edit.instance) {
      const instances = isObj(def.instances) ? def.instances : undefined;
      if (!instances || !isObj(instances[edit.instance])) {
        throw new AemError("UNKNOWN_INSTANCE", `SDK "${sdk}" has no instance "${edit.instance}".`, {
          hint: `Configured instances: ${Object.keys(instances ?? {}).join(", ") || "(none)"}`,
        });
      }
      holder = instances[edit.instance] as Raw;
    }
    const env = (isObj(holder.env) ? holder.env : {}) as Record<string, string>;
    Object.assign(env, edit.set);
    for (const n of edit.unset ?? []) {
      delete env[n];
    }
    if (Object.keys(env).length > 0) {
      holder.env = env;
    } else {
      delete holder.env;
    }
    if (edit.envFile !== undefined) {
      if (edit.envFile) {
        holder.envFile = edit.envFile;
      } else {
        delete holder.envFile;
      }
    }
    result = {
      env,
      ...(typeof holder.envFile === "string" ? { envFile: holder.envFile } : {}),
    };
  });
  return { file: target.file, ...result };
}

// ---------------------------------------------------------------- content sets

export interface SaveContentSetInput {
  name: string;
  /** Default: the project file, so the definition is shared with the team through git. */
  scope?: ConfigScope;
  description?: string;
  /** Default source / target environment of the set. An empty string clears it. */
  from?: string;
  to?: string;
  /** Regexes of paths to leave out. These replace the existing list. */
  exclude?: string[];
  /** Sync in packages of this many direct children per path (0 clears it). */
  split?: number;
  /** Work on this part (created if missing) instead of the set itself. */
  part?: {
    name: string;
    description?: string;
    from?: string;
    to?: string;
    exclude?: string[];
    split?: number;
  };
  addPaths?: string[];
  removePaths?: string[];
}

export interface SaveContentSetResult extends ConfigTarget {
  name: string;
  part?: string;
  created: boolean;
  paths: string[];
}

const setPartKeys = ["description", "from", "to"] as const;

/**
 * Creates a content set or changes one: its defaults, and the paths of a part (or of the set, when
 * it has no parts). Adding a part to a set that lists `paths` directly moves those into a part
 * named "all" first.
 */
export function saveContentSet(
  input: SaveContentSetInput,
  opts: EditOptions = {},
): SaveContentSetResult {
  const target = configTarget(input.scope ?? "project", opts);
  let created = false;
  let paths: string[] = [];
  editFile(target.file, (raw) => {
    const sets = isObj(raw.contentSets) ? raw.contentSets : {};
    created = !isObj(sets[input.name]);
    const set: Raw = isObj(sets[input.name]) ? (sets[input.name] as Raw) : {};
    const assign = (o: Raw, key: string, v: string | undefined) => {
      if (v === undefined) {
        return;
      }
      if (v === "") {
        delete o[key];
      } else {
        o[key] = v;
      }
    };
    for (const k of setPartKeys) {
      assign(set, k, input[k]);
    }
    if (input.exclude) {
      set.exclude = input.exclude;
    }
    const assignSplit = (o: Raw, n: number | undefined) => {
      if (n === undefined) {
        return;
      }
      if (n === 0) {
        delete o.split;
      } else {
        o.split = n;
      }
    };
    assignSplit(set, input.split);
    const add = (input.addPaths ?? []).filter(Boolean);
    const drop = new Set(input.removePaths ?? []);
    const merge = (cur: unknown): string[] =>
      [...new Set([...(Array.isArray(cur) ? (cur as string[]) : []), ...add])].filter(
        (p) => !drop.has(p),
      );
    if (input.part) {
      const parts: Raw = isObj(set.parts) ? set.parts : {};
      if (Array.isArray(set.paths) && set.paths.length) {
        parts.all = { paths: set.paths };
      }
      delete set.paths;
      const part: Raw = isObj(parts[input.part.name]) ? (parts[input.part.name] as Raw) : {};
      for (const k of setPartKeys) {
        assign(part, k, input.part[k]);
      }
      if (input.part.exclude) {
        part.exclude = input.part.exclude;
      }
      assignSplit(part, input.part.split);
      part.paths = merge(part.paths);
      paths = part.paths as string[];
      parts[input.part.name] = part;
      set.parts = parts;
    } else {
      if (isObj(set.parts) && Object.keys(set.parts).length) {
        if (add.length || drop.size) {
          throw new AemError(
            "USAGE",
            `Content set "${input.name}" has parts; say which part to change.`,
            { hint: `Parts: ${Object.keys(set.parts).join(", ")}` },
          );
        }
      } else {
        set.paths = merge(set.paths);
        paths = set.paths as string[];
        delete set.parts;
      }
    }
    sets[input.name] = set;
    raw.contentSets = sets;
  });
  return {
    ...target,
    name: input.name,
    ...(input.part ? { part: input.part.name } : {}),
    created,
    paths,
  };
}

/** Removes a content set, or one of its parts (removing the last part removes the set). */
export function removeContentSet(
  name: string,
  opts: EditOptions & { scope?: ConfigScope; part?: string } = {},
): ConfigTarget & { removed: "set" | "part" } {
  for (const scope of opts.scope ? [opts.scope] : (["project", "user"] as const)) {
    const target = configTarget(scope, opts);
    const raw = fs.existsSync(target.file) ? readRaw(target.file) : {};
    const sets = raw.contentSets;
    if (!isObj(sets) || !isObj(sets[name])) {
      continue;
    }
    let removed: "set" | "part" = "set";
    editFile(target.file, (r) => {
      const all = r.contentSets as Raw;
      const set = all[name] as Raw;
      if (opts.part) {
        const parts = isObj(set.parts) ? set.parts : {};
        if (!(opts.part in parts)) {
          throw new AemError("USAGE", `Content set "${name}" has no part "${opts.part}".`, {
            hint: `Parts: ${Object.keys(parts).join(", ") || "(none)"}`,
          });
        }
        delete parts[opts.part];
        if (Object.keys(parts).length) {
          removed = "part";
          return;
        }
      }
      delete all[name];
    });
    return { ...target, removed };
  }
  throw new AemError(
    "UNKNOWN_CONTENT_SET",
    `Content set "${name}" is not defined in a config file.`,
    {
      hint: "`aem content set list` shows what is configured.",
    },
  );
}
