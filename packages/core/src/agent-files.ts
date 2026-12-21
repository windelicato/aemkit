import * as fs from "node:fs";
import * as path from "node:path";
import { AemError } from "./errors.js";

/** Example Claude Code skills that teach an agent to use the aem MCP server (or `aem --json`). */
export interface AgentFile {
  /** Skill name; the directory under `.claude/skills/`. */
  name: string;
  /** One line, for listings. */
  summary: string;
  /** Path relative to the project root. */
  path: string;
  content: string;
}

export const AGENT_FILES: readonly AgentFile[] = [
  {
    name: "aem-build-and-deploy",
    summary:
      "Build an AEM Maven module and deploy it to the local SDK author using the aem MCP server, then verify it landed",
    path: ".claude/skills/aem-build-and-deploy/SKILL.md",
    content: `---
name: aem-build-and-deploy
description: Build an AEM Maven module and deploy it to the local SDK author using the aem MCP server, then verify it landed. Use for "build and deploy", "why did my build fail", or checking a local instance after a deploy.
---

# Build and deploy to the local SDK

## Steps

1. **Check the instance.** \`instance_list\`. The target author must be \`running\`. If it is stopped, ask before starting it with \`instance_start\` and then \`instance_wait\`. If several SDKs are configured, pass \`sdk\` (see \`sdk_list\`).
2. **Plan the build.** \`build_plan\` with the \`module\` (a directory, artifactId, or \`all\`). It returns the exact Maven command and the AEM install profile that will be used, without running anything. Show the user if the command looks unusual.
3. **Build.**
   - Day to day: \`build_run\` with \`fast: true\` (skips tests and static checks).
   - Before a pull request: \`build_run\` without \`fast\`, with tests.
   - It can take minutes and its output is not returned. If it fails, the error carries Maven's exit code; run the same module with \`build_plan\` to get the command and ask the user to run it in a terminal if you need the log, or read \`instance_logs\` for deploy-side errors.
4. **Verify.** \`crx_stat\` the path you deployed (for example \`/apps/<project>/components/page\`) on \`local\`, \`crx_get\` a property you changed, and \`instance_logs\` (\`error.log\`, last 100 lines) for bundle or package install errors.

## Rules

- Deploying only goes to the local SDK. Code reaches Cloud Service through Cloud Manager, never through this skill.
- Do not stop or restart an instance you did not start in this session without asking.
- Prefer one module over \`all\` unless the change spans modules.
`,
  },
  {
    name: "aem-content-and-packages",
    summary:
      "Compare content between AEM environments and, when the user explicitly asks, copy it or make packages with the aem MCP server",
    path: ".claude/skills/aem-content-and-packages/SKILL.md",
    content: `---
name: aem-content-and-packages
description: Compare content between AEM environments and, when the user explicitly asks, copy it or make packages with the aem MCP server. Plans first, confirms, keeps a rollback package.
---

# Compare, sync and package content

Reading and comparing is always fine. Anything that changes an environment needs the user's explicit go-ahead for that exact target and those exact paths.

## Compare first

1. \`env_list\`, then \`env_test\` on both environments.
2. \`content_diff\` with \`paths\`, \`from\` and \`to\`. It lists what a sync would add, change, or delete on the target. Show the user the summary.

## Copy content (destructive)

1. \`content_plan\` with the same arguments. It contacts no server and shows the source, target, filters and whether a rollback package is built. Show it to the user.
2. Ask for confirmation naming the target environment and the paths. Do not infer it from an earlier request.
3. \`content_sync\` with \`confirm: true\`. Protected environments also need \`confirm_env\` equal to the target name. The target must have \`access: "write"\` in the user's config; if it does not, stop, tell the user, and do not try to work around it.
4. Keep the rollback package name from the result and tell the user how to restore it (\`content_package_restore\`).

## Packages on their own

\`content_package_ls\` to see packages on an environment, \`content_package_create\` to build one, \`content_package_install\` (use its dry run first), \`content_package_restore\` to put a rollback package back, \`content_package_rm\` to delete one (destructive, ask first).

## Rules

- Never sync to prod unless the user says so in this conversation, naming prod.
- \`/apps\`, \`/libs\` and \`/oak:index\` are refused on Cloud Service targets. Do not try other routes.
- You cannot log in. If a call returns \`AUTH_REQUIRED\`, ask the user to run \`aem env login <env>\`.
`,
  },
  {
    name: "aem-debug-environment",
    summary:
      "Investigate a problem on a live AEM environment (dev, stage, prod or local) using the aem MCP server: why a page or component renders differently, what content exists, what changed",
    path: ".claude/skills/aem-debug-environment/SKILL.md",
    content: `---
name: aem-debug-environment
description: Investigate a problem on a live AEM environment (dev, stage, prod or local) using the aem MCP server: why a page or component renders differently, what content exists, what changed. Read-only; never writes.
---

# Debug an AEM environment (read-only)

Use the \`aem\` MCP server tools (or \`aem ... --json\` in a shell if the server is not connected). Everything here only reads.

## Steps

1. **Orient.** Call \`doctor\`, then \`env_list\`. Pick the environment to look at; ask the user if it is ambiguous. Never assume prod.
2. **Check access.** Call \`env_test\` for that environment. If it reports \`AUTH_REQUIRED\` or \`AUTH_EXPIRED\`, stop and tell the user to run \`aem env login <env>\` (or use the VS Code extension). You cannot log in and must not look for tokens.
3. **Find the thing.**
   - \`crx_stat\` to check a path exists, \`crx_ls\` to list children, \`crx_tree\` for a shallow tree, \`crx_get\` for a node's properties, \`crx_cat\` for a file's text.
   - \`query_run\` for searches, for example \`path=/content/mysite&type=cq:Page&fulltext=hero\`, or \`path=/apps/mysite&type=cq:Component\`. Use \`properties\` to keep results small and \`limit\` or \`all\` with \`max\` to page. Never ask for unlimited results.
4. **Compare environments** when the question is "why is stage different from prod": run the same \`crx_get\` or \`query_run\` on both and diff the answers. For whole trees use \`content_diff\` (read-only) with \`from\` and \`to\`.
5. **Local instance problems.** \`instance_list\` for state, then \`instance_logs\` (\`file\` = \`error.log\`, or \`stdout.log\` for startup and crash output).

## Report

Say which environment you looked at, the exact paths and queries you ran, and what you found. Quote the property values that matter. Separate what you verified from what you are guessing.

## Rules

- Do not call any tool that writes or is marked destructive (\`content_sync\`, \`content_package_install\`, \`content_package_restore\`, \`content_package_rm\`, \`instance_stop\`, \`build_run\`) from this skill. If a fix needs one, describe it and let the user decide.
- On Cloud Service, \`/apps\`, \`/libs\` and \`/oak:index\` are deployed through Cloud Manager, not edited live.
- If a tool returns an error, read its \`hint\`, it says what to do next.
`,
  },
  {
    name: "aem-local-sdk",
    summary:
      "Start, stop, restart and diagnose local AEM SDK author and publish instances with the aem MCP server: why an instance will not start, what is on a port, where the logs are",
    path: ".claude/skills/aem-local-sdk/SKILL.md",
    content: `---
name: aem-local-sdk
description: Start, stop, restart and diagnose local AEM SDK author and publish instances with the aem MCP server: why an instance will not start, what is on a port, where the logs are.
---

# Local SDK instances

## Steps

1. \`doctor\` first. It checks Java, Maven, the configuration, disk space and the instances, and says what to fix.
2. \`sdk_list\` and \`instance_list\`. With several SDKs, pass \`sdk\` to every call or ask the user which one. Only one SDK runs at a time by default.
3. **Start**: \`instance_start\` then \`instance_wait\` (startup takes minutes; wait, do not poll in a loop). **Restart**: \`instance_restart\`, needed after the user changes the SDK's environment variables.
4. **Diagnose** a failed start with \`instance_logs\`: \`file: "stdout.log"\` for JVM output and crash details, \`error.log\` for AEM itself. Common causes: wrong Java version (\`doctor\` shows which Java was picked), port already in use (\`instance_list\` shows \`portBusy\`), not enough disk space.
5. **Stop**: \`instance_stop\`. Ask first unless you started the instance in this session.

## Rules

- Only touch instances the user asked about. An instance that shows as running but was not started by aemkit belongs to someone else's session; ask before stopping it.
- \`sdk_install\` and \`sdk_update\` need an Adobe SDK zip the user downloaded. Never download or fetch it yourself.
`,
  },
];

export interface AgentInstallResult {
  name: string;
  path: string;
  /** `created`, or `exists` when a file was already there (it is never overwritten) or `would-create` for a dry run. */
  action: "created" | "exists" | "would-create";
}

/**
 * Copies the example skills into `<dir>/.claude/skills/`. Never overwrites or edits an existing
 * file: a skill whose file exists is reported as `exists` and left alone. `only` limits the
 * skills by name.
 */
export function installAgentFiles(
  dir: string,
  opts: { only?: string[]; dryRun?: boolean } = {},
): AgentInstallResult[] {
  const known = AGENT_FILES.map((f) => f.name);
  for (const n of opts.only ?? []) {
    if (!known.includes(n)) {
      throw new AemError("USAGE", `Unknown skill "${n}".`, {
        hint: `Available: ${known.join(", ")}`,
      });
    }
  }
  const chosen = AGENT_FILES.filter((f) => !opts.only?.length || opts.only.includes(f.name));
  return chosen.map((f) => {
    const target = path.join(dir, f.path);
    if (fs.existsSync(target)) {
      return { name: f.name, path: target, action: "exists" as const };
    }
    if (opts.dryRun) {
      return { name: f.name, path: target, action: "would-create" as const };
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      fs.writeFileSync(target, f.content, { flag: "wx" });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") {
        return { name: f.name, path: target, action: "exists" as const };
      }
      throw e;
    }
    return { name: f.name, path: target, action: "created" as const };
  });
}
