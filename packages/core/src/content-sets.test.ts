import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import {
  discoverContentPaths,
  getContentSet,
  lastRuns,
  listContentSets,
  parseConfig,
  planContentSet,
  splitChunks,
  removeContentSet,
  saveContentSet,
  syncContentSet,
  type AemError,
} from "./index.js";
import { mockPackMgr, tmpDir, type MockAem } from "./testing.js";

const code = (c: string) => (e: unknown) => (e as AemError).code === c;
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

const sets = {
  mysite: {
    description: "mysite.org",
    from: "stage",
    exclude: ["^.*/tmp$"],
    parts: {
      pages: { paths: ["/content/mysite", "/content/mysite/"] },
      bios: { paths: ["/content/dam/mysite/bios"], exclude: ["\\.tmp$"] },
      assets: { paths: ["/content/dam/mysite/hero"], from: "dev" },
    },
  },
  simple: { from: "stage", to: "dev", paths: ["/content/a", "/content/b"] },
};

function cfg(stage: MockAem, dev: MockAem) {
  return parseConfig({
    environments: {
      stage: { url: stage.url, auth: { type: "token" } },
      dev: { url: dev.url, auth: { type: "token" }, access: "write" },
    },
    contentSets: sets,
  });
}

describe("content sets", () => {
  it("resolves parts with the set's defaults, local as the default target, and the implicit part", () => {
    const c = parseConfig({ contentSets: sets, environments: {} });
    const [mysite, simple] = listContentSets(c);
    assert.deepEqual(
      mysite!.parts.map((p) => [p.name, p.from, p.to, p.paths, p.exclude]),
      [
        ["pages", "stage", "local", ["/content/mysite"], ["^.*/tmp$"]],
        ["bios", "stage", "local", ["/content/dam/mysite/bios"], ["^.*/tmp$", "\\.tmp$"]],
        ["assets", "dev", "local", ["/content/dam/mysite/hero"], ["^.*/tmp$"]],
      ],
    );
    assert.deepEqual(
      simple!.parts.map((p) => [p.name, p.to]),
      [["all", "dev"]],
    );
    assert.throws(() => getContentSet(c, "nope"), code("UNKNOWN_CONTENT_SET"));
  });

  it("rejects bad definitions", () => {
    assert.throws(() => parseConfig({ contentSets: { a: {} } }), code("CONFIG_INVALID"));
    assert.throws(
      () => parseConfig({ contentSets: { a: { paths: ["/x"], parts: { p: { paths: ["/y"] } } } } }),
      /not both/,
    );
    assert.throws(() => parseConfig({ contentSets: { a: { paths: ["content/x"] } } }), /absolute/);
  });

  it("groups parts with the same source, target and excludes into one package", async () => {
    const stage = await aem();
    const dev = await aem();
    const c = parseConfig({
      environments: {
        stage: { url: stage.url, auth: { type: "token" } },
        dev: { url: dev.url, auth: { type: "token" }, access: "write" },
      },
      contentSets: {
        ...sets,
        merged: {
          from: "stage",
          to: "dev",
          parts: { a: { paths: ["/content/a"] }, b: { paths: ["/content/b"] } },
        },
      },
    });
    const merged = planContentSet(c, "merged");
    assert.equal(merged.groups.length, 1);
    assert.deepEqual(merged.groups[0]!.parts, ["a", "b"]);
    assert.deepEqual(merged.groups[0]!.plan.paths, ["/content/a", "/content/b"]);
    assert.deepEqual(planContentSet(c, "merged", { parts: ["b"] }).groups[0]!.paths, [
      "/content/b",
    ]);
    // different excludes cannot share a package
    const two = planContentSet(c, "mysite", { parts: ["pages", "bios"], to: "dev" });
    assert.deepEqual(
      two.groups.map((g) => g.parts),
      [["pages"], ["bios"]],
    );
    // a part's own source wins over the set's, and --from wins over both
    assert.equal(
      planContentSet(c, "mysite", { parts: ["assets"], to: "stage" }).groups[0]!.from,
      "dev",
    );
    assert.equal(
      planContentSet(c, "mysite", { parts: ["assets"], from: "stage", to: "dev" }).groups[0]!.from,
      "stage",
    );
    assert.throws(() => planContentSet(c, "mysite", { parts: ["nope"] }), code("USAGE"));
    assert.throws(
      () => planContentSet(parseConfig({ contentSets: { x: { paths: ["/a"] } } }), "x"),
      /no source/,
    );
    assert.equal(stage.calls.length + dev.calls.length, 0, "planning contacts nothing");
  });

  it("syncs a set, enforces the sync safety rules, and records when each part was installed", async () => {
    const stage = await aem();
    const dev = await aem();
    const c = cfg(stage, dev);
    const dir = tmpDir();
    const envs = {
      XDG_CONFIG_HOME: dir,
      APPDATA: dir,
      AEM_ENV_STAGE_TOKEN: "t",
      AEM_ENV_DEV_TOKEN: "t",
      AEM_AUDIT_LOG: "off",
    } as NodeJS.ProcessEnv;
    const project = path.join(dir, "aem.config.json");
    // not confirmed: nothing is sent and nothing is recorded
    await assert.rejects(
      syncContentSet(c, "simple", { projectKey: project }, { env: envs }),
      code("CONFIRMATION_REQUIRED"),
    );
    assert.equal(dev.calls.length, 0);
    assert.equal(lastRuns(project, getContentSet(c, "simple"), envs).all, undefined);

    const r = await syncContentSet(
      c,
      "simple",
      { confirm: true, projectKey: project },
      { env: envs },
    );
    assert.equal(r.results.length, 1);
    assert.deepEqual(r.results[0]!.paths, ["/content/a", "/content/b"]);
    const run = lastRuns(project, getContentSet(c, "simple"), envs).all!;
    assert.equal(run.ok, true);
    assert.equal(run.from, "stage");
    assert.equal(run.to, "dev");
    assert.ok(Date.now() - Date.parse(run.at) < 60_000);
    // another project's set of the same name is separate
    assert.equal(
      lastRuns(path.join(dir, "other", "aem.config.json"), getContentSet(c, "simple"), envs).all,
      undefined,
    );
    assert.equal(fs.statSync(path.join(dir, "aemkit", "content-sets.json")).isFile(), true);

    // a failing sync is recorded as a failure and keeps the last good time
    dev.cdnBlocksPackMgr = true;
    await assert.rejects(
      syncContentSet(c, "simple", { confirm: true, projectKey: project }, { env: envs }),
      code("REMOTE_ERROR"),
    );
    const failed = lastRuns(project, getContentSet(c, "simple"), envs).all!;
    assert.equal(failed.ok, false);
    assert.equal(failed.lastOkAt, run.at);
    assert.match(failed.error ?? "", /blocked/);
  });

  it("creates, extends, splits and removes sets in the config file", () => {
    const dir = tmpDir();
    const file = path.join(dir, "aem.config.json");
    const opts = { cwd: dir, env: { XDG_CONFIG_HOME: dir } as NodeJS.ProcessEnv };
    const read = () => JSON.parse(fs.readFileSync(file, "utf8")).contentSets;
    const first = saveContentSet(
      { name: "mysite", from: "prod", addPaths: ["/content/mysite"], description: "site" },
      opts,
    );
    assert.equal(first.created, true);
    assert.equal(first.file, file, "defaults to the project file, shared through git");
    assert.deepEqual(read().mysite.paths, ["/content/mysite"]);
    saveContentSet({ name: "mysite", addPaths: ["/content/mysite", "/content/dam/mysite"] }, opts);
    assert.deepEqual(read().mysite.paths, ["/content/mysite", "/content/dam/mysite"]);
    // adding a part moves the plain paths into part "all"
    saveContentSet(
      { name: "mysite", part: { name: "bios", from: "stage" }, addPaths: ["/content/bios"] },
      opts,
    );
    const s = read().mysite;
    assert.equal(s.paths, undefined);
    assert.deepEqual(s.parts.all.paths, ["/content/mysite", "/content/dam/mysite"]);
    assert.deepEqual(s.parts.bios, { from: "stage", paths: ["/content/bios"] });
    assert.throws(() => saveContentSet({ name: "mysite", addPaths: ["/x"] }, opts), /which part/);
    saveContentSet(
      { name: "mysite", part: { name: "all" }, removePaths: ["/content/dam/mysite"] },
      opts,
    );
    assert.deepEqual(read().mysite.parts.all.paths, ["/content/mysite"]);
    // clearing a default, then removing a part and the set
    saveContentSet({ name: "mysite", from: "" }, opts);
    assert.equal(read().mysite.from, undefined);
    assert.equal(removeContentSet("mysite", { ...opts, part: "bios" }).removed, "part");
    assert.equal(removeContentSet("mysite", { ...opts, part: "all" }).removed, "set");
    assert.equal(read().mysite, undefined);
    assert.throws(() => removeContentSet("mysite", opts), code("UNKNOWN_CONTENT_SET"));
    assert.throws(
      () => saveContentSet({ name: "bad name", addPaths: ["/a"] }, opts),
      code("CONFIG_INVALID"),
    );
    assert.throws(
      () => saveContentSet({ name: "x", addPaths: ["nope"] }, opts),
      code("CONFIG_INVALID"),
    );
  });
});

describe("timeAgo", () => {
  it("describes elapsed time", async () => {
    const { timeAgo } = await import("./index.js");
    const now = Date.parse("2026-12-21T12:00:00Z");
    const at = (s: number) => new Date(now - s * 1000).toISOString();
    assert.equal(timeAgo(at(30), now), "just now");
    assert.equal(timeAgo(at(120), now), "2 minutes ago");
    assert.equal(timeAgo(at(3600), now), "1 hour ago");
    assert.equal(timeAgo(at(3 * 86400 + 5), now), "3 days ago");
  });
});

describe("splitting big content sets", () => {
  it("cuts a path into its own node and groups of direct children", async () => {
    const kids: Record<string, string[]> = {
      "/content/big": [
        "/content/big/a",
        "/content/big/b",
        "/content/big/c",
        "/content/big/d",
        "/content/big/e",
      ],
      "/content/small": [],
    };
    const chunks = await splitChunks(
      ["/content/big", "/content/small"],
      ["x$"],
      2,
      async (p) => kids[p] ?? [],
    );
    assert.deepEqual(
      chunks.map((c) => c.paths),
      [
        ["/content/big"],
        ["/content/big/a", "/content/big/b"],
        ["/content/big/c", "/content/big/d"],
        ["/content/big/e", "/content/small"],
      ],
    );
    assert.deepEqual(chunks[0]!.exclude, ["x$", "^(?:/content/big)/.+"]);
    assert.deepEqual(chunks[1]!.exclude, ["x$"]);
    // the "self" package keeps the node and its properties but no descendants
    assert.equal(new RegExp(chunks[0]!.exclude[1]!).test("/content/big/a"), true);
    assert.equal(new RegExp(chunks[0]!.exclude[1]!).test("/content/big"), false);
    assert.equal(new RegExp(chunks[0]!.exclude[1]!).test("/content/bigger"), false);
  });

  it("syncs a split part as several packages and records it once", async () => {
    const stage = await aem();
    const dev = await aem();
    const folder = (extra: Record<string, unknown> = {}) => ({
      "jcr:primaryType": "sling:Folder",
      ...extra,
    });
    stage.tree.content = folder({
      big: folder({ a: folder(), b: folder(), c: folder(), d: folder(), e: folder() }),
    });
    const c = parseConfig({
      environments: {
        stage: { url: stage.url, auth: { type: "token" } },
        dev: { url: dev.url, auth: { type: "token" }, access: "write" },
      },
      contentSets: { big: { from: "stage", to: "dev", split: 2, paths: ["/content/big"] } },
    });
    assert.equal(planContentSet(c, "big").groups[0]!.split, 2);
    const dir = tmpDir();
    const envs = {
      XDG_CONFIG_HOME: dir,
      APPDATA: dir,
      AEM_ENV_STAGE_TOKEN: "t",
      AEM_ENV_DEV_TOKEN: "t",
      AEM_AUDIT_LOG: "off",
    } as NodeJS.ProcessEnv;
    const progress: string[] = [];
    const r = await syncContentSet(
      c,
      "big",
      { confirm: true, projectKey: path.join(dir, "aem.config.json") },
      { env: envs, onProgress: (m) => progress.push(m) },
    );
    assert.equal(r.results[0]!.packages, 4, "self + 5 children in groups of 2");
    assert.equal(stage.calls.filter((x) => x.includes("cmd=build")).length, 4);
    const roots = stage.calls.filter((x) => x.startsWith("BODY")).join("\n");
    assert.match(roots, /filter\/f0\/root=\/content\/big\b/);
    assert.match(roots, /root=\/content\/big\/e/);
    assert.ok(progress.some((m) => /package 4 of 4/.test(m)));
    const run = lastRuns(path.join(dir, "aem.config.json"), getContentSet(c, "big"), envs).all!;
    assert.equal(run.ok, true);
  });
});

describe("discovering content paths in a project", () => {
  it("reads vault filters, classifies roots and suggests conventional content paths", () => {
    const dir = tmpDir();
    const filter = (module: string, body: string) => {
      const f = path.join(dir, module, "src/main/content/META-INF/vault/filter.xml");
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(
        f,
        `<?xml version="1.0"?>\n<workspaceFilter version="1.0">\n${body}\n</workspaceFilter>`,
      );
    };
    filter(
      "ui.apps",
      `<filter root="/apps/acme" mode="merge"><exclude pattern="/apps/acme/i18n.*"/></filter>\n<filter root="/apps/sling"/>\n<filter root="/oak:index/x"/>`,
    );
    filter(
      "ui.content",
      `<filter root="/conf/acme" mode="replace"/>\n<filter root="/content/acme/us/en"><include pattern="/content/acme/us/en(/.*)?"/></filter>`,
    );
    fs.mkdirSync(path.join(dir, "target", "x", "META-INF", "vault"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "target", "x", "META-INF", "vault", "filter.xml"),
      '<filter root="/content/ignored"/>',
    );
    const r = discoverContentPaths(dir);
    assert.deepEqual(
      r.filters.map((f) => [f.module, f.root, f.kind, f.mode]),
      [
        ["ui.apps", "/apps/acme", "code", "merge"],
        ["ui.apps", "/apps/sling", "code", "replace"],
        ["ui.apps", "/oak:index/x", "code", "replace"],
        ["ui.content", "/conf/acme", "config", "replace"],
        ["ui.content", "/content/acme/us/en", "content", "replace"],
      ],
    );
    assert.deepEqual(r.filters[0]!.excludes, ["/apps/acme/i18n.*"]);
    assert.deepEqual(r.filters[4]!.includes, ["/content/acme/us/en(/.*)?"]);
    assert.deepEqual(r.appIds, ["acme"]);
    const cands = r.candidates.map((c) => c.path);
    assert.ok(cands.includes("/content/dam/acme") && cands.includes("/content/acme"));
    assert.ok(!cands.includes("/conf/acme"), "already a filter root");
  });

  it("finds content paths the source code mentions and whether a filter covers them", () => {
    const dir = tmpDir();
    const put = (rel: string, text: string) => {
      const f = path.join(dir, rel);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, text);
    };
    put(
      "ui.content/src/main/content/META-INF/vault/filter.xml",
      '<workspaceFilter><filter root="/content/acme"/></workspaceFilter>',
    );
    put(
      "core/src/main/java/Footer.java",
      'String xf = "/content/experience-fragments/acme/us/en/site/footer/master"; String p = "/content/acme/us/en";',
    );
    put(
      "ui.apps/src/main/content/jcr_root/apps/acme/x/footer.html",
      '<sly data-sly-resource="/content/dam/acme/logo.svg"/>',
    );
    put(
      "ui.apps/src/main/content/jcr_root/apps/acme/x/b.json",
      '{"model":"/conf/acme/settings/dam/cfm/models/bio"}',
    );
    put("core/src/test/java/FooterTest.java", 'load("/content/experience-fragments/acme/x");');
    put("node_modules/x/index.js", '"/content/ignored/me"');
    const r = discoverContentPaths(dir).references;
    const by = Object.fromEntries(r.map((x) => [x.path, x]));
    assert.equal(by["/content/experience-fragments/acme"]!.kind, "experience-fragment");
    assert.equal(by["/content/experience-fragments/acme"]!.files, 2);
    assert.equal(by["/content/experience-fragments/acme"]!.covered, false);
    assert.equal(by["/content/acme"]!.covered, true);
    assert.equal(by["/content/dam/acme"]!.kind, "asset");
    assert.equal(by["/conf/acme"]!.kind, "config");
    assert.ok(!by["/content/ignored"]);
  });
});
