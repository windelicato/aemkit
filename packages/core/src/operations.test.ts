import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { describe, it } from "node:test";
import { AemError } from "./errors.js";
import {
  getStatus,
  layout,
  readInstanceLogTail,
  startInstance,
  stopInstance,
  waitUntilReady,
} from "./instance.js";
import { installSdk } from "./sdk.js";
import { sdkUpdate } from "./operations.js";
import { MavenProject, assertMavenAvailable, planBuild } from "./maven.js";
import { planCreateProject } from "./project.js";
import { jcrPathFromFile, normalizeJcrPaths } from "./jcr.js";
import { doctor } from "./doctor.js";
import { isAlive, killTree } from "./process.js";
import {
  fakeForkingJdk,
  fakeJdk,
  freePort,
  makeZip,
  pom,
  testConfig,
  tmpDir,
  write,
} from "./testing.js";

const code = (c: string) => (e: unknown) => e instanceof AemError && e.code === c;

async function sandbox(over: { port?: number } = {}) {
  const home = tmpDir();
  const jdk = fakeJdk(tmpDir());
  const port = over.port ?? (await freePort());
  const config = testConfig({
    sdk: {
      home,
      java: { home: jdk, version: 21 },
      instances: { author: { port, debugPort: await freePort() } },
    },
  });
  const inst = { name: "author", ...config.sdk.instances.author! };
  write(layout(config, inst).jar, "jar");
  return { home, config, inst, port };
}

describe("instance lifecycle (fake java)", { skip: process.platform === "win32" }, () => {
  it("starts, becomes ready, reports status, stops, and cleans up state", async () => {
    const { config, inst } = await sandbox();
    assert.equal((await getStatus(config, inst)).state, "stopped");
    const started = await startInstance(config, inst);
    // on a loaded macOS runner the child's command line is not visible for a moment after spawn
    for (let i = 0; i < 100 && (await getStatus(config, inst)).state === "crashed"; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await assert.rejects(startInstance(config, inst), code("ALREADY_RUNNING"));
    await waitUntilReady(config, inst, { timeoutMs: 15_000 });
    const s = await getStatus(config, inst);
    assert.equal(s.state, "running");
    assert.equal(s.pid, started.pid);
    assert.equal(s.managed, true);
    const stopped = await stopInstance(config, inst, { timeoutMs: 10_000 });
    assert.deepEqual(
      { wasRunning: stopped.wasRunning, forced: stopped.forced },
      { wasRunning: true, forced: false },
    );
    assert.equal(isAlive(started.pid), false);
    assert.equal((await getStatus(config, inst)).state, "stopped");
    assert.equal(fs.existsSync(layout(config, inst).stateFile), false);
    assert.equal((await stopInstance(config, inst)).wasRunning, false);
  });

  it("refuses to start when the port is taken, and says which one", async () => {
    const { config, inst, port } = await sandbox();
    const srv = net.createServer().listen(port);
    await new Promise((r) => srv.once("listening", r));
    try {
      await assert.rejects(
        startInstance(config, inst),
        (e: unknown) => code("PORT_IN_USE")(e) && (e as AemError).details?.port === port,
      );
    } finally {
      srv.close();
    }
  });

  it("checks the debug port only in debug mode, and opens it", async () => {
    const { config, inst } = await sandbox();
    const occupied = net.createServer().listen(inst.debugPort);
    await new Promise((r) => occupied.once("listening", r));
    try {
      await assert.rejects(
        startInstance(config, inst, { debug: true }),
        (e: unknown) => code("PORT_IN_USE")(e) && (e as AemError).details?.kind === "debug",
      );
    } finally {
      occupied.close();
    }
    const r = await startInstance(config, inst, { debug: true });
    assert.equal(r.debug, true);
    await stopInstance(config, inst, { timeoutMs: 10_000 });
  });

  it("explains a missing install, and surfaces a startup crash with the log tail", async () => {
    const { config, inst } = await sandbox();
    fs.rmSync(layout(config, inst).jar);
    await assert.rejects(
      startInstance(config, inst),
      (e: unknown) => code("NOT_INSTALLED")(e) && /sdk install/.test((e as AemError).hint ?? ""),
    );
    write(layout(config, inst).jar, "jar");
    // java that dies immediately
    const bad = tmpDir();
    write(
      path.join(bad, "bin", "java"),
      `#!/bin/sh\nif [ "$1" = "-version" ]; then echo 'openjdk version "21.0.1"' >&2; exit 0; fi\necho "boom: cannot bind" \nexit 3\n`,
    );
    fs.chmodSync(path.join(bad, "bin", "java"), 0o755);
    const cfg2 = testConfig({
      ...{ sdk: { ...config.sdk, java: { ...config.sdk.java, home: bad } } },
    });
    await startInstance(cfg2, inst);
    await assert.rejects(
      waitUntilReady(cfg2, inst, { timeoutMs: 10_000 }),
      (e: unknown) =>
        code("STARTUP_FAILED")(e) && JSON.stringify((e as AemError).details).includes("boom"),
    );
    assert.equal((await getStatus(cfg2, inst)).state, "crashed");
    assert.equal((await stopInstance(cfg2, inst)).wasRunning, false); // clears the stale state
    assert.equal((await getStatus(cfg2, inst)).state, "stopped");
  });

  it("never signals a process it does not own (PID reuse)", async () => {
    const { config, inst } = await sandbox();
    const bystander = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
      detached: true,
      stdio: "ignore",
    });
    bystander.unref();
    const pid = bystander.pid as number;
    try {
      write(
        layout(config, inst).stateFile,
        JSON.stringify({
          pid,
          startedAt: new Date().toISOString(),
          jar: layout(config, inst).jarName,
          java: "java",
        }),
      );
      const s = await getStatus(config, inst);
      assert.equal(s.state, "crashed");
      assert.equal(s.pid, undefined);
      await stopInstance(config, inst);
      assert.ok(isAlive(pid), "bystander must survive");
    } finally {
      await killTree(pid, true);
    }
  });

  it("will not stop an instance it did not start", async () => {
    const { config, inst, port } = await sandbox();
    const http = await import("node:http");
    const srv = http.createServer((_q, r) => r.end("login")).listen(port);
    await new Promise((r) => srv.once("listening", r));
    // An external quickstart of this very directory: it records its own PID in conf/cq.pid.
    const l = layout(config, inst);
    const external = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", "cq-quickstart"], {
      detached: true,
      stdio: "ignore",
    });
    external.unref();
    try {
      write(path.join(l.quickstart, "conf", "cq.pid"), String(external.pid));
      const s = await getStatus(config, inst);
      assert.equal(s.state, "running");
      assert.equal(s.managed, false);
      await assert.rejects(stopInstance(config, inst), code("NOT_MANAGED"));
    } finally {
      srv.close();
      await killTree(external.pid as number, true);
    }
  });

  it("does not claim a port that another directory's instance answers on", async () => {
    const { config, inst, port } = await sandbox();
    const http = await import("node:http");
    const srv = http.createServer((_q, r) => r.end("login")).listen(port);
    await new Promise((r) => srv.once("listening", r));
    try {
      const s = await getStatus(config, inst);
      assert.equal(s.state, "stopped");
      assert.equal(s.portBusy, true);
    } finally {
      srv.close();
    }
  });

  it("serves only bounded, validated log reads", async () => {
    const { config, inst } = await sandbox();
    write(path.join(layout(config, inst).logDir, "error.log"), "a\nb\nc\n");
    assert.deepEqual(readInstanceLogTail(config, inst, "error.log", 2).lines, ["b", "c"]);
    assert.throws(() => readInstanceLogTail(config, inst, "../../../etc/passwd", 5), code("USAGE"));
  });
});

describe(
  "instances whose launcher forks the real JVM (like the AEM quickstart)",
  { skip: process.platform === "win32" },
  () => {
    it("stop waits for the whole process group, and status shows stopping meanwhile", async () => {
      const home = tmpDir();
      const port = await freePort();
      const config = testConfig({
        sdk: {
          home,
          java: { home: fakeForkingJdk(tmpDir(), 1500) },
          instances: { author: { port } },
        },
      });
      const inst = { name: "author", ...config.sdk.instances.author! };
      write(layout(config, inst).jar, "jar");
      const { pid } = await startInstance(config, inst);
      await waitUntilReady(config, inst, { timeoutMs: 15_000 });
      const t0 = Date.now();
      const stopping = stopInstance(config, inst, { timeoutMs: 15_000 });
      await new Promise((r) => setTimeout(r, 400));
      assert.equal((await getStatus(config, inst)).state, "stopping");
      const r = await stopping;
      assert.equal(r.wasRunning, true);
      assert.ok(
        Date.now() - t0 >= 1200,
        "must wait for the slow-dying child, not just the launcher",
      );
      assert.equal(isGroupAliveFor(pid), false);
      assert.equal((await getStatus(config, inst)).state, "stopped");
    });
    it("escalates to SIGKILL when the child ignores the timeout", async () => {
      const home = tmpDir();
      const port = await freePort();
      const config = testConfig({
        sdk: {
          home,
          java: { home: fakeForkingJdk(tmpDir(), 60_000) },
          instances: { author: { port } },
        },
      });
      const inst = { name: "author", ...config.sdk.instances.author! };
      write(layout(config, inst).jar, "jar");
      const { pid } = await startInstance(config, inst);
      await waitUntilReady(config, inst, { timeoutMs: 15_000 });
      const r = await stopInstance(config, inst, { timeoutMs: 800 });
      assert.equal(r.forced, true);
      assert.equal(isGroupAliveFor(pid), false);
    });
  },
);

const isGroupAliveFor = (pid: number) => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("sdk install", () => {
  const files = () => {
    const d = tmpDir();
    return {
      qs: makeZip(path.join(d, "aem-sdk.zip"), {
        "aem-sdk-quickstart-2026.1.jar": "PKQS",
        "license.txt": "x",
      }),
      forms: makeZip(path.join(d, "forms.zip"), { "nested/aem-forms-addon-1.2.far": "FAR" }),
    };
  };
  it("lays out instances from zips, idempotently", async () => {
    const { qs, forms } = files();
    const config = testConfig({ sdk: { home: tmpDir() } });
    const r = await installSdk(config, { quickstart: qs, forms });
    assert.equal(r.instances.length, 2);
    const author = r.instances.find((i) => i.name === "author")!;
    assert.equal(fs.readFileSync(author.jar, "utf8"), "PKQS");
    assert.equal(path.basename(author.jar), "aem-author-p4502.jar");
    assert.equal(fs.readFileSync(author.forms!, "utf8"), "FAR");
    assert.ok(author.forms!.includes(path.join("crx-quickstart", "install")));
    fs.writeFileSync(author.jar, "CUSTOM");
    await installSdk(config, { quickstart: qs });
    assert.equal(fs.readFileSync(author.jar, "utf8"), "CUSTOM", "existing jars are kept");
    await installSdk(config, { quickstart: qs, force: true });
    assert.equal(fs.readFileSync(author.jar, "utf8"), "PKQS");
    assert.equal(
      fs.readdirSync(path.dirname(author.jar)).some((f) => f.endsWith(".part")),
      false,
    );
  });
  it("updates stopped instances, keeps the old jar, and refuses running ones", async () => {
    const { qs, forms } = files();
    const config = testConfig({ sdk: { home: tmpDir() } });
    await assert.rejects(sdkUpdate(config, { quickstart: qs }), code("NOT_INSTALLED"));
    await installSdk(config, { quickstart: qs, forms });
    const author = layout(config, { name: "author", ...config.sdk.instances.author! });
    fs.writeFileSync(author.jar, "OLD");
    fs.writeFileSync(path.join(author.installDir, "aem-forms-addon-0.9.far"), "OLDFAR");
    const r = await sdkUpdate(config, { quickstart: qs, forms });
    assert.equal(fs.readFileSync(author.jar, "utf8"), "PKQS");
    assert.equal(fs.readFileSync(r.instances[0]!.previousJar, "utf8"), "OLD");
    assert.equal(fs.existsSync(path.join(author.installDir, "aem-forms-addon-0.9.far")), false);
    assert.equal(fs.existsSync(path.join(author.installDir, "aem-forms-addon-1.2.far")), true);
    // a failed update puts the old files back
    fs.writeFileSync(author.jar, "KEEP");
    await assert.rejects(sdkUpdate(config, { quickstart: path.join(tmpDir(), "missing.zip") }));
    assert.equal(fs.readFileSync(author.jar, "utf8"), "KEEP");
  });
  it("installs a subset and accepts a bare jar", async () => {
    const d = tmpDir();
    const jar = write(path.join(d, "aem-sdk-quickstart-x.jar"), "PKjar");
    const config = testConfig({ sdk: { home: tmpDir() } });
    const r = await installSdk(config, { quickstart: jar, instances: ["publish"] });
    assert.deepEqual(
      r.instances.map((i) => i.name),
      ["publish"],
    );
    await assert.rejects(
      installSdk(config, { quickstart: jar, instances: ["nope"] }),
      code("UNKNOWN_INSTANCE"),
    );
  });
  it("rejects bad input with specific codes", async () => {
    const d = tmpDir();
    const config = testConfig({ sdk: { home: tmpDir() } });
    await assert.rejects(
      installSdk(config, { quickstart: path.join(d, "missing.zip") }),
      code("NOT_FOUND"),
    );
    await assert.rejects(
      installSdk(config, { quickstart: write(path.join(d, "x.zip"), "not a zip") }),
      code("INVALID_ARCHIVE"),
    );
    await assert.rejects(
      installSdk(config, { quickstart: write(path.join(d, "x.tar"), "x") }),
      code("INVALID_ARCHIVE"),
    );
    await assert.rejects(
      installSdk(config, { quickstart: makeZip(path.join(d, "empty.zip"), { "readme.txt": "x" }) }),
      code("INVALID_ARCHIVE"),
    );
    await assert.rejects(
      installSdk(testConfig(), {
        quickstart: makeZip(path.join(d, "ok.zip"), { "aem-sdk-quickstart-1.jar": "x" }),
      }),
      code("SDK_HOME_UNSET"),
    );
  });
});

describe("maven", () => {
  const root = tmpDir();
  write(
    path.join(root, "pom.xml"),
    pom({
      artifactId: "site",
      modules: ["core", "ui.apps", "all"],
      profiles: ["autoInstallBundle"],
    }),
  );
  write(
    path.join(root, "core/pom.xml"),
    pom({ artifactId: "site.core", plugins: ["sling-maven-plugin"] }),
  );
  write(
    path.join(root, "ui.apps/pom.xml"),
    pom({
      artifactId: "site.ui.apps",
      packaging: "content-package",
      plugins: ["filevault-package-maven-plugin"],
    }),
  );
  write(path.join(root, "ui.apps2/pom.xml"), pom({ artifactId: "other" }));
  write(
    path.join(root, "all/pom.xml"),
    pom({ artifactId: "site.all", packaging: "content-package" }),
  );
  write(path.join(root, "ui.apps/src/deep/.content.xml"));

  it("finds the root from a nested file and detects profiles", () => {
    const p = MavenProject.load(path.join(root, "ui.apps/src/deep/.content.xml"));
    assert.equal(p.root.dir, root);
    assert.equal(p.root.profile, "autoInstallSinglePackage");
    assert.equal(p.find("core").profile, "autoInstallBundle");
    assert.equal(p.find("ui.apps").profile, "autoInstallPackage");
    assert.equal(p.find("site.all").path, "all");
    assert.equal(p.find("all").isRoot, true);
  });
  it("matches the deepest module, not a name prefix", () => {
    const p = MavenProject.load(root);
    assert.equal(p.containing(path.join(root, "ui.apps/src/deep"))?.artifactId, "site.ui.apps");
    assert.equal(p.containing(path.join(root, "ui.apps2"))?.artifactId, "site");
  });
  it("plans fast builds and per-module settings", () => {
    const p = MavenProject.load(root);
    const config = testConfig();
    const fast = planBuild(p, p.find("core"), config, { fast: true }).args;
    assert.ok(fast.includes("-DskipTests") && fast.includes("-Dcheckstyle.skip=true"));
    config.maven = {
      ...config.maven,
      fastGoals: ["install"],
      modules: { core: { fastArgs: ["-Dfoo=1"], args: ["-B"] } },
    };
    const mod = planBuild(p, p.find("core"), config, { fast: true }).args;
    assert.deepEqual(mod.slice(0, 3), ["-B", "install", "-pl"]);
    assert.ok(mod.includes("-Dfoo=1"));
    // other modules and normal builds are unaffected
    assert.equal(planBuild(p, p.find("core"), config).args.includes("-Dfoo=1"), false);
    assert.equal(
      planBuild(p, p.find("ui.apps"), config, { fast: true }).args.includes("-Dfoo=1"),
      false,
    );
    assert.deepEqual(planBuild(p, p.find("ui.apps"), config).args.slice(0, 2), [
      "clean",
      "install",
    ]);
  });
  it("plans builds as argument arrays, and prefers mvnw", () => {
    const p = MavenProject.load(root);
    const config = testConfig();
    const plan = planBuild(p, p.find("core"), config, { skipTests: true, extraArgs: ["-X"] });
    assert.deepEqual(plan.args, [
      "clean",
      "install",
      "-pl",
      "core",
      "-PautoInstallBundle",
      "-DskipTests",
      "-X",
    ]);
    // Maven runs from the project root so relative paths in .mvn/maven.config resolve (#-gs .mvn/x.xml).
    assert.equal(plan.cwd, p.root.dir);
    assert.equal(planBuild(p, p.root, config).args.includes("-pl"), false);
    assert.equal(
      planBuild(p, p.find("core"), config, { noProfile: true }).args.includes(
        "-PautoInstallBundle",
      ),
      false,
    );
    write(path.join(root, process.platform === "win32" ? "mvnw.cmd" : "mvnw"));
    assert.match(planBuild(p, p.find("core"), config).command, /mvnw/);
  });
  it("gives typed errors", () => {
    assert.throws(() => MavenProject.load(tmpDir()), code("NO_PROJECT"));
    assert.throws(() => MavenProject.load(root).find("nope"), code("UNKNOWN_MODULE"));
  });
});

describe("project scaffold", () => {
  it("substitutes placeholders, keeps titles as one argument, lets config override defaults", () => {
    const config = testConfig({
      project: { archetypeVersion: "99", properties: { includeExamples: "y" } },
    });
    const plan = planCreateProject(config, { title: "My Site", package: "example.mysite" });
    assert.ok(plan.args.includes("-DappTitle=My Site"));
    assert.ok(plan.args.includes("-Dpackage=com.example.mysite"));
    assert.ok(plan.args.includes("-DarchetypeVersion=99"));
    assert.ok(plan.args.includes("-DincludeExamples=y"));
    assert.equal(plan.args.filter((a) => a.startsWith("-DincludeExamples")).length, 1);
    assert.throws(
      () => planCreateProject(testConfig(), { title: "x", package: "Bad Name" }),
      code("USAGE"),
    );
    assert.throws(
      () => planCreateProject(testConfig(), { title: " ", package: "ok" }),
      code("USAGE"),
    );
  });
});

describe("jcr paths", () => {
  it("normalises and rejects", () => {
    assert.deepEqual(normalizeJcrPaths(["/content/a/, /content//b", "/content/a"]), [
      "/content/a",
      "/content/b",
    ]);
    for (const bad of ["content/a", "/content/../etc", "/", " ", "/a/./b"]) {
      assert.throws(() => normalizeJcrPaths([bad]), AemError, bad);
    }
  });
  it("derives from POSIX and Windows file paths", () => {
    assert.equal(jcrPathFromFile("/p/jcr_root/content/site/en/.content.xml"), "/content/site/en");
    assert.equal(
      jcrPathFromFile("C:\\p\\jcr_root\\content\\site\\_jcr_content\\root\\.content.xml"),
      "/content/site/jcr:content/root",
    );
    assert.equal(
      jcrPathFromFile("/p/jcr_root/apps/x/clientlibs/site.js"),
      "/apps/x/clientlibs/site.js",
    );
    assert.equal(jcrPathFromFile("/p/src/Foo.java"), undefined);
    assert.equal(jcrPathFromFile("/p/jcr_root"), undefined);
  });
});

describe("doctor", () => {
  it("is read-only and reports problems with hints", async () => {
    const report = await doctor(testConfig({ sdk: { home: "", java: { home: "/nonexistent" } } }), {
      env: { PATH: "", JAVA_HOME: "", SDKMAN_DIR: "/nonexistent" },
    });
    assert.equal(report.ok, false);
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    assert.equal(byId["sdk.home"]?.status, "fail");
    assert.ok(byId["sdk.home"]?.hint);
    assert.ok(report.checks.some((c) => c.id === "node" && c.status === "ok"));
  });
  it("is green for a healthy sandbox", { skip: process.platform === "win32" }, async () => {
    const { config } = await sandbox();
    const report = await doctor(config, { env: { PATH: process.env.PATH } });
    assert.equal(report.ok, true, JSON.stringify(report.checks.filter((c) => c.status === "fail")));
    assert.ok(report.checks.some((c) => c.id === "instance.author" && c.status === "ok"));
  });
  it("checks that Maven exists, honouring maven.bin", () => {
    assert.throws(
      () => assertMavenAvailable({ command: "mvn" }, { PATH: "" }),
      (e: unknown) => (e as AemError).code === "MAVEN_NOT_FOUND",
    );
    assert.throws(
      () => assertMavenAvailable({ command: "/no/such/mvn" }, { PATH: "" }),
      (e: unknown) => (e as AemError).code === "MAVEN_NOT_FOUND",
    );
  });
});
