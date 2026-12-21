import * as fs from "node:fs";
import * as path from "node:path";

/** What a content package filter of the project says about a repository path. */
export type PathKind =
  /** /apps, /libs, /oak:index: code, deployed through the build or Cloud Manager, never pulled */
  | "code"
  /** /conf: configuration and templates; mutable, usually worth pulling */
  | "config"
  /** everything else (/content, /home, /var ...): content */
  | "content";

export interface FilterRoot {
  /** Directory of the module the filter belongs to, relative to the project root. */
  module: string;
  /** The filter.xml, relative to the project root. */
  file: string;
  root: string;
  mode: string;
  kind: PathKind;
  includes: string[];
  excludes: string[];
}

export interface DiscoveredContent {
  /** Every `<filter root>` of every vault filter.xml in the project. */
  filters: FilterRoot[];
  /** Names found under /apps (for example `acme` from /apps/acme/components): the project's app ids. */
  appIds: string[];
  /**
   * Repository paths the project conventionally keeps its content in, from its app ids. These are
   * guesses: check each exists on the source (`crx_stat`) before putting it in a content set.
   */
  candidates: { path: string; reason: string }[];
}

export function classify(root: string): PathKind {
  if (/^\/(apps|libs|oak:index)(\/|$)/.test(root)) {
    return "code";
  }
  return /^\/conf(\/|$)/.test(root) ? "config" : "content";
}

const SKIP = new Set(["node_modules", "target", ".git", ".idea", ".vscode", "dist"]);

function* findFilters(dir: string, depth = 0): Generator<string> {
  if (depth > 8) {
    return;
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory() && !SKIP.has(e.name)) {
      yield* findFilters(full, depth + 1);
    } else if (
      e.isFile() &&
      e.name === "filter.xml" &&
      path.basename(path.dirname(full)) === "vault"
    ) {
      yield full;
    }
  }
}

const attr = (tag: string, name: string): string | undefined =>
  new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`).exec(tag)?.[1];

/** Reads the filter roots of a vault filter.xml (a simple scan, not a full XML parser). */
export function parseFilterXml(xml: string): Omit<FilterRoot, "module" | "file">[] {
  const out: Omit<FilterRoot, "module" | "file">[] = [];
  const re = /<filter\b([^>]*?)(?:\/>|>([\s\S]*?)<\/filter>)/g;
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    const root = attr(m[1] ?? "", "root");
    if (!root || !root.startsWith("/")) {
      continue;
    }
    const body = m[2] ?? "";
    const rules = (kind: "include" | "exclude") =>
      [...body.matchAll(new RegExp(`<${kind}\\b([^>]*?)/?>`, "g"))]
        .map((r) => attr(r[1] ?? "", "pattern"))
        .filter((p): p is string => p !== undefined);
    out.push({
      root: root.replace(/(.)\/+$/, "$1"),
      mode: attr(m[1] ?? "", "mode") ?? "replace",
      kind: classify(root),
      includes: rules("include"),
      excludes: rules("exclude"),
    });
  }
  return out;
}

/**
 * Finds the repository paths a Maven/content-package project cares about, from its vault filters.
 * Read-only and offline: the starting point for a content set, which still has to be checked
 * against the source environment.
 */
export function discoverContentPaths(projectDir: string): DiscoveredContent {
  const root = path.resolve(projectDir);
  const filters: FilterRoot[] = [];
  for (const file of findFilters(root)) {
    const rel = path.relative(root, file);
    // <module>/src/main/content/META-INF/vault/filter.xml (or <module>/META-INF/vault/filter.xml)
    const module =
      path
        .dirname(rel)
        .split(path.sep)
        .join("/")
        .replace(/\/?(src\/main\/content\/)?META-INF\/vault$/, "") || ".";
    let xml = "";
    try {
      xml = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const f of parseFilterXml(xml)) {
      filters.push({
        module: module.split("/src/main/")[0] ?? module,
        file: rel.split(path.sep).join("/"),
        ...f,
      });
    }
  }
  const appIds = [
    ...new Set(
      filters
        .map((f) => /^\/apps\/([^/]+)/.exec(f.root)?.[1])
        .filter(
          (a): a is string =>
            !!a && !/^(sling|cq|dam|wcm|granite|fd|core|msm|commerce|social)$|-packages$/.test(a),
        ),
    ),
  ].sort();
  const seen = new Set(filters.filter((f) => f.kind !== "code").map((f) => f.root));
  const candidates: DiscoveredContent["candidates"] = [];
  for (const id of appIds) {
    for (const [p, reason] of [
      [`/content/${id}`, "site pages"],
      [`/content/dam/${id}`, "assets"],
      [`/content/experience-fragments/${id}`, "experience fragments"],
      [`/content/cq:tags/${id}`, "tags"],
      [`/conf/${id}`, "templates, policies and configuration"],
      [`/content/forms/af/${id}`, "adaptive forms"],
      [`/content/dam/formsanddocuments/${id}`, "forms assets (Forms add-on)"],
    ] as const) {
      if (!seen.has(p)) {
        candidates.push({ path: p, reason: `${reason} (convention for app ${id})` });
      }
    }
  }
  return { filters, appIds, candidates };
}
