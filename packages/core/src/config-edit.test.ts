import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
  CredentialStore,
  addEnvironment,
  addInstance,
  loadConfig,
  nextFreePort,
  removeEnvironment,
} from "./index.js";
import { tmpDir } from "./testing.js";

const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c;
const URL_DEV = "https://author-p1-e1.adobeaemcloud.com";

function sandbox() {
  const xdg = tmpDir();
  const cwd = tmpDir();
  const env = { XDG_CONFIG_HOME: xdg, APPDATA: xdg } as NodeJS.ProcessEnv;
  return { xdg, cwd, env, opts: { cwd, env } };
}
const userFile = (xdg: string) => path.join(xdg, "aemkit", "config.json");

describe("addEnvironment / removeEnvironment", () => {
  it("writes the user-level file, stores only the origin, and the result loads", () => {
    const s = sandbox();
    const r = addEnvironment(
      {
        name: "dev",
        url: `${URL_DEV}/ui#/aem/start.html`,
        auth: { type: "token" },
        consoleOrg: "myorg",
      },
      s.opts,
    );
    assert.equal(r.scope, "user");
    assert.equal(r.file, userFile(s.xdg));
    assert.equal(r.environment.url, URL_DEV);
    assert.equal(r.needsTrust, false);
    const cfg = loadConfig({ cwd: s.cwd, env: s.env }).config;
    assert.equal(cfg.environments.dev?.url, URL_DEV);
    assert.equal(cfg.environments.dev?.access, "read");
    assert.equal(cfg.environments.dev?.consoleOrg, "myorg");
  });

  it("refuses duplicates unless forced, and keeps other settings in the file", () => {
    const s = sandbox();
    fs.mkdirSync(path.dirname(userFile(s.xdg)), { recursive: true });
    fs.writeFileSync(userFile(s.xdg), JSON.stringify({ sdk: { home: "~/x" } }));
    addEnvironment({ name: "dev", url: URL_DEV, auth: { type: "token" } }, s.opts);
    assert.throws(
      () => addEnvironment({ name: "dev", url: URL_DEV, auth: { type: "token" } }, s.opts),
      code("ALREADY_EXISTS"),
    );
    const again = addEnvironment(
      {
        name: "dev",
        url: URL_DEV,
        auth: { type: "basic", user: "admin" },
        access: "write",
        force: true,
        setDefault: true,
      },
      s.opts,
    );
    assert.equal(again.replaced, true);
    const raw = JSON.parse(fs.readFileSync(userFile(s.xdg), "utf8"));
    assert.equal(raw.sdk.home, "~/x");
    assert.equal(raw.defaultEnvironment, "dev");
    assert.equal(raw.environments.dev.auth.user, "admin");
  });

  it("validates names, URLs and the command-in-project rule, writing nothing on failure", () => {
    const s = sandbox();
    assert.throws(
      () => addEnvironment({ name: "Local", url: URL_DEV, auth: { type: "token" } }, s.opts),
      code("CONFIG_INVALID"),
    );
    assert.throws(
      () => addEnvironment({ name: "local", url: URL_DEV, auth: { type: "token" } }, s.opts),
      code("CONFIG_INVALID"),
    );
    assert.throws(
      () =>
        addEnvironment(
          { name: "x", url: "http://evil.example.com", auth: { type: "token" } },
          s.opts,
        ),
      code("CONFIG_INVALID"),
    );
    assert.throws(
      () =>
        addEnvironment(
          { name: "x", url: "https://u:p@h.example.com", auth: { type: "token" } },
          s.opts,
        ),
      code("CONFIG_INVALID"),
    );
    assert.throws(
      () =>
        addEnvironment(
          { name: "x", url: URL_DEV, auth: { type: "command", command: ["p"] }, scope: "project" },
          s.opts,
        ),
      code("CONFIG_INVALID"),
    );
    assert.equal(fs.existsSync(userFile(s.xdg)), false);
  });

  it("project scope writes aem.config.json and flags that trust is needed", () => {
    const s = sandbox();
    const r = addEnvironment(
      { name: "stage", url: URL_DEV, auth: { type: "token" }, scope: "project" },
      s.opts,
    );
    assert.equal(r.file, path.join(s.cwd, "aem.config.json"));
    assert.equal(r.needsTrust, true);
    assert.deepEqual(loadConfig({ cwd: s.cwd, env: s.env }).projectEnvironments, ["stage"]);
  });

  it("will not overwrite a file it cannot parse", () => {
    const s = sandbox();
    fs.mkdirSync(path.dirname(userFile(s.xdg)), { recursive: true });
    fs.writeFileSync(userFile(s.xdg), "{ not json");
    assert.throws(
      () => addEnvironment({ name: "dev", url: URL_DEV, auth: { type: "token" } }, s.opts),
      code("CONFIG_INVALID"),
    );
    assert.equal(fs.readFileSync(userFile(s.xdg), "utf8"), "{ not json");
  });

  it("removes the definition, the default pointer and the stored credential", () => {
    const s = sandbox();
    addEnvironment(
      { name: "dev", url: URL_DEV, auth: { type: "token" }, setDefault: true },
      s.opts,
    );
    const store = new CredentialStore(s.env);
    store.set("dev", { origin: URL_DEV, token: "secret-token-value" });
    const r = removeEnvironment("dev", s.opts);
    assert.equal(r.removedCredential, true);
    assert.equal(store.get("dev", URL_DEV), undefined);
    const raw = JSON.parse(fs.readFileSync(userFile(s.xdg), "utf8"));
    assert.deepEqual(raw.environments, {});
    assert.equal(raw.defaultEnvironment, undefined);
    assert.throws(() => removeEnvironment("dev", s.opts), code("UNKNOWN_ENVIRONMENT"));
  });
});

describe("addInstance", () => {
  it("keeps the built-in author and publish when the file defines none, and picks free ports", () => {
    const s = sandbox();
    const cfg = loadConfig({ cwd: s.cwd, env: s.env }).config;
    assert.equal(nextFreePort(cfg), 4504);
    assert.equal(nextFreePort(cfg, "debug"), 5007);
    const r = addInstance({ name: "author2", port: 4504, debugPort: 5007 }, s.opts);
    assert.equal(r.file, path.join(s.cwd, "aem.config.json"));
    const after = loadConfig({ cwd: s.cwd, env: s.env }).config;
    assert.deepEqual(Object.keys(after.sdk.instances).sort(), ["author", "author2", "publish"]);
    assert.equal(after.sdk.instances.author?.port, 4502);
  });

  it("rejects duplicate names and ports", () => {
    const s = sandbox();
    assert.throws(
      () => addInstance({ name: "author", port: 4600 }, s.opts),
      code("ALREADY_EXISTS"),
    );
    assert.throws(() => addInstance({ name: "qa", port: 4502 }, s.opts), code("CONFIG_INVALID"));
    assert.throws(
      () => addInstance({ name: "qa", port: 4600, debugPort: 5005 }, s.opts),
      code("CONFIG_INVALID"),
    );
    assert.throws(
      () => addInstance({ name: "qa", port: 4600, debugPort: 4600 }, s.opts),
      code("CONFIG_INVALID"),
    );
    assert.throws(
      () => addInstance({ name: "bad name", port: 4600 }, s.opts),
      code("CONFIG_INVALID"),
    );
  });
});
