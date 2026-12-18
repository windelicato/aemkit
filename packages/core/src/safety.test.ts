import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { after, describe, it } from "node:test";
import {
  auditFile,
  describeEnvironments,
  describeExpiry,
  diffContent,
  installPackage,
  jwtExpiry,
  parseConfig,
  readAudit,
  removePackage,
  restorePackage,
  syncContent,
  testEnvironment,
  type AemError,
} from "./index.js";
import { mockPackMgr, tmpDir, type MockAem } from "./testing.js";

const code = (c: string) => (e: unknown) => (e as AemError).code === c;
const mocks: MockAem[] = [];
after(async () => {
  for (const m of mocks) {
    await m.close();
  }
});
async function pair() {
  const a = await mockPackMgr();
  const b = await mockPackMgr();
  mocks.push(a, b);
  const config = parseConfig({
    environments: {
      stage: { url: a.url, auth: { type: "token" } },
      dev: { url: b.url, auth: { type: "token" }, access: "write" },
    },
  });
  const xdg = tmpDir();
  const env = {
    XDG_CONFIG_HOME: xdg,
    APPDATA: xdg,
    AEM_ENV_STAGE_TOKEN: "t",
    AEM_ENV_DEV_TOKEN: "t",
  } as NodeJS.ProcessEnv;
  return { stage: a, dev: b, config, env };
}

const jwt = (exp: number) =>
  `${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.sig`;

describe("restore, dry run and audit", () => {
  it("restores a package that is on the environment, and refuses the unknown, read-only and unconfirmed", async () => {
    const { dev, stage, config, env } = await pair();
    dev.packages.push({
      name: "aemkit-backup-1",
      group: "aemkit",
      path: "/etc/packages/aemkit/aemkit-backup-1.zip",
    });
    const input = { group: "aemkit", name: "aemkit-backup-1" };
    await assert.rejects(
      restorePackage(config, "dev", input, { env }),
      code("CONFIRMATION_REQUIRED"),
    );
    await assert.rejects(
      restorePackage(config, "stage", { ...input, confirm: true }, { env }),
      code("READ_ONLY_ENVIRONMENT"),
    );
    await assert.rejects(
      restorePackage(config, "dev", { group: "aemkit", name: "nope", confirm: true }, { env }),
      code("NOT_FOUND"),
    );
    const r = await restorePackage(config, "dev", { ...input, confirm: true }, { env });
    assert.equal(r.restored, "aemkit/aemkit-backup-1");
    assert.ok(
      dev.calls.some((c) => c.includes("/etc/packages/aemkit/aemkit-backup-1.zip?cmd=install")),
    );
    assert.equal(stage.calls.length, 0);
    const entries = readAudit(10, env);
    assert.deepEqual(
      entries.map((x) => `${x.action}:${x.outcome}`),
      ["package.restore:failed", "package.restore:ok"],
      "refusals before any attempt (read-only, unconfirmed) are not logged; real attempts are",
    );
    assert.equal(entries[1]!.targets[0], "aemkit/aemkit-backup-1");
  });

  it("dry-runs a restore without installing, and needs no confirmation", async () => {
    const { dev, config, env } = await pair();
    dev.packages.push({ name: "p", group: "aemkit", path: "/etc/packages/aemkit/p.zip" });
    const r = await restorePackage(
      config,
      "dev",
      { group: "aemkit", name: "p", dryRun: true },
      { env },
    );
    assert.match(r.dryRun!.report, /Dry run/);
    assert.ok(!dev.calls.some((c) => c.includes("cmd=install")));
    assert.equal(readAudit(10, env).length, 0);
  });

  it("dry-runs an install: uploads, asks, deletes the upload, installs nothing", async () => {
    const { dev, config, env } = await pair();
    const zip = `${tmpDir()}/p.zip`;
    fs.writeFileSync(zip, Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.alloc(40)]));
    const r = await installPackage(config, { to: "dev", file: zip, dryRun: true }, { env });
    assert.equal(r.installed, false);
    assert.ok(r.dryRun);
    const seq = dev.calls.map((c) => /cmd=(\w+)/.exec(c)?.[1]).filter(Boolean);
    assert.deepEqual(seq, ["upload", "dryrun", "delete"]);
    await assert.rejects(
      installPackage(config, { to: "stage", file: zip, dryRun: true }, { env }),
      code("READ_ONLY_ENVIRONMENT"),
      "a read-only environment is never uploaded to, even for a dry run",
    );
  });

  it("writes failures and successes to the audit log, never the secrets", async () => {
    const { dev, stage, config, env } = await pair();
    await syncContent(
      config,
      { paths: ["/content/a"], from: "stage", to: "dev", confirm: true },
      { env },
    );
    dev.blocked.add("/crx/packmgr/service/.json/etc/packages/up/p.zip?cmd=install");
    await assert.rejects(
      syncContent(
        config,
        { paths: ["/content/a"], from: "stage", to: "dev", confirm: true },
        { env },
      ),
    );
    await removePackage(config, "dev", { group: "aemkit", name: "a", confirm: true }, { env });
    const e = readAudit(10, env);
    assert.deepEqual(
      e.map((x) => `${x.action}:${x.outcome}`),
      ["content.sync:ok", "content.sync:failed", "package.remove:ok"],
    );
    assert.equal(e[1]!.error, "AUTH_FAILED");
    assert.deepEqual(e[0]!.environments, ["stage", "dev"]);
    assert.ok(!fs.readFileSync(auditFile(env), "utf8").includes("AEM_ENV"));
    assert.equal(
      stage.calls.some((c) => c.includes("cmd=install")),
      false,
    );
    // switched off
    const fresh = tmpDir();
    const off = { ...env, AEM_AUDIT_LOG: "off", XDG_CONFIG_HOME: fresh, APPDATA: fresh };
    await removePackage(
      config,
      "dev",
      { group: "aemkit", name: "a", confirm: true },
      { env: { ...off, AEM_ENV_DEV_TOKEN: "t" } },
    );
    assert.equal(readAudit(10, off).length, 0);
  });
});

describe("content diff", () => {
  it("lists added, modified and removed pages and counts the unchanged", async () => {
    const { stage, dev, config, env } = await pair();
    stage.pages = [
      { path: "/content/a", modified: "2026-01-02" },
      { path: "/content/a/new", modified: "2026-01-01" },
      { path: "/content/a/same", modified: "2026-01-01" },
      { path: "/content/a/changed", modified: "2026-03-01" },
    ];
    dev.pages = [
      { path: "/content/a", modified: "2026-01-02" },
      { path: "/content/a/same", modified: "2026-01-01" },
      { path: "/content/a/changed", modified: "2026-02-01" },
      { path: "/content/a/gone", modified: "2025-01-01" },
    ];
    const r = await diffContent(
      config,
      { paths: ["/content/a"], from: "stage", to: "dev" },
      { env },
    );
    assert.deepEqual(r.added, ["/content/a/new"]);
    assert.deepEqual(r.removed, ["/content/a/gone"]);
    assert.deepEqual(r.modified, [
      { path: "/content/a/changed", from: "2026-03-01", to: "2026-02-01" },
    ]);
    assert.equal(r.unchanged, 2);
    assert.equal(r.truncated, false);
    assert.ok(!dev.calls.some((c) => c.startsWith("POST")), "read-only");
    await assert.rejects(
      diffContent(config, { paths: ["/content/a"], from: "dev", to: "dev" }, { env }),
      code("USAGE"),
    );
  });
});

describe("token expiry", () => {
  it("shows when a stored token expires and warns in env test when it is close", async () => {
    const { stage, config, env } = await pair();
    stage.tokens.add(jwt(Math.floor(Date.now() / 1000) + 600));
    const soon = { ...env, AEM_ENV_STAGE_TOKEN: jwt(Math.floor(Date.now() / 1000) + 600) };
    const row = describeEnvironments(config, { env: soon }).find((e) => e.name === "stage")!;
    assert.ok(row.expiresAt);
    assert.match(describeExpiry(row.expiresAt!), /^expires in (9|10)m$/);
    const t = await testEnvironment(config, "stage", { env: soon });
    assert.equal(t.warnings.length, 1);
    assert.match(t.warnings[0]!, /aem env login stage/);
    const fine = {
      ...env,
      AEM_ENV_STAGE_TOKEN: jwt(Math.floor(Date.now() / 1000) + 5 * 3600),
    };
    stage.tokens.add(fine.AEM_ENV_STAGE_TOKEN);
    assert.deepEqual((await testEnvironment(config, "stage", { env: fine })).warnings, []);
    assert.equal(
      describeExpiry(new Date(Date.now() + 5 * 3600_000).toISOString()),
      "expires in 5h",
    );
    assert.match(
      describeExpiry(new Date(Date.now() - 2 * 3600_000).toISOString()),
      /^expired 2h ago$/,
    );
    assert.equal(
      describeEnvironments(config, { env }).find((e) => e.name === "stage")!.expiresAt,
      undefined,
    );
  });

  it("reads the expiry of Adobe IMS tokens, which state created_at and expires_in instead of exp", () => {
    const ims = (c: object) =>
      `${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify(c)).toString("base64url")}.sig`;
    const created = Date.UTC(2026, 11, 18, 0, 0, 0);
    assert.equal(
      jwtExpiry(ims({ created_at: String(created), expires_in: "86400000" }))?.toISOString(),
      "2026-12-19T00:00:00.000Z",
    );
    assert.equal(jwtExpiry(ims({ user: "x" })), undefined);
  });
});
