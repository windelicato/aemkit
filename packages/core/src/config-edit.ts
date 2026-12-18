import * as fs from "node:fs";
import * as path from "node:path";
import {
  CONFIG_FILE_NAME,
  findUp,
  loadConfig,
  parseConfig,
  userConfigDir,
  type AuthConfig,
  type Config,
} from "./config.js";
import { AemError } from "./errors.js";
import { writeFileAtomic } from "./fsx.js";
import { CredentialStore } from "./remote/credentials.js";
import { validateRemoteUrl } from "./remote/environments.js";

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

/** The file an edit goes to: the user-level file, or the nearest aem.config.json (created in `cwd` if none). */
export function configTarget(scope: ConfigScope, opts: EditOptions = {}): ConfigTarget {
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
  const raw = readRaw(file);
  mutate(raw);
  parseConfig(raw, file); // throws CONFIG_INVALID with every problem; nothing is written then
  writeFileAtomic(file, JSON.stringify(raw, null, 2) + "\n");
}

// ---------------------------------------------------------------- environments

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
}

export interface AddInstanceResult {
  file: string;
  instance: { name: string; port: number; debugPort?: number };
  /** True when the SDK has to be installed for it (`aem sdk install`). */
  installNeeded: true;
}

/** Adds a local instance to the project's aem.config.json (created if there is none). */
export function addInstance(input: AddInstanceInput, opts: EditOptions = {}): AddInstanceResult {
  const target = configTarget("project", opts);
  const effective = loadConfig({ cwd: opts.cwd, env: opts.env, file: opts.file }).config;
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
    const sdk = isObj(raw.sdk) ? raw.sdk : {};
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
    raw.sdk = sdk;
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

// ---------------------------------------------------------------- per-project SDK

export interface SdkPorts {
  author: { port: number; debugPort: number };
  publish: { port: number; debugPort: number };
}

/**
 * Author and publish ports that collide with nothing in `used` (HTTP and debug ports of other
 * SDKs). The first project gets the usual 4502/4503 and 5005/5006; later ones are shifted by 10.
 */
export function suggestPorts(used: Iterable<number> = []): SdkPorts {
  const taken = new Set(used);
  for (let shift = 0; shift < 500; shift += 10) {
    const p = [4502, 4503, 5005, 5006].map((n) => n + shift);
    if (p.every((n) => !taken.has(n))) {
      return {
        author: { port: p[0]!, debugPort: p[2]! },
        publish: { port: p[1]!, debugPort: p[3]! },
      };
    }
  }
  throw new AemError("LIMIT_EXCEEDED", "No free port range found for another SDK.");
}

export interface SetupProjectSdkInput {
  /** Where this project's instances live, e.g. ~/aem-sdk/my-project. */
  home: string;
  ports?: SdkPorts;
  /** Replace an sdk.home that is already set in the file. */
  force?: boolean;
}

/**
 * Gives a project its own SDK: writes `sdk.home` and author/publish ports into the aem.config.json
 * in `cwd` (created if needed), keeping everything else in the file. Each project can then run
 * its own SDK version side by side with the others, as long as the ports differ.
 */
export function setupProjectSdk(
  input: SetupProjectSdkInput,
  opts: { cwd: string; env?: NodeJS.ProcessEnv },
): { file: string; home: string; ports: SdkPorts } {
  const file = path.join(path.resolve(opts.cwd), CONFIG_FILE_NAME);
  const ports = input.ports ?? suggestPorts();
  const home = input.home.trim();
  if (!home) {
    throw new AemError("USAGE", "Give the directory for this project's SDK (sdk.home).");
  }
  editFile(file, (raw) => {
    const sdk = isObj(raw.sdk) ? raw.sdk : {};
    if (sdk.home && !input.force) {
      throw new AemError(
        "ALREADY_EXISTS",
        `${file} already sets sdk.home to ${String(sdk.home)}.`,
        {
          hint: "Pass --force to replace it.",
        },
      );
    }
    // Replacing only the directory keeps instances the user already customised.
    if (!sdk.home || !isObj(sdk.instances)) {
      sdk.instances = {
        author: { port: ports.author.port, debugPort: ports.author.debugPort },
        publish: { port: ports.publish.port, debugPort: ports.publish.debugPort },
      };
    }
    sdk.home = home;
    raw.sdk = sdk;
  });
  return { file, home, ports };
}
