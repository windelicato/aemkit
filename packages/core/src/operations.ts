/**
 * High-level operations shared by every front end (CLI, MCP server, VS Code). Each takes plain
 * input, returns JSON-serialisable data, and reports progress through a callback. None of them
 * print, prompt, or exit.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { renameInstance } from "./config-edit.js";
import { selectInstances, withSdk, type Config, type InstanceConfig } from "./config.js";
import { AemError, toAemError, type SerializedError } from "./errors.js";
import {
  getStatus,
  layout,
  instanceLogFiles,
  instanceUrl,
  readInstanceLogTail,
  startInstance,
  stopInstance,
  waitUntilReady,
  type InstanceStatus,
  type Progress,
  type StartResult,
  type StopResult,
} from "./instance.js";
import { MavenProject, executeBuild, planBuild, type BuildPlan } from "./maven.js";
import { planCreateProject, type CreateProjectPlan } from "./project.js";
import { run } from "./exec.js";
import { installSdk, type InstallOptions } from "./sdk.js";

export interface Hooks {
  onProgress?: Progress;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export interface ItemResult<T> {
  name: string;
  ok: boolean;
  data?: T;
  error?: SerializedError;
}

export interface MultiResult<T> {
  ok: boolean;
  results: ItemResult<T>[];
}

/** Runs `fn` for every target, collecting per-target success or failure instead of stopping at the first error. */
async function eachInstance<T>(
  config: Config,
  names: readonly string[] | undefined,
  fn: (inst: InstanceConfig) => Promise<T>,
  { parallel = false } = {},
): Promise<MultiResult<T>> {
  const targets = selectInstances(config, names);
  const one = async (inst: InstanceConfig): Promise<ItemResult<T>> => {
    try {
      return { name: inst.name, ok: true, data: await fn(inst) };
    } catch (e) {
      return { name: inst.name, ok: false, error: toAemError(e).toJSON() };
    }
  };
  const results = parallel ? await Promise.all(targets.map(one)) : await sequential(targets, one);
  return { ok: results.every((r) => r.ok), results };
}

async function sequential<A, R>(items: A[], fn: (a: A) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (const i of items) {
    out.push(await fn(i));
  }
  return out;
}

/** Summarises a failed MultiResult as one error whose code is the first failure's (so exit codes stay meaningful). */
export function failureOf(r: MultiResult<unknown>): AemError | undefined {
  if (r.ok) {
    return undefined;
  }
  const failed = r.results.filter((x) => !x.ok);
  const first = failed[0]!.error!;
  const message =
    failed.length === 1 && r.results.length === 1
      ? first.message
      : failed.length === 1
        ? `${failed[0]!.name}: ${first.message}`
        : `${failed.length} of ${r.results.length} instances failed: ${failed.map((f) => f.name).join(", ")}`;
  return new AemError(first.code, message, {
    ...(first.hint ? { hint: first.hint } : {}),
    details: { failed: failed.map((f) => f.name) },
  });
}

export async function instanceList(
  config: Config,
  names?: string[],
): Promise<{ instances: InstanceStatus[] }> {
  const targets = selectInstances(config, names);
  return { instances: await Promise.all(targets.map((i) => getStatus(config, i))) };
}

export interface StartInput {
  names?: string[];
  debug?: boolean;
  /** Wait until the login page answers (default true). */
  wait?: boolean;
  timeoutMs?: number;
}

export type StartData = StartResult & { ready: boolean; elapsedMs?: number; url: string };

export async function instanceStart(
  config: Config,
  input: StartInput,
  hooks: Hooks = {},
): Promise<MultiResult<StartData>> {
  const wait = input.wait !== false;
  await stopOtherSdks(config, hooks);
  const started = await eachInstance(config, input.names, async (inst) => {
    const r = await startInstance(config, inst, {
      debug: input.debug,
      onProgress: hooks.onProgress,
      env: hooks.env,
    });
    return { ...r, ready: false, url: instanceUrl(inst) } as StartData;
  });
  if (!wait) {
    return started;
  }
  // Wait for every instance that actually launched, in parallel, then merge outcomes.
  const waited = await Promise.all(
    started.results.map(async (item): Promise<ItemResult<StartData>> => {
      if (!item.ok) {
        return item;
      }
      const inst = selectInstances(config, [item.name])[0]!;
      try {
        const w = await waitUntilReady(config, inst, {
          timeoutMs: input.timeoutMs,
          signal: hooks.signal,
          onProgress: hooks.onProgress,
        });
        return { ...item, data: { ...item.data!, ready: true, elapsedMs: w.elapsedMs } };
      } catch (e) {
        return { name: item.name, ok: false, data: item.data, error: toAemError(e).toJSON() };
      }
    }),
  );
  return { ok: waited.every((r) => r.ok), results: waited };
}

export async function instanceStop(
  config: Config,
  input: { names?: string[]; timeoutMs?: number },
  hooks: Hooks = {},
): Promise<MultiResult<StopResult>> {
  return eachInstance(config, input.names, (inst) =>
    stopInstance(config, inst, {
      timeoutMs: input.timeoutMs,
      onProgress: hooks.onProgress,
      env: hooks.env,
    }),
  );
}

export async function instanceRestart(
  config: Config,
  input: StartInput,
  hooks: Hooks = {},
): Promise<MultiResult<StartData>> {
  const stopped = await instanceStop(config, { names: input.names }, hooks);
  const failed = stopped.results.filter((r) => !r.ok).map((r) => r.name);
  const names = selectInstances(config, input.names)
    .map((i) => i.name)
    .filter((n) => !failed.includes(n));
  const started = names.length
    ? await instanceStart(config, { ...input, names }, hooks)
    : { ok: true, results: [] as ItemResult<StartData>[] };
  const results = [
    ...stopped.results.filter((r) => !r.ok).map((r) => ({ ...r }) as ItemResult<StartData>),
    ...started.results,
  ];
  return { ok: results.every((r) => r.ok), results };
}

export async function instanceWait(
  config: Config,
  input: { names?: string[]; timeoutMs?: number },
  hooks: Hooks = {},
): Promise<MultiResult<{ ready: true; elapsedMs: number }>> {
  return eachInstance(
    config,
    input.names,
    async (inst) => ({
      ready: true as const,
      ...(await waitUntilReady(config, inst, {
        timeoutMs: input.timeoutMs,
        signal: hooks.signal,
        onProgress: hooks.onProgress,
      })),
    }),
    { parallel: true },
  );
}

export type LogsResult =
  | { instance: string; files: string[] }
  | { instance: string; file: string; lines: string[]; truncated: boolean };

export function instanceLogs(
  config: Config,
  input: { name: string; file?: string; lines?: number; list?: boolean },
): LogsResult {
  const inst = selectInstances(config, [input.name])[0]!;
  if (input.list) {
    return { instance: inst.name, files: instanceLogFiles(config, inst) };
  }
  const lines = Math.min(Math.max(input.lines ?? 100, 0), 10_000);
  const t = readInstanceLogTail(config, inst, input.file ?? "error.log", lines);
  return { instance: inst.name, file: t.file, lines: t.lines, truncated: t.truncated };
}

export interface BuildInput {
  cwd: string;
  /** Module path, directory, or artifactId; "all" for the root. Default: the module containing cwd. */
  module?: string;
  skipTests?: boolean;
  /** Quick local build (maven.fastGoals / maven.fastArgs). */
  fast?: boolean;
  noProfile?: boolean;
  dryRun?: boolean;
  extraArgs?: string[];
}

export interface BuildData {
  plan: BuildPlan;
  executed: boolean;
  exitCode?: number;
}

export function planBuildFor(config: Config, input: BuildInput): BuildPlan {
  const project = MavenProject.load(input.cwd);
  const mod = input.module
    ? project.find(input.module)
    : (project.containing(input.cwd) ?? project.root);
  return planBuild(project, mod, config, input);
}

export async function build(
  config: Config,
  input: BuildInput,
  hooks: Hooks & { inherit?: boolean; onOutput?: (s: string) => void } = {},
): Promise<BuildData> {
  const plan = planBuildFor(config, input);
  if (input.dryRun) {
    return { plan, executed: false };
  }
  const r = await executeBuild(plan, {
    inherit: hooks.inherit,
    signal: hooks.signal,
    onOutput: hooks.onOutput,
  });
  if (r.exitCode !== 0) {
    throw new AemError("COMMAND_FAILED", `Maven exited with code ${r.exitCode}.`, {
      details: { exitCode: r.exitCode, command: plan.display },
    });
  }
  return { plan, executed: true, exitCode: 0 };
}

export interface CreateProjectInput {
  title: string;
  package: string;
  /** Directory to create the project in (default: cwd). */
  dir: string;
  dryRun?: boolean;
}

export interface CreateProjectData {
  plan: CreateProjectPlan;
  dir: string;
  executed: boolean;
}

export async function createProject(
  config: Config,
  input: CreateProjectInput,
  hooks: Hooks & { inherit?: boolean; onOutput?: (s: string) => void } = {},
): Promise<CreateProjectData> {
  const plan = planCreateProject(config, { title: input.title, package: input.package });
  const dir = path.resolve(input.dir);
  if (input.dryRun) {
    return { plan, dir, executed: false };
  }
  if (fs.existsSync(path.join(dir, input.package))) {
    throw new AemError("ALREADY_EXISTS", `${path.join(dir, input.package)} already exists.`, {
      hint: "Choose another package name or directory.",
    });
  }
  fs.mkdirSync(dir, { recursive: true });
  const r = await run(plan.command, plan.args, {
    cwd: dir,
    inherit: hooks.inherit,
    signal: hooks.signal,
    onStdout: hooks.onOutput,
    onStderr: hooks.onOutput,
  });
  if (r.code !== 0) {
    throw new AemError("COMMAND_FAILED", `Maven exited with code ${r.code}.`, {
      details: { exitCode: r.code },
    });
  }
  return { plan, dir, executed: true };
}

// ---------------------------------------------------------------- named SDKs

export interface SdkSummary {
  name: string;
  home: string;
  /** Colour tag from the config. */
  color?: string;
  /** The SDK the commands use right now. */
  selected: boolean;
  /** running when any instance is, starting when none is but one is booting, else stopped. */
  state: "running" | "starting" | "stopped";
  instances: InstanceStatus[];
}

/** Every configured SDK with the state of its instances. */
export async function sdkList(config: Config): Promise<{ sdks: SdkSummary[] }> {
  const sdks = await Promise.all(
    Object.keys(config.sdk.installs)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }))
      .map(async (name): Promise<SdkSummary> => {
        const c = withSdk(config, name);
        const instances = await Promise.all(selectInstances(c).map((i) => getStatus(c, i)));
        const running = instances.some((i) => i.state === "running");
        const starting = instances.some((i) => i.state === "starting" || i.state === "stopping");
        return {
          name,
          home: c.sdk.home,
          ...(config.sdk.installs[name]?.color ? { color: config.sdk.installs[name]!.color } : {}),
          selected: config.selectedSdk === name,
          state: running ? "running" : starting ? "starting" : "stopped",
          instances,
        };
      }),
  );
  // The same port in two SDKs: only the one that owns the running process is running.
  const owned = new Set(
    sdks.flatMap((x) => x.instances.filter((i) => i.pid !== undefined).map((i) => i.port)),
  );
  for (const x of sdks) {
    for (const i of x.instances) {
      if (i.state === "running" && i.pid === undefined && owned.has(i.port)) {
        i.state = "stopped";
        i.managed = true;
        i.portBusy = true;
      }
    }
    const running = x.instances.some((i) => i.state === "running");
    x.state = running
      ? "running"
      : x.instances.some((i) => i.state === "starting" || i.state === "stopping")
        ? "starting"
        : "stopped";
  }
  return { sdks };
}

/**
 * Stops the instances of every other SDK that are running or starting, so the selected one has
 * its ports and memory to itself. Returns the SDK names that were stopped. No-op when
 * `sdk.exclusive` is false or only one SDK exists.
 */
export async function stopOtherSdks(
  config: Config,
  hooks: { onProgress?: Progress } = {},
): Promise<string[]> {
  if (!config.sdk.exclusive || Object.keys(config.sdk.installs).length < 2 || !config.selectedSdk) {
    return [];
  }
  const stopped: string[] = [];
  for (const name of Object.keys(config.sdk.installs)) {
    if (name === config.selectedSdk) {
      continue;
    }
    const c = withSdk(config, name);
    const live = (await Promise.all(selectInstances(c).map((i) => getStatus(c, i)))).filter(
      (s) => s.managed && (s.state === "running" || s.state === "starting"),
    );
    if (!live.length) {
      continue;
    }
    hooks.onProgress?.(`Stopping SDK "${name}" first (${live.map((s) => s.name).join(", ")})`);
    await instanceStop(c, { names: live.map((s) => s.name) }, { onProgress: hooks.onProgress });
    stopped.push(name);
  }
  return stopped;
}

/** Renames an instance (config entry and directory). Refused while it is running or starting. */
export async function instanceRename(
  config: Config,
  input: { from: string; to: string },
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; file?: string } = {},
): Promise<{ file: string; from: string; to: string; movedDirectory: boolean }> {
  const [inst] = selectInstances(config, [input.from]);
  const status = await getStatus(config, inst!);
  if (status.state !== "stopped" && status.state !== "crashed") {
    throw new AemError("ALREADY_RUNNING", `Instance "${input.from}" is ${status.state}.`, {
      hint: "Stop it first; its directory is renamed along with it.",
    });
  }
  return renameInstance(config.selectedSdk, input.from, input.to, opts);
}

export interface SdkUpdateResult {
  instances: { name: string; jar: string; previousJar: string; previousForms: string[] }[];
}

/**
 * Updates the installed instances of the selected SDK from a new quickstart (and Forms add-on)
 * zip. The instances must be stopped. The old jar (and any old Forms add-on) is moved to
 * `<instance>/.aemkit/previous/`, so the update can be undone by moving it back. The repository
 * is not touched: AEM upgrades it itself the next time the instance starts.
 */
export async function sdkUpdate(
  config: Config,
  opts: Pick<InstallOptions, "quickstart" | "forms" | "instances" | "onProgress">,
): Promise<SdkUpdateResult> {
  const say = opts.onProgress ?? (() => undefined);
  const targets = selectInstances(config, opts.instances).filter((i) =>
    fs.existsSync(layout(config, i).jar),
  );
  if (targets.length === 0) {
    throw new AemError("NOT_INSTALLED", "No installed instance to update.", {
      hint: "Install the SDK first with `aem sdk install --quickstart <zip>`.",
    });
  }
  for (const inst of targets) {
    const s = await getStatus(config, inst);
    if (s.state !== "stopped" && s.state !== "crashed") {
      throw new AemError("ALREADY_RUNNING", `Instance "${inst.name}" is ${s.state}.`, {
        hint: "Stop the instances before updating the SDK.",
        details: { instance: inst.name, state: s.state },
      });
    }
  }
  const moved: { name: string; from: string; to: string }[] = [];
  const result: SdkUpdateResult = { instances: [] };
  try {
    for (const inst of targets) {
      const l = layout(config, inst);
      const prev = path.join(l.stateDir, "previous");
      fs.mkdirSync(prev, { recursive: true });
      const previousJar = path.join(prev, l.jarName);
      fs.rmSync(previousJar, { force: true });
      fs.renameSync(l.jar, previousJar);
      moved.push({ name: inst.name, from: l.jar, to: previousJar });
      const previousForms: string[] = [];
      if (opts.forms && fs.existsSync(l.installDir)) {
        for (const f of fs
          .readdirSync(l.installDir)
          .filter((n) => /^aem-forms-addon-.*\.far$/.test(n))) {
          const to = path.join(prev, f);
          fs.rmSync(to, { force: true });
          fs.renameSync(path.join(l.installDir, f), to);
          moved.push({ name: inst.name, from: path.join(l.installDir, f), to });
          previousForms.push(to);
        }
      }
      result.instances.push({ name: inst.name, jar: l.jar, previousJar, previousForms });
    }
    await installSdk(config, {
      quickstart: opts.quickstart,
      forms: opts.forms,
      instances: targets.map((t) => t.name),
      force: true,
      onProgress: say,
    });
  } catch (e) {
    for (const m of moved.reverse()) {
      // put the old files back, so a failed update leaves the instance as it was
      fs.rmSync(m.from, { force: true });
      fs.renameSync(m.to, m.from);
    }
    throw e;
  }
  say(
    "Updated. AEM upgrades the repository when the instance starts; the old jar is kept in .aemkit/previous.",
  );
  return result;
}
