import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import type * as net from "node:net";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import * as os from "node:os";
import {
  CredentialStore,
  developerConsoleUrl,
  openExternal,
  SlingRepository,
  buildAuth,
  connect,
  createPackage,
  installPackage,
  hitValue,
  jwtExpiry,
  listPackages,
  normalizeRepoPath,
  parseConfig,
  parseParamFile,
  parseQueryString,
  planContentSync,
  removePackage,
  resolveEnvironment,
  runQuery,
  syncContent,
  testEnvironment,
  trustEnvironment,
  type AemError,
} from "./index.js";
import { mockPackMgr, tmpDir, type MockAem } from "./testing.js";

const code = (c: string) => (e: unknown) => (e as AemError).code === c;

function cfgDir(extra: Record<string, string> = {}) {
  const dir = tmpDir();
  return { dir, env: { XDG_CONFIG_HOME: dir, APPDATA: dir, ...extra } as NodeJS.ProcessEnv };
}

const mocks: MockAem[] = [];
async function aem(): Promise<MockAem> {
  const m = await mockPackMgr();
  mocks.push(m);
  return m;
}
after(async () => {
  for (const m of mocks) {
    await m.close();
  }
});

const config = (stage: MockAem, dev?: MockAem, extra: Record<string, unknown> = {}) =>
  parseConfig({
    environments: {
      stage: { url: stage.url, auth: { type: "token" } },
      ...(dev ? { dev: { url: dev.url, auth: { type: "token" }, access: "write" } } : {}),
      ...extra,
    },
  });

describe("environments", () => {
  it("resolves local implicitly and rejects bad names, urls and unknown environments", () => {
    const c = parseConfig({
      sdk: { instances: { author: { port: 4502 }, publish: { port: 4503 } } },
    });
    assert.equal(resolveEnvironment(c, undefined).origin, "http://localhost:4502");
    assert.equal(resolveEnvironment(c, "local:publish").origin, "http://localhost:4503");
    assert.equal(resolveEnvironment(c, "local").access, "write");
    assert.throws(() => resolveEnvironment(c, "nope"), code("UNKNOWN_ENVIRONMENT"));
    assert.throws(() => resolveEnvironment(c, "local:nope"), code("UNKNOWN_INSTANCE"));
    assert.throws(
      () =>
        parseConfig({ environments: { local: { url: "https://x.com", auth: { type: "token" } } } }),
      code("CONFIG_INVALID"),
    );
    assert.throws(
      () =>
        resolveEnvironment(
          parseConfig({
            environments: { a: { url: "http://x.example.com", auth: { type: "token" } } },
          }),
          "a",
        ),
      code("CONFIG_INVALID"),
    );
    assert.throws(
      () =>
        resolveEnvironment(
          parseConfig({
            environments: { a: { url: "https://u:p@x.example.com", auth: { type: "token" } } },
          }),
          "a",
        ),
      code("CONFIG_INVALID"),
    );
    assert.equal(
      resolveEnvironment(
        parseConfig({
          environments: { a: { url: "https://x.example.com/", auth: { type: "token" } } },
        }),
        "a",
      ).access,
      "read",
    );
  });

  it("requires trust for project-defined environments and voids it when the URL changes", () => {
    const { env } = cfgDir();
    const mk = (url: string) =>
      parseConfig({ environments: { stage: { url, auth: { type: "token" } } } });
    const ctx = { projectEnvironments: ["stage"], env };
    assert.throws(
      () => resolveEnvironment(mk("https://a.example.com"), "stage", ctx),
      code("ENVIRONMENT_UNTRUSTED"),
    );
    trustEnvironment("stage", "https://a.example.com", env);
    assert.equal(resolveEnvironment(mk("https://a.example.com"), "stage", ctx).source, "project");
    assert.throws(
      () => resolveEnvironment(mk("https://evil.example.com"), "stage", ctx),
      code("ENVIRONMENT_UNTRUSTED"),
    );
    const cmd = parseConfig({
      environments: {
        stage: { url: "https://a.example.com", auth: { type: "command", command: ["x"] } },
      },
    });
    assert.throws(() => resolveEnvironment(cmd, "stage", ctx), code("CONFIG_INVALID"));
    assert.equal(resolveEnvironment(cmd, "stage", { env }).kind, "remote");
  });
});

describe("credentials", () => {
  it(
    "stores with mode 0600, binds to the origin and refuses loose permissions",
    { skip: process.platform === "win32" },
    () => {
      const { dir } = cfgDir();
      const file = path.join(dir, "aemkit", "credentials.json");
      const store = new CredentialStore({}, file);
      store.set("stage", { origin: "https://a.example.com", token: "secret-token" });
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.equal(store.get("stage", "https://a.example.com")?.token, "secret-token");
      assert.throws(
        () => store.get("stage", "https://b.example.com"),
        code("ENVIRONMENT_UNTRUSTED"),
      );
      fs.chmodSync(file, 0o644);
      assert.throws(() => store.get("stage", "https://a.example.com"), code("CONFIG_UNREADABLE"));
      fs.chmodSync(file, 0o600);
      assert.equal(store.remove("stage"), true);
      assert.equal(store.get("stage", "https://a.example.com"), undefined);
    },
  );

  it("prefers env vars over the file, and reports missing credentials", () => {
    const { dir, env } = cfgDir({ AEM_ENV_MY_STAGE_TOKEN: "from-env" });
    const store = new CredentialStore({}, path.join(dir, "c.json"));
    store.set("my-stage", { origin: "https://a.example.com", token: "from-file" });
    const r = buildAuth("my-stage", "https://a.example.com", { type: "token" }, { env, store });
    assert.deepEqual(r.secrets, ["from-env"]);
    assert.throws(
      () => buildAuth("other", "https://a.example.com", { type: "token" }, { env: {}, store }),
      code("AUTH_REQUIRED"),
    );
    const fromFile = buildAuth(
      "my-stage",
      "https://a.example.com",
      { type: "token" },
      { env: {}, store },
    );
    assert.deepEqual(fromFile.secrets, ["from-file"]);
  });

  it("detects expired JWTs before sending", async () => {
    const jwt = (exp: number) =>
      ["h", Buffer.from(JSON.stringify({ exp })).toString("base64url"), "s"].join(".");
    assert.equal(jwtExpiry("opaque"), undefined);
    assert.equal(jwtExpiry(jwt(2000000000))?.getTime(), 2000000000 * 1000);
    const store = new CredentialStore({}, path.join(tmpDir(), "c.json"));
    const r = buildAuth(
      "s",
      "https://a.example.com",
      { type: "token" },
      { env: {}, store, extra: { token: jwt(1000) } },
    );
    await assert.rejects(r.provider.header(), code("AUTH_EXPIRED"));
  });

  it("mints OAuth S2S tokens once, caches them and re-mints after a 401", async () => {
    let mints = 0;
    let lastBody = "";
    const ims = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        mints++;
        lastBody = Buffer.concat(chunks).toString();
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ access_token: `tok${mints}`, expires_in: 3600 }));
      });
    });
    await new Promise<void>((r) => ims.listen(0, "127.0.0.1", r));
    const imsUrl = `http://127.0.0.1:${(ims.address() as net.AddressInfo).port}`;
    const m = await aem();
    m.tokens.add("tok1").add("tok2");
    const { dir } = cfgDir();
    const store = new CredentialStore({}, path.join(dir, "c.json"));
    store.set("stage", { origin: m.url, clientSecret: "shh-secret" });
    const c = parseConfig({
      environments: {
        stage: {
          url: m.url,
          auth: { type: "oauth-s2s", clientId: "cid", scopes: ["openid", "AdobeID"], imsUrl },
        },
      },
    });
    const { http: h } = connect(c, "stage", { env: {}, store });
    await h.json("/content.0.json");
    await h.json("/content.0.json");
    assert.equal(mints, 1);
    assert.match(lastBody, /grant_type=client_credentials/);
    assert.match(lastBody, /scope=openid%2CAdobeID/);
    assert.equal(store.get("stage", m.url)?.cached?.accessToken, "tok1");
    // The server stops accepting tok1: the client drops it, mints tok2, retries.
    m.tokens.delete("tok1");
    await h.json("/content.0.json");
    assert.equal(mints, 2);
    ims.close();
  });

  it("maps IMS rejection to AUTH_FAILED without leaking the secret", async () => {
    const ims = http.createServer((_req, res) => {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: "invalid_client" }));
    });
    await new Promise<void>((r) => ims.listen(0, "127.0.0.1", r));
    const imsUrl = `http://127.0.0.1:${(ims.address() as net.AddressInfo).port}`;
    const store = new CredentialStore({}, path.join(tmpDir(), "c.json"));
    const c = parseConfig({
      environments: {
        s: {
          url: "https://a.example.com",
          auth: { type: "oauth-s2s", clientId: "c", scopes: ["x"], imsUrl },
        },
      },
    });
    const { http: h } = connect(c, "s", {
      env: { AEM_ENV_S_CLIENT_SECRET: "super-secret-value" },
      store,
    });
    await assert.rejects(
      h.json("/x.json"),
      (e: AemError) =>
        e.code === "AUTH_FAILED" && !JSON.stringify(e.toJSON()).includes("super-secret"),
    );
    ims.close();
  });
});

describe("http client", () => {
  it("maps 401/403/unreachable/timeouts and never follows redirects off-origin", async () => {
    const m = await aem();
    const c = config(m);
    const good = connect(c, "stage", { env: { AEM_ENV_STAGE_TOKEN: "t" } });
    const bad = connect(c, "stage", { env: { AEM_ENV_STAGE_TOKEN: "wrong" } });
    await assert.rejects(bad.http.json("/content.0.json"), code("AUTH_FAILED"));
    m.blocked.add("/content.0.json");
    await assert.rejects(good.http.json("/content.0.json"), code("AUTH_FAILED"));
    m.blocked.clear();
    await assert.rejects(good.http.json("/nothing.0.json"), code("NOT_FOUND"));
    const dead = parseConfig({
      environments: { d: { url: "http://127.0.0.1:1", auth: { type: "token" } } },
    });
    await assert.rejects(
      connect(dead, "d", { env: { AEM_ENV_D_TOKEN: "t" } }).http.json("/x.json"),
      code("UNREACHABLE"),
    );
    const evil = http.createServer((_q, r) => {
      r.statusCode = 302;
      r.setHeader("location", "http://127.0.0.2:9/steal");
      r.end();
    });
    await new Promise<void>((r) => evil.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(evil.address() as net.AddressInfo).port}`;
    const rc = parseConfig({ environments: { r: { url, auth: { type: "token" } } } });
    await assert.rejects(
      connect(rc, "r", { env: { AEM_ENV_R_TOKEN: "t" } }).http.json("/x.json"),
      code("AUTH_FAILED"),
    );
    evil.close();
  });
  it("caps response size", async () => {
    const m = await aem();
    const { http: h } = connect(config(m), "stage", { env: { AEM_ENV_STAGE_TOKEN: "t" } });
    await assert.rejects(h.buffer("/content/readme.txt", 2), code("LIMIT_EXCEEDED"));
  });
});

describe("repository", () => {
  it("lists, reads, stats, trees and cats", async () => {
    const m = await aem();
    const { http: h } = connect(config(m), "stage", { env: { AEM_ENV_STAGE_TOKEN: "t" } });
    const repo = new SlingRepository(h);
    const root = await repo.ls("/");
    assert.deepEqual(
      root.children.map((c) => c.name),
      ["content", "apps"],
    );
    const content = await repo.ls("/content");
    assert.deepEqual(
      content.children.map((c) => `${c.name}:${c.primaryType}`),
      ["site:cq:Page", "readme.txt:nt:file"],
    );
    assert.equal(content.children[0]!.path, "/content/site");
    const node = await repo.get("/content/site/en/jcr:content");
    assert.equal(node.properties["jcr:title"], "Home");
    assert.deepEqual(await repo.stat("/content/nope"), { path: "/content/nope", exists: false });
    assert.equal((await repo.stat("/content/site")).primaryType, "cq:Page");
    await assert.rejects(repo.ls("/content/nope"), code("NOT_FOUND"));
    const tree = await repo.tree("/content", 2);
    assert.equal(tree.children[0]!.children[0]!.name, "en");
    assert.equal((await repo.cat("/content/readme.txt")).toString(), "hello");
    await assert.rejects(repo.cat("/content/readme.txt", 2), code("LIMIT_EXCEEDED"));
  });
  it("rejects unsafe paths", () => {
    for (const bad of ["content", "/a/../b", "/a/./b", "/a?x"]) {
      assert.throws(() => normalizeRepoPath(bad), code("USAGE"));
    }
    assert.equal(normalizeRepoPath(undefined), "/");
    assert.equal(normalizeRepoPath("/content//site/"), "/content/site");
  });
});

describe("query builder", () => {
  it("parses query strings, property files and JSON", () => {
    assert.deepEqual(parseQueryString("path=/content&type=cq%3APage&fulltext=a+b"), [
      ["path", "/content"],
      ["type", "cq:Page"],
      ["fulltext", "a b"],
    ]);
    assert.throws(() => parseQueryString("novalue"), code("USAGE"));
    assert.deepEqual(parseParamFile("# c\npath=/content\n1_property=x=y\n"), [
      ["path", "/content"],
      ["1_property", "x=y"],
    ]);
    assert.deepEqual(parseParamFile('{"path":"/c","type":["a","b"]}'), [
      ["path", "/c"],
      ["type", "a"],
      ["type", "b"],
    ]);
  });
  it("pages with --all up to max, and refuses unlimited results", async () => {
    const m = await aem();
    const { http: h } = connect(config(m), "stage", { env: { AEM_ENV_STAGE_TOKEN: "t" } });
    const one = await runQuery(h, { params: [["path", "/content"]] });
    assert.equal(one.hits.length, 20);
    assert.equal(one.total, 25);
    assert.equal(one.more, true);
    const all = await runQuery(h, { params: [["path", "/content"]], all: true, limit: 10 });
    assert.equal(all.hits.length, 25);
    assert.equal(all.truncated, false);
    const capped = await runQuery(h, {
      params: [["path", "/content"]],
      all: true,
      limit: 10,
      max: 12,
    });
    assert.equal(capped.hits.length, 12);
    assert.equal(capped.truncated, true);
    await assert.rejects(
      runQuery(h, {
        params: [
          ["path", "/c"],
          ["p.limit", "-1"],
        ],
      }),
      code("LIMIT_EXCEEDED"),
    );
    await assert.rejects(runQuery(h, { params: [] }), code("USAGE"));
    m.calls.length = 0;
    await runQuery(h, {
      params: [],
      shortcuts: { path: "/content", type: "cq:Page", props: ["jcr:title", "jcr:lastModified"] },
    });
    assert.match(
      decodeURIComponent(m.calls[0]!),
      /p\.hits=selective.*p\.properties=jcr:path\+jcr:title\+jcr:lastModified/,
    );
  });
});

describe("query hits", () => {
  it("reads nested relative properties", () => {
    const hit = {
      "jcr:path": "/a",
      "jcr:content": { "jcr:title": "T", n: { x: 1 } },
      "a/b": "flat",
    };
    assert.equal(hitValue(hit, "jcr:content/jcr:title"), "T");
    assert.equal(hitValue(hit, "jcr:content/n/x"), 1);
    assert.equal(hitValue(hit, "a/b"), "flat");
    assert.equal(hitValue(hit, "jcr:content/nope"), undefined);
    assert.equal(hitValue(hit, "nope/x"), undefined);
  });
});

describe("cloud service package manager block", () => {
  it("explains a CDN 406 and still lets browsing and queries work", async () => {
    const m = await aem();
    m.cdnBlocksPackMgr = true;
    const c = config(m);
    const opts = { env: { AEM_ENV_STAGE_TOKEN: "t" } };
    const t = await testEnvironment(c, "stage", opts);
    assert.equal(t.capabilities.sling.ok, true);
    assert.equal(t.capabilities.querybuilder.ok, true);
    assert.equal(t.capabilities.packmgr.ok, false);
    assert.match(t.capabilities.packmgr.error!.hint!, /CDN/);
    await assert.rejects(
      listPackages(c, "stage", {}, opts),
      (e: AemError) =>
        e.code === "REMOTE_ERROR" && /blocked/.test(e.message) && /CDN/.test(e.hint ?? ""),
    );
    await assert.rejects(
      createPackage(c, { paths: ["/content/a"], from: "stage", outDir: tmpDir() }, opts),
      /blocked/,
    );
  });
});

describe("content sync", () => {
  const envs = { AEM_ENV_STAGE_TOKEN: "t", AEM_ENV_DEV_TOKEN: "t", AEM_AUDIT_LOG: "off" };
  const order = (calls: string[], keys: string[]) =>
    keys.map((k) => calls.findIndex((c) => c.includes(k)));

  it("plans offline and enforces the safety rules", async () => {
    const stage = await aem();
    const dev = await aem();
    const c = config(stage, dev);
    const plan = planContentSync(c, {
      paths: ["/content/a", "/content/b/"],
      from: "stage",
      to: "dev",
      exclude: ["^.*/tmp$"],
    });
    assert.deepEqual(plan.paths, ["/content/a", "/content/b"]);
    assert.equal(plan.backup, true);
    assert.equal(plan.filters[0]!.rules[0]!.modifier, "exclude");
    assert.equal(
      planContentSync(c, { paths: ["/content/a"], from: "stage", to: "dev" }, {}, true).backup,
      false,
    );
    assert.equal(stage.calls.length + dev.calls.length, 0);
    assert.throws(
      () => planContentSync(c, { paths: ["/content/a"], from: "stage", to: "stage" }),
      code("USAGE"),
    );
    assert.throws(
      () => planContentSync(c, { paths: ["/content/../a"], from: "stage", to: "dev" }),
      code("USAGE"),
    );
    assert.throws(
      () => planContentSync(c, { paths: ["/a"], from: "stage", to: "dev", exclude: ["("] }),
      code("USAGE"),
    );
    const cloud = parseConfig({
      environments: {
        prod: {
          url: "https://author-p1-e2.adobeaemcloud.com",
          auth: { type: "token" },
          access: "write",
        },
        stage: { url: stage.url, auth: { type: "token" } },
      },
    });
    assert.throws(
      () => planContentSync(cloud, { paths: ["/apps/x"], from: "stage", to: "prod" }),
      code("IMMUTABLE_CONTENT"),
    );
    assert.equal(
      planContentSync(cloud, { paths: ["/content/x"], from: "stage", to: "prod" }).to.name,
      "prod",
    );
  });

  it("refuses read-only targets, missing confirmation and protected targets without --confirm-env", async () => {
    const stage = await aem();
    const dev = await aem();
    const c = parseConfig({
      environments: {
        stage: { url: stage.url, auth: { type: "token" } },
        dev: { url: dev.url, auth: { type: "token" }, access: "write" },
        guarded: { url: dev.url + "/", auth: { type: "token" }, access: "write", protected: true },
      },
    });
    await assert.rejects(
      syncContent(c, { paths: ["/content/a"], from: "dev", to: "stage" }, { env: envs }),
      code("READ_ONLY_ENVIRONMENT"),
    );
    await assert.rejects(
      syncContent(c, { paths: ["/content/a"], from: "stage", to: "dev" }, { env: envs }),
      code("CONFIRMATION_REQUIRED"),
    );
    await assert.rejects(
      syncContent(
        c,
        { paths: ["/content/a"], from: "stage", to: "guarded", confirm: true },
        { env: { ...envs, AEM_ENV_GUARDED_TOKEN: "t" } },
      ),
      code("CONFIRM_ENV_MISMATCH"),
    );
    assert.equal(stage.calls.length + dev.calls.length, 0, "nothing sent before the checks pass");
  });

  it("backs up the target, moves the package between environments and cleans up both sides", async () => {
    const stage = await aem();
    const dev = await aem();
    const c = config(stage, dev);
    const before = tempDirs();
    const r = await syncContent(
      c,
      {
        paths: ["/content/a", "/content/b"],
        from: "stage",
        to: "dev",
        confirm: true,
        exclude: ["^.*/tmp$"],
      },
      { env: envs },
    );
    const body = stage.calls.find((x) => x.startsWith("BODY"))!;
    assert.match(body, /filter\/f0\/root=\/content\/a/);
    assert.match(body, /filter\/f1\/root=\/content\/b/);
    assert.match(body, /filter\/f0\/rules=exclude:\^\.\*\/tmp\$/);
    assert.equal(r.installed, true);
    assert.ok(r.backup);
    assert.deepEqual(r.cleanup, { source: true, target: true });
    // dev: backup create/update/build, then upload, install, delete(temp). stage: create/update/build/download/delete.
    const d = order(dev.calls, [
      "cmd=create",
      "vlt:definition",
      "cmd=build",
      "cmd=upload",
      "cmd=install",
      "cmd=delete",
    ]);
    assert.ok(
      d.every((i) => i >= 0),
      dev.calls.join("\n"),
    );
    assert.deepEqual(
      [...d].sort((a, b) => a - b),
      d,
    );
    assert.equal(dev.calls.filter((x) => x.includes("cmd=delete")).length, 1, "backup is kept");
    const s = order(stage.calls, [
      "cmd=create",
      "vlt:definition",
      "cmd=build",
      "GET /etc/packages",
      "cmd=delete",
    ]);
    assert.ok(s.every((i) => i >= 0));
    assert.equal(dev.uploads.length, 1);
    // Other test files run in parallel processes and use the same temp directory: wait for theirs to go.
    for (let i = 0; i < 100 && tempDirs().some((d) => !before.includes(d)); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.deepEqual(
      tempDirs().filter((d) => !before.includes(d)),
      [],
      "temporary package directory removed",
    );
  });

  it("skips the backup with noBackup, and cleans up even when the install fails", async () => {
    const stage = await aem();
    const dev = await aem();
    const c = config(stage, dev);
    const r = await syncContent(
      c,
      { paths: ["/content/a"], from: "stage", to: "dev", confirm: true, noBackup: true },
      { env: envs },
    );
    assert.equal(r.backup, undefined);
    dev.calls.length = 0;
    stage.calls.length = 0;
    dev.blocked.add("/crx/packmgr/service/.json/etc/packages/up/p.zip?cmd=install");
    await assert.rejects(
      syncContent(
        c,
        { paths: ["/content/a"], from: "stage", to: "dev", confirm: true, noBackup: true },
        { env: envs },
      ),
      code("AUTH_FAILED"),
    );
    assert.equal(
      stage.calls.filter((x) => x.includes("cmd=delete")).length,
      1,
      "source package removed",
    );
    dev.blocked.clear();
  });

  it("creates a package to disk, installs a zip, lists and removes packages", async () => {
    const stage = await aem();
    const dev = await aem();
    const c = config(stage, dev);
    const out = tmpDir();
    const made = await createPackage(
      c,
      { paths: ["/content/a"], from: "stage", outDir: out },
      { env: envs },
    );
    assert.ok(fs.existsSync(made.savedTo));
    assert.equal(made.bytes, fs.statSync(made.savedTo).size);
    assert.equal(stage.calls.filter((x) => x.includes("cmd=delete")).length, 1);
    await assert.rejects(
      installPackage(c, { to: "dev", file: made.savedTo }, { env: envs }),
      code("CONFIRMATION_REQUIRED"),
    );
    await assert.rejects(
      installPackage(c, { to: "stage", file: made.savedTo, confirm: true }, { env: envs }),
      code("READ_ONLY_ENVIRONMENT"),
    );
    const bogus = path.join(out, "x.zip");
    fs.writeFileSync(bogus, "nope");
    await assert.rejects(
      installPackage(c, { to: "dev", file: bogus, confirm: true }, { env: envs }),
      code("INVALID_ARCHIVE"),
    );
    const inst = await installPackage(
      c,
      { to: "dev", file: made.savedTo, confirm: true },
      { env: envs },
    );
    assert.equal(inst.installed, true);
    stage.packages.push(
      { name: "a", group: "aemkit", path: "/etc/packages/aemkit/a.zip" },
      { name: "b", group: "other", path: "/etc/packages/other/b.zip" },
    );
    assert.deepEqual(
      (await listPackages(c, "stage", {}, { env: envs })).packages.map((p) => p.name),
      ["a"],
    );
    assert.equal((await listPackages(c, "stage", { all: true }, { env: envs })).packages.length, 2);
    await assert.rejects(
      removePackage(c, "stage", { group: "aemkit", name: "a", confirm: true }, { env: envs }),
      code("READ_ONLY_ENVIRONMENT"),
    );
    const rm = await removePackage(
      c,
      "dev",
      { group: "aemkit", name: "a", confirm: true },
      { env: envs },
    );
    assert.equal(rm.removed, "aemkit/a");
  });
});

function tempDirs(): string[] {
  return fs
    .readdirSync(os.tmpdir())
    .filter((f) => f.startsWith("aemkit-pkg-"))
    .sort();
}

describe("developer console link", () => {
  it("derives the AEM Developer Console page from a Cloud Service hostname", () => {
    assert.equal(
      developerConsoleUrl("https://author-p12345-e67890.adobeaemcloud.com", "myorg"),
      "https://experience.adobe.com/#/@myorg/skyline-console/integrations?program=12345&environment=67890&type=author",
    );
    assert.equal(
      developerConsoleUrl("https://publish-p1-e2.adobeaemcloud.com"),
      "https://experience.adobe.com/#/skyline-console/integrations?program=1&environment=2&type=publish",
    );
  });

  it("returns nothing for custom domains and refuses non-http URLs", async () => {
    assert.equal(developerConsoleUrl("https://author.example.com"), undefined);
    assert.equal(developerConsoleUrl("not a url"), undefined);
    assert.throws(() => openExternal("file:///etc/passwd"), code("USAGE"));
  });
});
