import * as path from "node:path";
import { AemError } from "../errors.js";
import { userConfigDir, type Config } from "../config.js";
import { readJsonIfExists, writeFileAtomic } from "../fsx.js";
import { normalizeJcrPaths } from "../jcr.js";
import { connect } from "../remote/environments.js";
import { SlingRepository } from "../remote/repository.js";
import {
  planContentSync,
  syncContent,
  type ContentOptions,
  type SyncPlan,
  type SyncResult,
} from "./sync.js";

/** One part of a content set with everything resolved: the effective source, target and excludes. */
export interface ResolvedPart {
  name: string;
  description?: string;
  paths: string[];
  exclude: string[];
  /** Children per package when the part is synced in several packages (see `split` in the config). */
  split?: number;
  /** Undefined when neither the part nor the set says where to pull from. */
  from?: string;
  to: string;
}

export interface ResolvedSet {
  name: string;
  description?: string;
  parts: ResolvedPart[];
}

/** The implicit part name of a set that lists `paths` directly. */
export const DEFAULT_PART = "all";

function resolveOne(config: Config, name: string): ResolvedSet {
  const set = config.contentSets[name];
  if (!set) {
    throw new AemError("UNKNOWN_CONTENT_SET", `No content set named "${name}".`, {
      hint: `Content sets: ${Object.keys(config.contentSets).join(", ") || "(none; add one with `aem content set add`)"}`,
      details: { contentSet: name, configured: Object.keys(config.contentSets) },
    });
  }
  const parts =
    set.paths.length > 0
      ? { [DEFAULT_PART]: { paths: set.paths, exclude: [] as string[] } }
      : set.parts;
  return {
    name,
    ...(set.description ? { description: set.description } : {}),
    parts: Object.entries(parts).map(([partName, p]) => {
      const part = p as {
        description?: string;
        paths: string[];
        exclude: string[];
        from?: string;
        to?: string;
        split?: number;
      };
      const split = part.split ?? set.split;
      const from = part.from ?? set.from;
      return {
        name: partName,
        ...(part.description ? { description: part.description } : {}),
        paths: normalizeJcrPaths(part.paths),
        exclude: [...set.exclude, ...part.exclude],
        ...(split ? { split } : {}),
        ...(from ? { from } : {}),
        to: part.to ?? set.to ?? "local",
      };
    }),
  };
}

export function listContentSets(config: Config): ResolvedSet[] {
  return Object.keys(config.contentSets).map((n) => resolveOne(config, n));
}

export function getContentSet(config: Config, name: string): ResolvedSet {
  return resolveOne(config, name);
}

// ---- when each part was last installed on this machine ------------------------------------------

export interface SetRun {
  /** ISO time of the last attempt. */
  at: string;
  ok: boolean;
  from: string;
  to: string;
  bytes?: number;
  durationMs?: number;
  error?: string;
  /** ISO time of the last successful install, when the last attempt failed. */
  lastOkAt?: string;
}

type RunState = Record<string, SetRun>;

const stateFile = (env: NodeJS.ProcessEnv = process.env) =>
  path.join(userConfigDir(env), "content-sets.json");

/** Makes the state for one project distinct from another project's set of the same name. */
export function runKey(projectKey: string, set: string, part: string): string {
  return `${path.resolve(projectKey)}\u0000${set}\u0000${part}`;
}

/** Last attempt per part of a set, as recorded on this machine (not shared with the team). */
export function lastRuns(
  projectKey: string,
  set: ResolvedSet,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, SetRun | undefined> {
  const state = readJsonIfExists<RunState>(stateFile(env)) ?? {};
  return Object.fromEntries(
    set.parts.map((p) => [p.name, state[runKey(projectKey, set.name, p.name)]]),
  );
}

function record(
  projectKey: string,
  set: string,
  parts: string[],
  run: SetRun,
  env: NodeJS.ProcessEnv,
): void {
  try {
    const state = readJsonIfExists<RunState>(stateFile(env)) ?? {};
    for (const p of parts) {
      const k = runKey(projectKey, set, p);
      const prev = state[k];
      state[k] = run.ok
        ? run
        : {
            ...run,
            ...(prev?.ok
              ? { lastOkAt: prev.at }
              : prev?.lastOkAt
                ? { lastOkAt: prev.lastOkAt }
                : {}),
          };
    }
    writeFileAtomic(stateFile(env), JSON.stringify(state, null, 2) + "\n", 0o600);
  } catch {
    /* a read-only home must not fail a sync that worked */
  }
}

// ---- running a set ----------------------------------------------------------------------------

export interface SetRunInput {
  /** Only these parts (default: all). */
  parts?: string[];
  /** Override the source for every selected part. */
  from?: string;
  /** Override the target for every selected part. */
  to?: string;
}

export interface SetGroup {
  from: string;
  to: string;
  parts: string[];
  paths: string[];
  exclude: string[];
  /** Children per package when this group is synced in several packages; see `splitChunks`. */
  split?: number;
  plan: SyncPlan;
}

export interface SetPlan {
  name: string;
  groups: SetGroup[];
}

function selectParts(set: ResolvedSet, wanted?: string[]): ResolvedPart[] {
  if (!wanted?.length) {
    return set.parts;
  }
  const known = set.parts.map((p) => p.name);
  const bad = wanted.filter((w) => !known.includes(w));
  if (bad.length) {
    throw new AemError("USAGE", `Content set "${set.name}" has no part named ${bad.join(", ")}.`, {
      hint: `Parts: ${known.join(", ")}`,
      details: { parts: known },
    });
  }
  return set.parts.filter((p) => wanted.includes(p.name));
}

/**
 * Parts that go between the same two environments with the same excludes share one package (one
 * download, one rollback package), so a set is as few syncs as possible.
 */
function groupParts(set: ResolvedSet, input: SetRunInput): Omit<SetGroup, "plan">[] {
  const groups = new Map<string, Omit<SetGroup, "plan">>();
  for (const p of selectParts(set, input.parts)) {
    const from = input.from ?? p.from;
    const to = input.to ?? p.to;
    if (!from) {
      throw new AemError("USAGE", `Content set "${set.name}", part "${p.name}" has no source.`, {
        hint: 'Set "from" on the set or the part, or pass --from.',
      });
    }
    const key = JSON.stringify([from, to, p.exclude, p.split ?? null]);
    const g = groups.get(key) ?? {
      from,
      to,
      parts: [],
      paths: [],
      exclude: p.exclude,
      ...(p.split ? { split: p.split } : {}),
    };
    g.parts.push(p.name);
    g.paths.push(...p.paths);
    groups.set(key, g);
  }
  return [...groups.values()].map((g) => ({ ...g, paths: normalizeJcrPaths(g.paths) }));
}

/** One package of a split group: some paths and the excludes that apply to them. */
export interface SyncChunk {
  paths: string[];
  exclude: string[];
}

const escapeRe = (p: string) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Cuts paths into packages: the node of each path itself (its properties, without descendants),
 * then its direct children, `perPackage` of them in each package. `childrenOf` lists a path's
 * children (the source's repository over HTTP). A path with no children is one package.
 */
export async function splitChunks(
  paths: readonly string[],
  exclude: readonly string[],
  perPackage: number,
  childrenOf: (path: string) => Promise<string[]>,
): Promise<SyncChunk[]> {
  const selves: string[] = [];
  const kids: string[] = [];
  for (const p of paths) {
    const children = await childrenOf(p);
    if (!children.length) {
      kids.push(p);
      continue;
    }
    selves.push(p);
    kids.push(...children);
  }
  const chunks: SyncChunk[] = [];
  if (selves.length) {
    chunks.push({
      paths: selves,
      exclude: [...exclude, `^(?:${selves.map(escapeRe).join("|")})/.+`],
    });
  }
  for (let i = 0; i < kids.length; i += perPackage) {
    chunks.push({ paths: kids.slice(i, i + perPackage), exclude: [...exclude] });
  }
  return chunks;
}

/** What running the set would do. Contacts no server. */
export function planContentSet(
  config: Config,
  name: string,
  input: SetRunInput = {},
  opts: ContentOptions = {},
  noBackup = false,
): SetPlan {
  const set = getContentSet(config, name);
  return {
    name,
    groups: groupParts(set, input).map((g) => ({
      ...g,
      plan: planContentSync(
        config,
        { paths: g.paths, from: g.from, to: g.to, exclude: g.exclude },
        opts,
        noBackup,
      ),
    })),
  };
}

export interface SetSyncOptions extends SetRunInput {
  confirm?: boolean;
  confirmEnv?: string;
  noBackup?: boolean;
  keepPackages?: boolean;
  acHandling?: string;
  /** Identifies the project for "last installed" (its config file). Default: the working directory. */
  projectKey?: string;
}

export interface SetSyncResult {
  name: string;
  results: (SyncResult & {
    parts: string[];
    /** How many packages the sync was cut into. */ packages: number;
  })[];
}

/**
 * Syncs the selected parts of a set. Stops at the first failing sync (earlier ones stay installed)
 * and records every attempt, so "last installed" survives. All of the safety rules of `syncContent`
 * apply to each sync (write access, confirmation, protected targets, rollback package).
 */
export async function syncContentSet(
  config: Config,
  name: string,
  input: SetSyncOptions = {},
  opts: ContentOptions = {},
): Promise<SetSyncResult> {
  const plan = planContentSet(config, name, input, opts, input.noBackup);
  const projectKey = input.projectKey ?? process.cwd();
  const env = opts.env ?? process.env;
  const results: SetSyncResult["results"] = [];
  for (const g of plan.groups) {
    opts.onProgress?.(`${g.parts.join(", ")}: ${g.from} -> ${g.to}`);
    const chunks: SyncChunk[] = g.split
      ? await splitChunks(g.paths, g.exclude, g.split, async (p) => {
          const src = connect(config, g.from, opts);
          return (await new SlingRepository(src.http).ls(p)).children.map((c) => c.path);
        })
      : [{ paths: g.paths, exclude: g.exclude }];
    const done: SyncResult[] = [];
    try {
      for (const [i, chunk] of chunks.entries()) {
        if (chunks.length > 1) {
          opts.onProgress?.(`package ${i + 1} of ${chunks.length}: ${chunk.paths.length} path(s)`);
        }
        done.push(
          await syncContent(
            config,
            {
              paths: chunk.paths,
              from: g.from,
              to: g.to,
              exclude: chunk.exclude,
              confirm: input.confirm,
              confirmEnv: input.confirmEnv,
              noBackup: input.noBackup,
              keepPackages: input.keepPackages,
              acHandling: input.acHandling,
            },
            opts,
          ),
        );
      }
    } catch (e) {
      // a refused sync (read-only target, missing confirmation) is not an install attempt
      const code = (e as { code?: string }).code;
      if (
        code !== "CONFIRMATION_REQUIRED" &&
        code !== "READ_ONLY_ENVIRONMENT" &&
        code !== "CONFIRM_ENV_MISMATCH"
      ) {
        record(
          projectKey,
          name,
          g.parts,
          {
            at: new Date().toISOString(),
            ok: false,
            from: g.from,
            to: g.to,
            error: `${chunks.length > 1 ? `package ${done.length + 1} of ${chunks.length}: ` : ""}${(e as Error).message}`,
          },
          env,
        );
      }
      throw e;
    }
    const total: SyncResult = {
      ...done[0]!,
      paths: g.paths,
      bytes: done.reduce((n, r) => n + r.bytes, 0),
      durationMs: done.reduce((n, r) => n + r.durationMs, 0),
      ...(done.some((r) => r.backup) ? { backup: done.find((r) => r.backup)!.backup } : {}),
    };
    record(
      projectKey,
      name,
      g.parts,
      {
        at: new Date().toISOString(),
        ok: true,
        from: g.from,
        to: g.to,
        bytes: total.bytes,
        durationMs: total.durationMs,
      },
      env,
    );
    results.push({ ...total, parts: g.parts, packages: chunks.length });
  }
  return { name, results };
}

/** The key "last installed" is filed under for a loaded configuration: its most specific config file. */
export function contentSetProjectKey(sources: readonly string[], cwd = process.cwd()): string {
  return sources[sources.length - 1] ?? cwd;
}

/** "3 hours ago", "2 days ago", "just now" for an ISO time. */
export function timeAgo(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 90) {
    return "just now";
  }
  for (const [n, name] of [
    [86400, "day"],
    [3600, "hour"],
    [60, "minute"],
  ] as const) {
    if (s >= n) {
      const v = Math.floor(s / n);
      return `${v} ${name}${v === 1 ? "" : "s"} ago`;
    }
  }
  return "just now";
}
