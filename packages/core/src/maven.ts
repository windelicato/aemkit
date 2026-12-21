import * as fs from "node:fs";
import * as path from "node:path";
import { XMLParser } from "fast-xml-parser";
import type { Config } from "./config.js";
import { AemError } from "./errors.js";
import { run, which } from "./exec.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- parsed POM XML is untyped */
const parser = new XMLParser({ isArray: (name) => ["module", "profile", "plugin"].includes(name) });

function parsePom(file: string): any | undefined {
  try {
    return parser.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

export const AEM_PROFILES = [
  "autoInstallSinglePackage",
  "autoInstallPackage",
  "autoInstallBundle",
] as const;
export type AemProfile = (typeof AEM_PROFILES)[number];

export interface MavenModule {
  dir: string;
  /** Path relative to the project root, "/" separated; "" for the root. */
  path: string;
  artifactId: string;
  isRoot: boolean;
  profile?: AemProfile;
  children: MavenModule[];
}

const hasProfile = (pom: any, id: string): boolean =>
  (pom?.project?.profiles?.profile ?? []).some((p: any) => p?.id === id);
const pluginsOf = (pom: any): any[] => pom?.project?.build?.plugins?.plugin ?? [];

export function detectProfile(pom: any, parentPom: any, isRoot: boolean): AemProfile | undefined {
  if (isRoot || hasProfile(pom, "autoInstallSinglePackage")) {
    return "autoInstallSinglePackage";
  }
  const contentPackage =
    pom?.project?.packaging === "content-package" &&
    pluginsOf(pom).some((p) =>
      ["content-package-maven-plugin", "filevault-package-maven-plugin"].includes(p?.artifactId),
    );
  if (hasProfile(pom, "autoInstallPackage") || contentPackage) {
    return "autoInstallPackage";
  }
  if (
    hasProfile(parentPom, "autoInstallBundle") &&
    pluginsOf(pom).some((p) => p?.artifactId === "sling-maven-plugin")
  ) {
    return "autoInstallBundle";
  }
  return undefined;
}

function loadModule(
  dir: string,
  root: string,
  parentPom: any,
  pom: any,
  seen: Set<string>,
): MavenModule {
  seen.add(dir);
  const children: MavenModule[] = [];
  for (const name of pom?.project?.modules?.module ?? []) {
    const childDir = path.resolve(dir, String(name));
    const childPom = seen.has(childDir) ? undefined : parsePom(path.join(childDir, "pom.xml"));
    if (childPom) {
      children.push(loadModule(childDir, root, pom, childPom, seen));
    }
  }
  return {
    dir,
    path: path.relative(root, dir).split(path.sep).join("/"),
    artifactId: String(pom?.project?.artifactId ?? path.basename(dir)),
    isRoot: dir === root,
    profile: detectProfile(pom, parentPom, dir === root),
    children,
  };
}

const listsModule = (pom: any, name: string): boolean =>
  (pom?.project?.modules?.module ?? []).some(
    (m: unknown) => path.basename(String(m).replace(/[\\/]+$/, "")) === name,
  );

/** Root of the reactor that contains `start`: walk up while a parent pom lists the current directory as a module. */
export function findProjectRoot(start: string): string | undefined {
  let dir = path.resolve(start);
  while (!fs.existsSync(path.join(dir, "pom.xml"))) {
    const up = path.dirname(dir);
    if (up === dir) {
      return undefined;
    }
    dir = up;
  }
  for (;;) {
    const up = path.dirname(dir);
    const upPom = up !== dir ? parsePom(path.join(up, "pom.xml")) : undefined;
    if (!upPom || !listsModule(upPom, path.basename(dir))) {
      return dir;
    }
    dir = up;
  }
}

export class MavenProject {
  private constructor(readonly root: MavenModule) {}

  static load(start: string): MavenProject {
    const rootDir = findProjectRoot(start);
    const pom = rootDir && parsePom(path.join(rootDir, "pom.xml"));
    if (!rootDir || !pom) {
      throw new AemError("NO_PROJECT", `No Maven project found at or above ${start}.`, {
        hint: "Run from inside an AEM project (a directory with pom.xml) or pass --cwd.",
      });
    }
    return new MavenProject(loadModule(rootDir, rootDir, undefined, pom, new Set()));
  }

  all(): MavenModule[] {
    const out: MavenModule[] = [];
    const walk = (m: MavenModule) => {
      out.push(m);
      m.children.forEach(walk);
    };
    walk(this.root);
    return out;
  }

  /** By relative path, directory name or artifactId. `all` means the root. */
  find(name: string): MavenModule {
    const mods = this.all();
    const found =
      name === "all"
        ? this.root
        : (mods.find((m) => m.path === name) ??
          mods.find((m) => path.basename(m.dir) === name) ??
          mods.find((m) => m.artifactId === name));
    if (!found) {
      throw new AemError("UNKNOWN_MODULE", `Unknown module "${name}".`, {
        hint: `Modules: ${mods.map((m) => m.path || "(root)").join(", ")}`,
        details: { modules: mods.map((m) => m.path) },
      });
    }
    return found;
  }

  /** Deepest module containing `target` (file or directory). */
  containing(target: string): MavenModule | undefined {
    const t = path.resolve(target);
    let best: MavenModule | undefined;
    for (const m of this.all()) {
      const rel = path.relative(m.dir, t);
      if (
        !rel.startsWith("..") &&
        !path.isAbsolute(rel) &&
        (!best || m.dir.length > best.dir.length)
      ) {
        best = m;
      }
    }
    return best;
  }
}

export interface BuildOptions {
  skipTests?: boolean;
  /** Quick local build: the fast goals and arguments (maven.fastArgs) instead of the defaults. */
  fast?: boolean;
  /** Skip the AEM auto-install profile (plain build). */
  noProfile?: boolean;
  /** Extra arguments appended last. */
  extraArgs?: string[];
}

export interface BuildPlan {
  /** The project root: Maven always runs there (see planBuild). */
  cwd: string;
  command: string;
  args: string[];
  module: { path: string; artifactId: string; profile?: AemProfile };
  /** Printable form, for display only. Never execute this string. */
  display: string;
}

export function formatCommand(command: string, args: readonly string[]): string {
  return [command, ...args].map((a) => (/[\s"']/.test(a) ? JSON.stringify(a) : a)).join(" ");
}

export function planBuild(
  project: MavenProject,
  mod: MavenModule,
  config: Config,
  opts: BuildOptions = {},
): BuildPlan {
  const wrapperName = process.platform === "win32" ? "mvnw.cmd" : "mvnw";
  const wrapper = path.join(project.root.dir, wrapperName);
  const own = config.maven.modules[mod.isRoot ? "all" : mod.path] ?? {};
  const fast = opts.fast === true;
  const goals = fast
    ? (own.fastGoals ?? config.maven.fastGoals ?? own.goals ?? config.maven.goals)
    : (own.goals ?? config.maven.goals);
  const args = [...config.maven.args, ...(own.args ?? []), ...goals];
  // Always run from the project root and pick the module with -pl: relative paths in
  // .mvn/maven.config (for example `-gs .mvn/settings.xml`) resolve against the working
  // directory, so they only work from the root.
  if (!mod.isRoot) {
    args.push("-pl", mod.path);
  }
  if (!opts.noProfile && mod.profile) {
    args.push(`-P${mod.profile}`);
  }
  if (fast) {
    args.push(...config.maven.fastArgs, ...(own.fastArgs ?? []));
  } else if (
    opts.skipTests ||
    own.skipTests ||
    (own.skipTests !== false && config.maven.skipTests)
  ) {
    args.push("-DskipTests");
  }
  args.push(...(opts.extraArgs ?? []));
  const command = fs.existsSync(wrapper) ? wrapper : config.maven.bin || "mvn";
  return {
    cwd: project.root.dir,
    command,
    args,
    module: {
      path: mod.path,
      artifactId: mod.artifactId,
      ...(mod.profile ? { profile: mod.profile } : {}),
    },
    display: formatCommand(command, args),
  };
}

/** Throws MAVEN_NOT_FOUND unless the command in the plan (mvnw, a configured path, or mvn on PATH) exists. */
export function assertMavenAvailable(plan: { command: string }, env = process.env): void {
  if (which(plan.command, env)) {
    return;
  }
  const configured = plan.command !== "mvn";
  throw new AemError(
    "MAVEN_NOT_FOUND",
    configured
      ? `Maven (${plan.command}) does not exist or is not executable.`
      : "Maven (mvn) is not on PATH and the project has no mvnw.",
    {
      hint: configured
        ? "Fix maven.bin (or the aem.maven.bin setting), or clear it to use mvn from PATH."
        : "Install Maven (https://maven.apache.org/download.cgi), set maven.bin to its mvn executable, or add the Maven wrapper to the project.",
    },
  );
}

export interface BuildResult {
  exitCode: number;
  plan: BuildPlan;
}

export async function executeBuild(
  plan: BuildPlan,
  opts: { inherit?: boolean; signal?: AbortSignal; onOutput?: (s: string) => void } = {},
): Promise<BuildResult> {
  assertMavenAvailable(plan);
  const r = await run(plan.command, plan.args, {
    cwd: plan.cwd,
    inherit: opts.inherit,
    signal: opts.signal,
    onStdout: opts.onOutput,
    onStderr: opts.onOutput,
  });
  return { exitCode: r.code ?? 1, plan };
}
