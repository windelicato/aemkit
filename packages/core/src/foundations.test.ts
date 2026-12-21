import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { describe, it } from "node:test";
import { AemError, EXIT_CODES, toAemError } from "./errors.js";
import {
  loadConfig,
  mergeRaw,
  parseConfig,
  selectInstances,
  userConfigDir,
  configJsonSchema,
} from "./config.js";
import { planSpawn, quoteForCmd, run, which } from "./exec.js";
import { isAlive, killTree, waitForExit } from "./process.js";
import { isPortFree } from "./ports.js";
import { acquireLock } from "./lock.js";
import { assertLogName, followLog, readLogTail } from "./logs.js";
import { parseJavaMajor, sdkmanJavaBins, findJava } from "./java.js";
import { freePort, tmpDir, write, testConfig } from "./testing.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Polls until `ok()` holds (up to 5 s): fixed sleeps are flaky on loaded CI runners. */
async function until(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 250 && !ok(); i++) {
    await sleep(20);
  }
}

describe("errors", () => {
  it("maps codes to exit codes and serialises", () => {
    const e = new AemError("PORT_IN_USE", "busy", { hint: "h", details: { port: 1 } });
    assert.equal(e.exitCode, 5);
    assert.deepEqual(e.toJSON(), {
      code: "PORT_IN_USE",
      message: "busy",
      hint: "h",
      details: { port: 1 },
    });
    assert.equal(toAemError(new Error("x")).code, "INTERNAL");
    assert.equal(toAemError(e), e);
  });
  it("keeps every exit code in 1..7", () => {
    for (const v of Object.values(EXIT_CODES)) {
      assert.ok(v >= 1 && v <= 7);
    }
  });
});

describe("config", () => {
  it("applies defaults", () => {
    const c = testConfig();
    assert.deepEqual(Object.keys(c.sdk.instances), ["author", "publish"]);
    assert.equal(c.sdk.java.version, 21);
  });
  it("rejects wrong types, listing every problem", () => {
    assert.throws(
      () => parseConfig({ sdk: { java: { version: "21" } }, maven: { bin: 3 } }),
      (e: unknown) =>
        e instanceof AemError &&
        e.code === "CONFIG_INVALID" &&
        /sdk\.java\.version/.test(e.message) &&
        /maven\.bin/.test(e.message) &&
        /newer aemkit/.test(e.hint ?? ""),
    );
  });
  it("ignores keys it does not know (a config from a newer aemkit) and reports them", () => {
    const c = parseConfig({
      sdk: { hom: "x", installs: { a: { home: "/h", futureThing: { x: 1 } } } },
      bogus: 1,
      environments: { dev: { url: "https://a.example", auth: { type: "token" }, badge: "new" } },
    });
    assert.deepEqual([...(c.unknownKeys ?? [])].sort(), [
      "bogus",
      "environments.dev.badge",
      "sdk.hom",
      "sdk.installs.a.futureThing",
    ]);
    assert.equal(c.sdk.installs.a?.home, "/h");
    assert.equal(c.environments.dev?.url, "https://a.example");
    assert.equal("badge" in (c.environments.dev as object), false);
    assert.deepEqual(parseConfig({}).unknownKeys, []);
  });
  it("still fails on a wrong value next to an unknown key", () => {
    assert.throws(
      () => parseConfig({ bogus: 1, sdk: { java: { version: "21" } } }),
      (e: unknown) =>
        e instanceof AemError && /sdk\.java\.version/.test(e.message) && !/bogus/.test(e.message),
    );
  });
  it("validates cross-field rules", () => {
    assert.throws(
      () =>
        parseConfig({
          sdk: { instances: { a: { port: 1, debug: true } } },
        }),
      /debugPort/,
    );
    assert.throws(
      () => parseConfig({ defaultEnvironment: "nope" }),
      /not a configured environment/,
    );
    assert.throws(() => parseConfig({ sdk: { instances: { "bad name": { port: 1 } } } }));
    assert.throws(() => parseConfig({ sdk: { instances: { a: { port: 70000 } } } }));
  });
  it("replacing instances drops the defaults instead of merging them in", () => {
    const c = parseConfig({
      sdk: { instances: { solo: { port: 9000 } } },
    });
    assert.deepEqual(Object.keys(c.sdk.instances), ["solo"]);
  });
  it("layers user < project < env < flags", () => {
    const dir = tmpDir();
    const userDir = path.join(dir, "xdg");
    write(
      path.join(userDir, "aemkit", "config.json"),
      JSON.stringify({ sdk: { home: "/user", java: { version: 17 } } }),
    );
    const proj = path.join(dir, "proj", "deep");
    write(path.join(dir, "proj", "aem.config.json"), JSON.stringify({ sdk: { home: "/project" } }));
    fs.mkdirSync(proj, { recursive: true });
    const env = { XDG_CONFIG_HOME: userDir, APPDATA: userDir, HOME: dir };
    const base = loadConfig({ cwd: proj, env });
    assert.equal(base.config.sdk.home, "/project");
    assert.equal(base.config.sdk.java.version, 17);
    assert.equal(base.sources.length, 2);
    assert.equal(
      loadConfig({ cwd: proj, env: { ...env, AEM_SDK_HOME: "/env" } }).config.sdk.home,
      "/env",
    );
    assert.equal(
      loadConfig({ cwd: proj, env, overrides: { sdk: { home: "/flag" } } }).config.sdk.home,
      "/flag",
    );
  });
  it("reports unreadable and malformed files with their path", () => {
    const dir = tmpDir();
    const bad = write(path.join(dir, "bad.json"), "{ nope");
    assert.throws(
      () => loadConfig({ cwd: dir, file: bad, env: {} }),
      (e: unknown) =>
        (e as AemError).code === "CONFIG_INVALID" &&
        String((e as AemError).message).includes("bad.json"),
    );
    assert.throws(
      () => loadConfig({ cwd: dir, file: path.join(dir, "missing.json"), env: {} }),
      (e: unknown) => (e as AemError).code === "CONFIG_UNREADABLE",
    );
  });
  it("selectInstances names unknown instances and lists valid ones", () => {
    assert.throws(
      () => selectInstances(testConfig(), ["nope"]),
      (e: unknown) =>
        (e as AemError).code === "UNKNOWN_INSTANCE" && /author/.test((e as AemError).hint ?? ""),
    );
    assert.equal(selectInstances(testConfig()).length, 2);
  });
  it("picks the per-OS user config dir and publishes a JSON schema", () => {
    assert.match(userConfigDir({ APPDATA: "C:\\Users\\x\\AppData\\Roaming" }, "win32"), /aemkit$/);
    assert.equal(userConfigDir({ XDG_CONFIG_HOME: "/x" }, "linux"), path.join("/x", "aemkit"));
    assert.ok(JSON.stringify(configJsonSchema()).includes("debugPort"));
    assert.deepEqual(mergeRaw({ a: { b: 1, c: 2 } }, { a: { b: 3 } }), { a: { b: 3, c: 2 } });
  });
});

describe("exec", () => {
  it("wraps .cmd for cmd.exe on win32 only, and refuses unquotable arguments", () => {
    const w = planSpawn("C:\\m\\mvn.cmd", ["-P", "a b"], "win32", { ComSpec: "cmd.exe" });
    assert.equal(w.command, "cmd.exe");
    assert.equal(w.options.windowsVerbatimArguments, true);
    assert.equal(w.args[3], '"C:\\m\\mvn.cmd -P "a b""');
    assert.deepEqual(planSpawn("/usr/bin/mvn", ["-P", "a b"], "linux").args, ["-P", "a b"]);
    assert.throws(() => quoteForCmd("a%PATH%"), AemError);
    assert.throws(() => quoteForCmd('a"b'), AemError);
  });
  it("passes arguments verbatim (no shell interpretation)", async () => {
    const r = await run(process.execPath, [
      "-e",
      "console.log(process.argv[1])",
      "a b; echo $HOME `x` $(y)",
    ]);
    assert.equal(r.stdout.trim(), "a b; echo $HOME `x` $(y)");
  });
  it("times out and reports a missing command", async () => {
    await assert.rejects(
      run(process.execPath, ["-e", "setTimeout(()=>{},60000)"], { timeoutMs: 200 }),
      (e: unknown) => (e as AemError).code === "TIMEOUT",
    );
    await assert.rejects(run("definitely-not-a-binary-xyz", []), /not found/);
    assert.equal(which("definitely-not-a-binary-xyz"), undefined);
  });
});

describe("process, ports, lock", () => {
  it("detects, kills and waits for a detached child", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
    const pid = child.pid as number;
    assert.ok(isAlive(pid));
    await killTree(pid, false);
    assert.ok(await waitForExit(pid, 10_000));
    assert.equal(isAlive(pid), false);
    assert.equal(isAlive(0), false);
    assert.equal(isAlive(NaN), false);
  });
  it("sees an occupied port", async () => {
    const port = await freePort();
    assert.equal(await isPortFree(port), true);
    const srv = net.createServer().listen(port);
    await new Promise((r) => srv.once("listening", r));
    assert.equal(await isPortFree(port), false);
    srv.close();
  });
  it("excludes concurrent holders, steals stale locks, and releases", async () => {
    const file = path.join(tmpDir(), "lock");
    const a = await acquireLock(file, "x");
    await assert.rejects(acquireLock(file, "x"), (e: unknown) => (e as AemError).code === "LOCKED");
    a.release();
    a.release();
    const b = await acquireLock(file, "x");
    b.release();
    write(file, "2147483646");
    (await acquireLock(file, "x")).release();
  });
});

describe("logs", () => {
  it("only accepts bare .log names", () => {
    for (const bad of ["../etc/passwd", "a/b.log", "..\\x.log", "error.txt", "", "..log", ".log"]) {
      assert.throws(() => assertLogName(bad), AemError, bad);
    }
    assert.equal(assertLogName("error.log"), "error.log");
  });
  it("reads a bounded tail without loading the whole file", () => {
    const file = write(
      path.join(tmpDir(), "x.log"),
      Array.from({ length: 1000 }, (_, i) => `line${i}`).join("\n") + "\n",
    );
    const t = readLogTail(file, 3);
    assert.deepEqual(t.lines, ["line997", "line998", "line999"]);
    assert.equal(t.truncated, true);
    assert.equal(readLogTail(file, 5000, 64).truncated, true);
    assert.deepEqual(readLogTail(file, 0).lines, []);
    assert.throws(
      () => readLogTail(path.join(tmpDir(), "nope.log"), 5),
      (e: unknown) => (e as AemError).code === "NOT_FOUND",
    );
  });
  it("follows late creation, partial lines, CRLF, and truncation", async () => {
    const file = path.join(tmpDir(), "f.log");
    const lines: string[] = [];
    const f = followLog(file, (l) => lines.push(l), { pollMs: 20 });
    try {
      // Let the follower see "no file yet" first: a file that exists at start is skipped on purpose.
      await sleep(200);
      fs.writeFileSync(file, "one\ntw");
      await until(() => lines.length >= 1);
      assert.deepEqual(lines, ["one"]);
      fs.appendFileSync(file, "o\r\nthree\n");
      await until(() => lines.length >= 3);
      assert.deepEqual(lines, ["one", "two", "three"]);
      fs.writeFileSync(file, "new\n");
      await until(() => lines.at(-1) === "new");
      assert.equal(lines.at(-1), "new");
    } finally {
      f.stop();
    }
  });
});

describe("java discovery", { skip: process.platform === "win32" }, () => {
  const jdk = (root: string, name: string, major: number) => {
    const bin = write(
      path.join(root, "candidates", "java", name, "bin", "java"),
      `#!/bin/sh\necho 'openjdk version "${major}.0.1"' >&2\n`,
    );
    fs.chmodSync(bin, 0o755);
  };
  it("parses versions", () => {
    assert.equal(parseJavaMajor('openjdk version "21.0.2" 2024-01-16'), 21);
    assert.equal(parseJavaMajor('java version "1.8.0_391"'), 8);
    assert.equal(parseJavaMajor("garbage"), undefined);
  });
  it("prefers the required major from SDKMAN, newest patch first", async () => {
    const root = tmpDir();
    jdk(root, "17.0.9-tem", 17);
    jdk(root, "21.0.2-tem", 21);
    jdk(root, "21.0.10-tem", 21);
    fs.symlinkSync(
      path.join(root, "candidates", "java", "17.0.9-tem"),
      path.join(root, "candidates", "java", "current"),
    );
    const bins = sdkmanJavaBins(21, { SDKMAN_DIR: root }).map((b) =>
      path.basename(path.dirname(path.dirname(b))),
    );
    assert.deepEqual(bins, ["21.0.10-tem", "21.0.2-tem", "current"]);
    const j = await findJava(testConfig(), { SDKMAN_DIR: root, PATH: "" });
    assert.equal(j.major, 21);
    assert.equal(j.versionMatches, true);
    assert.equal(j.source, "SDKMAN");
  });
  it("falls back to a mismatching JDK, and fails cleanly with none", async () => {
    const root = tmpDir();
    jdk(root, "17.0.9-tem", 17);
    fs.symlinkSync(
      path.join(root, "candidates", "java", "17.0.9-tem"),
      path.join(root, "candidates", "java", "current"),
    );
    const j = await findJava(testConfig(), { SDKMAN_DIR: root, PATH: "" });
    assert.equal(j.versionMatches, false);
    assert.equal(j.major, 17);
    await assert.rejects(
      findJava(testConfig(), { SDKMAN_DIR: path.join(tmpDir(), "none"), PATH: "", JAVA_HOME: "" }),
      (e: unknown) => (e as AemError).code === "JAVA_NOT_FOUND",
    );
  });
  it("sdk.java.bin wins, and a broken one fails instead of falling back", async () => {
    const root = tmpDir();
    jdk(root, "17.0.9-tem", 17);
    const exe = process.platform === "win32" ? "java.exe" : "java";
    const bin = path.join(root, "candidates", "java", "17.0.9-tem", "bin", exe);
    const cfg = testConfig();
    cfg.sdk.java.bin = bin;
    const j = await findJava(cfg, { SDKMAN_DIR: root, PATH: "" });
    assert.equal(j.source, "sdk.java.bin");
    assert.equal(j.major, 17);
    cfg.sdk.java.bin = path.join(root, "missing", exe);
    await assert.rejects(
      findJava(cfg, { SDKMAN_DIR: root, PATH: "" }),
      (e: unknown) => (e as AemError).code === "JAVA_NOT_FOUND",
    );
  });
});

describe("cli check", () => {
  it("compares versions numerically", async () => {
    const { compareVersions } = await import("./cli-check.js");
    assert.equal(compareVersions("0.4.1", "0.4.1"), 0);
    assert.equal(compareVersions("0.4.1", "0.10.0"), -1);
    assert.equal(compareVersions("1.0.0", "0.99.9"), 1);
    assert.equal(compareVersions("v0.5.0-beta.1", "0.5.0"), 0);
  });
  it("reports missing, older, newer and ok against a fake aem", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { checkCli } = await import("./cli-check.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aemcli-"));
    const env = { PATH: dir, PATHEXT: ".CMD" } as NodeJS.ProcessEnv;
    assert.equal((await checkCli("0.4.1", { env, extraDirs: [] })).state, "missing");
    if (process.platform === "win32") {
      return;
    }
    const fake = path.join(dir, "aem");
    for (const [v, want] of [
      ["0.4.0", "older"],
      ["0.4.1", "ok"],
      ["0.5.0", "newer"],
    ] as const) {
      fs.writeFileSync(fake, `#!/bin/sh\necho ${v}\n`, { mode: 0o755 });
      const s = await checkCli("0.4.1", { env, extraDirs: [] });
      assert.equal(s.state, want);
      assert.equal(s.version, v);
    }
    fs.writeFileSync(fake, "#!/bin/sh\necho nonsense\n", { mode: 0o755 });
    assert.equal((await checkCli("0.4.1", { env, extraDirs: [] })).state, "unknown");
  });
});
