import assert from "node:assert/strict";
import * as net from "node:net";
import { describe, it } from "node:test";
import type { AemError } from "./errors.js";
import { layout } from "./instance.js";
import {
  failureOf,
  instanceList,
  instanceLogs,
  instanceRestart,
  instanceStart,
  instanceStop,
  instanceWait,
  createProject,
} from "./operations.js";
import { fakeJdk, freePort, testConfig, tmpDir, write } from "./testing.js";

async function twoInstances() {
  const jdk = fakeJdk(tmpDir());
  const [p1, p2, d1, d2] = [await freePort(), await freePort(), await freePort(), await freePort()];
  const config = testConfig({
    sdk: {
      home: tmpDir(),
      java: { home: jdk },
      instances: { author: { port: p1, debugPort: d1 }, publish: { port: p2, debugPort: d2 } },
    },
  });
  for (const [name, i] of Object.entries(config.sdk.instances)) {
    write(layout(config, { name, ...i }).jar, "jar");
  }
  return { config, p1, p2 };
}

describe("operations (fake java)", { skip: process.platform === "win32" }, () => {
  it("starts, waits, restarts and stops several instances", async () => {
    const { config } = await twoInstances();
    const started = await instanceStart(config, { timeoutMs: 20_000 });
    assert.equal(started.ok, true);
    assert.ok(started.results.every((r) => r.data?.ready));
    const list = await instanceList(config);
    assert.deepEqual(
      list.instances.map((i) => i.state),
      ["running", "running"],
    );
    const oldPids = started.results.map((r) => r.data!.pid);
    const restarted = await instanceRestart(config, { names: ["author"], timeoutMs: 20_000 });
    assert.equal(restarted.ok, true);
    assert.notEqual(restarted.results[0]!.data!.pid, oldPids[0]);
    const waited = await instanceWait(config, { timeoutMs: 5000 });
    assert.equal(waited.ok, true);
    const stopped = await instanceStop(config, {});
    assert.equal(stopped.ok, true);
    assert.deepEqual(
      (await instanceList(config)).instances.map((i) => i.state),
      ["stopped", "stopped"],
    );
  });

  it("reports partial failure per instance and keeps the first failure's code", async () => {
    const { config, p2 } = await twoInstances();
    const blocker = net.createServer().listen(p2);
    await new Promise((r) => blocker.once("listening", r));
    try {
      const r = await instanceStart(config, { timeoutMs: 20_000 });
      assert.equal(r.ok, false);
      const byName = Object.fromEntries(r.results.map((x) => [x.name, x]));
      assert.equal(byName.author!.ok, true);
      assert.equal(byName.publish!.error?.code, "PORT_IN_USE");
      const err = failureOf(r)!;
      assert.equal(err.code, "PORT_IN_USE");
      assert.equal(err.exitCode, 5);
      assert.match(err.message, /publish/);
    } finally {
      blocker.close();
      await instanceStop(config, {});
    }
  });

  it("no-wait returns right after launch", async () => {
    const { config } = await twoInstances();
    const r = await instanceStart(config, { names: ["author"], wait: false });
    assert.equal(r.results[0]!.data!.ready, false);
    await instanceStop(config, {});
  });

  it("lists logs and clamps line counts", async () => {
    const { config } = await twoInstances();
    write(
      `${layout(config, { name: "author", ...config.sdk.instances.author! }).logDir}/error.log`,
      "a\nb\n",
    );
    assert.deepEqual(
      (instanceLogs(config, { name: "author", list: true }) as { files: string[] }).files,
      ["error.log"],
    );
    assert.deepEqual(
      (instanceLogs(config, { name: "author", lines: -5 }) as { lines: string[] }).lines,
      [],
    );
    assert.throws(
      () => instanceLogs(config, { name: "nope" }),
      (e: unknown) => (e as AemError).code === "UNKNOWN_INSTANCE",
    );
  });
});

describe("createProject", () => {
  it("dry-run plans without side effects; refuses to overwrite", async () => {
    const dir = tmpDir();
    const config = testConfig();
    const d = await createProject(config, { title: "T", package: "site", dir, dryRun: true });
    assert.equal(d.executed, false);
    write(`${dir}/site/pom.xml`);
    await assert.rejects(
      createProject(config, { title: "T", package: "site", dir }),
      (e: unknown) => (e as AemError).code === "ALREADY_EXISTS",
    );
  });
});
