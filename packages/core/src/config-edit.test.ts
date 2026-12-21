import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
  CredentialStore,
  addEnvironment,
  addInstance,
  listInstances,
  loadConfig,
  nextFreePort,
  removeEnvironment,
  describeEnvironments,
  setEnvironmentGroup,
  addSdk,
  resolveEnvironment,
  discoverInstances,
  moveEnvironment,
  sortEnvironmentsAlphabetically,
  renameEnvironment,
  renameInstance,
  renameSdk,
  setEnvironmentColor,
  setInstanceColor,
  setSdkColor,
  removeSdk,
  setDefaultSdk,
  editSdkEnv,
  instanceEnv,
  parseDotenv,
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

describe("environment folders and ordering", () => {
  it("groups, ungroups, validates, and lists local first, ungrouped next, then each folder, in config order", () => {
    const s = sandbox();
    const add = (name: string, group?: string) =>
      addEnvironment({ name, url: URL_DEV, auth: { type: "token" }, group }, s.opts);
    add("sites2-dev", "Site 2");
    add("sites1-prod", "Site 1");
    add("sites1-dev", "Site 1");
    add("zeta");
    add("alpha");
    const names = () =>
      describeEnvironments(loadConfig({ cwd: s.cwd, env: s.env }).config, { env: s.env }).map(
        (e) => `${e.group ?? "-"}/${e.name}`,
      );
    assert.deepEqual(names(), [
      "-/local",
      "-/zeta",
      "-/alpha",
      "Site 2/sites2-dev",
      "Site 1/sites1-prod",
      "Site 1/sites1-dev",
    ]);
    // arrange by hand, then sort A-Z
    moveEnvironment("alpha", { before: "zeta" }, s.opts);
    moveEnvironment("sites1-dev", { before: "sites1-prod" }, s.opts);
    moveEnvironment("zeta", { after: "sites2-dev" }, s.opts);
    assert.deepEqual(
      names().slice(1, 3),
      ["-/zeta", "-/alpha"],
      "zeta stays ungrouped until moved",
    );
    assert.throws(() => moveEnvironment("alpha", { before: "nope" }, s.opts), code("USAGE"));
    assert.throws(() => moveEnvironment("alpha", {}, s.opts), code("USAGE"));
    sortEnvironmentsAlphabetically(s.opts);
    assert.deepEqual(names(), [
      "-/local",
      "-/alpha",
      "-/zeta",
      "Site 1/sites1-dev",
      "Site 1/sites1-prod",
      "Site 2/sites2-dev",
    ]);
    assert.equal(setEnvironmentGroup("zeta", "Site 2", s.opts).group, "Site 2");
    assert.ok(names().includes("Site 2/zeta"));
    setEnvironmentGroup("zeta", undefined, s.opts);
    assert.ok(names().includes("-/zeta"));
    assert.throws(() => setEnvironmentGroup("nope", "x", s.opts), code("UNKNOWN_ENVIRONMENT"));
    assert.throws(() => setEnvironmentGroup("zeta", "bad/name", s.opts), code("CONFIG_INVALID"));
    assert.throws(() => setEnvironmentGroup("local", "x", s.opts), code("UNKNOWN_ENVIRONMENT"));
  });
});

describe("named SDKs", () => {
  it("adds, selects, lists and removes SDKs; one SDK needs no selection, several do", () => {
    const s = sandbox();
    const o = { cwd: s.cwd, env: s.env };
    addSdk({ name: "a", home: "~/sdk/a" }, o);
    // the only SDK is used without being named
    let cfg = loadConfig({ cwd: s.cwd, env: s.env }).config;
    assert.equal(cfg.selectedSdk, "a");
    assert.ok(cfg.sdk.home.endsWith(path.join("sdk", "a")));
    assert.equal(cfg.sdk.instances.publish?.port, 4503);

    addSdk({ name: "b", home: "/x/b", port: 4512, debugPort: 5015 }, o);
    assert.throws(() => addSdk({ name: "b", home: "/y" }, o), code("ALREADY_EXISTS"));
    cfg = loadConfig({ cwd: s.cwd, env: s.env }).config;
    assert.deepEqual(cfg.ambiguousSdks, ["a", "b"]);
    assert.throws(() => listInstances(cfg), code("SDK_NOT_SELECTED"));

    assert.equal(
      loadConfig({ cwd: s.cwd, env: s.env, sdk: "b" }).config.sdk.instances.author?.port,
      4512,
    );
    assert.equal(
      loadConfig({ cwd: s.cwd, env: { ...s.env, AEM_SDK: "b" } }).config.selectedSdk,
      "b",
    );
    assert.throws(() => loadConfig({ cwd: s.cwd, env: s.env, sdk: "zz" }), code("UNKNOWN_SDK"));

    setDefaultSdk("b", o);
    assert.equal(loadConfig({ cwd: s.cwd, env: s.env }).config.selectedSdk, "b");
    assert.throws(() => setDefaultSdk("zz", o), code("UNKNOWN_SDK"));

    // an extra instance goes into the SDK it is meant for
    addInstance({ name: "publish2", port: 4520, sdk: "a" }, o);
    assert.ok(loadConfig({ cwd: s.cwd, env: s.env, sdk: "a" }).config.sdk.instances.publish2);
    assert.equal(
      loadConfig({ cwd: s.cwd, env: s.env, sdk: "b" }).config.sdk.instances.publish2,
      undefined,
    );

    removeSdk("b", o);
    cfg = loadConfig({ cwd: s.cwd, env: s.env }).config;
    assert.equal(cfg.selectedSdk, "a", "sdk.default was cleared with it");
    assert.throws(() => removeSdk("b", o), code("UNKNOWN_SDK"));
  });

  it("treats a plain sdk.home as the SDK named default, next to named ones", () => {
    const s = sandbox();
    fs.writeFileSync(
      path.join(s.cwd, "aem.config.json"),
      JSON.stringify({ sdk: { home: "/legacy" }, sdks: { other: { home: "/other" } } }),
    );
    const cfg = loadConfig({ cwd: s.cwd, env: s.env }).config;
    assert.deepEqual(Object.keys(cfg.sdk.installs).sort(), ["default", "other"]);
    assert.equal(loadConfig({ cwd: s.cwd, env: s.env, sdk: "other" }).config.sdk.home, "/other");
    assert.equal(loadConfig({ cwd: s.cwd, env: s.env, sdk: "default" }).config.sdk.home, "/legacy");
  });
});

describe("one sdk section, renames and colour tags", () => {
  it("keeps everything about SDKs in sdk.* and does not print the selected SDK twice", () => {
    const s = sandbox();
    const o = { cwd: s.cwd, env: s.env };
    addSdk({ name: "a", home: "/x/a" }, o);
    const file = path.join(s.env.XDG_CONFIG_HOME!, "aemkit", "config.json");
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(Object.keys(raw), ["sdk"]);
    assert.deepEqual(Object.keys(raw.sdk), ["installs"]);
    const cfg = loadConfig({ cwd: s.cwd, env: s.env }).config;
    assert.equal(cfg.sdk.home, "/x/a", "still readable for commands");
    assert.equal(JSON.parse(JSON.stringify(cfg)).sdk.home, undefined, "but not serialised");
    assert.equal(JSON.parse(JSON.stringify(cfg)).sdks, undefined);
  });

  it("upgrades the 0.2.0 top-level sdks map when it is read and when the file is next edited", () => {
    const s = sandbox();
    const file = path.join(s.cwd, "aem.config.json");
    fs.writeFileSync(
      file,
      JSON.stringify({ sdks: { old: { home: "/old" } }, sdk: { default: "old" } }),
    );
    assert.equal(loadConfig({ cwd: s.cwd, env: s.env }).config.sdk.home, "/old");
    addSdk({ name: "new", home: "/new", scope: "project" }, { cwd: s.cwd, env: s.env });
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(raw.sdks, undefined);
    assert.deepEqual(Object.keys(raw.sdk.installs), ["old", "new"]);
  });

  it("a plain sdk.home can be renamed, coloured and removed like any named SDK", () => {
    const s = sandbox();
    const o = { cwd: s.cwd, env: s.env };
    const file = path.join(s.cwd, "aem.config.json");
    fs.writeFileSync(file, JSON.stringify({ sdk: { home: "/legacy" } }));
    setSdkColor("default", "blue", o);
    renameSdk("default", "main", o);
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(raw.sdk.installs, { main: { home: "/legacy", color: "blue" } });
    const cfg = loadConfig({ cwd: s.cwd, env: s.env }).config;
    assert.equal(cfg.selectedSdk, "main");
    // from the environment variable there is nothing to edit: say so
    assert.throws(
      () => renameSdk("default", "x", { ...o, env: { ...s.env, AEM_SDK_HOME: "/e" } }),
      (e: Error) => /AEM_SDK_HOME/.test(e.message),
    );
  });

  it("picks up the instances and ports of an SDK that is already installed", () => {
    const s = sandbox();
    const o = { cwd: s.cwd, env: s.env };
    const home = path.join(s.cwd, "existing");
    for (const [dir, jar] of [
      ["publish", "aem-publish-p4603.jar"],
      ["author", "aem-author-p4602.jar"],
      ["extra", "aem-extra-p4700.jar"],
    ] as const) {
      fs.mkdirSync(path.join(home, dir), { recursive: true });
      fs.writeFileSync(path.join(home, dir, jar), "jar");
    }
    fs.mkdirSync(path.join(home, "not-an-instance"));
    assert.deepEqual(discoverInstances(home), [
      { name: "author", port: 4602 },
      { name: "publish", port: 4603 },
      { name: "extra", port: 4700 },
    ]);
    const r = addSdk({ name: "old", home }, o);
    assert.equal(r.discovered, true);
    assert.equal(r.homeExists, true);
    assert.deepEqual(Object.keys(r.sdk.instances), ["author", "publish", "extra"]);
    assert.equal(r.sdk.instances.publish?.port, 4603);
    // a directory that does not exist yet gets the usual author and publish
    const fresh = addSdk({ name: "fresh", home: path.join(s.cwd, "nope") }, o);
    assert.equal(fresh.discovered, false);
    assert.equal(fresh.homeExists, false);
    assert.equal(fresh.sdk.instances.author?.port, 4502);
  });

  it("lists every SDK as an environment, and plain local follows the running SDK", () => {
    const s = sandbox();
    const o = { cwd: s.cwd, env: s.env };
    addSdk({ name: "a", home: path.join(s.cwd, "a"), port: 4502 }, o);
    const one = loadConfig({ cwd: s.cwd, env: s.env }).config;
    assert.deepEqual(
      describeEnvironments(one, { env: s.env }).map((e) => e.name),
      ["local"],
      "one SDK: just local",
    );

    addSdk({ name: "b", home: path.join(s.cwd, "b"), port: 4502, debugPort: 5005 }, o);
    setSdkColor("b", "green", o);
    const cfg = () => loadConfig({ cwd: s.cwd, env: s.env }).config;
    // several SDKs, none chosen, none running: only the per-SDK rows, no error row
    assert.deepEqual(
      describeEnvironments(cfg(), { env: s.env }).map((e) => e.name),
      ["local@a", "local@b"],
    );
    assert.equal(resolveEnvironment(cfg(), "local@b").sdk, "b");
    assert.equal(resolveEnvironment(cfg(), "local@b").color, "green");
    assert.equal(resolveEnvironment(cfg(), "local@a:publish").instance, "publish");
    assert.throws(() => resolveEnvironment(cfg(), "local"), code("SDK_NOT_SELECTED"));

    // an instance of b has a live process: plain local follows it
    const stateDir = path.join(s.cwd, "b", "author", ".aemkit");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify({ pid: process.pid }));
    assert.equal(resolveEnvironment(cfg(), "local").sdk, "b");
    assert.deepEqual(
      describeEnvironments(cfg(), { env: s.env }).map((e) => e.name),
      ["local", "local@a", "local@b"],
    );
    // an explicit choice beats the running one
    const chosen = loadConfig({ cwd: s.cwd, env: s.env, sdk: "a" }).config;
    assert.equal(resolveEnvironment(chosen, "local").sdk, "a");
    // so does the default
    setDefaultSdk("a", o);
    assert.equal(resolveEnvironment(cfg(), "local:publish").instance, "publish");
  });

  it("renames SDKs and instances (moving the directory) and environments (moving the credential)", () => {
    const s = sandbox();
    const o = { cwd: s.cwd, env: s.env };
    const home = path.join(s.cwd, "sdk-a");
    addSdk({ name: "a", home }, o);
    addSdk({ name: "b", home: path.join(s.cwd, "sdk-b") }, o);
    setDefaultSdk("a", o);
    fs.mkdirSync(path.join(home, "author"), { recursive: true });
    fs.writeFileSync(path.join(home, "author", "marker"), "x");

    renameSdk("a", "main", o);
    let cfg = loadConfig({ cwd: s.cwd, env: s.env }).config;
    assert.deepEqual(Object.keys(cfg.sdk.installs), ["main", "b"], "keeps its place");
    assert.equal(cfg.sdk.default, "main");
    assert.throws(() => renameSdk("main", "b", o), code("ALREADY_EXISTS"));
    assert.throws(() => renameSdk("zz", "q", o), code("UNKNOWN_SDK"));

    renameInstance("main", "author", "author-eu", o);
    assert.ok(fs.existsSync(path.join(home, "author-eu", "marker")), "directory moved");
    cfg = loadConfig({ cwd: s.cwd, env: s.env, sdk: "main" }).config;
    assert.deepEqual(Object.keys(cfg.sdk.instances), ["author-eu", "publish"]);
    assert.throws(() => renameInstance("main", "author-eu", "publish", o), code("ALREADY_EXISTS"));

    addEnvironment(
      { name: "dev", url: "https://author-p1-e1.adobeaemcloud.com", auth: { type: "token" } },
      o,
    );
    new CredentialStore(s.env).set("dev", {
      origin: "https://author-p1-e1.adobeaemcloud.com",
      token: "t",
    } as never);
    renameEnvironment("dev", "sites-dev", o);
    const after = loadConfig({ cwd: s.cwd, env: s.env }).config;
    assert.deepEqual(Object.keys(after.environments), ["sites-dev"]);
    assert.deepEqual(new CredentialStore(s.env).names(), ["sites-dev"]);
    assert.throws(() => renameEnvironment("dev", "x", o), code("UNKNOWN_ENVIRONMENT"));
  });

  it("stores colour tags for SDKs, instances and environments, and rejects unknown colours", () => {
    const s = sandbox();
    const o = { cwd: s.cwd, env: s.env };
    addSdk({ name: "a", home: "/x/a" }, o);
    addEnvironment(
      { name: "prod", url: "https://author-p1-e1.adobeaemcloud.com", auth: { type: "token" } },
      o,
    );
    setSdkColor("a", "green", o);
    setInstanceColor("a", "publish", "orange", o);
    setEnvironmentColor("prod", "red", o);
    const cfg = loadConfig({ cwd: s.cwd, env: s.env }).config;
    assert.equal(cfg.sdk.installs.a?.color, "green");
    assert.equal(cfg.sdk.instances.publish?.color, "orange");
    assert.equal(cfg.sdk.instances.author?.color, undefined);
    assert.equal(cfg.environments.prod?.color, "red");
    assert.equal(
      describeEnvironments(cfg, { env: s.env }).find((e) => e.name === "prod")?.color,
      "red",
    );
    setSdkColor("a", undefined, o);
    assert.equal(loadConfig({ cwd: s.cwd, env: s.env }).config.sdk.installs.a?.color, undefined);
    assert.throws(() => setEnvironmentColor("prod", "pink" as never, o), code("CONFIG_INVALID"));
  });
});

describe("environment variables of an SDK", () => {
  it("parses dotenv text", () => {
    assert.deepEqual(
      parseDotenv("# c\nA=1\nexport B=\"two words\"\nC=\n D = x y \nbad line\nE='q'\n"),
      { A: "1", B: "two words", C: "", D: "x y", E: "q" },
    );
  });

  it("layers SDK file, SDK env, instance file and instance env", () => {
    const s = sandbox();
    const home = path.join(s.cwd, "sdk");
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, "base.env"), "A=file\nB=file\n");
    fs.writeFileSync(path.join(home, "pub.env"), "C=pubfile\n");
    addSdk({ name: "one", home }, s.opts);
    editSdkEnv("one", { set: { B: "env", D: "env" }, envFile: "base.env" }, s.opts);
    editSdkEnv("one", { set: { D: "pub" }, envFile: "pub.env", instance: "publish" }, s.opts);
    const { config } = loadConfig({ ...s.opts, sdk: "one" });
    const [author, publish] = listInstances(config);
    assert.deepEqual(instanceEnv(config, author!).env, { A: "file", B: "env", D: "env" });
    assert.deepEqual(instanceEnv(config, publish!).env, {
      A: "file",
      B: "env",
      C: "pubfile",
      D: "pub",
    });
  });

  it("removes variables, rejects bad names and a missing file", () => {
    const s = sandbox();
    addSdk({ name: "one", home: path.join(s.cwd, "sdk") }, s.opts);
    editSdkEnv("one", { set: { X: "1", Y: "2" } }, s.opts);
    const r = editSdkEnv("one", { unset: ["X"] }, s.opts);
    assert.deepEqual(r.env, { Y: "2" });
    assert.throws(() => editSdkEnv("one", { set: { "bad name": "1" } }, s.opts), code("USAGE"));
    editSdkEnv("one", { envFile: "nope.env" }, s.opts);
    const { config } = loadConfig({ ...s.opts, sdk: "one" });
    assert.throws(() => instanceEnv(config, listInstances(config)[0]!), code("CONFIG_INVALID"));
  });
});

describe("duplicate environment names", () => {
  it("refuses a name that another config file already defines", () => {
    const s = sandbox();
    addEnvironment({ name: "stage", url: URL_DEV, auth: { type: "token" } }, s.opts);
    assert.throws(
      () =>
        addEnvironment(
          { name: "stage", url: URL_DEV, auth: { type: "token" }, scope: "project" },
          s.opts,
        ),
      code("ALREADY_EXISTS"),
    );
    // a group does not make the name distinct
    assert.throws(
      () =>
        addEnvironment(
          { name: "stage", url: URL_DEV, auth: { type: "token" }, group: "x" },
          s.opts,
        ),
      code("ALREADY_EXISTS"),
    );
  });
});

describe("a pinned config file", () => {
  it("receives every edit, so nothing leaks into the user config", () => {
    const s = sandbox();
    const file = path.join(s.cwd, "pinned.json");
    fs.writeFileSync(file, "{}\n");
    const opts = { ...s.opts, file };
    addSdk({ name: "one", home: path.join(s.cwd, "one") }, opts);
    setDefaultSdk("one", opts);
    addEnvironment({ name: "dev", url: URL_DEV, auth: { type: "token" } }, opts);
    const { config } = loadConfig(opts);
    assert.equal(config.sdk.default, "one");
    assert.ok(config.environments.dev);
    assert.equal(fs.existsSync(userFile(s.xdg)), false);
  });
});
