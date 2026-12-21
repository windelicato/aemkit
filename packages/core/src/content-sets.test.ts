import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import {
  getContentSet,
  lastRuns,
  listContentSets,
  parseConfig,
  planContentSet,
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
