import assert from "node:assert/strict";
import * as path from "node:path";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { fakeJdk, freePort, tmpDir, write } from "@aemkit/core/testing";
import { createMcpServer } from "./mcp.js";

type Payload = { ok: boolean; data?: any; error?: { code: string; hint?: string } }; // eslint-disable-line @typescript-eslint/no-explicit-any

async function connect(env: NodeJS.ProcessEnv = {}) {
  const cfgHome = tmpDir();
  const server = createMcpServer({
    ...process.env,
    XDG_CONFIG_HOME: cfgHome,
    APPDATA: cfgHome,
    AEM_CONFIG: "",
    ...env,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { isError: r.isError === true, payload: r.structuredContent as Payload };
  };
  return { client, call };
}

async function projectDir() {
  const dir = tmpDir();
  const jdk = fakeJdk(tmpDir());
  const [port, debugPort] = [await freePort(), await freePort()];
  write(
    path.join(dir, "aem.config.json"),
    JSON.stringify({
      sdk: {
        home: path.join(dir, "sdk"),
        java: { home: jdk },
        instances: { author: { port, debugPort } },
      },
    }),
  );
  const xdg = tmpDir();
  write(
    path.join(xdg, "aemkit", "config.json"),
    JSON.stringify({
      environments: {
        stage: { url: "https://author.example.com", auth: { type: "token" } },
        dev: { url: "https://dev.example.com", auth: { type: "token" }, access: "write" },
      },
    }),
  );
  return { dir, port, xdg, userEnv: { XDG_CONFIG_HOME: xdg, APPDATA: xdg } };
}

describe("mcp server", () => {
  it("tells a connecting agent how to use the server, and explains an empty query", async () => {
    const { client, call } = await connect();
    const text = client.getInstructions() ?? "";
    for (const word of [
      "doctor",
      "env_list",
      "env_test",
      "query_run",
      "confirm",
      "cannot log in",
    ]) {
      assert.ok(text.includes(word), `instructions mention ${word}`);
    }
    const r = await call("query_run", { env: "local" });
    assert.equal(r.payload.error?.code, "USAGE");
    assert.match(r.payload.error?.hint ?? "", /`query`/);
  });

  it("exposes the expected tools with correct safety annotations", async () => {
    const { client } = await connect();
    const tools = (await client.listTools()).tools;
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const n of [
      "instance_list",
      "instance_start",
      "instance_stop",
      "instance_restart",
      "instance_wait",
      "instance_logs",
      "sdk_install",
      "build_plan",
      "build_run",
      "project_create",
      "content_plan",
      "content_sync",
      "content_set_list",
      "content_set_discover",
      "content_set_save",
      "content_set_plan",
      "content_set_sync",
      "content_package_create",
      "content_package_install",
      "content_package_ls",
      "content_package_rm",
      "content_package_restore",
      "content_diff",
      "audit_log",
      "env_list",
      "env_test",
      "crx_ls",
      "crx_tree",
      "crx_get",
      "crx_cat",
      "crx_stat",
      "query_run",
      "doctor",
      "config_show",
    ]) {
      assert.ok(byName[n], `missing ${n}`);
      assert.ok(
        byName[n]!.description && byName[n]!.description!.length > 20,
        `${n} needs a description`,
      );
    }
    for (const ro of [
      "instance_list",
      "instance_wait",
      "instance_logs",
      "build_plan",
      "content_plan",
      "env_list",
      "env_test",
      "crx_ls",
      "crx_tree",
      "crx_get",
      "crx_cat",
      "crx_stat",
      "query_run",
      "content_package_ls",
      "content_diff",
      "content_set_list",
      "content_set_discover",
      "content_set_plan",
      "audit_log",
      "doctor",
      "config_show",
    ]) {
      assert.equal(byName[ro]!.annotations?.readOnlyHint, true, ro);
    }
    for (const w of [
      "content_sync",
      "content_set_sync",
      "content_package_install",
      "content_package_rm",
      "content_package_restore",
    ]) {
      assert.equal(byName[w]!.annotations?.destructiveHint, true, w);
    }
    for (const forbidden of [
      "env_login",
      "env_logout",
      "env_trust",
      "env_add",
      "env_remove",
      "instance_add",
    ]) {
      assert.equal(byName[forbidden], undefined, `${forbidden} must not be exposed to agents`);
    }
    assert.equal(byName.instance_stop!.annotations?.destructiveHint, true);
    const res = (await client.listResources()).resources.map((r) => r.uri);
    assert.deepEqual(res.sort(), ["aem://config", "aem://instances"]);
  });

  it("returns structured results and typed errors", async () => {
    const { dir } = await projectDir();
    const { call } = await connect();
    const list = await call("instance_list", { cwd: dir });
    assert.equal(list.isError, false);
    assert.equal(list.payload.data.instances[0].state, "stopped");
    const logs = await call("instance_logs", {
      name: "author",
      file: "../../etc/passwd",
      cwd: dir,
    });
    assert.equal(logs.isError, true);
    assert.equal(logs.payload.error?.code, "USAGE");
    const unknown = await call("instance_logs", { name: "nope", cwd: dir });
    assert.equal(unknown.payload.error?.code, "UNKNOWN_INSTANCE");
    const start = await call("instance_start", { cwd: dir });
    assert.equal(start.isError, true);
    assert.equal(start.payload.error?.code, "NOT_INSTALLED");
    assert.equal(
      start.payload.data.results[0].error.code,
      "NOT_INSTALLED",
      "per-instance detail is included on failure",
    );
    const badInput = await call("instance_logs", { name: "author", lines: 999999, cwd: dir });
    assert.equal(badInput.isError, true, "schema violations are errors");
  });

  it("guards content_sync behind access, confirm and secrets stay out of results", async () => {
    const { dir, userEnv } = await projectDir();
    const { call } = await connect({
      ...userEnv,
      AEM_ENV_STAGE_TOKEN: "super-secret-token",
      AEM_ENV_DEV_TOKEN: "other-secret",
    });
    const envs = await call("env_list", { cwd: dir });
    assert.deepEqual(
      envs.payload.data.environments.map((e: { name: string }) => e.name),
      ["local", "stage", "dev"],
    );
    assert.equal(JSON.stringify(envs).includes("super-secret-token"), false);
    const plan = await call("content_plan", {
      paths: ["/content/a"],
      from: "stage",
      to: "dev",
      cwd: dir,
    });
    assert.equal(plan.payload.data.plan.backup, true);
    const readOnly = await call("content_sync", {
      paths: ["/content/a"],
      from: "dev",
      to: "stage",
      confirm: true,
      cwd: dir,
    });
    assert.equal(readOnly.payload.error?.code, "READ_ONLY_ENVIRONMENT");
    const noConfirm = await call("content_sync", {
      paths: ["/content/a"],
      from: "stage",
      to: "dev",
      confirm: false,
      cwd: dir,
    });
    assert.equal(noConfirm.payload.error?.code, "CONFIRMATION_REQUIRED");
    const projectEnv = await call("crx_ls", { env: "nope", cwd: dir });
    assert.equal(projectEnv.payload.error?.code, "UNKNOWN_ENVIRONMENT");
    for (const r of [readOnly, noConfirm, projectEnv, plan]) {
      assert.equal(JSON.stringify(r).includes("super-secret-token"), false);
      assert.equal(JSON.stringify(r).includes("other-secret"), false);
    }
    const cfg = await call("config_show", { cwd: dir });
    assert.equal(JSON.stringify(cfg).includes("super-secret-token"), false);
  });

  it("lets an agent discover paths and save a content set into the project file", async () => {
    const { dir, userEnv } = await projectDir();
    write(
      path.join(dir, "ui.content/src/main/content/META-INF/vault/filter.xml"),
      '<workspaceFilter version="1.0"><filter root="/apps/acme"/><filter root="/content/acme"/></workspaceFilter>',
    );
    const { call } = await connect(userEnv);
    const d = await call("content_set_discover", { cwd: dir });
    assert.ok(d.payload.data.filters.some((f: { root: string }) => f.root === "/content/acme"));
    assert.deepEqual(d.payload.data.appIds, ["acme"]);
    const s = await call("content_set_save", {
      cwd: dir,
      name: "acme",
      from: "stage",
      parts: [
        { name: "pages", paths: ["/content/acme"], split: 10 },
        { name: "assets", paths: ["/content/dam/acme"] },
      ],
    });
    assert.equal(s.isError, false, JSON.stringify(s.payload));
    const l = await call("content_set_list", { cwd: dir });
    const set = l.payload.data.sets.find((x: { name: string }) => x.name === "acme");
    assert.equal(set.parts.length, 2);
  });

  it("runs doctor and plans a build without side effects", async () => {
    const { dir } = await projectDir();
    const { call } = await connect();
    const d = await call("doctor", { cwd: dir });
    assert.ok(d.payload.data.checks.length > 3);
    const noProject = await call("build_plan", { cwd: dir });
    assert.equal(noProject.payload.error?.code, "NO_PROJECT");
  });

  it(
    "starts, waits and stops via tools (fake java)",
    { skip: process.platform === "win32" },
    async () => {
      const { dir, port } = await projectDir();
      write(path.join(dir, "sdk", "author", `aem-author-p${port}.jar`), "jar");
      const { call } = await connect();
      const s = await call("instance_start", { cwd: dir });
      assert.equal(s.isError, false, JSON.stringify(s.payload));
      assert.equal(s.payload.data.results[0].data.ready, false, "wait defaults to false for MCP");
      const w = await call("instance_wait", { cwd: dir, timeout_seconds: 30 });
      assert.equal(w.isError, false, JSON.stringify(w.payload));
      assert.equal(
        (await call("instance_list", { cwd: dir })).payload.data.instances[0].state,
        "running",
      );
      const stop = await call("instance_stop", { cwd: dir });
      assert.equal(stop.isError, false);
      assert.equal(
        (await call("instance_list", { cwd: dir })).payload.data.instances[0].state,
        "stopped",
      );
    },
  );
});
