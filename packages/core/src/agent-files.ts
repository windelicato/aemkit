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
    name: "aem-content-set-from-project",
    summary:
      "Work out which content a repository uses and save it as a content set the user can pull from prod",
    path: ".claude/skills/aem-content-set-from-project/SKILL.md",
    content: `---
name: aem-content-set-from-project
description: Work out which content a repository uses and save it as a content set the user can pull from production. Use for "make a content set for this project", "what content does this repo need locally", or "pull the content this site uses".
---

# Build a content set from a project

A content set is a named, shared list of repository paths with a default source and target, defined in the project config so the whole team gets it. You build the definition; **the user decides when to pull**.

## Steps

1. **Discover.** \`content_set_discover\` (with \`dir\` for a sub-project). It returns Vault filter roots (classified \`code\`, \`config\`, \`content\`), the app ids found under \`/apps\`, and conventional paths worth checking (\`/content/<app>\`, \`/content/dam/<app>\`, \`/conf/<app>\`, experience fragments, tags, forms), plus \`references\`: every \`/content\` and \`/conf\` path the code mentions, grouped by site with a kind and whether a filter covers it.
2. **Verify on the source.** The source is usually the user's production-like environment (\`env_list\`; ask if unclear). For every candidate, \`crx_stat\` it there and drop what does not exist. Use \`crx_ls\` on \`/content\` and \`/content/dam\` to find sites the filters missed. **Hunt for what the code needs but a local instance lacks:** go through \`references\` (uncovered ones first). Look for experience fragments (\`/content/experience-fragments/...\`, usually pulled in by header and footer components), content fragments and their models (assets under \`/content/dam/...\`, models under \`/conf/<x>/settings/dam/cfm/models\`), tags, templates and policies (\`/conf\`), and DAM assets used by HTL, JSON or Java. Grep for what the scan cannot see: paths built from variables, \`fragmentPath\`, \`cq:template\`, fragment component resource types, and \`getResource(\` / \`resolve(\` calls. Verify every candidate with \`crx_stat\`, and ask about anything surprising (references can sit in tests or comments).
3. **Estimate size.** \`query_run\` with \`p.limit=1\` (the total in the result) per path for \`cq:Page\` and \`dam:Asset\`. Large assets trees need their own part, and often \`split\` (see the aem-content-set-split-large skill).
4. **Propose parts.** Typically \`pages\`, \`assets\` (/content/dam/<app>), \`config\` (/conf/<app>), \`experience-fragments\`, \`tags\`, \`forms\`. Smaller parts are easier to pull, to retry and to review. Show the user the plan: paths, parts, source, sizes.
5. **Save.** After the user agrees, \`content_set_save\` (name after the site or repo; set \`from\` to the source environment). It writes the project config file, adds only, and touches no environment.
6. **Check.** \`content_set_plan\` and show it. Tell the user to pull it (\`aem content set sync <name>\`, or the Content Sets view in VS Code).

## Rules

- Never call \`content_set_sync\` unless the user asks for the pull in this conversation. Even then, plan first.
- Leave out code roots (\`/apps\`, \`/libs\`, \`/oak:index\`) and anything under \`/home\` or \`/var\`: code ships through the build, and users and workflow state do not belong in a shared set.
- Use \`exclude\` regexes for noise (for example \`/jcr:content/renditions\`-style paths that regenerate).
- Never write environment URLs or secrets into the set; \`from\` and \`to\` are names.
`,
  },
  {
    name: "aem-content-set-maintain",
    summary:
      "Keep a content set in step with the repository after code changes (new components, sites, templates)",
    path: ".claude/skills/aem-content-set-maintain/SKILL.md",
    content: `---
name: aem-content-set-maintain
description: Keep a project's content set in step with its repository after code changes: new sites, templates, experience fragments or assets. Use for "update the content set", "I added a new site", or reviewing a branch that touches filters.
---

# Keep a content set up to date

When the code adds a section of the repository (a new site, a new template, new Vault filters), teammates should get its content too. The set lives in the project config, so a change to it goes through git like any other.

## Steps

1. **See what is defined.** \`content_set_list\` for the sets, parts and paths.
2. **See what changed.** Run \`git diff <base>...HEAD -- '**/filter.xml' '**/aem.config.json'\` (or \`git log\`) in a terminal, then \`content_set_discover\` for the current picture. Compare discovered paths with the set's paths: anything content-like that is in the code but not in the set is a candidate.
3. **Verify each new candidate** on the set's source environment with \`crx_stat\`; skip paths that do not exist yet.
4. **Add.** \`content_set_save\` with the new paths in the right part (the call only adds). Tell the user about paths that look obsolete; removing is a user action (\`aem content set remove <name> --path <path>\`).
5. **Check.** \`content_set_plan\` and show the user. Mention that \`aem.config.json\` changed and needs committing.

## Rules

- Do not pull. The user runs the sync, or CI does (see the nightly job in the content sets guide).
- Keep parts coherent: pages with pages, assets with assets. A new site usually deserves its own part.
`,
  },
  {
    name: "aem-content-set-split-large",
    summary:
      "Handle content sets that are too big for one package: separate parts and the split option",
    path: ".claude/skills/aem-content-set-split-large/SKILL.md",
    content: `---
name: aem-content-set-split-large
description: Handle content that is too big for one package: find out where the size is, then separate parts or set split on a content set. Use when a content set sync fails with LIMIT_EXCEEDED, times out, or the user says the content is massive.
---

# Split a content set that is too big

A content set syncs each part as one package: built on the source, downloaded, installed on the target. A very large package is slow, can exceed \`content.maxPackageMb\` (default 500 MiB, fails with \`LIMIT_EXCEEDED\`) and restarts from the beginning if it fails.

## Two ways to break it up

1. **Separate parts.** Move different subtrees into their own parts (\`/content/dam/<site>/video\` apart from the rest). Parts with the same source, target and excludes are normally combined into one package, so give a big part different \`exclude\` rules or a \`split\`, or sync parts one at a time (\`aem content set sync <name> --part <part>\`).
2. **\`split\`.** \`"split": 10\` on a part (or the set) syncs the node itself (without its descendants) and then its direct children, 10 per package, one package after another. Pick the path so its direct children are the natural units (for example \`/content/dam/<site>\` with a folder per campaign). Backups are made per package.

## Steps

1. **Find the heavy subtrees.** \`crx_ls\` down from the set's paths and \`query_run\` with \`p.limit=1\` per child (\`type=dam:Asset\`) to count. Look at \`crx_ls\` of \`jcr:content/renditions\` only if renditions dominate.
2. **Choose.** Few huge children: separate parts, one per child. Many medium children: \`split\` of 5 to 50. Regenerable data (renditions): \`exclude\` it.
3. **Apply.** \`content_set_save\` with \`split\` (on the part or set) or with new parts. It adds only; ask the user to remove the old broad path with \`aem content set remove\` if it is now covered by narrower parts.
4. **Check.** \`content_set_plan\` and show the number of packages and the paths. Raising \`content.maxPackageMb\` in the config is a last resort and the user's decision.

## Rules

- Do not sync it yourself unless the user asks; plan, then hand over.
- A split path must have children; a path without children is synced as a single package.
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
