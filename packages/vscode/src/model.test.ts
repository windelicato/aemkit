import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { InstanceStatus } from "@aemkit/core";
import {
  describeInstance,
  splitPaths,
  summarize,
  defaultQuery,
  describeEnvironment,
  describeRepoNode,
  parseCommandLine,
  parseScopes,
  validateEnvironmentName,
  validateInstanceName,
  validatePort,
  shellKind,
  terminalCommandLine,
} from "./model";

const base: InstanceStatus = {
  name: "author",
  state: "stopped",
  installed: true,
  port: 4502,
  url: "http://localhost:4502",
  managed: true,
};

describe("describeInstance", () => {
  it("maps each state to an icon and context value used by the menus", () => {
    assert.equal(describeInstance(base).contextValue, "instance.stopped");
    assert.equal(
      describeInstance({ ...base, state: "running", pid: 7 }).contextValue,
      "instance.running",
    );
    assert.equal(describeInstance({ ...base, state: "starting", pid: 7 }).icon, "loading~spin");
    assert.equal(describeInstance({ ...base, state: "stopping", pid: 7 }).icon, "loading~spin");
    assert.equal(describeInstance({ ...base, state: "crashed" }).color, "testing.iconFailed");
    assert.equal(describeInstance({ ...base, state: "running" }).color, "testing.iconPassed");
  });
  it("flags uninstalled and externally managed instances", () => {
    const u = describeInstance({ ...base, installed: false });
    assert.equal(u.contextValue, "instance.uninstalled");
    assert.match(u.description, /SDK not installed · click to install/);
    assert.equal(u.icon, "package");
    const e = describeInstance({ ...base, state: "running", managed: false });
    assert.equal(e.contextValue, "instance.running.external");
    assert.match(e.description, /external/);
  });
  it("shows PID and port", () => {
    assert.match(
      describeInstance({ ...base, state: "running", pid: 42 }).description,
      /PID 42 · :4502/,
    );
  });
});

describe("helpers", () => {
  it("splits content paths on commas, spaces and newlines", () => {
    assert.deepEqual(splitPaths("/content/a, /content/b\n/content/c"), [
      "/content/a",
      "/content/b",
      "/content/c",
    ]);
    assert.deepEqual(splitPaths("  "), []);
  });
  it("summarises", () => {
    assert.equal(summarize([base, { ...base, state: "running" }]), "1/2 running");
  });
});

describe("environment view helpers", () => {
  const base = {
    name: "stage",
    kind: "remote",
    url: "https://a.example.com",
    access: "read",
    protected: false,
    auth: "token",
    credential: "env",
    source: "user",
  } as const;
  it("describes access, auth and missing credentials", () => {
    const v = describeEnvironment(base);
    assert.equal(v.description, "read-only · token");
    assert.equal(v.contextValue, "env.remote");
    assert.equal(v.icon, "cloud");
    const missing = describeEnvironment({
      ...base,
      credential: "missing",
      access: "write",
      protected: true,
    });
    assert.match(
      missing.description,
      /no credential \(use the key button to log in\) · read\/write · token · protected/,
    );
    assert.equal(missing.contextValue, "env.remote.nocredential");
    assert.equal(
      describeEnvironment({ ...base, name: "local", kind: "local", credential: "n/a" }).icon,
      "server-environment",
    );
  });
  it("flags untrusted project environments so the menu can offer Trust", () => {
    const v = describeEnvironment({
      ...base,
      problem: { code: "ENVIRONMENT_UNTRUSTED", message: "m", hint: "h" },
    });
    assert.equal(v.contextValue, "env.remote.problem.ENVIRONMENT_UNTRUSTED");
    assert.match(v.description, /not trusted/);
    assert.match(v.tooltip, /h$/);
  });
  it("describes repository nodes", () => {
    assert.equal(
      describeRepoNode({ name: "a.txt", path: "/a.txt", primaryType: "nt:file" }).contextValue,
      "crx.file",
    );
    assert.equal(
      describeRepoNode({ name: "en", path: "/c/en", primaryType: "cq:Page" }).icon,
      "browser",
    );
    assert.equal(
      describeRepoNode({ name: "r", path: "/r", primaryType: "nt:resource" }).collapsible,
      false,
    );
    assert.equal(describeRepoNode({ name: "x", path: "/x" }).collapsible, true);
    assert.equal(defaultQuery("/content/a"), "path=/content/a&type=nt:base&p.limit=20");
  });
});

describe("add environment / instance input validation", () => {
  it("validates environment names", () => {
    assert.equal(validateEnvironmentName("dev", []), undefined);
    assert.equal(validateEnvironmentName("stage-eu", ["dev"]), undefined);
    assert.match(validateEnvironmentName("local", [])!, /reserved/);
    assert.match(validateEnvironmentName("Dev", [])!, /Lower-case/);
    assert.match(validateEnvironmentName("1dev", [])!, /Lower-case/);
    assert.match(validateEnvironmentName("dev", ["dev"])!, /already exists/);
  });
  it("validates instance names and ports", () => {
    assert.equal(validateInstanceName("author2", ["author"]), undefined);
    assert.match(validateInstanceName("author", ["author"])!, /already configured/);
    assert.match(validateInstanceName("bad name", [])!, /Letters/);
    assert.equal(validatePort("4504", [4502, 4503]), undefined);
    assert.match(validatePort("4502", [4502])!, /already used/);
    assert.match(validatePort("abc", [])!, /port number/);
    assert.match(validatePort("70000", [])!, /port number/);
  });
  it("splits scopes and command lines", () => {
    assert.deepEqual(parseScopes("openid, AdobeID  read_organizations\n x"), [
      "openid",
      "AdobeID",
      "read_organizations",
      "x",
    ]);
    assert.deepEqual(parseCommandLine("  get-aem-token   dev "), ["get-aem-token", "dev"]);
  });
});

describe("running a build in the user's terminal", () => {
  it("recognises shells by file name", () => {
    assert.equal(shellKind("/bin/zsh"), "posix");
    assert.equal(shellKind("/opt/homebrew/bin/fish"), "posix");
    assert.equal(shellKind("C:\\Program Files\\PowerShell\\7\\pwsh.exe"), "powershell");
    assert.equal(shellKind("C:\\Windows\\System32\\cmd.exe"), "cmd");
    assert.equal(shellKind(undefined, "win32"), "powershell");
    assert.equal(shellKind(undefined, "darwin"), "posix");
  });
  it("quotes every argument for the shell", () => {
    const args = ["clean", "install", "-pl", "ui apps", "-Dmsg=it's"];
    assert.equal(
      terminalCommandLine("posix", "/p/my proj", "mvn", args),
      "cd '/p/my proj' && 'mvn' 'clean' 'install' '-pl' 'ui apps' '-Dmsg=it'\\''s'",
    );
    assert.equal(
      terminalCommandLine("powershell", "C:\\p\\my proj", "mvn", args),
      "Set-Location -LiteralPath 'C:\\p\\my proj'; & 'mvn' 'clean' 'install' '-pl' 'ui apps' '-Dmsg=it''s'",
    );
    assert.equal(
      terminalCommandLine("cmd", "C:\\p", "mvn.cmd", ["a", 'b"c']),
      'cd /d "C:\\p" && "mvn.cmd" "a" "b""c"',
    );
  });
});
