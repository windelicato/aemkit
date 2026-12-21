import * as path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  build,
  createProject,
  doctor,
  failureOf,
  installSdk,
  sdkUpdate,
  instanceList,
  instanceLogs,
  instanceRestart,
  instanceStart,
  instanceStop,
  instanceWait,
  loadConfig,
  parseQueryString,
  planBuildFor,
  sdkList,
  SlingRepository,
  connect,
  createPackage,
  diffContent,
  readAudit,
  restorePackage,
  describeEnvironments,
  installPackage,
  listPackages,
  planContentSync,
  planContentSet,
  syncContentSet,
  listContentSets,
  lastRuns,
  contentSetProjectKey,
  discoverContentPaths,
  saveContentSet,
  removePackage,
  runQuery,
  syncContent,
  testEnvironment,
  type ConnectOptions,
  toAemError,
  AemError,
  type Config,
  type Hooks,
} from "@aemkit/core";
import { VERSION } from "./version.js";

type Json = Record<string, unknown>;

const cwdField = z
  .string()
  .optional()
  .describe(
    "Absolute path of the project directory (default: the server's working directory). Used to find aem.config.json and the Maven project.",
  );
const sdkField = z
  .string()
  .optional()
  .describe(
    "Which named SDK to use (see sdk_list). Needed only when several SDKs are configured and no default is set.",
  );
const names = z
  .array(z.string())
  .optional()
  .describe("Instance names; omit for all configured instances.");
const seconds = z
  .number()
  .positive()
  .optional()
  .describe("Maximum seconds to wait before giving up (the operation may still be running).");

function toolResult(
  payload: { ok: true; data: unknown } | { ok: false; data?: unknown; error: unknown },
) {
  const text = JSON.stringify(payload, null, 2);
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: payload as Json,
    ...(payload.ok ? {} : { isError: true }),
  };
}

/** Tool calls still running. On stdin EOF the server waits for these before it exits. */
let inFlight = 0;

async function guarded(fn: () => Promise<unknown> | unknown) {
  inFlight++;
  try {
    return toolResult({ ok: true, data: await fn() });
  } catch (e) {
    return toolResult({ ok: false, error: toAemError(e).toJSON() });
  } finally {
    inFlight--;
  }
}

/**
 * What a connecting agent is told about the server (the MCP `instructions` field). It exists so an
 * agent does not have to guess tool names, parameter names or the order to call things in.
 */
export const SERVER_INSTRUCTIONS = [
  "aemkit: tools for AEM as a Cloud Service development. Every tool returns {ok, data} or {ok:false, error:{code, message, hint}}; follow the hint.",
  "Start with `doctor` (Java, Maven, config, local instances), then `env_list` (the named environments; `local` is the SDK on this machine) and `env_test <env>` (which of repository browsing, Query Builder and Package Manager work there).",
  "Tool names: sdk_list and instance_* (local SDKs; when several named SDKs are configured, pass `sdk` to instance_* and sdk_install, and starting one stops the others), build_plan/build_run, crx_ls/crx_tree/crx_get/crx_stat/crx_cat (repository browsing, like CRXDE Lite), query_run (Query Builder; give `query` as a query string and/or path/type/fulltext), content_plan/content_diff/content_sync, content_set_list/content_set_discover/content_set_save/content_set_plan/content_set_sync (the project's shared content sets: named groups of paths with default source and target; discover and save help build one from a repository) and content_package_* (package create, install, restore, ls, rm), audit_log.",
  "Every remote tool takes `env` (an environment name from env_list; omit for the default) and optionally `cwd` (the project directory whose aem.config.json applies).",
  'Environments are read-only unless configured with access "write". Anything that replaces content (content_sync, content_set_sync, content_package_install, content_package_restore) and content_package_rm needs `confirm: true`, plus `confirm_env` for protected environments: call content_plan or content_diff first and show the user what will change before confirming.',
  "You cannot log in: tokens are stored by the user (`aem env login <env>` or the VS Code extension). On AUTH_REQUIRED or AUTH_EXPIRED, tell the user which environment needs a new token.",
].join("\n");

/** Multi-instance results: ok only if every instance succeeded; always include per-instance detail. */
function multiResult(r: Parameters<typeof failureOf>[0]) {
  const err = failureOf(r);
  const data = { results: r.results };
  return err
    ? toolResult({ ok: false, data, error: err.toJSON() })
    : toolResult({ ok: true, data });
}

export function createMcpServer(env: NodeJS.ProcessEnv = process.env): McpServer {
  const server = new McpServer(
    { name: "aemkit", version: VERSION },
    { instructions: SERVER_INSTRUCTIONS },
  );
  const cfg = (cwd?: string, sdk?: string): { config: Config; sources: string[] } =>
    loadConfig({ cwd: cwd ? path.resolve(cwd) : process.cwd(), env, sdk });

  const hooksFor = (extra: {
    _meta?: { progressToken?: string | number };
    sendNotification: (n: never) => Promise<void>;
    signal: AbortSignal;
  }): Hooks => {
    let step = 0;
    const token = extra._meta?.progressToken;
    return {
      signal: extra.signal,
      env,
      onProgress:
        token === undefined
          ? undefined
          : (message) => {
              void extra
                .sendNotification({
                  method: "notifications/progress",
                  params: { progressToken: token, progress: ++step, message },
                } as never)
                .catch(() => undefined);
            },
    };
  };

  const readOnly = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };

  server.registerTool(
    "sdk_list",
    {
      title: "List the configured SDKs",
      description:
        "Show every named local SDK (for example one per project or SDK version) with its directory, whether it is running and its instances. Starting an instance stops the other SDKs unless sdk.exclusive is false. Pass `sdk` to the instance tools to pick one.",
      inputSchema: { cwd: cwdField },
      annotations: readOnly,
    },
    ({ cwd }) =>
      guarded(async () => {
        const { config } = cfg(cwd);
        return { selected: config.selectedSdk ?? null, ...(await sdkList(config)) };
      }),
  );

  server.registerTool(
    "instance_list",
    {
      title: "List AEM instances",
      description:
        "Show every configured local AEM SDK instance with its state (stopped, starting, running, crashed), PID, port and URL.",
      inputSchema: { names, cwd: cwdField, sdk: sdkField },
      annotations: readOnly,
    },
    ({ names: n, cwd, sdk }) => guarded(() => instanceList(cfg(cwd, sdk).config, n)),
  );

  server.registerTool(
    "instance_start",
    {
      title: "Start AEM instances",
      description:
        "Start local AEM instances (java -jar, tracked by PID). A first start takes several minutes. Prefer wait=false, then call instance_wait, so the tool call does not exceed client timeouts. Fails with PORT_IN_USE, NOT_INSTALLED, JAVA_NOT_FOUND or ALREADY_RUNNING without side effects.",
      inputSchema: {
        names,
        debug: z.boolean().optional().describe("Open the JVM debug port"),
        wait: z.boolean().optional().describe("Block until ready (default false)"),
        timeout_seconds: seconds,
        cwd: cwdField,
        sdk: sdkField,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ names: n, debug, wait, timeout_seconds, cwd, sdk }, extra) =>
      guardedMulti(() =>
        instanceStart(
          cfg(cwd, sdk).config,
          {
            names: n,
            debug,
            wait: wait === true,
            timeoutMs: timeout_seconds ? timeout_seconds * 1000 : undefined,
          },
          hooksFor(extra as never),
        ),
      ),
  );

  server.registerTool(
    "instance_stop",
    {
      title: "Stop AEM instances",
      description:
        "Stop local AEM instances that aem started (SIGTERM, then force after the timeout). Refuses to touch instances aem did not start (NOT_MANAGED).",
      inputSchema: { names, timeout_seconds: seconds, cwd: cwdField, sdk: sdkField },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ names: n, timeout_seconds, cwd, sdk }, extra) =>
      guardedMulti(() =>
        instanceStop(
          cfg(cwd, sdk).config,
          { names: n, timeoutMs: timeout_seconds ? timeout_seconds * 1000 : undefined },
          hooksFor(extra as never),
        ),
      ),
  );

  server.registerTool(
    "instance_restart",
    {
      title: "Restart AEM instances",
      description: "Stop then start instances. Use wait=false and instance_wait for long startups.",
      inputSchema: {
        names,
        debug: z.boolean().optional().describe("Open the JVM debug port"),
        wait: z
          .boolean()
          .optional()
          .describe(
            "Wait until the instances answer (default true); false returns right after launch, then call instance_wait",
          ),
        timeout_seconds: seconds,
        cwd: cwdField,
        sdk: sdkField,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ names: n, debug, wait, timeout_seconds, cwd, sdk }, extra) =>
      guardedMulti(() =>
        instanceRestart(
          cfg(cwd, sdk).config,
          {
            names: n,
            debug,
            wait: wait === true,
            timeoutMs: timeout_seconds ? timeout_seconds * 1000 : undefined,
          },
          hooksFor(extra as never),
        ),
      ),
  );

  server.registerTool(
    "instance_wait",
    {
      title: "Wait for AEM instances to be ready",
      description:
        "Block until each instance serves its login page, or fail with STARTUP_FAILED (process died; includes the log tail) or TIMEOUT. Sends progress notifications when the client supplies a progress token.",
      inputSchema: { names, timeout_seconds: seconds, cwd: cwdField, sdk: sdkField },
      annotations: readOnly,
    },
    async ({ names: n, timeout_seconds, cwd, sdk }, extra) =>
      guardedMulti(() =>
        instanceWait(
          cfg(cwd, sdk).config,
          { names: n, timeoutMs: timeout_seconds ? timeout_seconds * 1000 : undefined },
          hooksFor(extra as never),
        ),
      ),
  );

  server.registerTool(
    "instance_logs",
    {
      title: "Read an AEM instance log",
      description:
        "Return the last N lines (max 10000) of a log file of an instance, or list the available log files. Use file=stdout.log for JVM startup output and crash details.",
      inputSchema: {
        name: z.string().describe("Instance name"),
        file: z.string().optional().describe("Bare log name, default error.log"),
        lines: z
          .number()
          .int()
          .min(0)
          .max(10000)
          .optional()
          .describe("How many trailing lines to return (default 100)"),
        list: z
          .boolean()
          .optional()
          .describe("List the available log files instead of reading one"),
        cwd: cwdField,
        sdk: sdkField,
      },
      annotations: readOnly,
    },
    ({ name, file, lines, list, cwd, sdk }) =>
      guarded(() => instanceLogs(cfg(cwd, sdk).config, { name, file, lines, list })),
  );

  server.registerTool(
    "sdk_update",
    {
      title: "Update installed instances from a newer SDK zip",
      description:
        "Replace the quickstart jar (and optional Forms add-on) of installed, stopped instances with a newer SDK. The old jar is kept in <instance>/.aemkit/previous. AEM upgrades the repository when the instance next starts. Fails with ALREADY_RUNNING if an instance is running.",
      inputSchema: {
        quickstart: z.string().describe("Absolute path to the new quickstart .zip or .jar"),
        forms: z
          .string()
          .optional()
          .describe("Absolute path to the new Forms add-on .zip or .far (optional)"),
        instances: z
          .array(z.string())
          .optional()
          .describe("Only these instance names; omit for all installed"),
        cwd: cwdField,
        sdk: sdkField,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    ({ quickstart, forms, instances, cwd, sdk }, extra) =>
      guarded(() =>
        sdkUpdate(cfg(cwd, sdk).config, {
          quickstart,
          forms,
          instances,
          onProgress: hooksFor(extra as never).onProgress,
        }),
      ),
  );

  server.registerTool(
    "sdk_install",
    {
      title: "Install the AEM SDK into instance directories",
      description:
        "Unpack the quickstart .zip/.jar (and optional Forms add-on) and create the instance directories under sdk.home. Idempotent; existing jars are kept unless force=true. Needs several GiB per instance.",
      inputSchema: {
        quickstart: z.string().describe("Absolute path to the quickstart .zip or .jar"),
        forms: z
          .string()
          .optional()
          .describe("Absolute path to the Forms add-on .zip or .far (optional)"),
        instances: z
          .array(z.string())
          .optional()
          .describe("Only these instance names; omit for all"),
        force: z.boolean().optional().describe("Replace jars that already exist"),
        cwd: cwdField,
        sdk: sdkField,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    ({ quickstart, forms, instances, force, cwd, sdk }, extra) =>
      guarded(() =>
        installSdk(cfg(cwd, sdk).config, {
          quickstart,
          forms,
          instances,
          force,
          onProgress: hooksFor(extra as never).onProgress,
        }),
      ),
  );

  server.registerTool(
    "build_plan",
    {
      title: "Plan a Maven build",
      description:
        "Show the Maven command (argument array) and AEM profile that build_run would use for a module. Does not run anything.",
      inputSchema: {
        module: z
          .string()
          .optional()
          .describe(
            'Module path/directory/artifactId, or "all" for the root. Default: module containing cwd.',
          ),
        skip_tests: z.boolean().optional().describe("Add -DskipTests"),
        fast: z
          .boolean()
          .optional()
          .describe(
            "Quick local build: the maven.fastGoals/fastArgs preset (skips tests and static checks)",
          ),
        no_profile: z.boolean().optional().describe("Do not add the AEM install profile"),
        extra_args: z
          .array(z.string())
          .optional()
          .describe("Extra Maven arguments, one array element each (no shell parsing)"),
        cwd: cwdField,
      },
      annotations: readOnly,
    },
    ({ module, skip_tests, fast, no_profile, extra_args, cwd }) =>
      guarded(() => ({
        plan: planBuildFor(cfg(cwd).config, {
          cwd: path.resolve(cwd ?? process.cwd()),
          module,
          skipTests: skip_tests,
          fast,
          noProfile: no_profile,
          extraArgs: extra_args,
        }),
        executed: false,
      })),
  );

  server.registerTool(
    "build_run",
    {
      title: "Run a Maven build",
      description:
        "Run Maven for a module with the correct AEM install profile (deploys to the running instance). Output is not returned; on failure the error carries the exit code. Can take minutes.",
      inputSchema: {
        module: z
          .string()
          .optional()
          .describe(
            'Module path/directory/artifactId, or "all" for the root. Default: module containing cwd.',
          ),
        skip_tests: z.boolean().optional().describe("Add -DskipTests"),
        fast: z
          .boolean()
          .optional()
          .describe(
            "Quick local build: the maven.fastGoals/fastArgs preset (skips tests and static checks)",
          ),
        no_profile: z.boolean().optional().describe("Do not add the AEM install profile"),
        extra_args: z
          .array(z.string())
          .optional()
          .describe("Extra Maven arguments, one array element each (no shell parsing)"),
        cwd: cwdField,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    ({ module, skip_tests, fast, no_profile, extra_args, cwd }, extra) =>
      guarded(() =>
        build(
          cfg(cwd).config,
          {
            cwd: path.resolve(cwd ?? process.cwd()),
            module,
            skipTests: skip_tests,
            fast,
            noProfile: no_profile,
            extraArgs: extra_args,
          },
          { ...hooksFor(extra as never), onOutput: () => undefined },
        ),
      ),
  );

  server.registerTool(
    "project_create",
    {
      title: "Create an AEM project",
      description:
        "Generate a new project from the Adobe AEM project archetype. Use dry_run=true to see the command first.",
      inputSchema: {
        title: z.string().describe("Project title (kept as a single argument)"),
        package: z.string().describe('e.g. "mysite" or "example.mysite"'),
        dir: z.string().optional().describe("Directory to create the project in (default: cwd)"),
        dry_run: z.boolean().optional().describe("Only show the Maven command"),
        cwd: cwdField,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    ({ title, package: pkg, dir, dry_run, cwd }, extra) =>
      guarded(() =>
        createProject(
          cfg(cwd).config,
          { title, package: pkg, dir: path.resolve(dir ?? cwd ?? process.cwd()), dryRun: dry_run },
          { ...hooksFor(extra as never), onOutput: () => undefined },
        ),
      ),
  );

  const remote = (cwd?: string) => {
    const l = loadConfig({ cwd: cwd ? path.resolve(cwd) : process.cwd(), env });
    const opts: ConnectOptions = {
      env,
      projectEnvironments: l.projectEnvironments,
      userAgent: `aemkit/${VERSION}`,
    };
    return { config: l.config, opts, loaded: l };
  };
  const envField = z
    .string()
    .optional()
    .describe(
      "Environment name (see env_list); default: the configured default environment, else local.",
    );
  const repoPath = z.string().describe("Repository path, e.g. /content/mysite/en");

  server.registerTool(
    "env_list",
    {
      title: "List AEM environments",
      description:
        "List configured environments (local, dev, stage, prod, ...) with URL, access level (read/write), auth type and whether a credential is available. Never returns secrets. Offline.",
      inputSchema: { cwd: cwdField },
      annotations: readOnly,
    },
    ({ cwd }) =>
      guarded(() => {
        const r = remote(cwd);
        return {
          environments: describeEnvironments(r.config, r.opts),
          default: r.config.defaultEnvironment ?? "local",
        };
      }),
  );

  server.registerTool(
    "env_test",
    {
      title: "Test an AEM environment",
      description:
        "Authenticate to an environment and report which endpoints work (repository browsing, Query Builder, Package Manager). Use it to learn why crx_*, query_run or content_* fail on an environment.",
      inputSchema: { env: envField, cwd: cwdField },
      annotations: { ...readOnly, openWorldHint: true },
    },
    ({ env: e, cwd }, extra) =>
      guarded(() => {
        const r = remote(cwd);
        return testEnvironment(r.config, e, {
          ...r.opts,
          signal: (extra as { signal: AbortSignal }).signal,
        });
      }),
  );

  const crxTool = <T extends Record<string, z.ZodTypeAny>>(
    name: string,
    title: string,
    description: string,
    extra: T,
    fn: (repo: SlingRepository, args: z.infer<z.ZodObject<T>>) => Promise<unknown>,
  ) =>
    server.registerTool(
      name,
      {
        title,
        description: `${description} Read-only; works over HTTP like CRXDE Lite, on local, dev and on-prem authors (verified on local, Cloud Service dev and prod; on Cloud Service the CDN may block Package Manager, and your account's ACLs apply: run env_test to see what works).`,
        inputSchema: { env: envField, ...extra, cwd: cwdField } as never,
        annotations: { ...readOnly, openWorldHint: true },
      },
      (async (args: { env?: string; cwd?: string } & z.infer<z.ZodObject<T>>) =>
        guarded(async () => {
          const r = remote(args.cwd);
          const { environment, http } = connect(r.config, args.env, r.opts);
          return {
            environment: environment.name,
            ...((await fn(new SlingRepository(http), args)) as object),
          };
        })) as never,
    );

  crxTool(
    "crx_ls",
    "List children of a repository node",
    "List a node's children with their primary types.",
    { path: repoPath.optional() },
    async (repo, { path: p }) => {
      const n = await repo.ls(p ?? "/");
      return {
        path: n.path,
        primaryType: n.primaryType,
        children: n.children.slice(0, 500),
        total: n.children.length,
        truncated: n.children.length > 500,
      };
    },
  );
  crxTool(
    "crx_tree",
    "Show a repository subtree",
    "Return a subtree down to `depth` (1-5, default 2).",
    {
      path: repoPath.optional(),
      depth: z
        .number()
        .int()
        .min(1)
        .max(5)
        .optional()
        .describe("Levels to descend, 1-5 (default 2)"),
    },
    async (repo, { path: p, depth }) => ({
      tree: await repo.tree(p ?? "/", depth ?? 2),
    }),
  );
  crxTool(
    "crx_get",
    "Read a node's properties",
    "Return one node's properties (Sling JSON, so JCR property types are flattened).",
    { path: repoPath },
    async (repo, { path: p }) => {
      const n = await repo.get(p);
      return { path: n.path, properties: n.properties };
    },
  );
  crxTool(
    "crx_stat",
    "Check whether a node exists",
    "Return whether a path exists and its primary type.",
    { path: repoPath },
    (repo, { path: p }) => repo.stat(p),
  );
  crxTool(
    "crx_cat",
    "Read a file's content",
    "Return a file's content (UTF-8, or base64 for binary), capped at 1 MiB.",
    { path: repoPath },
    async (repo, { path: p }) => {
      const buf = await repo.cat(p, 1024 * 1024);
      try {
        return {
          path: p,
          size: buf.length,
          encoding: "utf8",
          content: new TextDecoder("utf-8", { fatal: true }).decode(buf),
        };
      } catch {
        return { path: p, size: buf.length, encoding: "base64", content: buf.toString("base64") };
      }
    },
  );

  server.registerTool(
    "query_run",
    {
      title: "Run a Query Builder query",
      description:
        "Run an AEM Query Builder query on an environment and return the hits. Give `query` as a query string (e.g. path=/content&type=cq:Page&fulltext=hero) and/or the shortcut fields. Paged: default 20 hits; set all=true with max (default 1000, hard cap 10000) to follow paging. p.limit=-1 is rejected.",
      inputSchema: {
        env: envField,
        query: z.string().optional().describe("Query Builder parameters as a query string"),
        path: z.string().optional().describe("Search below this path (shortcut for path=)"),
        type: z.string().optional().describe("Node type, e.g. cq:Page (shortcut for type=)"),
        fulltext: z.string().optional().describe("Full-text search term (shortcut for fulltext=)"),
        order_by: z
          .string()
          .optional()
          .describe(
            "Property to sort by (Query Builder orderby), e.g. @jcr:content/cq:lastModified. For descending order add orderby.sort=desc to `query`",
          ),
        properties: z.array(z.string()).optional().describe("Return only these properties per hit"),
        limit: z
          .number()
          .int()
          .positive()
          .max(1000)
          .optional()
          .describe("Hits per page (default 20, max 1000)"),
        offset: z.number().int().min(0).optional().describe("Skip this many hits"),
        all: z.boolean().optional().describe("Follow paging until max hits are collected"),
        max: z
          .number()
          .int()
          .positive()
          .max(10000)
          .optional()
          .describe("With all=true: stop after this many hits (default 1000, hard cap 10000)"),
        cwd: cwdField,
      },
      annotations: { ...readOnly, openWorldHint: true },
    },
    ({
      env: e,
      query,
      path: p,
      type,
      fulltext,
      order_by,
      properties,
      limit,
      offset,
      all,
      max,
      cwd,
    }) =>
      guarded(async () => {
        if (!query && !p && !type && !fulltext) {
          throw new AemError("USAGE", "query_run needs something to search for.", {
            hint: 'Pass `query` (a Query Builder string, e.g. "path=/content&type=cq:Page&p.limit=5") and/or `path`, `type` or `fulltext`.',
          });
        }
        const r = remote(cwd);
        const { environment, http } = connect(r.config, e, r.opts);
        const res = await runQuery(http, {
          params: query ? parseQueryString(query) : [],
          shortcuts: { path: p, type, fulltext, orderBy: order_by, props: properties },
          limit,
          offset,
          all,
          max,
        });
        return { environment: environment.name, ...res };
      }),
  );

  const writeAnno = {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  };
  const contentPaths = z
    .array(z.string())
    .min(1)
    .describe("JCR paths to package, e.g. /content/mysite/en");

  server.registerTool(
    "content_plan",
    {
      title: "Plan a content sync",
      description:
        "Validate paths and show what content_sync would do between two environments (source, target, filters, whether a rollback package is built). Contacts no server. Call before content_sync.",
      inputSchema: {
        paths: contentPaths,
        from: z.string().describe("Source environment (read access is enough)"),
        to: z.string().describe("Target environment (needs access: write)"),
        exclude: z.array(z.string()).optional().describe("Regexes of paths to exclude"),
        no_backup: z
          .boolean()
          .optional()
          .describe("Skip the rollback package on the target (not recommended)"),
        cwd: cwdField,
      },
      annotations: readOnly,
    },
    ({ paths, from, to, exclude, no_backup, cwd }) =>
      guarded(() => {
        const r = remote(cwd);
        return { plan: planContentSync(r.config, { paths, from, to, exclude }, r.opts, no_backup) };
      }),
  );

  server.registerTool(
    "content_sync",
    {
      title: "Sync content between environments",
      description:
        "Build a package of the paths on `from`, download it and install it on `to`, REPLACING content at those paths on the target. The target environment must be configured with access \"write\" and confirm must be true; protected environments also need confirm_env equal to the target name. A rollback package is built on remote targets first (returned in the result). Call content_plan first and show the user the plan. Credentials come from the server's environment / the user's credentials file.",
      inputSchema: {
        paths: contentPaths,
        from: z.string().describe("Source environment (read access is enough)"),
        to: z.string().describe("Target environment (needs access: write)"),
        confirm: z.boolean().describe("Must be true: this overwrites content on the target"),
        confirm_env: z
          .string()
          .optional()
          .describe("Target name, required for protected environments"),
        exclude: z
          .array(z.string())
          .optional()
          .describe("Regexes of paths to exclude from the package"),
        no_backup: z
          .boolean()
          .optional()
          .describe("Skip the rollback package on the target (not recommended)"),
        keep_packages: z
          .boolean()
          .optional()
          .describe("Keep the temporary packages on the environments"),
        cwd: cwdField,
      },
      annotations: writeAnno,
    },
    ({ paths, from, to, confirm, confirm_env, exclude, no_backup, keep_packages, cwd }, extra) =>
      guarded(() => {
        const r = remote(cwd);
        return syncContent(
          r.config,
          {
            paths,
            from,
            to,
            confirm,
            confirmEnv: confirm_env,
            exclude,
            noBackup: no_backup,
            keepPackages: keep_packages,
          },
          { ...r.opts, onProgress: hooksFor(extra as never).onProgress },
        );
      }),
  );

  const setName = z.string().describe("Content set name (see content_set_list)");
  const setParts = z
    .array(z.string())
    .optional()
    .describe("Only these parts of the set (default: all parts)");

  server.registerTool(
    "content_set_list",
    {
      title: "List content sets",
      description:
        "List the content sets defined in the project (named, shared groups of content paths, split into parts, each with a default source and target environment) and, per part, when it was last installed on this machine. Read-only; contacts no server.",
      inputSchema: { cwd: cwdField },
      annotations: readOnly,
    },
    ({ cwd }) =>
      guarded(() => {
        const r = remote(cwd);
        const key = contentSetProjectKey(r.loaded.sources, cwd ? path.resolve(cwd) : process.cwd());
        return {
          sets: listContentSets(r.config).map((set) => ({
            ...set,
            lastRun: lastRuns(key, set, env),
          })),
        };
      }),
  );

  server.registerTool(
    "content_set_discover",
    {
      title: "Discover a project's content paths",
      description:
        "Scan a project directory for the repository paths it works with: Vault filter.xml roots (classified code/config/content), app ids, conventional content paths (/content/<app>, /content/dam/<app>, /conf/<app>, ...) worth checking on the source environment, and `references`: every /content and /conf path the source code mentions (Java, HTL, JS, JSON, XML), grouped by site with kind (experience-fragment, asset, tag, config, page) and whether a filter covers it. References find experience fragments, content fragments and assets the code needs that are missing locally. Read-only; contacts no server. Verify candidates with crx_stat before saving them to a content set with content_set_save.",
      inputSchema: {
        dir: z
          .string()
          .optional()
          .describe("Project directory to scan (default: the working directory)"),
        cwd: cwdField,
      },
      annotations: readOnly,
    },
    ({ dir, cwd }) =>
      guarded(() => {
        const base = path.resolve(cwd ?? process.cwd());
        const root = path.resolve(base, dir ?? ".");
        return { dir: root, ...discoverContentPaths(root) };
      }),
  );

  const partFields = {
    description: z.string().optional().describe("What this is"),
    from: z.string().optional().describe("Default source environment (empty string clears)"),
    to: z.string().optional().describe("Default target environment (empty string clears)"),
    exclude: z
      .array(z.string())
      .optional()
      .describe("Regexes of paths to leave out; replaces the existing list"),
    split: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        "For content too big for one package: sync each path's direct children, this many per package (0 clears)",
      ),
  };

  server.registerTool(
    "content_set_save",
    {
      title: "Create or extend a content set",
      description:
        "Create a content set in the project's config file (shared with the team through git), or add paths / parts to an existing one. Only adds and updates; never removes anything and never touches an environment. Give `paths` for a simple set, or `parts` to group paths (e.g. pages, assets, config). Code roots (/apps, /libs) belong in the code repository, not in a content set. Show the user the result and run content_set_plan afterwards; the user decides when to sync.",
      inputSchema: {
        name: z.string().describe("Content set name (letters, digits, '-', '_')"),
        ...partFields,
        paths: z
          .array(z.string())
          .optional()
          .describe("JCR paths to add to the set (when not using parts)"),
        parts: z
          .array(
            z.object({
              name: z.string().describe("Part name"),
              paths: z.array(z.string()).describe("JCR paths to add to this part"),
              ...partFields,
            }),
          )
          .optional()
          .describe("Parts to create or extend, each with its own paths and optional overrides"),
        cwd: cwdField,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    ({ name, paths, parts, cwd, ...own }) =>
      guarded(() => {
        const target = { cwd: cwd ? path.resolve(cwd) : process.cwd(), env: process.env };
        const saved = [];
        for (const part of parts ?? []) {
          const { paths: partPaths, ...partOwn } = part;
          saved.push(
            saveContentSet({ name, scope: "project", addPaths: partPaths, part: partOwn }, target),
          );
        }
        const hasOwn = Object.values(own).some((v) => v !== undefined);
        if (paths?.length || hasOwn || !parts?.length) {
          saved.push(saveContentSet({ name, scope: "project", addPaths: paths, ...own }, target));
        }
        return { saved };
      }),
  );

  server.registerTool(
    "content_set_plan",
    {
      title: "Plan a content set sync",
      description:
        "Show what content_set_sync would do for a content set: which parts go from which source to which target, the paths, and whether a rollback package is built. Contacts no server. Call before content_set_sync.",
      inputSchema: {
        name: setName,
        parts: setParts,
        from: z.string().optional().describe("Override the source environment"),
        to: z.string().optional().describe("Override the target environment"),
        no_backup: z
          .boolean()
          .optional()
          .describe("Plan without a rollback package on the target (not recommended)"),
        cwd: cwdField,
      },
      annotations: readOnly,
    },
    ({ name, parts, from, to, no_backup, cwd }) =>
      guarded(() => {
        const r = remote(cwd);
        return { plan: planContentSet(r.config, name, { parts, from, to }, r.opts, no_backup) };
      }),
  );

  server.registerTool(
    "content_set_sync",
    {
      title: "Sync a content set",
      description:
        'Sync the parts of a content set: for each source/target pair, build a package on the source, download it and install it on the target, REPLACING content at those paths. The target must be configured with access "write" and confirm must be true; protected targets also need confirm_env equal to the target name. Rollback packages are built on remote targets first. Call content_set_plan first and show the user the plan.',
      inputSchema: {
        name: setName,
        parts: setParts,
        from: z.string().optional().describe("Override the source environment"),
        to: z.string().optional().describe("Override the target environment"),
        confirm: z.boolean().describe("Must be true: this overwrites content on the target"),
        confirm_env: z
          .string()
          .optional()
          .describe("Target name, required for protected environments"),
        no_backup: z
          .boolean()
          .optional()
          .describe("Skip the rollback package on the target (not recommended)"),
        keep_packages: z
          .boolean()
          .optional()
          .describe("Keep the temporary packages on the environments"),
        cwd: cwdField,
      },
      annotations: writeAnno,
    },
    ({ name, parts, from, to, confirm, confirm_env, no_backup, keep_packages, cwd }, extra) =>
      guarded(() => {
        const r = remote(cwd);
        return syncContentSet(
          r.config,
          name,
          {
            parts,
            from,
            to,
            confirm,
            confirmEnv: confirm_env,
            noBackup: no_backup,
            keepPackages: keep_packages,
            projectKey: contentSetProjectKey(
              r.loaded.sources,
              cwd ? path.resolve(cwd) : process.cwd(),
            ),
          },
          { ...r.opts, onProgress: hooksFor(extra as never).onProgress },
        );
      }),
  );

  server.registerTool(
    "content_package_create",
    {
      title: "Create and download a content package",
      description:
        "Build a package of the paths on an environment and save the zip to out_dir. Writes a local file and a temporary package on the environment (removed afterwards); changes no content.",
      inputSchema: {
        paths: contentPaths,
        from: z.string().describe("Environment to read from"),
        out_dir: z.string().describe("Absolute directory for the zip"),
        exclude: z
          .array(z.string())
          .optional()
          .describe("Regexes of paths to exclude from the package"),
        keep_remote: z
          .boolean()
          .optional()
          .describe("Keep the temporary package on the environment"),
        cwd: cwdField,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    ({ paths, from, out_dir, exclude, keep_remote, cwd }, extra) =>
      guarded(() => {
        const r = remote(cwd);
        return createPackage(
          r.config,
          { paths, from, exclude, outDir: path.resolve(out_dir), keepRemote: keep_remote },
          { ...r.opts, onProgress: hooksFor(extra as never).onProgress },
        );
      }),
  );

  server.registerTool(
    "content_package_install",
    {
      title: "Install a package zip on an environment",
      description:
        'Upload and install an existing package zip on the target, REPLACING content. Target needs access "write"; confirm must be true (plus confirm_env for protected environments).',
      inputSchema: {
        to: z.string().describe("Target environment (needs access: write)"),
        file: z.string().describe("Absolute path of the zip"),
        confirm: z
          .boolean()
          .optional()
          .describe("Must be true unless dry_run is set: this overwrites content on the target"),
        confirm_env: z
          .string()
          .optional()
          .describe("Target name, required for protected environments"),
        no_install: z.boolean().optional().describe("Upload only; do not install"),
        dry_run: z
          .boolean()
          .optional()
          .describe(
            "Upload, ask Package Manager what installing would do, delete the upload. Changes no content and needs no confirm (the target must still be access: write).",
          ),
        cwd: cwdField,
      },
      annotations: writeAnno,
    },
    ({ to, file, confirm, confirm_env, no_install, dry_run, cwd }, extra) =>
      guarded(() => {
        const r = remote(cwd);
        return installPackage(
          r.config,
          { to, file, confirm, confirmEnv: confirm_env, noInstall: no_install, dryRun: dry_run },
          { ...r.opts, onProgress: hooksFor(extra as never).onProgress },
        );
      }),
  );

  server.registerTool(
    "content_package_restore",
    {
      title: "Install a package already on an environment (rollback)",
      description:
        'Install a package that already exists on the environment, typically the aemkit/aemkit-backup-… rollback package returned by content_sync, REPLACING the content in its filters. Find names with content_package_ls (all=true). Target needs access "write" and confirm=true (plus confirm_env for protected environments); dry_run=true reports what would happen and changes nothing.',
      inputSchema: {
        env: z.string().describe("Environment holding the package (needs access: write)"),
        group: z.string().describe("Package group, e.g. aemkit"),
        name: z.string().describe("Package name, e.g. aemkit-backup-20261217200359-c65f"),
        confirm: z
          .boolean()
          .optional()
          .describe("Must be true unless dry_run is set: this overwrites content"),
        confirm_env: z
          .string()
          .optional()
          .describe("Environment name, required for protected environments"),
        dry_run: z
          .boolean()
          .optional()
          .describe("Only ask Package Manager what installing would do"),
        cwd: cwdField,
      },
      annotations: writeAnno,
    },
    ({ env: e, group, name, confirm, confirm_env, dry_run, cwd }, extra) =>
      guarded(() => {
        const r = remote(cwd);
        return restorePackage(
          r.config,
          e,
          { group, name, confirm, confirmEnv: confirm_env, dryRun: dry_run },
          { ...r.opts, onProgress: hooksFor(extra as never).onProgress },
        );
      }),
  );

  server.registerTool(
    "content_diff",
    {
      title: "Compare content between two environments",
      description:
        "Read-only. Compares pages (cq:Page) and assets (dam:Asset) under the paths on two environments using Query Builder and last-modified dates: lists what a sync would add, change, or delete (nodes only on the target). Works where Package Manager is blocked. Run before content_sync.",
      inputSchema: {
        paths: contentPaths,
        from: z.string().describe("Source environment"),
        to: z.string().describe("Target environment"),
        max: z
          .number()
          .int()
          .optional()
          .describe("Most nodes to read per side and type (default 5000, hard cap 10000)"),
        cwd: cwdField,
      },
      annotations: { ...readOnly, openWorldHint: true },
    },
    ({ paths, from, to, max, cwd }) =>
      guarded(() => {
        const r = remote(cwd);
        return diffContent(r.config, { paths, from, to, max }, r.opts);
      }),
  );

  server.registerTool(
    "audit_log",
    {
      title: "Show the write audit log",
      description:
        "Read-only. The newest entries of the log of content writes (sync, package install/restore/remove) made through aemkit on this machine: time, action, environments, targets, outcome.",
      inputSchema: {
        limit: z.number().int().optional().describe("How many entries (default 20)"),
        cwd: cwdField,
      },
      annotations: readOnly,
    },
    ({ limit, cwd }) =>
      guarded(async () => {
        const r = remote(cwd);
        return { entries: readAudit(limit ?? 20, r.opts.env) };
      }),
  );

  server.registerTool(
    "content_package_ls",
    {
      title: "List packages on an environment",
      description: "List packages (aemkit's group by default, all=true for every group).",
      inputSchema: {
        env: envField,
        all: z.boolean().optional().describe("List every package group, not only aemkit's"),
        cwd: cwdField,
      },
      annotations: { ...readOnly, openWorldHint: true },
    },
    ({ env: e, all, cwd }) =>
      guarded(() => {
        const r = remote(cwd);
        return listPackages(r.config, e ?? r.config.defaultEnvironment ?? "local", { all }, r.opts);
      }),
  );

  server.registerTool(
    "content_package_rm",
    {
      title: "Delete a package from an environment",
      description:
        'Delete one named package (group and name). Target needs access "write" and confirm=true.',
      inputSchema: {
        env: z.string().describe("Environment to delete the package on (needs access: write)"),
        group: z.string().describe("Package group"),
        name: z.string().describe("Package name"),
        confirm: z.boolean().describe("Must be true: this deletes the package"),
        confirm_env: z
          .string()
          .optional()
          .describe("Environment name, required for protected environments"),
        cwd: cwdField,
      },
      annotations: writeAnno,
    },
    ({ env: e, group, name, confirm, confirm_env, cwd }) =>
      guarded(() => {
        const r = remote(cwd);
        return removePackage(
          r.config,
          e,
          { group, name, confirm, confirmEnv: confirm_env },
          r.opts,
        );
      }),
  );

  server.registerTool(
    "doctor",
    {
      title: "Diagnose the AEM environment",
      description:
        "Check Node, Java (version and source), Maven, sdk.home, disk space, instances, and configured environments. Read-only. Start here when something does not work.",
      inputSchema: { cwd: cwdField },
      annotations: readOnly,
    },
    ({ cwd }) =>
      guarded(async () => {
        const l = loadConfig({ cwd: cwd ? path.resolve(cwd) : process.cwd(), env });
        return doctor(l.config, {
          configSources: l.sources,
          env,
          projectEnvironments: l.projectEnvironments,
        });
      }),
  );

  server.registerTool(
    "config_show",
    {
      title: "Show the resolved aem configuration",
      description:
        "Return the effective configuration (defaults + user + project + environment) and the files it came from.",
      inputSchema: { cwd: cwdField },
      annotations: readOnly,
    },
    ({ cwd }) => guarded(() => cfg(cwd)),
  );

  server.registerResource(
    "config",
    "aem://config",
    { title: "Effective aem configuration", mimeType: "application/json" },
    (uri) => ({
      contents: [
        { uri: uri.href, mimeType: "application/json", text: JSON.stringify(cfg(), null, 2) },
      ],
    }),
  );
  server.registerResource(
    "instances",
    "aem://instances",
    { title: "Instance states", mimeType: "application/json" },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(await instanceList(cfg().config), null, 2),
        },
      ],
    }),
  );

  return server;

  async function guardedMulti(fn: () => Promise<Parameters<typeof failureOf>[0]>) {
    try {
      return multiResult(await fn());
    } catch (e) {
      return toolResult({ ok: false, error: toAemError(e).toJSON() });
    }
  }
}

export async function runMcpServer(): Promise<void> {
  const server = createMcpServer();
  await server.connect(new StdioServerTransport());
  await new Promise<void>((resolve) => {
    process.stdin.once("end", resolve);
    process.stdin.once("close", resolve);
  });
  // A client that pipes its requests and closes stdin (scripts, `printf ... | aem mcp`) must still
  // get every reply: wait for running tool calls (at most 10 minutes), then let output flush.
  await new Promise((r) => setTimeout(r, 150)); // requests read just before EOF are still being dispatched
  const deadline = Date.now() + 10 * 60_000;
  while (inFlight > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  await new Promise<void>((r) => process.stdout.write("", () => r()));
}
