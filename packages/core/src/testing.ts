import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { crc32 } from "node:zlib";
import { parseConfig, type Config } from "./config.js";

export function tmpDir(prefix = "aemkit-test-"): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function write(file: string, content: string | Uint8Array = ""): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

export function testConfig(over: Record<string, unknown> = {}): Config {
  return parseConfig(over);
}

export const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });

/** Minimal zip writer (stored entries) so tests need no zip tool. */
export function makeZip(file: string, entries: Record<string, string | Buffer>): string {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of Object.entries(entries)) {
    const body = Buffer.from(data);
    const nameBuf = Buffer.from(name);
    const crc = crc32(body);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(body.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    chunks.push(local, nameBuf, body);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(body.length, 20);
    cd.writeUInt32LE(body.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);
    offset += local.length + nameBuf.length + body.length;
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(cdBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  write(file, Buffer.concat([...chunks, cdBuf, end]));
  return file;
}

export const pom = (o: {
  artifactId: string;
  modules?: string[];
  packaging?: string;
  plugins?: string[];
  profiles?: string[];
}) =>
  `<project><artifactId>${o.artifactId}</artifactId>` +
  (o.packaging ? `<packaging>${o.packaging}</packaging>` : "") +
  (o.modules
    ? `<modules>${o.modules.map((m) => `<module>${m}</module>`).join("")}</modules>`
    : "") +
  (o.profiles
    ? `<profiles>${o.profiles.map((p) => `<profile><id>${p}</id></profile>`).join("")}</profiles>`
    : "") +
  (o.plugins
    ? `<build><plugins>${o.plugins.map((a) => `<plugin><artifactId>${a}</artifactId></plugin>`).join("")}</plugins></build>`
    : "") +
  `</project>`;

/** Creates a fake JDK whose `java` serves AEM's login page and exits on SIGTERM. POSIX only. */
export function fakeJdk(dir: string, major = 21): string {
  const server = write(
    path.join(dir, "server.cjs"),
    `const port = Number(/-p(\\d+)\\.jar$/.exec(process.argv[2])[1]);
     require("http").createServer((req, res) => {
       if (req.url === "/libs/granite/core/content/login.html") { res.end("login"); return; }
       res.statusCode = 404; res.end();
     }).listen(port);`,
  );
  const bin = path.join(dir, "bin", "java");
  write(
    bin,
    `#!/bin/sh\nif [ "$1" = "-version" ]; then echo 'openjdk version "${major}.0.1"' >&2; exit 0; fi\nfor last; do :; done\nexec "${process.execPath}" "${server}" "$last"\n`,
  );
  fs.chmodSync(bin, 0o755);
  return dir;
}

export interface MockAem {
  url: string;
  /** Every authenticated request, `METHOD /path?query`, plus `BODY ...` for update.jsp. */
  calls: string[];
  uploads: Buffer[];
  /** Repository served as Sling JSON; keys are absolute paths, values nested JSON. */
  tree: Record<string, unknown>;
  /** Packages reported by list.jsp. */
  packages: { name: string; group: string; path: string }[];
  /** Extra bearer tokens that are accepted. */
  tokens: Set<string>;
  /** Answer 401/blocked for matching URL prefixes. */
  blocked: Set<string>;
  /** Pages served by Query Builder for type=cq:Page (default: 25 generated pages). */
  pages?: { path: string; modified?: string }[];
  /** Behave like the Cloud Service CDN: 406 for everything under /crx/packmgr. */
  cdnBlocksPackMgr: boolean;
  close(): Promise<void>;
}
export type MockPackMgr = MockAem;

const defaultTree = (): Record<string, unknown> => ({
  "jcr:primaryType": "rep:root",
  content: {
    "jcr:primaryType": "sling:OrderedFolder",
    site: {
      "jcr:primaryType": "cq:Page",
      en: {
        "jcr:primaryType": "cq:Page",
        "jcr:content": { "jcr:primaryType": "cq:PageContent", "jcr:title": "Home" },
      },
    },
    "readme.txt": { "jcr:primaryType": "nt:file" },
  },
  apps: { "jcr:primaryType": "sling:Folder" },
  "login.servlet": {},
});

function nodeAt(tree: Record<string, unknown>, p: string): Record<string, unknown> | undefined {
  let cur: unknown = tree;
  for (const seg of p.split("/").filter(Boolean)) {
    if (typeof cur !== "object" || cur === null || !(seg in cur)) {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[seg];
  }
  return typeof cur === "object" && cur !== null ? (cur as Record<string, unknown>) : undefined;
}

function cut(node: Record<string, unknown>, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    if (typeof v === "object" && v !== null) {
      if (depth > 0) {
        out[k] = cut(v as Record<string, unknown>, depth - 1);
      }
    } else {
      out[k] = v;
    }
  }
  return out;
}

/** Mock AEM: Package Manager, Sling JSON, Query Builder. Accepts `Bearer t` and admin:admin. */
export async function mockPackMgr(): Promise<MockAem> {
  const calls: string[] = [];
  const uploads: Buffer[] = [];
  const state: Pick<MockAem, "tree" | "packages" | "tokens" | "blocked" | "cdnBlocksPackMgr"> = {
    cdnBlocksPackMgr: false,
    tree: defaultTree(),
    packages: [],
    tokens: new Set(["t"]),
    blocked: new Set(),
  };
  const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.alloc(40)]);
  // eslint-disable-next-line prefer-const
  let api: MockAem;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = req.url ?? "";
      const pathOnly = url.split("?")[0]!;
      const json = (o: unknown) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(o));
      };
      if (url.startsWith("/libs/granite/core/content/login.html")) {
        res.end("login");
        return;
      }
      const auth = req.headers.authorization ?? "";
      const okAuth =
        auth === "Basic YWRtaW46YWRtaW4=" || [...state.tokens].some((t) => auth === `Bearer ${t}`);
      if (!okAuth) {
        res.statusCode = 401;
        res.end();
        return;
      }
      if (api.cdnBlocksPackMgr && url.startsWith("/crx/packmgr")) {
        res.statusCode = 406;
        res.end("<html><h1>Error 406 Not Acceptable</h1></html>");
        return;
      }
      if ([...state.blocked].some((b) => url.startsWith(b))) {
        res.statusCode = 403;
        res.end();
        return;
      }
      calls.push(`${req.method} ${url}`);
      if (req.method === "POST" && pathOnly.endsWith("/jcr:content/vlt:definition")) {
        calls.push(
          "BODY " + decodeURIComponent(Buffer.concat(chunks).toString().replace(/\+/g, " ")),
        );
        res.end("ok");
        return;
      }
      if (url.startsWith("/crx/packmgr/list.jsp")) {
        return json({ results: state.packages, total: state.packages.length });
      }
      if (url.includes("cmd=create")) {
        return json({ success: true, path: "/etc/packages/g/p.zip" });
      }
      if (url.includes("cmd=upload")) {
        uploads.push(Buffer.concat(chunks));
        return json({ success: true, path: "/etc/packages/up/p.zip" });
      }
      if (url.includes("cmd=dryrun")) {
        return json({ success: true, msg: "Dry run: 3 nodes would be installed" });
      }
      if (url.includes("cmd=build") || url.includes("cmd=install") || url.includes("cmd=delete")) {
        return json({ success: true });
      }
      if (req.method === "GET" && url.startsWith("/etc/packages/")) {
        res.end(zip);
        return;
      }
      if (pathOnly === "/bin/querybuilder.json") {
        const q = new URL(url, "http://x").searchParams;
        if (api.pages) {
          const root = q.get("path") ?? "/";
          const mine =
            q.get("type") === "cq:Page"
              ? api.pages.filter((p) => p.path === root || p.path.startsWith(root + "/"))
              : [];
          return json({
            success: true,
            results: mine.length,
            total: mine.length,
            more: false,
            offset: 0,
            hits: mine.map((p) => ({
              "jcr:path": p.path,
              ...(p.modified ? { "jcr:content": { "cq:lastModified": p.modified } } : {}),
            })),
          });
        }
        const limit = Number(q.get("p.limit") ?? 10);
        const offset = Number(q.get("p.offset") ?? 0);
        const all = Array.from({ length: 25 }, (_, i) => ({
          path: `/content/site/page-${i}`,
          "jcr:title": `Page ${i}`,
        }));
        const hits = all.slice(offset, offset + limit);
        const selective = q.get("p.hits") === "selective";
        if (selective) {
          hits.forEach((h, i) => (hits[i] = { "jcr:path": h.path } as never));
        }
        return json({
          success: true,
          results: hits.length,
          total: all.length,
          more: offset + limit < all.length,
          offset,
          hits,
        });
      }
      const m = /^(.*)\.(\d+)\.json$/.exec(pathOnly);
      if (req.method === "GET" && m) {
        const node =
          m[1] === "" || m[1] === "/" ? state.tree : nodeAt(state.tree, decodeURIComponent(m[1]!));
        if (!node) {
          res.statusCode = 404;
          res.end();
          return;
        }
        return json(cut(node, Number(m[2])));
      }
      if (req.method === "GET" && pathOnly === "/content/readme.txt") {
        res.end("hello");
        return;
      }
      res.statusCode = 404;
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as net.AddressInfo).port;
  api = {
    url: `http://127.0.0.1:${port}`,
    calls,
    uploads,
    ...state,
    close: () => new Promise((r) => server.close(() => r())),
  };
  return api;
}

/**
 * Fake JDK that mimics AEM's quickstart: the launcher forks the "real JVM" into the same process
 * group and exits on SIGTERM immediately, while the child takes `dyingMs` to shut down gracefully.
 */
export function fakeForkingJdk(dir: string, dyingMs = 1500): string {
  const server = write(
    path.join(dir, "server.cjs"),
    `const port = Number(/-p(\\d+)\\.jar$/.exec(process.argv[2])[1]);
     require("http").createServer((req, res) => {
       if (req.url === "/libs/granite/core/content/login.html") { res.end("login"); return; }
       res.statusCode = 404; res.end();
     }).listen(port);
     process.on("SIGTERM", () => setTimeout(() => process.exit(0), ${dyingMs}));`,
  );
  const bin = path.join(dir, "bin", "java");
  write(
    bin,
    `#!/bin/sh\nif [ "$1" = "-version" ]; then echo 'openjdk version "21.0.1"' >&2; exit 0; fi\nfor last; do :; done\ntrap 'exit 0' TERM\n"${process.execPath}" "${server}" "$last" &\nwait\n`,
  );
  fs.chmodSync(bin, 0o755);
  return dir;
}
