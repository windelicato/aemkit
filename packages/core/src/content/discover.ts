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
  /**
   * Content paths the project's source code mentions (Java, HTL, JavaScript, JSON, XML ...), grouped
   * by site/folder. Finds experience fragments, content fragments and assets the code relies on
   * that no filter covers; each still has to be checked on the source before it goes into a set.
   */
  references: ContentReference[];
}

export interface ContentReference {
  /** The site or folder the mentions share, for example /content/experience-fragments/acme. */
  path: string;
  kind: "experience-fragment" | "asset" | "tag" | "config" | "page";
  /** How many source files mention it. */
  files: number;
  /** Up to three of those files and one full path found, relative to the project root. */
  examples: { file: string; path: string }[];
  /** True when a vault filter already covers it. */
  covered: boolean;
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
  return { filters, appIds, candidates, references: discoverReferences(root, filters) };
}

const SCAN_EXT = /\.(java|js|jsx|ts|tsx|html|htl|xml|json|ya?ml|properties|cfg|config|txt|sh)$/i;
const MAX_FILES = 5000;
const MAX_BYTES = 512 * 1024;
const PATH_RE = /\/(?:content|conf)(?:\/[A-Za-z0-9_:.~-]+)+/g;

function* walkSources(dir: string, root: string, depth = 0): Generator<string> {
  if (depth > 12) {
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
    if (e.isDirectory()) {
      // Under a package's jcr_root only /apps is code; everything else there is the content itself.
      const inRoot = path.basename(dir) === "jcr_root";
      if (!SKIP.has(e.name) && (!inRoot || e.name === "apps")) {
        yield* walkSources(full, root, depth + 1);
      }
    } else if (e.isFile() && SCAN_EXT.test(e.name) && e.name !== "filter.xml") {
      yield full;
    }
  }
}

/** Reduces a full path to the site or folder it belongs to, with the kind of content. */
export function referenceRoot(p: string): Pick<ContentReference, "path" | "kind"> | undefined {
  const seg = p.split("/").filter(Boolean);
  const [top, second] = seg;
  if (top === "conf") {
    return seg.length >= 2 ? { path: `/conf/${second}`, kind: "config" } : undefined;
  }
  if (second === "dam") {
    return seg.length >= 3 ? { path: `/content/dam/${seg[2]}`, kind: "asset" } : undefined;
  }
  if (second === "experience-fragments") {
    return seg.length >= 3
      ? { path: `/content/experience-fragments/${seg[2]}`, kind: "experience-fragment" }
      : undefined;
  }
  if (second === "cq:tags") {
    return seg.length >= 3 ? { path: `/content/cq:tags/${seg[2]}`, kind: "tag" } : undefined;
  }
  return second ? { path: `/content/${second}`, kind: "page" } : undefined;
}

/** Scans the project's source files for repository paths under /content and /conf. */
export function discoverReferences(projectDir: string, filters: FilterRoot[]): ContentReference[] {
  const root = path.resolve(projectDir);
  const byRoot = new Map<string, ContentReference & { seen: Set<string> }>();
  let n = 0;
  for (const file of walkSources(root, root)) {
    if (++n > MAX_FILES) {
      break;
    }
    let text = "";
    try {
      if (fs.statSync(file).size > MAX_BYTES) {
        continue;
      }
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const rel = path.relative(root, file).split(path.sep).join("/");
    for (const m of text.matchAll(PATH_RE)) {
      const full = m[0].replace(/[.:]+$/, "");
      const r = referenceRoot(full);
      if (!r) {
        continue;
      }
      let ref = byRoot.get(r.path);
      if (!ref) {
        ref = { ...r, files: 0, examples: [], covered: false, seen: new Set() };
        byRoot.set(r.path, ref);
      }
      if (!ref.seen.has(rel)) {
        ref.seen.add(rel);
        ref.files++;
        if (ref.examples.length < 3) {
          ref.examples.push({ file: rel, path: full });
        }
      }
    }
  }
  const covers = (p: string) =>
    filters.some((f) => f.kind !== "code" && (p === f.root || p.startsWith(`${f.root}/`)));
  return [...byRoot.values()]
    .map(({ seen: _seen, ...r }) => ({ ...r, covered: covers(r.path) }))
    .sort((a, b) => b.files - a.files || a.path.localeCompare(b.path));
}
