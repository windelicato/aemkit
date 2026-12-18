import type { Config } from "../config.js";
import { AemError } from "../errors.js";
import { connect, resolveEnvironment } from "../remote/environments.js";
import { hitValue, runQuery } from "../remote/querybuilder.js";
import {
  ensureReachable,
  resolveContentPaths,
  type ContentOptions,
  type PathInput,
} from "./sync.js";

export interface DiffInput extends PathInput {
  from: string;
  to: string;
  /** Most nodes to read per side and type (default 5000). */
  max?: number;
}

export interface DiffChange {
  path: string;
  /** Last-modified value on each side. */
  from?: string;
  to?: string;
}

export interface DiffResult {
  from: string;
  to: string;
  paths: string[];
  /** Exist on the source only: a sync would add them. */
  added: string[];
  /** Exist on the target only: a sync (replace mode) would delete them. */
  removed: string[];
  /** Exist on both with different last-modified dates. */
  modified: DiffChange[];
  unchanged: number;
  /** Pages and assets are compared; other node types are not. */
  compared: string[];
  /** A side had more nodes than `max`; the result is incomplete. */
  truncated: boolean;
}

const KINDS = [
  { type: "cq:Page", modified: "jcr:content/cq:lastModified" },
  { type: "dam:Asset", modified: "jcr:content/jcr:lastModified" },
] as const;

async function inventory(
  config: Config,
  env: string,
  paths: string[],
  max: number,
  opts: ContentOptions,
): Promise<{ nodes: Map<string, string>; truncated: boolean }> {
  const { environment, http } = connect(config, env, opts);
  await ensureReachable(config, environment);
  const nodes = new Map<string, string>();
  let truncated = false;
  for (const root of paths) {
    for (const kind of KINDS) {
      const r = await runQuery(http, {
        params: [
          ["path", root],
          ["type", kind.type],
          ["p.hits", "selective"],
          ["p.properties", `jcr:path ${kind.modified}`],
        ],
        all: true,
        max,
      });
      truncated ||= r.truncated;
      for (const hit of r.hits) {
        const p = String(hitValue(hit, "jcr:path") ?? hit.path ?? "");
        if (p) {
          const m = hitValue(hit, kind.modified);
          nodes.set(p, m === undefined || m === null ? "" : String(m));
        }
      }
    }
  }
  return { nodes, truncated };
}

/**
 * Compares pages and assets under `paths` on two environments, using Query Builder only (read-only,
 * works where Package Manager is blocked). Answers "what would `content sync` change?".
 */
export async function diffContent(
  config: Config,
  input: DiffInput,
  opts: ContentOptions = {},
): Promise<DiffResult> {
  const paths = resolveContentPaths(input);
  const from = resolveEnvironment(config, input.from, opts);
  const to = resolveEnvironment(config, input.to, opts);
  if (from.origin === to.origin) {
    throw new AemError("USAGE", `Both sides are the same instance (${from.origin}).`);
  }
  const max = Math.max(1, Math.min(input.max ?? 5000, 10_000));
  const [a, b] = [
    await inventory(config, input.from, paths, max, opts),
    await inventory(config, input.to, paths, max, opts),
  ];
  const added: string[] = [];
  const removed: string[] = [];
  const modified: DiffChange[] = [];
  let unchanged = 0;
  for (const [p, m] of a.nodes) {
    const other = b.nodes.get(p);
    if (other === undefined) {
      added.push(p);
    } else if (m !== other) {
      modified.push({ path: p, from: m, to: other });
    } else {
      unchanged++;
    }
  }
  for (const p of b.nodes.keys()) {
    if (!a.nodes.has(p)) {
      removed.push(p);
    }
  }
  const sort = (x: string, y: string) => x.localeCompare(y);
  return {
    from: from.name,
    to: to.name,
    paths,
    added: added.sort(sort),
    removed: removed.sort(sort),
    modified: modified.sort((x, y) => sort(x.path, y.path)),
    unchanged,
    compared: KINDS.map((k) => k.type),
    truncated: a.truncated || b.truncated,
  };
}
