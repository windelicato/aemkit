import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { fakeJdk, freePort, makeZip, mockPackMgr, pom, tmpDir, write } from "@aemkit/core/testing";

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
  json: () => { ok: boolean; data: any; error: { code: string; message: string; hint?: string } }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

function aem(
  args: string[],
  opts: { cwd?: string; env?: Record<string, string>; input?: string } = {},
): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", MAIN, ...args], {
      cwd: opts.cwd,
      env: {
        ...process.env,
        NO_COLOR: "1",
        AEM_CONFIG: "",
        ...cfgDirs(tmpDir()),
        ...opts.env,
      },
      stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    if (opts.input !== undefined) {
      child.stdin!.end(opts.input);
    }
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (d) => (stdout += d));
    child.stderr!.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr, json: () => JSON.parse(stdout) }));
  });
}

async function project(over: Record<string, unknown> = {}) {
  const dir = tmpDir();
  const jdk = fakeJdk(tmpDir());
  const [port, debugPort] = [await freePort(), await freePort()];
  const home = path.join(dir, "sdk");
  write(
    path.join(dir, "aem.config.json"),
    JSON.stringify({
      sdk: { home, java: { home: jdk }, instances: { author: { port, debugPort } } },
      ...over,
    }),
  );
  return { dir, home, port, jdk };
}

/** The user config directory is XDG_CONFIG_HOME on Unix and APPDATA on Windows: isolate both. */
const cfgDirs = (dir: string) => ({ XDG_CONFIG_HOME: dir, APPDATA: dir });

describe("cli basics", () => {
  it("prints version and help, and rejects unknown commands/flags with exit 2", async () => {
    assert.equal((await aem(["--version"])).stdout.trim().length > 0, true);
    const help = await aem(["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /instance list/);
    const cmdHelp = await aem(["instance", "start", "--help"]);
    assert.equal(cmdHelp.code, 0);
    assert.match(cmdHelp.stdout, /--no-wait/);
    assert.equal((await aem(["instance"])).code, 2);
    const unknown = await aem(["nope", "--json"]);
    assert.equal(unknown.code, 2);
    assert.equal(unknown.json().error?.code, "USAGE");
    const badFlag = await aem(["doctor", "--bogus", "--json"]);
    assert.equal(badFlag.code, 2);
    assert.equal(badFlag.json().error?.code, "USAGE");
    assert.equal((await aem(["instance", "logs", "--json"])).code, 2, "missing positional");
  });

  it("keeps stdout machine-clean in --json mode and puts errors in the envelope", async () => {
    const { dir } = await project();
    const ok = await aem(["config", "show", "--json", "--cwd", dir]);
    assert.equal(ok.code, 0);
    assert.equal(ok.json().ok, true);
    assert.equal(ok.stderr, "");
    write(path.join(dir, "aem.config.json"), JSON.stringify({ sdk: { java: { version: "x" } } }));
    const bad = await aem(["config", "validate", "--json", "--cwd", dir]);
    assert.equal(bad.code, 3);
    assert.equal(bad.json().ok, false);
    assert.equal(bad.json().error?.code, "CONFIG_INVALID");
    assert.equal(bad.stderr, "", "json errors go to stdout only");
    const human = await aem(["config", "validate", "--cwd", dir]);
    assert.equal(human.code, 3);
    assert.equal(human.stdout, "");
    assert.match(human.stderr, /CONFIG_INVALID/);
  });

  it("config init refuses to overwrite and the schema is published", async () => {
    const dir = tmpDir();
    assert.equal((await aem(["config", "init", "--cwd", dir])).code, 0);
    const again = await aem(["config", "init", "--cwd", dir, "--json"]);
    assert.equal(again.code, 5);
    assert.equal(again.json().error?.code, "ALREADY_EXISTS");
    assert.equal((await aem(["config", "validate", "--cwd", dir])).code, 0);
    assert.ok(
      JSON.stringify((await aem(["config", "schema", "--json"])).json().data).includes("debugPort"),
    );
  });

  it("config init ships the schema next to the config instead of linking an unpublished URL", async () => {
    const dir = tmpDir();
    await aem(["config", "init", "--cwd", dir]);
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, "aem.config.json"), "utf8"));
    assert.equal(cfg.$schema, "./aem.config.schema.json");
    assert.ok(fs.existsSync(path.join(dir, "aem.config.schema.json")));
    const bare = tmpDir();
    await aem(["config", "init", "--cwd", bare, "--no-schema"]);
    assert.equal(fs.existsSync(path.join(bare, "aem.config.schema.json")), false);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(bare, "aem.config.json"), "utf8")).$schema,
      undefined,
    );
  });

  it("prints shell completion scripts that parse, and rejects unknown shells", async () => {
    for (const shell of ["bash", "zsh"]) {
      const r = await aem(["completion", shell]);
      assert.equal(r.code, 0);
      assert.match(r.stdout, /content package restore|restore/);
      const sh = spawn(shell, ["-n"], { stdio: ["pipe", "ignore", "pipe"] });
      let err = "";
      sh.stderr!.on("data", (d) => (err += d));
      sh.stdin!.end(r.stdout);
      const code = await new Promise<number | null>((res) =>
        sh.on("exit", res).on("error", () => res(-1)),
      );
      if (code !== -1) {
        assert.equal(code, 0, err);
      }
    }
    assert.match((await aem(["completion", "powershell"])).stdout, /Register-ArgumentCompleter/);
    assert.equal((await aem(["completion", "tcsh"])).code, 2);
  });
});

describe("cli instances (fake java)", { skip: process.platform === "win32" }, () => {
  it("start / status / wait / logs / stop with stable exit codes", async () => {
    const { dir, home } = await project();
    const jar = path.join(home, "author");
    const cfg = await aem(["config", "show", "--json", "--cwd", dir]);
    const port = cfg.json().data.config.sdk.installs.default.instances.author.port;
    write(path.join(jar, `aem-author-p${port}.jar`), "jar");

    const before = await aem(["instance", "list", "--json", "--cwd", dir]);
    assert.equal(before.json().data.instances[0].state, "stopped");

    const started = await aem(["instance", "start", "--json", "--timeout", "30", "--cwd", dir]);
    assert.equal(started.code, 0, started.stdout + started.stderr);
    assert.equal(started.json().data.results[0].data.ready, true);

    const again = await aem(["instance", "start", "--json", "--cwd", dir]);
    assert.equal(again.code, 5);
    assert.equal(again.json().error.code, "ALREADY_RUNNING");
    assert.equal(
      again.json().data.results[0].error.code,
      "ALREADY_RUNNING",
      "partial results stay available",
    );

    assert.equal((await aem(["instance", "wait", "--timeout", "10", "--cwd", dir])).code, 0);
    assert.equal(
      (await aem(["instance", "status", "author", "--json", "--cwd", dir])).json().data.instances[0]
        .state,
      "running",
    );

    write(path.join(jar, "crx-quickstart", "logs", "error.log"), "x1\nx2\nx3\n");
    const logs = await aem(["instance", "logs", "author", "-n", "2", "--json", "--cwd", dir]);
    assert.deepEqual(logs.json().data.lines, ["x2", "x3"]);
    assert.equal(
      (await aem(["instance", "logs", "author", "--file", "../../x.log", "--cwd", dir, "--json"]))
        .code,
      2,
    );
    assert.equal(
      (await aem(["instance", "logs", "nope", "--cwd", dir, "--json"])).json().error.code,
      "UNKNOWN_INSTANCE",
    );
    assert.equal(
      (await aem(["instance", "logs", "author", "--list", "--json", "--cwd", dir]))
        .json()
        .data.files.includes("error.log"),
      true,
    );

    const stopped = await aem(["instance", "stop", "--json", "--cwd", dir]);
    assert.equal(stopped.code, 0);
    assert.equal(stopped.json().data.results[0].data.wasRunning, true);
    assert.equal(
      (await aem(["instance", "stop", "--json", "--cwd", dir])).json().data.results[0].data
        .wasRunning,
      false,
    );
  });

  it("explains an uninstalled instance with exit 4 and a hint", async () => {
    const { dir } = await project();
    const r = await aem(["instance", "start", "--json", "--cwd", dir]);
    assert.equal(r.code, 4);
    assert.equal(r.json().error.code, "NOT_INSTALLED");
    assert.match(r.json().error.hint ?? "", /sdk install/);
  });

  it("doctor returns a structured report and exit 0 when healthy", async () => {
    const { dir } = await project();
    const r = await aem(["doctor", "--json", "--cwd", dir], {
      env: { PATH: process.env.PATH ?? "" },
    });
    assert.ok(Array.isArray(r.json().data.checks));
    assert.ok(r.json().data.checks.some((c: { id: string }) => c.id === "java"));
  });
});

describe("cli env add / remove and instance add", () => {
  it("adds, lists, refuses duplicates, and removes an environment", async () => {
    const xdg = tmpDir();
    const dir = tmpDir();
    const env = { ...cfgDirs(xdg) };
    const url = "https://author-p1-e1.adobeaemcloud.com";
    const add = await aem(
      [
        "env",
        "add",
        "dev",
        "--url",
        `${url}/ui#/aem/`,
        "--console-org",
        "myorg",
        "--json",
        "--cwd",
        dir,
      ],
      { env },
    );
    assert.equal(add.code, 0, add.stdout + add.stderr);
    assert.equal(add.json().data.environment.url, url);
    const list = await aem(["env", "list", "--json", "--cwd", dir], { env });
    const dev = list.json().data.environments.find((e: { name: string }) => e.name === "dev");
    assert.equal(dev.credential, "missing");
    const dup = await aem(["env", "add", "dev", "--url", url, "--json", "--cwd", dir], { env });
    assert.equal(dup.code, 5);
    assert.equal(dup.json().error.code, "ALREADY_EXISTS");
    const noYes = await aem(["env", "remove", "dev", "--json", "--cwd", dir], { env });
    assert.equal(noYes.json().error.code, "CONFIRMATION_REQUIRED");
    const rm = await aem(["env", "remove", "dev", "--yes", "--json", "--cwd", dir], { env });
    assert.equal(rm.code, 0, rm.stdout + rm.stderr);
    const gone = await aem(["env", "show", "dev", "--json", "--cwd", dir], { env });
    assert.equal(gone.json().error.code, "UNKNOWN_ENVIRONMENT");
  });

  it("validates the auth options", async () => {
    const dir = tmpDir();
    const url = "https://author-p1-e1.adobeaemcloud.com";
    const noUrl = await aem(["env", "add", "x", "--json", "--cwd", dir]);
    assert.equal(noUrl.code, 2);
    const s2s = await aem([
      "env",
      "add",
      "x",
      "--url",
      url,
      "--auth",
      "oauth-s2s",
      "--json",
      "--cwd",
      dir,
    ]);
    assert.equal(s2s.code, 2);
    const ok = await aem([
      "env",
      "add",
      "ci",
      "--url",
      url,
      "--auth",
      "oauth-s2s",
      "--client-id",
      "abc",
      "--scope",
      "openid,AdobeID",
      "--scope",
      "x",
      "--json",
      "--cwd",
      dir,
    ]);
    assert.equal(ok.code, 0, ok.stdout + ok.stderr);
    const cmd = await aem([
      "env",
      "add",
      "tok",
      "--url",
      url,
      "--auth",
      "command",
      "--json",
      "--cwd",
      dir,
      "--",
      "get-token",
      "dev",
    ]);
    assert.equal(cmd.code, 0, cmd.stdout + cmd.stderr);
    const bad = await aem([
      "env",
      "add",
      "y",
      "--url",
      url,
      "--auth",
      "magic",
      "--json",
      "--cwd",
      dir,
    ]);
    assert.equal(bad.code, 2);
  });

  it("sdk add/list/use/remove manage several named SDKs, and --sdk picks one", async () => {
    const dir = tmpDir();
    const home = tmpDir();
    const env = { ...cfgDirs(tmpDir()) };
    const add = async (name: string, extra: string[] = []) =>
      aem(["sdk", "add", name, "--home", path.join(home, name), ...extra, "--json", "--cwd", dir], {
        env,
      });
    assert.equal((await add("one")).code, 0);
    assert.equal((await add("two", ["--port", "4512", "--debug-port", "5015"])).code, 0);
    assert.equal((await add("two")).code, 5, "duplicates are refused");

    const ambiguous = await aem(["instance", "list", "--json", "--cwd", dir], { env });
    assert.equal(ambiguous.code, 3);
    assert.equal(ambiguous.json().error.code, "SDK_NOT_SELECTED");

    const two = await aem(["instance", "list", "--sdk", "two", "--json", "--cwd", dir], { env });
    assert.equal(two.code, 0, two.stdout + two.stderr);
    assert.deepEqual(
      two.json().data.instances.map((i: { port: number }) => i.port),
      [4512, 4513],
    );

    assert.equal((await aem(["sdk", "use", "one", "--json", "--cwd", dir], { env })).code, 0);
    const list = await aem(["sdk", "list", "--json", "--cwd", dir], { env });
    assert.equal(list.json().data.selected, "one");
    assert.deepEqual(
      list.json().data.sdks.map((x: { name: string }) => x.name),
      ["one", "two"],
    );
    assert.equal((await aem(["sdk", "remove", "two", "--json", "--cwd", dir], { env })).code, 0);
    assert.equal((await aem(["sdk", "remove", "two", "--json", "--cwd", dir], { env })).code, 3);
  });

  it("rename and colour commands for environments, SDKs and instances", async () => {
    const dir = tmpDir();
    const home = tmpDir();
    const env = { ...cfgDirs(tmpDir()) };
    const run = (args: string[]) => aem([...args, "--json", "--cwd", dir], { env });
    await run(["sdk", "add", "one", "--home", path.join(home, "one")]);
    await run(["env", "add", "dev", "--url", "https://author-p1-e1.adobeaemcloud.com"]);

    assert.equal((await run(["sdk", "rename", "one", "main"])).code, 0);
    assert.equal((await run(["sdk", "color", "main", "green"])).code, 0);
    assert.equal((await run(["instance", "color", "publish", "orange"])).code, 0);
    assert.equal((await run(["instance", "rename", "publish", "pub"])).code, 0);
    assert.equal((await run(["env", "rename", "dev", "sites-dev"])).code, 0);
    assert.equal((await run(["env", "color", "sites-dev", "red"])).code, 0);
    assert.equal((await run(["env", "color", "sites-dev", "pink"])).code, 2, "unknown colour");

    const cfg = (await run(["config", "show"])).json().data;
    assert.equal(cfg.selectedSdk, "main");
    assert.equal(cfg.config.sdk.installs.main.color, "green");
    assert.deepEqual(Object.keys(cfg.config.sdk.installs.main.instances), ["author", "pub"]);
    assert.equal(cfg.config.sdk.installs.main.instances.pub.color, "orange");
    assert.equal(cfg.config.environments["sites-dev"].color, "red");
    assert.equal((await run(["env", "color", "sites-dev", "--none"])).code, 0);

    await run(["env", "add", "aaa", "--url", "https://author-p2-e2.adobeaemcloud.com"]);
    const order = async () =>
      (await run(["env", "list"])).json().data.environments.map((e: { name: string }) => e.name);
    assert.deepEqual(await order(), ["local", "sites-dev", "aaa"], "config order, not A-Z");
    assert.equal((await run(["env", "move", "aaa", "--before", "sites-dev"])).code, 0);
    assert.deepEqual(await order(), ["local", "aaa", "sites-dev"]);
    assert.equal((await run(["env", "move", "aaa"])).code, 2, "needs --before or --after");
    assert.equal((await run(["env", "move", "sites-dev", "--before", "aaa"])).code, 0);
    assert.equal((await run(["env", "sort"])).code, 0);
    assert.deepEqual(await order(), ["local", "aaa", "sites-dev"]);
  });

  it("instance add keeps author and publish and rejects a taken port", async () => {
    const dir = tmpDir();
    const env = { ...cfgDirs(tmpDir()) };
    const r = await aem(["instance", "add", "author2", "--json", "--cwd", dir], { env });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json().data.instance.port, 4504);
    const dupPort = await aem(["instance", "add", "qa", "--port", "4504", "--json", "--cwd", dir], {
      env,
    });
    assert.equal(dupPort.code, 3);
    const list = await aem(["config", "show", "--json", "--cwd", dir], { env });
    assert.deepEqual(Object.keys(list.json().data.config.sdk.instances).sort(), [
      "author",
      "author2",
      "publish",
    ]);
  });
});

describe("cli sdk install, build and project", () => {
  it("sdk download reports the downloads page and never opens a browser when not interactive", async () => {
    const r = await aem(["sdk", "download", "--json"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const d = r.json().data;
    assert.equal(
      d.url,
      "https://experience.adobe.com/#/downloads/content/software-distribution/en/aemcloud.html",
    );
    assert.equal(d.opened, false);
    const missing = await aem(["sdk", "install", "--json"]);
    assert.equal(missing.code, 2);
    assert.match(missing.json().error.hint ?? "", /aem sdk download/);
  });

  it("installs from zips", async () => {
    const { dir } = await project();
    const d = tmpDir();
    const zip = makeZip(path.join(d, "sdk.zip"), { "aem-sdk-quickstart-1.jar": "PKjar" });
    const r = await aem(["sdk", "install", "--quickstart", zip, "--json", "--cwd", dir]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json().data.instances.length, 1);
    assert.equal(
      (await aem(["sdk", "install", "--json", "--cwd", dir])).json().error.code,
      "USAGE",
    );
    assert.equal(
      (
        await aem([
          "sdk",
          "install",
          "--quickstart",
          path.join(d, "nope.zip"),
          "--json",
          "--cwd",
          dir,
        ])
      ).code,
      4,
    );
  });

  it("plans builds and forwards arguments after --", async () => {
    const root = tmpDir();
    write(path.join(root, "pom.xml"), pom({ artifactId: "site", modules: ["ui.apps"] }));
    write(
      path.join(root, "ui.apps/pom.xml"),
      pom({
        artifactId: "site.ui.apps",
        packaging: "content-package",
        plugins: ["filevault-package-maven-plugin"],
      }),
    );
    write(path.join(root, "ui.apps/src/x/.content.xml"));
    const r = await aem([
      "build",
      "--dry-run",
      "--skip-tests",
      "--json",
      "--cwd",
      path.join(root, "ui.apps/src/x"),
      "--",
      "-X",
      "-Dfoo=a b",
    ]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(r.json().data.plan.args, [
      "clean",
      "install",
      "-pl",
      "ui.apps",
      "-PautoInstallPackage",
      "-DskipTests",
      "-X",
      "-Dfoo=a b",
    ]);
    assert.equal(fs.realpathSync(r.json().data.plan.cwd), fs.realpathSync(root));
    assert.equal(r.json().data.executed, false);
    assert.equal(
      (await aem(["build", "nope", "--dry-run", "--json", "--cwd", root])).json().error.code,
      "UNKNOWN_MODULE",
    );
    assert.equal((await aem(["build", "--dry-run", "--json", "--cwd", tmpDir()])).code, 4);
    assert.equal(
      (await aem(["instance", "list", "--", "x"])).code,
      2,
      "-- not accepted where unsupported",
    );
  });

  it("project create dry-run keeps the title as a single argument", async () => {
    const r = await aem([
      "project",
      "create",
      "--title",
      "My Site",
      "--package",
      "mysite",
      "--dry-run",
      "--json",
      "--cwd",
      tmpDir(),
    ]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.ok(r.json().data.plan.args.includes("-DappTitle=My Site"));
    assert.equal(
      (
        await aem([
          "project",
          "create",
          "--title",
          "x",
          "--package",
          "Bad Name",
          "--dry-run",
          "--json",
        ])
      ).code,
      2,
    );
  });
});

describe("cli environments, crx, query and content", () => {
  const mocks: Awaited<ReturnType<typeof mockPackMgr>>[] = [];
  after(async () => {
    for (const m of mocks) {
      await m.close();
    }
  });

  /** Two mock authors (stage: read-only, dev: writable) configured in the *user-level* config. */
  async function setup() {
    const stage = await mockPackMgr();
    const dev = await mockPackMgr();
    mocks.push(stage, dev);
    const xdg = tmpDir();
    const userCfg = {
      environments: {
        stage: { url: stage.url, auth: { type: "token" } },
        dev: { url: dev.url, auth: { type: "token" }, access: "write" },
      },
    };
    write(path.join(xdg, "aemkit", "config.json"), JSON.stringify(userCfg));
    const { dir } = await project();
    const env = {
      XDG_CONFIG_HOME: xdg,
      APPDATA: xdg,
      AEM_ENV_STAGE_TOKEN: "t",
      AEM_ENV_DEV_TOKEN: "t",
    };
    return { stage, dev, xdg, dir, env };
  }

  it("defines, shows and syncs content sets, and remembers when each part was installed", async () => {
    const { dir, env, dev } = await setup();
    const base = ["--cwd", dir];
    const add = await aem(
      [
        "content",
        "set",
        "add",
        "mysite",
        "/content/a",
        "--from",
        "stage",
        "--to",
        "dev",
        "--json",
        ...base,
      ],
      { env },
    );
    assert.equal(add.code, 0, add.stdout + add.stderr);
    assert.equal(add.json().data.file, path.join(dir, "aem.config.json"), "shared project file");
    await aem(
      ["content", "set", "add", "mysite", "/content/dam/b", "--part", "assets", "--json", ...base],
      { env },
    );
    const show = await aem(["content", "set", "show", "mysite", "--json", ...base], { env });
    assert.equal(show.code, 0, show.stdout + show.stderr);
    assert.deepEqual(
      show.json().data.set.parts.map((p: { name: string }) => p.name),
      ["all", "assets"],
    );
    const before = await aem(["content", "set", "list", "--json", ...base], { env });
    assert.equal(before.json().data.sets[0].lastRun.assets, undefined);
    assert.match(
      (await aem(["content", "set", "list", ...base], { env })).stdout,
      /never installed here/,
    );

    const dry = await aem(["content", "set", "sync", "mysite", "--dry-run", "--json", ...base], {
      env,
    });
    assert.equal(dry.json().data.executed, false);
    assert.equal(dev.calls.length, 0);
    const refused = await aem(["content", "set", "sync", "mysite", "--json", ...base], { env });
    assert.equal(refused.json().error.code, "CONFIRMATION_REQUIRED");

    const ran = await aem(
      ["content", "set", "sync", "mysite", "--part", "assets", "--yes", "--json", ...base],
      { env },
    );
    assert.equal(ran.code, 0, ran.stdout + ran.stderr);
    assert.equal(ran.json().data.results[0].paths[0], "/content/dam/b");
    const after = await aem(["content", "set", "list", "--json", ...base], { env });
    const runs = after.json().data.sets[0].lastRun;
    assert.equal(runs.assets.ok, true);
    assert.equal(runs.all, undefined, "only the synced part is recorded");
    assert.match(
      (await aem(["content", "set", "list", ...base], { env })).stdout,
      /installed just now/,
    );

    assert.equal(
      (await aem(["content", "set", "sync", "nope", "--yes", "--json", ...base], { env })).json()
        .error.code,
      "UNKNOWN_CONTENT_SET",
    );
    const rm = await aem(
      ["content", "set", "remove", "mysite", "--part", "assets", "--json", ...base],
      { env },
    );
    assert.equal(rm.json().data.removed, "part");
  });

  it("lists environments and tests one, without printing secrets", async () => {
    const { dir, env } = await setup();
    const list = await aem(["env", "list", "--json", "--cwd", dir], { env });
    assert.equal(list.code, 0, list.stderr);
    const names = list.json().data.environments.map((e: { name: string }) => e.name);
    assert.deepEqual(names, ["local", "stage", "dev"]);
    assert.equal(JSON.stringify(list.json()).includes('"t"'), false);
    const stage = list.json().data.environments.find((e: { name: string }) => e.name === "stage");
    assert.equal(stage.access, "read");
    assert.equal(stage.credential, "env");
    const test = await aem(["env", "test", "stage", "--json", "--cwd", dir], { env });
    assert.equal(test.code, 0, test.stdout + test.stderr);
    assert.equal(test.json().data.capabilities.sling.ok, true);
    assert.equal(test.json().data.capabilities.querybuilder.ok, true);
    const bad = await aem(["env", "test", "stage", "--json", "--cwd", dir], {
      env: { ...env, AEM_ENV_STAGE_TOKEN: "wrong" },
    });
    assert.equal(bad.code, 7);
    assert.equal(bad.json().error.code, "AUTH_FAILED");
    const none = await aem(["env", "test", "stage", "--json", "--cwd", dir], {
      env: { ...env, AEM_ENV_STAGE_TOKEN: "" },
    });
    assert.equal(none.json().error.code, "AUTH_REQUIRED");
    const unknown = await aem(["env", "test", "nope", "--json", "--cwd", dir], { env });
    assert.equal(unknown.code, 3);
    assert.equal(unknown.json().error.code, "UNKNOWN_ENVIRONMENT");
  });

  it("accepts the environment positionally or with -e for crx and query", async () => {
    const { dir, env } = await setup();
    const a = await aem(["crx", "stage", "ls", "/content", "--json", "--cwd", dir], { env });
    const b = await aem(["crx", "ls", "/content", "-e", "stage", "--json", "--cwd", dir], { env });
    const c = await aem(["crx", "ls", "/content", "--env=stage", "--json", "--cwd", dir], { env });
    for (const r of [a, b, c]) {
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.deepEqual(
        r.json().data.children.map((x: { name: string }) => x.name),
        ["site", "readme.txt"],
      );
    }
    const human = await aem(["crx", "stage", "ls", "/content", "-l", "--cwd", dir], { env });
    assert.match(human.stdout, /site\s+cq:Page/);
    const tree = await aem(["crx", "stage", "tree", "/content", "--depth", "2", "--cwd", dir], {
      env,
    });
    assert.match(tree.stdout, /└─ en|├─ en/);
    const cat = await aem(["crx", "stage", "cat", "/content/readme.txt", "--cwd", dir], { env });
    assert.equal(cat.stdout, "hello");
    const get = await aem(
      ["crx", "stage", "get", "/content/site/en/jcr:content", "--json", "--cwd", dir],
      { env },
    );
    assert.equal(get.json().data.properties["jcr:title"], "Home");
    const missing = await aem(["crx", "stage", "stat", "/content/nope", "--json", "--cwd", dir], {
      env,
    });
    assert.equal(missing.code, 4);
    assert.equal(missing.json().data.exists, false);
    const notFound = await aem(["crx", "stage", "ls", "/content/nope", "--json", "--cwd", dir], {
      env,
    });
    assert.equal(notFound.json().error.code, "NOT_FOUND");
    const badPath = await aem(["crx", "stage", "ls", "/a/../b", "--json", "--cwd", dir], { env });
    assert.equal(badPath.code, 2);
    const open = await aem(["crx", "stage", "open", "/content/site", "--json", "--cwd", dir], {
      env,
    });
    assert.match(open.json().data.url, /\/crx\/de\/index\.jsp#\/content\/site$/);

    const q = await aem(
      ["query", "stage", "path=/content&type=cq:Page&p.limit=3", "--json", "--cwd", dir],
      { env },
    );
    assert.equal(q.code, 0, q.stdout + q.stderr);
    assert.equal(q.json().data.hits.length, 3);
    assert.equal(q.json().data.total, 25);
    const q2 = await aem(
      [
        "query",
        "-e",
        "stage",
        "--path",
        "/content",
        "--all",
        "--limit",
        "10",
        "--paths",
        "--cwd",
        dir,
      ],
      { env },
    );
    assert.equal(q2.stdout.trim().split("\n").length, 25);
    const count = await aem(["query", "stage", "-p", "path=/content", "--count", "--cwd", dir], {
      env,
    });
    assert.equal(count.stdout.trim(), "25");
    const stdin = await aem(["query", "stage", "--file", "-", "--json", "--cwd", dir], {
      env,
      input: "path=/content\np.limit=2\n",
    });
    assert.equal(stdin.json().data.hits.length, 2);
    assert.equal(
      (await aem(["query", "stage", "--json", "--cwd", dir], { env })).code,
      2,
      "no parameters",
    );
    assert.equal(
      (await aem(["query", "stage", "p.limit=-1&path=/c", "--json", "--cwd", dir], { env })).json()
        .error.code,
      "LIMIT_EXCEEDED",
    );
  });

  it("syncs content between environments with the safety rules enforced", async () => {
    const { dir, env, stage, dev } = await setup();
    const base = ["content", "sync", "/content/a", "--from", "stage", "--to", "dev", "--cwd", dir];
    stage.calls.length = 0;
    dev.calls.length = 0;
    const dry = await aem([...base, "--dry-run", "--json"], { env });
    assert.equal(dry.code, 0, dry.stdout + dry.stderr);
    assert.equal(dry.json().data.plan.backup, true);
    assert.equal(stage.calls.length + dev.calls.length, 0);
    const noYes = await aem([...base, "--json"], { env });
    assert.equal(noYes.code, 5);
    assert.equal(noYes.json().error.code, "CONFIRMATION_REQUIRED");
    const readOnly = await aem(
      [
        "content",
        "sync",
        "/content/a",
        "--from",
        "dev",
        "--to",
        "stage",
        "--yes",
        "--json",
        "--cwd",
        dir,
      ],
      { env },
    );
    assert.equal(readOnly.json().error.code, "READ_ONLY_ENVIRONMENT");
    assert.equal(stage.calls.length + dev.calls.length, 0);
    const ok = await aem([...base, "--yes", "--json"], { env });
    assert.equal(ok.code, 0, ok.stdout + ok.stderr);
    assert.equal(ok.json().data.installed, true);
    assert.ok(ok.json().data.backup);
    assert.equal(dev.uploads.length, 1);
    const bad = await aem(
      [
        "content",
        "sync",
        "/content/../x",
        "--from",
        "stage",
        "--to",
        "dev",
        "--yes",
        "--json",
        "--cwd",
        dir,
      ],
      { env },
    );
    assert.equal(bad.code, 2);
    const noTo = await aem(
      ["content", "sync", "/content/a", "--from", "stage", "--json", "--cwd", dir],
      { env },
    );
    assert.equal(noTo.code, 2);
    const create = await aem(
      [
        "content",
        "package",
        "create",
        "/content/a",
        "--from",
        "stage",
        "--out",
        path.join(dir, "pkgs"),
        "--json",
        "--cwd",
        dir,
      ],
      { env },
    );
    assert.equal(create.code, 0, create.stdout + create.stderr);
    assert.ok(fs.existsSync(create.json().data.savedTo));
    const install = await aem(
      [
        "content",
        "package",
        "install",
        create.json().data.savedTo,
        "--to",
        "dev",
        "--yes",
        "--json",
        "--cwd",
        dir,
      ],
      { env },
    );
    assert.equal(install.json().data.installed, true);
  });

  it("pulls into local (default target) and refuses when local is not running", async () => {
    const { dir, env } = await setup();
    const r = await aem(
      ["content", "pull", "/content/a", "--from", "stage", "--yes", "--json", "--cwd", dir],
      { env },
    );
    assert.equal(r.code, 5);
    assert.equal(r.json().error.code, "NOT_RUNNING");
    const push = await aem(
      ["content", "push", "/content/a", "--to", "dev", "--yes", "--json", "--cwd", dir],
      { env },
    );
    assert.equal(push.json().error.code, "NOT_RUNNING", "push reads from local by default");
  });

  it("does not use credentials for a project-defined environment until it is trusted", async () => {
    const stage = await mockPackMgr();
    mocks.push(stage);
    const { dir } = await project({
      environments: { proj: { url: stage.url, auth: { type: "token" } } },
    });
    const env = { ...cfgDirs(tmpDir()), AEM_ENV_PROJ_TOKEN: "t" };
    const denied = await aem(["crx", "proj", "ls", "/content", "--json", "--cwd", dir], { env });
    assert.equal(denied.code, 5);
    assert.equal(denied.json().error.code, "ENVIRONMENT_UNTRUSTED");
    assert.match(String(denied.json().error.hint), /aem env trust proj/);
    assert.equal(stage.calls.length, 0, "nothing was sent");
    const noYes = await aem(["env", "trust", "proj", "--json", "--cwd", dir], { env });
    assert.equal(noYes.json().error.code, "CONFIRMATION_REQUIRED");
    const trust = await aem(["env", "trust", "proj", "--yes", "--json", "--cwd", dir], { env });
    assert.equal(trust.code, 0, trust.stdout + trust.stderr);
    const ok = await aem(["crx", "proj", "ls", "/content", "--json", "--cwd", dir], { env });
    assert.equal(ok.code, 0, ok.stdout + ok.stderr);
  });

  it("stores a credential from stdin (verified first, mode 0600) and removes it again", async () => {
    const { dir, env, xdg } = await setup();
    const clean = { ...env, AEM_ENV_STAGE_TOKEN: "" };
    const wrong = await aem(["env", "login", "stage", "--json", "--cwd", dir], {
      env: clean,
      input: "wrong\n",
    });
    assert.equal(wrong.json().error.code, "AUTH_FAILED");
    assert.equal(
      fs.existsSync(path.join(xdg, "aemkit", "credentials.json")),
      false,
      "a bad credential is not stored",
    );
    const login = await aem(["env", "login", "stage", "--json", "--cwd", dir], {
      env: clean,
      input: "t\n",
    });
    assert.equal(login.code, 0, login.stdout + login.stderr);
    const file = path.join(xdg, "aemkit", "credentials.json");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }
    assert.equal(login.stdout.includes('"t"'), false);
    const list = await aem(["env", "list", "--json", "--cwd", dir], { env: clean });
    assert.equal(
      list.json().data.environments.find((e: { name: string }) => e.name === "stage").credential,
      "stored",
    );
    assert.equal(
      (await aem(["crx", "stage", "ls", "/content", "--json", "--cwd", dir], { env: clean })).code,
      0,
    );
    const out = await aem(["env", "logout", "stage", "--json", "--cwd", dir], { env: clean });
    assert.equal(out.json().data.removed, true);
    assert.equal(
      (await aem(["crx", "stage", "ls", "/content", "--json", "--cwd", dir], { env: clean })).json()
        .error.code,
      "AUTH_REQUIRED",
    );
  });
});

describe("a pinned --config file is the only file read and written", () => {
  it("keeps every editing command out of the user config", async () => {
    const xdg = tmpDir();
    const dir = tmpDir();
    const file = path.join(dir, "pinned.json");
    fs.writeFileSync(file, "{}\n");
    const env = cfgDirs(xdg);
    const run = async (...args: string[]) => {
      const r = await aem([...args, "--config", file, "--cwd", dir, "--json"], { env });
      assert.ok(r.stdout.includes('"ok": true'), `${args.join(" ")}: ${r.stdout} ${r.stderr}`);
    };
    const url = "https://author-p1-e1.adobeaemcloud.com";
    await run("sdk", "add", "one", "--home", path.join(dir, "one"));
    await run("sdk", "add", "two", "--home", path.join(dir, "two"));
    await run("sdk", "use", "one");
    await run("sdk", "color", "one", "blue");
    await run("sdk", "env-set", "A=1", "--sdk", "one");
    await run("sdk", "rename", "two", "three");
    await run("instance", "add", "publish2", "--port", "4510", "--sdk", "one");
    await run("instance", "color", "publish2", "green", "--sdk", "one");
    await run("env", "add", "dev", "--url", url, "--auth", "token");
    await run("env", "add", "stage", "--url", url, "--auth", "token");
    await run("env", "color", "dev", "red");
    await run("env", "group", "dev", "sites");
    await run("env", "move", "stage", "--before", "dev");
    await run("env", "sort");
    await run("env", "rename", "stage", "stage2");
    await run("env", "remove", "stage2", "--yes");
    await run("sdk", "remove", "three");
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.ok(saved.environments.dev && saved.sdk.installs.one);
    // nothing leaked into the user-level config directory
    assert.equal(fs.existsSync(path.join(xdg, "aemkit", "config.json")), false);
  });
});

describe("cli agent skills and newer configs", () => {
  it("installs the example skills, never overwrites, and honours --dry-run and --skill", async () => {
    const dir = tmpDir();
    const dry = await aem(["agent", "install", "--dir", dir, "--dry-run", "--json"]);
    assert.equal(dry.code, 0, dry.stderr);
    assert.ok(dry.json().data.files.every((f: { action: string }) => f.action === "would-create"));
    assert.equal(fs.existsSync(path.join(dir, ".claude")), false);

    const first = await aem(["agent", "install", "--dir", dir, "--json"]);
    const files = first.json().data.files as { name: string; action: string; path: string }[];
    assert.ok(files.length >= 3 && files.every((f) => f.action === "created"));
    const skill = path.join(dir, ".claude/skills/aem-debug-environment/SKILL.md");
    assert.match(fs.readFileSync(skill, "utf8"), /^---\nname: aem-debug-environment\n/);

    fs.writeFileSync(skill, "my own edits\n");
    const again = await aem(["agent", "install", "--dir", dir, "--json"]);
    assert.ok(again.json().data.files.every((f: { action: string }) => f.action === "exists"));
    assert.equal(fs.readFileSync(skill, "utf8"), "my own edits\n");

    const bad = await aem(["agent", "install", "--dir", dir, "--skill", "nope", "--json"]);
    assert.equal(bad.code, 2);
    assert.equal(bad.json().error.code, "USAGE");
    const only = await aem(["agent", "list", "--json"]);
    assert.ok(only.json().data.skills.some((s: { name: string }) => s.name === "aem-local-sdk"));
  });

  it("loads a config with keys from a newer version and says so in validate and doctor", async () => {
    const dir = tmpDir();
    const cfg = path.join(dir, "aem.config.json");
    fs.writeFileSync(cfg, JSON.stringify({ sdk: { shinyNewOption: true }, somethingNew: 1 }));
    const v = await aem(["config", "validate", "--config", cfg, "--json"]);
    assert.equal(v.code, 0, v.stderr);
    assert.deepEqual(v.json().data.unknownKeys.sort(), ["sdk.shinyNewOption", "somethingNew"]);
    const d = await aem(["doctor", "--config", cfg, "--json"]);
    const check = d.json().data.checks.find((c: { id: string }) => c.id === "config-unknown-keys");
    assert.equal(check.status, "warn");
    assert.match(check.hint, /Update the CLI/);
  });
});
