import { AemError } from "../errors.js";
import type { AemHttp } from "./http.js";

export const MAX_JSON_BYTES = 5 * 1024 * 1024;
export const MAX_CAT_BYTES = 5 * 1024 * 1024;
export const MAX_TREE_DEPTH = 5;

/** Normalises a repository path; unlike content paths the root `/` is allowed. */
export function normalizeRepoPath(input: string | undefined): string {
  const raw = (input ?? "/").trim().replace(/\\/g, "/").replace(/\/+/g, "/");
  const p = raw === "" ? "/" : raw.replace(/(.)\/$/, "$1");
  if (!p.startsWith("/")) {
    throw new AemError("USAGE", `"${input}" is not a repository path (must start with /).`);
  }
  if (p.split("/").some((s) => s === "." || s === "..") || /[\0\r\n?#]/.test(p)) {
    throw new AemError("USAGE", `"${input}" contains . or .. segments or invalid characters.`);
  }
  return p;
}

const encodePath = (p: string) =>
  p
    .split("/")
    .map((s) => encodeURIComponent(s).replace(/%3A/g, ":"))
    .join("/");

type Json = Record<string, unknown>;
const isNode = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
/**
 * Sling's JSON also lists resources registered by servlets and resource providers (`/login`,
 * `/index.servlet`, `/api`, …). They are not JCR nodes (those always have `jcr:primaryType`),
 * CRXDE does not show them and requesting them fails, so they are hidden.
 */
const isJcrNode = (v: unknown): v is Json => isNode(v) && typeof v["jcr:primaryType"] === "string";

export interface NodeEntry {
  name: string;
  path: string;
  primaryType?: string;
}

export interface NodeInfo {
  path: string;
  primaryType?: string;
  properties: Record<string, unknown>;
  children: NodeEntry[];
}

function splitNode(path: string, j: Json): NodeInfo {
  const properties: Record<string, unknown> = {};
  const children: NodeEntry[] = [];
  for (const [k, v] of Object.entries(j)) {
    if (isNode(v)) {
      if (!isJcrNode(v)) {
        continue;
      }
      children.push({
        name: k,
        path: path === "/" ? `/${k}` : `${path}/${k}`,
        ...(typeof v["jcr:primaryType"] === "string" ? { primaryType: v["jcr:primaryType"] } : {}),
      });
    } else {
      properties[k] = v;
    }
  }
  return {
    path,
    ...(typeof properties["jcr:primaryType"] === "string"
      ? { primaryType: properties["jcr:primaryType"] }
      : {}),
    properties,
    children,
  };
}

/** Sling JSON backend: `<path>.N.json` and plain GETs. Works on local, dev and on-prem authors. */
export class SlingRepository {
  readonly backend = "sling";
  constructor(private readonly http: AemHttp) {}

  private async nodeJson(path: string, depth: number): Promise<Json> {
    try {
      const j = await this.http.json<unknown>(
        `${path === "/" ? "/" : encodePath(path)}.${depth}.json`,
        MAX_JSON_BYTES,
      );
      if (!isNode(j)) {
        throw new AemError("REMOTE_ERROR", `Unexpected JSON for ${path}.`);
      }
      return j;
    } catch (e) {
      if (e instanceof AemError && e.code === "NOT_FOUND") {
        throw new AemError(
          "NOT_FOUND",
          `No node at ${path} on ${this.http.label} (or you may not read it).`,
          {
            details: { path, environment: this.http.label },
          },
        );
      }
      throw e;
    }
  }

  async get(path: string): Promise<NodeInfo> {
    const p = normalizeRepoPath(path);
    const j = await this.nodeJson(p, 0);
    return splitNode(p, j);
  }

  async ls(path: string): Promise<NodeInfo> {
    const p = normalizeRepoPath(path);
    return splitNode(p, await this.nodeJson(p, 1));
  }

  async stat(path: string): Promise<{ path: string; exists: boolean; primaryType?: string }> {
    const p = normalizeRepoPath(path);
    try {
      const n = await this.get(p);
      return { path: p, exists: true, ...(n.primaryType ? { primaryType: n.primaryType } : {}) };
    } catch (e) {
      if (e instanceof AemError && e.code === "NOT_FOUND") {
        return { path: p, exists: false };
      }
      throw e;
    }
  }

  /** Subtree to `depth` (1..5) as nested nodes. */
  async tree(path: string, depth: number): Promise<TreeNode> {
    const p = normalizeRepoPath(path);
    const d = Math.min(Math.max(1, Math.floor(depth)), MAX_TREE_DEPTH);
    const build = (at: string, j: Json): TreeNode => ({
      name: at === "/" ? "/" : at.slice(at.lastIndexOf("/") + 1),
      path: at,
      ...(typeof j["jcr:primaryType"] === "string" ? { primaryType: j["jcr:primaryType"] } : {}),
      children: Object.entries(j)
        .filter(([, v]) => isJcrNode(v))
        .map(([k, v]) => build(at === "/" ? `/${k}` : `${at}/${k}`, v as Json)),
    });
    return build(p, await this.nodeJson(p, d));
  }

  /** Raw bytes of a file/rendition, size-capped. */
  async cat(path: string, maxBytes = MAX_CAT_BYTES): Promise<Buffer> {
    const p = normalizeRepoPath(path);
    if (p === "/") {
      throw new AemError("USAGE", "Give a file path to read.");
    }
    try {
      return await this.http.buffer(encodePath(p), maxBytes);
    } catch (e) {
      if (e instanceof AemError && e.code === "NOT_FOUND") {
        throw new AemError("NOT_FOUND", `No file at ${p} on ${this.http.label}.`, {
          details: { path: p },
        });
      }
      throw e;
    }
  }
}

export interface TreeNode {
  name: string;
  path: string;
  primaryType?: string;
  children: TreeNode[];
}

export function crxdeUrl(origin: string, path: string): string {
  return `${origin}/crx/de/index.jsp#${encodeURI(normalizeRepoPath(path))}`;
}
