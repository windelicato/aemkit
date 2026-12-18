import * as fs from "node:fs";
import { AemError } from "../errors.js";
import type { AemHttp } from "./http.js";

export type QueryParams = [string, string][];

/** Parses `a=b&c=d` (URL-decoded). */
export function parseQueryString(q: string): QueryParams {
  const out: QueryParams = [];
  for (const part of q.replace(/^\?/, "").split("&")) {
    if (!part) {
      continue;
    }
    const i = part.indexOf("=");
    if (i <= 0) {
      throw new AemError("USAGE", `Invalid query parameter "${part}" (expected key=value).`);
    }
    out.push([
      decodeURIComponent(part.slice(0, i).replace(/\+/g, " ")),
      decodeURIComponent(part.slice(i + 1).replace(/\+/g, " ")),
    ]);
  }
  return out;
}

/** `.properties` style lines (`key=value`, `#` comments) or a JSON object (arrays repeat the key). */
export function parseParamFile(text: string, name = "query file"): QueryParams {
  const t = text.replace(/^\uFEFF/, "").trim();
  if (t.startsWith("{")) {
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(t) as Record<string, unknown>;
    } catch (e) {
      throw new AemError("USAGE", `${name} is not valid JSON: ${(e as Error).message}`);
    }
    return Object.entries(j).flatMap(([k, v]) =>
      (Array.isArray(v) ? v : [v]).map((x): [string, string] => [k, String(x)]),
    );
  }
  const out: QueryParams = [];
  for (const line of t.split(/\r?\n/)) {
    const l = line.trim();
    if (!l || l.startsWith("#") || l.startsWith("!")) {
      continue;
    }
    const i = l.indexOf("=");
    if (i <= 0) {
      throw new AemError("USAGE", `${name}: invalid line "${l}" (expected key=value).`);
    }
    out.push([l.slice(0, i).trim(), l.slice(i + 1).trim()]);
  }
  return out;
}

export function readParamFile(file: string): QueryParams {
  try {
    return parseParamFile(fs.readFileSync(file, "utf8"), file);
  } catch (e) {
    if (e instanceof AemError) {
      throw e;
    }
    throw new AemError("NOT_FOUND", `Cannot read ${file}: ${(e as Error).message}`);
  }
}

export interface QueryShortcuts {
  path?: string;
  type?: string;
  fulltext?: string;
  orderBy?: string;
  props?: string[];
}

export interface QueryInput {
  params: QueryParams;
  shortcuts?: QueryShortcuts;
  /** Page size per request (default 20, or 100 with all). */
  limit?: number;
  offset?: number;
  /** Follow `more` until done or `max` hits. */
  all?: boolean;
  max?: number;
}

export const HARD_MAX_HITS = 10_000;

export function buildParams(input: QueryInput): QueryParams {
  const p: QueryParams = [...input.params];
  const has = (k: string) => p.some(([key]) => key === k);
  const s = input.shortcuts ?? {};
  if (s.path && !has("path")) {
    p.push(["path", s.path]);
  }
  if (s.type && !has("type")) {
    p.push(["type", s.type]);
  }
  if (s.fulltext && !has("fulltext")) {
    p.push(["fulltext", s.fulltext]);
  }
  if (s.orderBy && !has("orderby")) {
    p.push(["orderby", s.orderBy]);
  }
  if (s.props?.length && !has("p.properties")) {
    // Selective hits carry only the listed properties, so the path must be requested explicitly.
    const props = s.props.includes("jcr:path") ? s.props : ["jcr:path", ...s.props];
    p.push(["p.hits", "selective"], ["p.properties", props.join(" ")]);
  }
  if (p.length === 0) {
    throw new AemError("USAGE", "No query parameters given.", {
      hint: "Example: aem query stage 'path=/content&type=cq:Page&p.limit=10'",
    });
  }
  return p;
}

export interface QueryResult {
  total: number;
  more: boolean;
  offset: number;
  hits: Record<string, unknown>[];
  /** Stopped at `max` although more results exist. */
  truncated: boolean;
}

export async function runQuery(http: AemHttp, input: QueryInput): Promise<QueryResult> {
  const base = buildParams(input).filter(([k]) => k !== "p.limit" && k !== "p.offset");
  const userLimit = input.params.find(([k]) => k === "p.limit")?.[1];
  const userOffset = input.params.find(([k]) => k === "p.offset")?.[1];
  if (userLimit === "-1" || input.limit === -1) {
    throw new AemError("LIMIT_EXCEEDED", "p.limit=-1 (unlimited) is not allowed.", {
      hint: "Use --all with --max to page through results.",
    });
  }
  const max = Math.min(input.max ?? 1000, HARD_MAX_HITS);
  const page = Math.max(
    1,
    Math.min(input.limit ?? (userLimit ? Number(userLimit) : input.all ? 100 : 20), 1000),
  );
  if (!Number.isFinite(page)) {
    throw new AemError("USAGE", `Invalid p.limit "${userLimit}".`);
  }
  let offset = input.offset ?? (userOffset ? Number(userOffset) : 0);
  const hits: Record<string, unknown>[] = [];
  let total = 0;
  let more = false;
  const start = offset;
  for (;;) {
    const size = input.all ? Math.min(page, max - hits.length) : page;
    const qs = new URLSearchParams([
      ...base,
      ["p.limit", String(size)],
      ["p.offset", String(offset)],
    ]);
    const r = await http.json<{
      success?: boolean;
      total?: number;
      more?: boolean;
      hits?: Record<string, unknown>[];
      results?: number;
    }>(`/bin/querybuilder.json?${qs.toString()}`);
    const got = r.hits ?? [];
    hits.push(...got);
    total = r.total ?? hits.length + start;
    offset += got.length;
    // Real AEM reports more:false even when total exceeds the page, so trust total too.
    more = r.more === true || offset < total;
    if (!input.all || !more || got.length === 0 || hits.length >= max) {
      break;
    }
  }
  return {
    total,
    more,
    offset: start,
    hits,
    truncated: input.all === true && more && hits.length >= max,
  };
}

/** Reads `a/b` from a hit: Query Builder returns relative properties nested (`{a:{b:..}}`). */
export function hitValue(hit: Record<string, unknown>, key: string): unknown {
  if (key in hit) {
    return hit[key];
  }
  let cur: unknown = hit;
  for (const seg of key.split("/")) {
    if (typeof cur !== "object" || cur === null || !(seg in cur)) {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}
