import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { writeAudit } from "../audit.js";
import type { Config } from "../config.js";
import { AemError, toAemError } from "../errors.js";
import { isReady, type Progress } from "../instance.js";
import { listInstances } from "../config.js";
import { jcrPathFromFile, normalizeJcrPaths } from "../jcr.js";
import {
  assertWritable,
  connect,
  resolveEnvironment,
  type ConnectOptions,
  type Environment,
} from "../remote/environments.js";
import { PackMgr, zipLooksValid, type PackageFilter, type PackageInfo } from "../remote/packmgr.js";

export interface ContentOptions extends ConnectOptions {
  onProgress?: Progress;
}

export interface PathInput {
  /** JCR paths (comma/space separated strings are split). */
  paths?: string[];
  /** Files inside jcr_root whose paths should be used. */
  fromFiles?: string[];
}

export function resolveContentPaths(input: PathInput): string[] {
  const derived = (input.fromFiles ?? []).map((f) => {
    const p = jcrPathFromFile(path.resolve(f));
    if (!p) {
      throw new AemError("USAGE", `${f} is not inside a jcr_root directory.`);
    }
    return p;
  });
  return normalizeJcrPaths([...(input.paths ?? []), ...derived]);
}

const IMMUTABLE = ["/apps", "/libs", "/oak:index"];
const isCloudHost = (origin: string) => new URL(origin).hostname.endsWith(".adobeaemcloud.com");

export function buildFilters(paths: string[], exclude: string[] = []): PackageFilter[] {
  for (const re of exclude) {
    try {
      new RegExp(re);
    } catch {
      throw new AemError("USAGE", `--exclude "${re}" is not a valid regular expression.`);
    }
  }
  return paths.map((root) => ({
    root,
    rules: exclude.map((pattern) => ({ modifier: "exclude" as const, pattern })),
  }));
}

export interface SyncInput extends PathInput {
  from: string;
  to: string;
  exclude?: string[];
}

export interface SyncPlan {
  paths: string[];
  filters: PackageFilter[];
  from: { name: string; origin: string };
  to: { name: string; origin: string; access: Environment["access"]; protected: boolean };
  /** Existing content at these paths on the target is replaced. */
  overwrites: true;
  /** A rollback package of the same filter is built on the target first. */
  backup: boolean;
}

function assertNotImmutable(target: Environment, paths: string[]): void {
  if (target.kind === "remote" && isCloudHost(target.origin)) {
    const bad = paths.filter((p) => IMMUTABLE.some((i) => p === i || p.startsWith(i + "/")));
    if (bad.length) {
      throw new AemError(
        "IMMUTABLE_CONTENT",
        `${bad.join(", ")} is immutable content on AEM as a Cloud Service; Package Manager cannot install it.`,
        {
          hint: "Deploy code and /apps content through a Cloud Manager pipeline.",
          details: { paths: bad },
        },
      );
    }
  }
}

/** Describes a sync without touching the network. */
export function planContentSync(
  config: Config,
  input: SyncInput,
  opts: ContentOptions = {},
  noBackup = false,
): SyncPlan {
  const paths = resolveContentPaths(input);
  const from = resolveEnvironment(config, input.from, opts);
  const to = resolveEnvironment(config, input.to, opts);
  if (from.origin === to.origin) {
    throw new AemError("USAGE", `Source and target are the same instance (${from.origin}).`);
  }
  assertNotImmutable(to, paths);
  return {
    paths,
    filters: buildFilters(paths, input.exclude),
    from: { name: from.name, origin: from.origin },
    to: { name: to.name, origin: to.origin, access: to.access, protected: to.protected },
    overwrites: true,
    backup: to.kind === "remote" && !noBackup,
  };
}

export async function ensureReachable(config: Config, e: Environment): Promise<void> {
  if (e.kind !== "local") {
    return;
  }
  const inst = listInstances(config).find((i) => i.name === e.instance)!;
  if (!(await isReady(inst))) {
    throw new AemError("NOT_RUNNING", `Local instance "${inst.name}" is not running.`, {
      hint: `Run \`aem instance start ${inst.name}\` first.`,
    });
  }
}

const stamp = () => new Date().toISOString().replace(/\D/g, "").slice(0, 14);
const pkgName = (prefix: string) => `${prefix}-${stamp()}-${randomBytes(2).toString("hex")}`;

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "aemkit-pkg-"));
}

export interface PackageRef {
  group: string;
  name: string;
  path: string;
}

interface Built {
  pkg: PackageRef;
  mgr: PackMgr;
}

async function buildRemote(
  mgr: PackMgr,
  group: string,
  name: string,
  filters: PackageFilter[],
  say: Progress,
): Promise<Built> {
  say(`Creating package ${name} on ${mgr.label}...`);
  const p = await mgr.create(group, name);
  const pkg = { group, name, path: p };
  try {
    await mgr.setFilters(group, name, filters);
    say(`Building package on ${mgr.label}...`);
    await mgr.build(group, name);
  } catch (e) {
    await mgr.remove(p).catch(() => undefined);
    throw e;
  }
  return { pkg, mgr };
}

export interface CreatePackageInput extends PathInput {
  from: string;
  exclude?: string[];
  /** Directory for the zip (default: working directory). */
  outDir: string;
  keepRemote?: boolean;
}

export interface CreatePackageResult {
  paths: string[];
  packageName: string;
  bytes: number;
  savedTo: string;
  remoteCleaned: boolean;
}

/** Builds a package of `paths` on `from` and downloads it. */
export async function createPackage(
  config: Config,
  input: CreatePackageInput,
  opts: ContentOptions = {},
): Promise<CreatePackageResult> {
  const say = opts.onProgress ?? (() => undefined);
  const paths = resolveContentPaths(input);
  const { environment, http } = connect(config, input.from, opts);
  await ensureReachable(config, environment);
  const mgr = new PackMgr(http);
  const name = pkgName("aemkit");
  fs.mkdirSync(input.outDir, { recursive: true });
  const savedTo = path.resolve(input.outDir, `${name}.zip`);
  let built: Built | undefined;
  let remoteCleaned = false;
  try {
    built = await buildRemote(
      mgr,
      config.content.group,
      name,
      buildFilters(paths, input.exclude),
      say,
    );
    say("Downloading package...");
    const bytes = await mgr.download(
      config.content.group,
      name,
      savedTo,
      config.content.maxPackageMb * 1048576,
    );
    if (!zipLooksValid(savedTo)) {
      fs.rmSync(savedTo, { force: true });
      throw new AemError("REMOTE_ERROR", `${environment.name} did not return a valid package zip.`);
    }
    return { paths, packageName: name, bytes, savedTo, remoteCleaned: false };
  } finally {
    if (built && !input.keepRemote) {
      remoteCleaned = await mgr.remove(built.pkg.path).then(
        () => true,
        () => false,
      );
    }
    void remoteCleaned;
  }
}

export interface InstallPackageInput {
  to: string;
  file: string;
  /** Upload, ask Package Manager what installing would do, then delete the upload. Changes nothing. */
  dryRun?: boolean;
  /** Upload only. */
  noInstall?: boolean;
  acHandling?: string;
  confirm?: boolean;
  confirmEnv?: string;
  keepPackage?: boolean;
}

export interface InstallPackageResult {
  target: string;
  bytes: number;
  installed: boolean;
  packagePath: string;
  remoteCleaned: boolean;
  /** Set for a dry run: Package Manager's report of what would happen. */
  dryRun?: { report: string };
}

/** Uploads (and installs) an existing zip on `to`. */
async function installPackageRaw(
  config: Config,
  input: InstallPackageInput,
  opts: ContentOptions = {},
): Promise<InstallPackageResult> {
  const say = opts.onProgress ?? (() => undefined);
  const { environment, http } = connect(config, input.to, opts);
  assertWritable(
    environment,
    input.dryRun
      ? { confirm: true, confirmEnv: environment.name, what: "Dry-run install" }
      : { ...input, what: `Install ${path.basename(input.file)}, replacing existing content` },
  );
  const file = path.resolve(input.file);
  if (!fs.existsSync(file) || !zipLooksValid(file)) {
    throw new AemError("INVALID_ARCHIVE", `${file} is not a package zip.`);
  }
  const bytes = fs.statSync(file).size;
  if (bytes > config.content.maxPackageMb * 1048576) {
    throw new AemError(
      "LIMIT_EXCEEDED",
      `${file} is larger than content.maxPackageMb (${config.content.maxPackageMb} MiB).`,
    );
  }
  await ensureReachable(config, environment);
  const mgr = new PackMgr(http);
  say(`Uploading to ${environment.name}...`);
  const packagePath = await mgr.upload(file, path.basename(file));
  if (input.dryRun) {
    say("Asking Package Manager for a dry run...");
    try {
      const report = await mgr.dryRun(packagePath);
      return {
        target: environment.name,
        bytes,
        installed: false,
        packagePath,
        remoteCleaned: false,
        dryRun: { report },
      };
    } finally {
      // Always remove the upload: a dry run leaves nothing behind.
      await mgr.remove(packagePath).catch(() => undefined);
    }
  }
  try {
    if (!input.noInstall) {
      say("Installing...");
      await mgr.install(packagePath, input.acHandling);
    }
  } finally {
    // An uploaded-only package is the point of --no-install, so it is kept.
  }
  let remoteCleaned = false;
  if (!input.noInstall && !input.keepPackage) {
    remoteCleaned = await mgr.remove(packagePath).then(
      () => true,
      () => false,
    );
  }
  return {
    target: environment.name,
    bytes,
    installed: !input.noInstall,
    packagePath,
    remoteCleaned,
  };
}

export interface SyncOptions extends SyncInput {
  confirm?: boolean;
  confirmEnv?: string;
  noBackup?: boolean;
  keepPackages?: boolean;
  acHandling?: string;
}

export interface SyncResult {
  from: string;
  to: string;
  paths: string[];
  packageName: string;
  bytes: number;
  installed: boolean;
  backup?: PackageRef;
  cleanup: { source: boolean; target: boolean };
  durationMs: number;
}

/**
 * Builds a package on `from`, downloads it to a private temp file, uploads and installs it on `to`.
 * Temporary packages are removed from both sides, even on failure. Remote targets get a rollback
 * package of the same filter first (kept).
 */
async function syncContentRaw(
  config: Config,
  input: SyncOptions,
  opts: ContentOptions = {},
): Promise<SyncResult> {
  const t0 = Date.now();
  const say = opts.onProgress ?? (() => undefined);
  const plan = planContentSync(config, input, opts, input.noBackup);
  const src = connect(config, input.from, opts);
  const dst = connect(config, input.to, opts);
  assertWritable(dst.environment, {
    confirm: input.confirm,
    confirmEnv: input.confirmEnv,
    what: `Replace content at ${plan.paths.join(", ")}`,
  });
  await ensureReachable(config, src.environment);
  await ensureReachable(config, dst.environment);
  const source = new PackMgr(src.http);
  const target = new PackMgr(dst.http);
  const group = config.content.group;
  const name = pkgName("aemkit");
  const dir = tempDir();
  const zip = path.join(dir, `${name}.zip`);
  let sourcePkg: PackageRef | undefined;
  let targetPath: string | undefined;
  let backup: PackageRef | undefined;
  const cleanup = { source: true, target: true };
  try {
    if (plan.backup) {
      const b = await buildRemote(target, group, pkgName("aemkit-backup"), plan.filters, say);
      backup = b.pkg;
      say(`Rollback package kept on ${dst.environment.name}: ${backup.group}/${backup.name}`);
    }
    sourcePkg = (await buildRemote(source, group, name, plan.filters, say)).pkg;
    say("Downloading package...");
    const bytes = await source
      .download(group, name, zip, config.content.maxPackageMb * 1048576)
      .catch((e: unknown) => {
        if (e instanceof AemError && e.code === "LIMIT_EXCEEDED") {
          throw new AemError("LIMIT_EXCEEDED", e.message, {
            hint: `The package is bigger than content.maxPackageMb (${config.content.maxPackageMb} MiB). Cut it into smaller pieces: in a content set, give the part \`"split": 10\` (its direct children, 10 per package) or move paths into separate parts; or raise content.maxPackageMb.`,
            details: e.details,
          });
        }
        throw e;
      });
    if (!zipLooksValid(zip)) {
      throw new AemError(
        "REMOTE_ERROR",
        `${src.environment.name} did not return a valid package zip.`,
      );
    }
    say(`Uploading ${formatBytes(bytes)} to ${dst.environment.name}...`);
    targetPath = await target.upload(zip, `${name}.zip`);
    say("Installing...");
    await target.install(targetPath, input.acHandling);
    return {
      from: src.environment.name,
      to: dst.environment.name,
      paths: plan.paths,
      packageName: name,
      bytes,
      installed: true,
      ...(backup ? { backup } : {}),
      cleanup,
      durationMs: Date.now() - t0,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    if (!input.keepPackages) {
      if (sourcePkg) {
        cleanup.source = await source.remove(sourcePkg.path).then(
          () => true,
          () => false,
        );
      }
      if (targetPath) {
        cleanup.target = await target.remove(targetPath).then(
          () => true,
          () => false,
        );
      }
    }
  }
}

export async function listPackages(
  config: Config,
  env: string,
  input: { all?: boolean },
  opts: ContentOptions = {},
): Promise<{ environment: string; packages: PackageInfo[] }> {
  const { environment, http } = connect(config, env, opts);
  await ensureReachable(config, environment);
  const packages = await new PackMgr(http).list(input.all ? undefined : config.content.group);
  return { environment: environment.name, packages };
}

async function removePackageRaw(
  config: Config,
  env: string,
  input: { group: string; name: string; confirm?: boolean; confirmEnv?: string },
  opts: ContentOptions = {},
): Promise<{ environment: string; removed: string }> {
  const { environment, http } = connect(config, env, opts);
  assertWritable(environment, { ...input, what: `Delete package ${input.group}/${input.name}` });
  await ensureReachable(config, environment);
  const mgr = new PackMgr(http);
  await mgr.remove(mgr.pkgPath(input.group, input.name));
  return { environment: environment.name, removed: `${input.group}/${input.name}` };
}

function formatBytes(n: number): string {
  return n >= 1048576
    ? `${(n / 1048576).toFixed(1)} MiB`
    : n >= 1024
      ? `${(n / 1024).toFixed(0)} KiB`
      : `${n} bytes`;
}

const failure = (e: unknown) => ({ outcome: "failed" as const, error: toAemError(e).code });

async function audited<T>(
  entry: { action: string; environments: string[]; targets: string[] },
  opts: ContentOptions,
  fn: () => Promise<T>,
): Promise<T> {
  const t0 = Date.now();
  try {
    const r = await fn();
    writeAudit({ ...entry, outcome: "ok", durationMs: Date.now() - t0 }, opts.env);
    return r;
  } catch (e) {
    // Refusals before anything happened (read-only, missing confirmation) are not writes.
    const code = toAemError(e).code;
    if (
      !["CONFIRMATION_REQUIRED", "CONFIRM_ENV_MISMATCH", "READ_ONLY_ENVIRONMENT"].includes(code)
    ) {
      writeAudit({ ...entry, ...failure(e), durationMs: Date.now() - t0 }, opts.env);
    }
    throw e;
  }
}

export async function syncContent(
  config: Config,
  input: SyncOptions,
  opts: ContentOptions = {},
): Promise<SyncResult> {
  return audited(
    {
      action: "content.sync",
      environments: [input.from, input.to],
      targets: resolveContentPaths(input),
    },
    opts,
    () => syncContentRaw(config, input, opts),
  );
}

export async function installPackage(
  config: Config,
  input: InstallPackageInput,
  opts: ContentOptions = {},
): Promise<InstallPackageResult> {
  const r = () => installPackageRaw(config, input, opts);
  return input.dryRun
    ? r()
    : audited(
        {
          action: input.noInstall ? "package.upload" : "package.install",
          environments: [input.to],
          targets: [path.basename(input.file)],
        },
        opts,
        async () => r(),
      );
}

export async function removePackage(
  config: Config,
  env: string,
  input: { group: string; name: string; confirm?: boolean; confirmEnv?: string },
  opts: ContentOptions = {},
): Promise<{ environment: string; removed: string }> {
  return audited(
    { action: "package.remove", environments: [env], targets: [`${input.group}/${input.name}`] },
    opts,
    async () => removePackageRaw(config, env, input, opts),
  );
}

export interface RestorePackageInput {
  group: string;
  name: string;
  /** Ask Package Manager what installing would do; change nothing. */
  dryRun?: boolean;
  acHandling?: string;
  confirm?: boolean;
  confirmEnv?: string;
}

export interface RestorePackageResult {
  environment: string;
  restored: string;
  dryRun?: { report: string };
}

/**
 * Installs a package that already exists on `env`, typically the `aemkit-backup-…` rollback
 * package that `content sync` leaves on a remote target. Replaces the content in its filters.
 */
export async function restorePackage(
  config: Config,
  env: string,
  input: RestorePackageInput,
  opts: ContentOptions = {},
): Promise<RestorePackageResult> {
  const { environment, http } = connect(config, env, opts);
  assertWritable(
    environment,
    input.dryRun
      ? { confirm: true, confirmEnv: environment.name, what: "Dry-run restore" }
      : {
          ...input,
          what: `Restore package ${input.group}/${input.name}, replacing the content in its filters`,
        },
  );
  const run = async (): Promise<RestorePackageResult> => {
    await ensureReachable(config, environment);
    const mgr = new PackMgr(http);
    const all = await mgr.list();
    const found = all.find((p) => p.group === input.group && p.name === input.name);
    if (!found) {
      throw new AemError(
        "NOT_FOUND",
        `No package ${input.group}/${input.name} on ${environment.name}.`,
        {
          hint: `List them with: aem content package ls ${environment.name} --all`,
          details: { available: all.map((p) => `${p.group}/${p.name}`).slice(0, 50) },
        },
      );
    }
    const pkgPath = found.path || mgr.pkgPath(input.group, input.name);
    if (input.dryRun) {
      return {
        environment: environment.name,
        restored: `${input.group}/${input.name}`,
        dryRun: { report: await mgr.dryRun(pkgPath) },
      };
    }
    await mgr.install(pkgPath, input.acHandling);
    return { environment: environment.name, restored: `${input.group}/${input.name}` };
  };
  return input.dryRun
    ? run()
    : audited(
        {
          action: "package.restore",
          environments: [env],
          targets: [`${input.group}/${input.name}`],
        },
        opts,
        async () => run(),
      );
}
