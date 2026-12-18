import { AemError } from "./errors.js";

/** Normalises a JCR path; throws USAGE on anything unsafe or malformed. */
export function normalizeJcrPath(input: string): string {
  const p = input
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/(.)\/$/, "$1");
  if (!p.startsWith("/") || p === "/") {
    throw new AemError("USAGE", `"${input}" is not a valid content path.`, {
      hint: "Paths must start with / and must not be the repository root (e.g. /content/mysite/en).",
    });
  }
  if (p.split("/").some((s) => s === "." || s === "..") || /[\0\r\n]/.test(p)) {
    throw new AemError("USAGE", `"${input}" contains . or .. segments or control characters.`);
  }
  return p;
}

/** Accepts paths separated by commas or whitespace; de-duplicates. */
export function normalizeJcrPaths(inputs: readonly string[]): string[] {
  const list = inputs
    .flatMap((s) => s.split(/[\s,]+/))
    .filter(Boolean)
    .map(normalizeJcrPath);
  if (list.length === 0) {
    throw new AemError("USAGE", "No content paths given.");
  }
  return [...new Set(list)];
}

function unescapeSegment(seg: string): string {
  const ns = /^_([A-Za-z][A-Za-z0-9]*)_(.+)$/.exec(seg);
  if (ns) {
    return `${ns[1]}:${ns[2]}`;
  }
  return seg.replace(/_x([0-9a-fA-F]{4})_/g, (_, h: string) =>
    String.fromCharCode(parseInt(h, 16)),
  );
}

/** Maps a file inside a content package's `jcr_root` to its JCR path (POSIX or Windows file paths). */
export function jcrPathFromFile(file: string): string | undefined {
  const segs = file.split(/[\\/]+/);
  const i = segs.lastIndexOf("jcr_root");
  if (i === -1 || i === segs.length - 1) {
    return undefined;
  }
  let rest = segs.slice(i + 1);
  if (rest.at(-1) === ".content.xml") {
    rest = rest.slice(0, -1);
  }
  return rest.length ? "/" + rest.map(unescapeSegment).join("/") : undefined;
}
