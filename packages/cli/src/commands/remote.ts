import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline/promises";
import {
  addEnvironment,
  type AuthConfig,
  removeEnvironment,
  AemError,
  CredentialStore,
  SlingRepository,
  crxdeUrl,
  connect,
  createPackage,
  describeEnvironments,
  describeExpiry,
  diffContent,
  readAudit,
  moveEnvironment,
  renameEnvironment,
  sortEnvironmentsAlphabetically,
  setEnvironmentColor,
  setEnvironmentGroup,
  restorePackage,
  hitValue,
  installPackage,
  secretFieldFor,
  storeSecret,
  listPackages,
  normalizeRepoPath,
  parseParamFile,
  parseQueryString,
  planContentSync,
  readParamFile,
  removePackage,
  resolveEnvironment,
  developerConsoleUrl,
  openExternal,
  runQuery,
  syncContent,
  syncContentSet,
  planContentSet,
  listContentSets,
  getContentSet,
  lastRuns,
  contentSetProjectKey,
  timeAgo,
  saveContentSet,
  discoverContentPaths,
  removeContentSet,
  testEnvironment,
  trustEnvironment,
  validateRemoteUrl,
  type ConnectOptions,
  type Environment,
  type LoadedConfig,
  type NodeEntry,
  type QueryParams,
  type TreeNode,
} from "@aemkit/core";
import {
  bool,
  list,
  str,
  type Command,
  type CommandResult,
  type Context,
  type Parsed,
} from "../framework.js";
import { table, type Style } from "../output.js";
import { envName, loadFor, remoteOpts, tagColor } from "../runtime.js";

async function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

async function confirm(question: string): Promise<boolean> {
  return /^y(es)?$/i.test(await ask(`${question} [y/N] `));
}

/** Reads a secret without echo on a TTY, otherwise all of stdin. */
async function readSecret(question: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) {
      chunks.push(c as Buffer);
    }
    return Buffer.concat(chunks).toString("utf8").trim();
  }
  process.stderr.write(question);
  return await new Promise<string>((resolve, reject) => {
    let buf = "";
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");
    const done = (fn: () => void) => {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdin.off("data", onData);
      process.stderr.write("\n");
      fn();
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          return done(() => resolve(buf.trim()));
        }
        if (ch === "\u0003") {
          return done(() => reject(new AemError("CANCELLED", "Cancelled.")));
        }
        buf = ch === "\u007f" || ch === "\b" ? buf.slice(0, -1) : buf + ch;
      }
    };
    process.stdin.on("data", onData);
  });
}

function loaded(ctx: Context): { loaded: LoadedConfig; opts: ConnectOptions } {
  const l = loadFor(ctx);
  return { loaded: l, opts: remoteOpts(ctx, l) };
}

const cell = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v));

// ---------------------------------------------------------------- env

export const envCommands: Command[] = [
  {
    path: ["env", "list"],
    summary: "List environments (local plus those in aem.config.json) and credential status",
    async run(ctx) {
      const { loaded: l, opts } = loaded(ctx);
      const rows = describeEnvironments(l.config, opts);
      const s = ctx.style;
      const grouped = rows.some((r) => r.group);
      const human = table(
        rows.map((r) => [
          ...(grouped ? [r.group ?? ""] : []),
          r.name,
          r.url,
          r.access,
          r.auth,
          r.problem
            ? s.yellow(r.problem.code)
            : r.credential === "missing"
              ? s.yellow("missing")
              : r.credential,
          r.expiresAt ? describeExpiry(r.expiresAt) : "",
          r.protected ? "protected" : "",
        ]),
        [...(grouped ? ["GROUP"] : []), "NAME", "URL", "ACCESS", "AUTH", "CREDENTIAL", "TOKEN", ""],
        s,
      );
      return {
        data: { environments: rows, default: l.config.defaultEnvironment ?? "local" },
        human,
      };
    },
  },
  {
    path: ["env", "add"],
    summary: "Add an environment to your user-level config (or the project file with --project)",
    positionals: [
      {
        name: "env",
        description: "Name: lower case letters, digits and -, e.g. dev, stage, prod",
        required: true,
      },
    ],
    rest: "<program> [args...]   (only with --auth command: the program that prints a token)",
    options: {
      url: {
        type: "string",
        value: "url",
        description: "Author URL (a browser address is fine; only its origin is stored)",
      },
      auth: {
        type: "string",
        value: "type",
        description: "token (default: Local Development Access Token), oauth-s2s, basic or command",
      },
      user: { type: "string", value: "name", description: "basic: the user name" },
      "client-id": { type: "string", value: "id", description: "oauth-s2s: the client id" },
      scope: {
        type: "string",
        value: "scope",
        multiple: true,
        description: "oauth-s2s: a scope (repeatable, or comma separated)",
      },
      "ims-url": {
        type: "string",
        value: "url",
        description: "oauth-s2s: IMS base URL (default https://ims-na1.adobelogin.com)",
      },
      access: {
        type: "string",
        value: "read|write",
        description: "read (default) or write; writing also needs --yes on each command",
      },
      protected: {
        type: "boolean",
        description: "Writes additionally need --confirm-env <name>",
      },
      "console-org": {
        type: "string",
        value: "slug",
        description: "Experience Cloud org slug, so `env login` opens the right console page",
      },
      group: {
        type: "string",
        value: "name",
        description: 'Show it in this folder in `env list` and VS Code, e.g. "Site 1"',
      },
      default: { type: "boolean", description: "Make it the default environment" },
      project: {
        type: "boolean",
        description: "Write to the project's aem.config.json (it then needs `aem env trust`)",
      },
      force: { type: "boolean", description: "Replace an existing environment of that name" },
    },
    examples: [
      "aem env add dev --url https://author-p12345-e67890.adobeaemcloud.com",
      "aem env add prod --url https://author-p12345-e11111.adobeaemcloud.com --protected --console-org myorg",
      "aem env add ci --url https://author-p12345-e67890.adobeaemcloud.com --auth oauth-s2s --client-id cm-p12345-e67890-integration-1 --scope openid --scope AdobeID",
      "aem env add onprem --url https://aem.example.com --auth basic --user admin",
      "aem env add dev --url https://author-p1-e1.adobeaemcloud.com --auth command -- get-aem-token dev",
    ],
    async run(ctx, a) {
      const name = a.positionals[0]!;
      const url = str(a.values.url);
      if (!url) {
        throw new AemError("USAGE", "--url is required.", {
          hint: "Example: aem env add dev --url https://author-p12345-e67890.adobeaemcloud.com",
        });
      }
      const kind = str(a.values.auth) ?? "token";
      let auth: AuthConfig;
      if (kind === "token") {
        auth = { type: "token" };
      } else if (kind === "basic") {
        const user = str(a.values.user);
        if (!user) {
          throw new AemError("USAGE", "--auth basic needs --user <name>.");
        }
        auth = { type: "basic", user };
      } else if (kind === "oauth-s2s") {
        const clientId = str(a.values["client-id"]);
        const scopes = list(a.values.scope)
          .flatMap((x) => x.split(/[,\s]+/))
          .filter(Boolean);
        if (!clientId || !scopes.length) {
          throw new AemError(
            "USAGE",
            "--auth oauth-s2s needs --client-id and at least one --scope.",
            {
              hint: "Both come from the AEM Developer Console (Integrations > Technical account).",
            },
          );
        }
        auth = {
          type: "oauth-s2s",
          clientId,
          scopes,
          imsUrl: str(a.values["ims-url"]) ?? "https://ims-na1.adobelogin.com",
        };
      } else if (kind === "command") {
        if (!a.rest.length) {
          throw new AemError("USAGE", "--auth command needs the program after --.", {
            hint: "Example: aem env add dev --url … --auth command -- get-aem-token dev",
          });
        }
        auth = { type: "command", command: a.rest };
      } else {
        throw new AemError("USAGE", `Unknown --auth "${kind}".`, {
          hint: "Use token, oauth-s2s, basic or command.",
        });
      }
      const access = str(a.values.access) ?? "read";
      if (access !== "read" && access !== "write") {
        throw new AemError("USAGE", '--access must be "read" or "write".');
      }
      const r = addEnvironment(
        {
          name,
          url,
          auth,
          access,
          protected: bool(a.values.protected),
          consoleOrg: str(a.values["console-org"]),
          group: str(a.values.group),
          setDefault: bool(a.values.default),
          scope: bool(a.values.project) ? "project" : "user",
          force: bool(a.values.force),
        },
        { cwd: ctx.cwd, env: ctx.env, file: ctx.configFile },
      );
      const next = r.needsTrust
        ? `Next: review the URL, then \`aem env trust ${name}\`.`
        : auth.type === "command"
          ? `Next: \`aem env test ${name}\`.`
          : `Next: \`aem env login ${name}\`, then \`aem env test ${name}\`.`;
      return {
        data: r,
        human: `${r.replaced ? "Replaced" : "Added"} environment "${name}" (${r.environment.auth}, ${r.environment.access}) at ${r.environment.url} in ${r.file}.\n${next}`,
      };
    },
  },
  {
    path: ["env", "group"],
    summary: "Put an environment in a display folder (or take it out with --none)",
    positionals: [
      { name: "env", description: "Environment name", required: true },
      { name: "group", description: 'Folder name, e.g. "Site 1"' },
    ],
    options: { none: { type: "boolean", description: "Remove the environment from its folder" } },
    examples: ['aem env group dev-1 "Site 1"', "aem env group dev-1 --none"],
    async run(ctx, a) {
      const name = a.positionals[0]!;
      const group = a.positionals[1];
      if (!group && !bool(a.values.none)) {
        throw new AemError("USAGE", "Give a folder name, or --none to remove it from its folder.");
      }
      const r = setEnvironmentGroup(name, bool(a.values.none) ? undefined : group, {
        cwd: ctx.cwd,
        env: ctx.env,
        file: ctx.configFile,
      });
      return {
        data: { environment: name, ...r },
        human: r.group
          ? `"${name}" is now in the folder "${r.group}" (${r.file}).`
          : `"${name}" is no longer in a folder (${r.file}).`,
      };
    },
  },
  {
    path: ["env", "move"],
    summary: "Put an environment before or after another in the list",
    positionals: [{ name: "env", description: "Environment to move", required: true }],
    options: {
      before: { type: "string", value: "env", description: "Place it before this environment" },
      after: { type: "string", value: "env", description: "Place it after this environment" },
    },
    examples: ["aem env move prod --after stage"],
    async run(ctx, a) {
      const before = str(a.values.before);
      const after = str(a.values.after);
      if (!before === !after) {
        throw new AemError("USAGE", "Give exactly one of --before or --after.");
      }
      const r = moveEnvironment(
        a.positionals[0]!,
        { before, after },
        { cwd: ctx.cwd, env: ctx.env, file: ctx.configFile },
      );
      return { data: r, human: `Order in ${r.file}: ${r.order.join(", ")}` };
    },
  },
  {
    path: ["env", "sort"],
    summary: "Sort the environments A-Z in your config files",
    async run(ctx) {
      const r = sortEnvironmentsAlphabetically({
        cwd: ctx.cwd,
        env: ctx.env,
        file: ctx.configFile,
      });
      return {
        data: r,
        human: r.files.length ? `Sorted A-Z in ${r.files.join(", ")}.` : "Nothing to sort.",
      };
    },
  },
  {
    path: ["env", "rename"],
    summary: "Rename an environment (its stored credential and approval move with it)",
    positionals: [
      { name: "old", description: "Current name", required: true },
      { name: "new", description: "New name (lower-case letters, digits, -)", required: true },
    ],
    examples: ["aem env rename dev-1 sites1-dev"],
    async run(ctx, a) {
      const r = renameEnvironment(a.positionals[0]!, a.positionals[1]!, {
        cwd: ctx.cwd,
        env: ctx.env,
        file: ctx.configFile,
      });
      return {
        data: r,
        human: `Renamed "${r.from}" to "${r.to}" (${r.file})${r.movedCredential ? ", with its stored credential" : ""}.`,
      };
    },
  },
  {
    path: ["env", "color"],
    summary: "Set a colour tag for an environment in the VS Code view (or clear it with --none)",
    positionals: [
      { name: "env", description: "Environment name", required: true },
      { name: "color", description: "red, orange, yellow, green, blue or purple" },
    ],
    options: { none: { type: "boolean", description: "Clear the colour" } },
    examples: ["aem env color prod red"],
    async run(ctx, a) {
      const name = a.positionals[0]!;
      const r = setEnvironmentColor(name, tagColor(a.positionals[1], bool(a.values.none)), {
        cwd: ctx.cwd,
        env: ctx.env,
        file: ctx.configFile,
      });
      return {
        data: { environment: name, ...r },
        human: r.color ? `"${name}" is now ${r.color}.` : `"${name}" has no colour.`,
      };
    },
  },
  {
    path: ["env", "remove"],
    summary: "Remove an environment definition and its stored credential",
    positionals: [{ name: "env", description: "Environment name", required: true }],
    options: {
      "keep-credential": {
        type: "boolean",
        description: "Leave the stored credential in the credentials file",
      },
    },
    async run(ctx, a) {
      const name = a.positionals[0]!;
      if (!ctx.yes) {
        throw new AemError(
          "CONFIRMATION_REQUIRED",
          `This removes environment "${name}" from your config${bool(a.values["keep-credential"]) ? "" : " and deletes its stored credential"}.`,
          { hint: "Pass --yes to confirm.", details: { environment: name } },
        );
      }
      const r = removeEnvironment(name, {
        cwd: ctx.cwd,
        env: ctx.env,
        file: ctx.configFile,
        keepCredential: bool(a.values["keep-credential"]),
      });
      return {
        data: { environment: name, ...r },
        human: `Removed "${name}" from ${r.file}${r.removedCredential ? " and deleted its stored credential" : ""}.`,
      };
    },
  },
  {
    path: ["env", "show"],
    summary: "Show one environment's resolved settings (never secrets)",
    positionals: [{ name: "env", description: "Environment name" }],
    async run(ctx, a) {
      const { loaded: l, opts } = loaded(ctx);
      const name = envName(ctx, a.positionals[0]);
      const e = resolveEnvironment(l.config, name, opts);
      const { auth, ...rest } = e;
      const view = { ...rest, auth: auth.type === "command" ? { type: "command" } : auth };
      return { data: view, human: JSON.stringify(view, null, 2) };
    },
  },
  {
    path: ["env", "test"],
    summary: "Authenticate to an environment and probe which endpoints it allows",
    positionals: [
      { name: "env", description: "Environment name (default: the default environment)" },
    ],
    examples: ["aem env test stage"],
    async run(ctx, a) {
      const { loaded: l, opts } = loaded(ctx);
      const r = await testEnvironment(l.config, envName(ctx, a.positionals[0]), {
        ...opts,
        signal: ctx.signal,
      });
      const s = ctx.style;
      const cap = (n: string, c: { ok: boolean; error?: { message: string } }) =>
        `  ${c.ok ? s.green("✔") : s.red("✖")} ${n}${c.error ? `  ${s.dim(c.error.message)}` : ""}`;
      return {
        data: r,
        human: [
          `${r.environment} (${r.url})${r.user ? ` as ${r.user}` : ""}`,
          cap("repository (Sling JSON)  aem crx", r.capabilities.sling),
          cap("Query Builder            aem query", r.capabilities.querybuilder),
          cap("Package Manager          aem content", r.capabilities.packmgr),
          ...r.warnings.map((w) => `  ${s.yellow("!")} ${w}`),
        ].join("\n"),
      };
    },
  },
  {
    path: ["env", "login"],
    summary: "Store a credential for an environment in the user-level credentials file",
    positionals: [{ name: "env", description: "Environment name", required: true }],
    options: {
      "token-file": {
        type: "string",
        value: "file",
        description: "Read the secret from this file instead of prompting",
      },
      "no-store": { type: "boolean", description: "Only verify the credential; keep nothing" },
      "no-test": { type: "boolean", description: "Store without contacting the environment" },
      "no-open": {
        type: "boolean",
        description: "Do not open the AEM Developer Console in your browser (token environments)",
      },
    },
    examples: [
      "aem env login stage",
      "pbpaste | aem env login stage",
      "aem env login stage --token-file ~/Downloads/token.txt",
    ],
    async run(ctx, a) {
      const { loaded: l, opts } = loaded(ctx);
      const name = a.positionals[0]!;
      const e = resolveEnvironment(l.config, name, opts);
      if (e.kind === "local" || e.auth.type === "local") {
        throw new AemError(
          "USAGE",
          "Local instances use AEM_LOCAL_PASSWORD; there is nothing to store.",
        );
      }
      const field = secretFieldFor(e.auth.type);
      if (!field) {
        throw new AemError(
          "USAGE",
          `"${name}" gets its token from an external command; there is nothing to store.`,
        );
      }
      const label = { token: "access token", password: "password", clientSecret: "client secret" }[
        field
      ];
      const tokenFile = str(a.values["token-file"]);
      let secret: string;
      if (tokenFile) {
        secret = fs.readFileSync(path.resolve(ctx.cwd, tokenFile), "utf8").trim();
      } else if (process.stdin.isTTY || ctx.isInteractive) {
        const consoleUrl =
          field === "token" ? developerConsoleUrl(e.origin, e.consoleOrg) : undefined;
        if (consoleUrl) {
          ctx.progress(
            `Create a token in the AEM Developer Console: Integrations > Local token > Get Local Development Token, then paste it here.\n  ${consoleUrl}`,
          );
          if (!bool(a.values["no-open"])) {
            await openExternal(consoleUrl).catch(() => undefined);
          }
        }
        secret = await readSecret(`${label} for ${name} (${e.origin}): `);
      } else {
        secret = await readSecret("");
      }
      const r = await storeSecret(l.config, name, secret, {
        ...opts,
        test: !bool(a.values["no-test"]),
        noStore: bool(a.values["no-store"]),
        signal: ctx.signal,
      });
      const where = r.stored ? `stored in ${r.file}` : "not stored (--no-store)";
      return {
        data: {
          environment: name,
          stored: r.stored,
          file: r.file,
          ...(r.test ? { user: r.test.user, capabilities: r.test.capabilities } : {}),
        },
        human: `${r.test?.user ? `Authenticated as ${r.test.user}. ` : ""}Credential ${where}.`,
      };
    },
  },
  {
    path: ["env", "logout"],
    summary: "Remove the stored credential for an environment",
    positionals: [{ name: "env", description: "Environment name", required: true }],
    async run(ctx, a) {
      const store = new CredentialStore(ctx.env);
      const removed = store.remove(a.positionals[0]!);
      return {
        data: { environment: a.positionals[0], removed },
        human: removed ? "Credential removed." : "No stored credential.",
      };
    },
  },
  {
    path: ["env", "trust"],
    summary:
      "Approve an environment that a project aem.config.json defines (it can then receive your credentials)",
    positionals: [{ name: "env", description: "Environment name", required: true }],
    async run(ctx, a) {
      const { loaded: l } = loaded(ctx);
      const name = a.positionals[0]!;
      const def = l.config.environments[name];
      if (!def) {
        throw new AemError("UNKNOWN_ENVIRONMENT", `Unknown environment "${name}".`);
      }
      const origin = validateRemoteUrl(name, def.url);
      if (!l.projectEnvironments.includes(name)) {
        return {
          data: { environment: name, origin, trusted: true, changed: false },
          human: `${name} is defined in your own config; no approval needed.`,
        };
      }
      let ok = ctx.yes;
      if (!ok && ctx.isInteractive && !ctx.json) {
        ok = await confirm(
          `Trust "${name}" at ${origin}? Stored credentials for "${name}" will be sent there.`,
        );
      }
      if (!ok) {
        throw new AemError(
          "CONFIRMATION_REQUIRED",
          `Trusting "${name}" (${origin}) lets your credentials be sent there.`,
          {
            hint: "Check the URL, then pass --yes.",
            details: { origin },
          },
        );
      }
      trustEnvironment(name, origin, ctx.env);
      return {
        data: { environment: name, origin, trusted: true, changed: true },
        human: `Trusted ${name} at ${origin}.`,
      };
    },
  },
];

// ---------------------------------------------------------------- crx

const repoFor = (ctx: Context, loadedCfg: LoadedConfig, opts: ConnectOptions) => {
  const c = connect(loadedCfg.config, envName(ctx), opts);
  return { ...c, repo: new SlingRepository(c.http) };
};

function renderTree(n: TreeNode, s: Style, prefix = "", last = true, root = true): string[] {
  const label = `${root ? n.path : n.name}${n.primaryType ? s.dim(`  ${n.primaryType}`) : ""}`;
  const line = root ? label : `${prefix}${last ? "└─ " : "├─ "}${label}`;
  const child = root ? "" : prefix + (last ? "   " : "│  ");
  return [
    line,
    ...n.children.flatMap((c, i) => renderTree(c, s, child, i === n.children.length - 1, false)),
  ];
}

export const crxCommands: Command[] = [
  {
    path: ["crx", "ls"],
    summary: "List the children of a node",
    positionals: [{ name: "path", description: "Repository path (default /)" }],
    options: {
      long: { type: "boolean", short: "l", description: "Show primary types" },
      paths: { type: "boolean", description: "Print only full paths, one per line" },
      limit: { type: "string", value: "n", description: "Show at most n children (default 200)" },
    },
    examples: ["aem crx stage ls /content", "aem crx ls /content/dam -e dev -l --json"],
    async run(ctx, a) {
      const { loaded: l, opts } = loaded(ctx);
      const { environment, repo } = repoFor(ctx, l, opts);
      const node = await repo.ls(a.positionals[0] ?? "/");
      const limit = Number(str(a.values.limit) ?? 200);
      if (!Number.isInteger(limit) || limit < 1) {
        throw new AemError("USAGE", "--limit must be a positive integer.");
      }
      const shown = node.children.slice(0, limit);
      const more = node.children.length - shown.length;
      const data = {
        environment: environment.name,
        path: node.path,
        primaryType: node.primaryType,
        children: shown,
        total: node.children.length,
        truncated: more > 0,
      };
      let human: string;
      if (bool(a.values.paths)) {
        human = shown.map((c) => c.path).join("\n");
      } else if (bool(a.values.long)) {
        human = table(
          shown.map((c: NodeEntry) => [c.name, c.primaryType ?? ""]),
          ["NAME", "TYPE"],
          ctx.style,
        );
      } else {
        human = shown.map((c) => c.name).join("\n");
      }
      if (more > 0) {
        human += `\n${ctx.style.dim(`… ${more} more (use --limit, or aem query)`)}`;
      }
      return { data, human };
    },
  },
  {
    path: ["crx", "tree"],
    summary: "Show a subtree",
    positionals: [{ name: "path", description: "Repository path (default /)" }],
    options: { depth: { type: "string", value: "n", description: "Depth 1-5 (default 2)" } },
    async run(ctx, a) {
      const { loaded: l, opts } = loaded(ctx);
      const { environment, repo } = repoFor(ctx, l, opts);
      const depth = Number(str(a.values.depth) ?? 2);
      if (!Number.isInteger(depth) || depth < 1) {
        throw new AemError("USAGE", "--depth must be a positive integer.");
      }
      const tree = await repo.tree(a.positionals[0] ?? "/", depth);
      return {
        data: { environment: environment.name, tree },
        human: renderTree(tree, ctx.style).join("\n"),
      };
    },
  },
  {
    path: ["crx", "get"],
    summary: "Show a node's properties",
    positionals: [{ name: "path", description: "Node path", required: true }],
    async run(ctx, a) {
      const { loaded: l, opts } = loaded(ctx);
      const { environment, repo } = repoFor(ctx, l, opts);
      const n = await repo.get(a.positionals[0]!);
      const human = Object.entries(n.properties)
        .map(([k, v]) => `${ctx.style.bold(k)}: ${cell(v)}`)
        .join("\n");
      return {
        data: { environment: environment.name, path: n.path, properties: n.properties },
        human,
      };
    },
  },
  {
    path: ["crx", "stat"],
    summary: "Check whether a node exists (exit 4 if not)",
    positionals: [{ name: "path", description: "Node path", required: true }],
    async run(ctx, a) {
      const { loaded: l, opts } = loaded(ctx);
      const { environment, repo } = repoFor(ctx, l, opts);
      const r = await repo.stat(a.positionals[0]!);
      return {
        data: { environment: environment.name, ...r },
        human: r.exists ? `${r.path}  ${r.primaryType ?? ""}` : `${r.path}  (not found)`,
        ...(r.exists ? {} : { error: new AemError("NOT_FOUND", `No node at ${r.path}.`) }),
      };
    },
  },
  {
    path: ["crx", "cat"],
    summary: "Print a file's content (size-capped)",
    positionals: [{ name: "path", description: "File path", required: true }],
    options: {
      "max-bytes": {
        type: "string",
        value: "n",
        description: "Refuse files larger than this (default 5 MiB)",
      },
    },
    async run(ctx, a): Promise<CommandResult> {
      const { loaded: l, opts } = loaded(ctx);
      const { environment, repo } = repoFor(ctx, l, opts);
      const max = str(a.values["max-bytes"]) ? Number(str(a.values["max-bytes"])) : undefined;
      const buf = await repo.cat(a.positionals[0]!, max);
      let text: string | undefined;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
      } catch {
        text = undefined;
      }
      if (ctx.json) {
        return {
          data: {
            environment: environment.name,
            path: normalizeRepoPath(a.positionals[0]),
            size: buf.length,
            ...(text !== undefined
              ? { encoding: "utf8", content: text }
              : { encoding: "base64", content: buf.toString("base64") }),
          },
        };
      }
      process.stdout.write(buf);
      return { streamed: true };
    },
  },
  {
    path: ["crx", "open"],
    summary: "Print the CRXDE Lite URL for a path (not available on Cloud Service stage/prod)",
    positionals: [{ name: "path", description: "Repository path (default /)" }],
    options: { launch: { type: "boolean", description: "Open the URL in your browser" } },
    async run(ctx, a) {
      const { loaded: l, opts } = loaded(ctx);
      const e: Environment = resolveEnvironment(l.config, envName(ctx), opts);
      const url = crxdeUrl(e.origin, a.positionals[0] ?? "/");
      const launch = bool(a.values.launch);
      if (launch) {
        await openExternal(url);
      }
      return {
        data: { environment: e.name, url, launched: launch },
        human: launch ? `Opened ${url}` : url,
      };
    },
  },
];

// ---------------------------------------------------------------- query

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) {
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export const queryCommands: Command[] = [
  {
    path: ["query"],
    summary: "Run a Query Builder query",
    positionals: [
      { name: "params", description: "Query string, e.g. 'path=/content&type=cq:Page&p.limit=10'" },
    ],
    options: {
      param: {
        type: "string",
        short: "p",
        multiple: true,
        value: "k=v",
        description: "A parameter (repeatable)",
      },
      file: {
        type: "string",
        value: "file",
        description: "Parameters from a .properties or JSON file (- for stdin)",
      },
      path: { type: "string", value: "path", description: "Shortcut for path=" },
      type: { type: "string", value: "type", description: "Shortcut for type=" },
      fulltext: { type: "string", value: "text", description: "Shortcut for fulltext=" },
      "order-by": { type: "string", value: "expr", description: "Shortcut for orderby=" },
      props: {
        type: "string",
        value: "a,b",
        description: "Return only these properties (comma separated)",
      },
      limit: { type: "string", value: "n", description: "Page size (default 20)" },
      offset: { type: "string", value: "n", description: "Start at this hit" },
      all: { type: "boolean", description: "Follow paging until done (bounded by --max)" },
      max: {
        type: "string",
        value: "n",
        description: "With --all: stop after n hits (default 1000, max 10000)",
      },
      paths: { type: "boolean", description: "Print only hit paths, one per line" },
      ndjson: { type: "boolean", description: "Print one JSON hit per line" },
      count: { type: "boolean", description: "Print only the total" },
    },
    examples: [
      "aem query stage 'path=/content/mysite&type=cq:Page&fulltext=hero&p.limit=20'",
      "aem query stage -p path=/content -p type=cq:Page --props jcr:title,jcr:lastModified",
      "aem query -e local --file q.properties --all --paths",
    ],
    async run(ctx, a): Promise<CommandResult> {
      const params: QueryParams = [];
      if (a.positionals[0]) {
        params.push(...parseQueryString(a.positionals[0]));
      }
      for (const p of list(a.values.param)) {
        params.push(...parseQueryString(p));
      }
      const file = str(a.values.file);
      if (file) {
        params.push(
          ...(file === "-"
            ? parseParamFile(await readStdin(), "stdin")
            : readParamFile(path.resolve(ctx.cwd, file))),
        );
      }
      const num = (k: string) =>
        str(a.values[k]) === undefined ? undefined : Number(str(a.values[k]));
      for (const k of ["limit", "offset", "max"]) {
        const n = num(k);
        if (n !== undefined && (!Number.isInteger(n) || n < 0)) {
          throw new AemError("USAGE", `--${k} must be a non-negative integer.`);
        }
      }
      const { loaded: l, opts } = loaded(ctx);
      const { environment, http } = connect(l.config, envName(ctx), opts);
      const props = str(a.values.props)
        ?.split(",")
        .map((x) => x.trim())
        .filter(Boolean);
      const r = await runQuery(http, {
        params,
        shortcuts: {
          path: str(a.values.path),
          type: str(a.values.type),
          fulltext: str(a.values.fulltext),
          orderBy: str(a.values["order-by"]),
          props,
        },
        limit: num("limit"),
        offset: num("offset"),
        all: bool(a.values.all),
        max: num("max"),
      });
      if (r.truncated) {
        ctx.progress(
          `Stopped after ${r.hits.length} hits; ${r.total} match. Raise --max to see more.`,
        );
      }
      const hitPath = (h: Record<string, unknown>) => String(h["path"] ?? h["jcr:path"] ?? "");
      if (bool(a.values.ndjson) && !ctx.json) {
        for (const h of r.hits) {
          process.stdout.write(JSON.stringify(h) + "\n");
        }
        return { streamed: true };
      }
      const data = { environment: environment.name, ...r };
      if (bool(a.values.count)) {
        return { data: { environment: environment.name, total: r.total }, human: String(r.total) };
      }
      if (bool(a.values.paths)) {
        return { data, human: r.hits.map(hitPath).join("\n") };
      }
      const cols = props ?? [];
      const human = [
        r.hits.length === 0
          ? "No results."
          : table(
              r.hits.map((h) => [hitPath(h), ...cols.map((c) => cell(hitValue(h, c) ?? ""))]),
              ["PATH", ...cols],
              ctx.style,
            ),
        ctx.style.dim(
          `${r.hits.length} of ${r.total}${r.more ? " (more available: --all, --limit, --offset)" : ""}`,
        ),
      ].join("\n");
      return { data, human };
    },
  },
];

// ---------------------------------------------------------------- content

const fromFiles = (ctx: Context, a: Parsed) =>
  list(a.values["from-file"]).map((f) => path.resolve(ctx.cwd, f));

const PATH_OPTIONS = {
  "from-file": {
    type: "string",
    multiple: true,
    value: "file",
    description: "Derive a path from a file inside jcr_root (repeatable)",
  },
  exclude: {
    type: "string",
    multiple: true,
    value: "regex",
    description: "Exclude paths matching this regex (repeatable)",
  },
} as const;

const WRITE_OPTIONS = {
  "confirm-env": {
    type: "string",
    value: "name",
    description: "For protected environments: repeat the target's name",
  },
  "ac-handling": {
    type: "string",
    value: "mode",
    description: "ignore, overwrite, merge or clear (default: Package Manager default)",
  },
  "no-backup": {
    type: "boolean",
    description: "Do not build a rollback package on a remote target first",
  },
  keep: { type: "boolean", description: "Keep the temporary packages on both sides" },
  "dry-run": { type: "boolean", description: "Show the plan without contacting any server" },
} as const;

function syncCommand(
  verb: string,
  summary: string,
  defaults: { from?: string; to?: string },
): Command {
  return {
    path: ["content", verb],
    summary,
    positionals: [
      { name: "path", description: "JCR path(s), e.g. /content/mysite/en", variadic: true },
    ],
    options: {
      ...(defaults.from === undefined
        ? { from: { type: "string", value: "env", description: "Source environment" } }
        : {}),
      ...(defaults.to === undefined
        ? {
            to: {
              type: "string",
              value: "env",
              description: "Target environment (needs access: write)",
            },
          }
        : {}),
      ...(defaults.from !== undefined
        ? {
            from: {
              type: "string",
              value: "env",
              description: `Source environment (default ${defaults.from})`,
            },
          }
        : {}),
      ...(defaults.to !== undefined
        ? {
            to: {
              type: "string",
              value: "env",
              description: `Target environment (default ${defaults.to})`,
            },
          }
        : {}),
      ...PATH_OPTIONS,
      ...WRITE_OPTIONS,
    },
    examples:
      verb === "sync"
        ? ["aem content sync /content/mysite/en --from stage --to dev --yes"]
        : verb === "pull"
          ? ["aem content pull /content/mysite/en /content/dam/mysite --from stage --yes"]
          : ["aem content push /content/mysite/en --to dev --yes"],
    async run(ctx, a) {
      const { loaded: l, opts } = loaded(ctx);
      const from =
        str(a.values.from) ??
        (verb === "pull"
          ? l.config.defaultEnvironment && l.config.defaultEnvironment !== "local"
            ? l.config.defaultEnvironment
            : undefined
          : undefined) ??
        defaults.from;
      const to =
        str(a.values.to) ??
        (verb === "push"
          ? l.config.defaultEnvironment && l.config.defaultEnvironment !== "local"
            ? l.config.defaultEnvironment
            : undefined
          : undefined) ??
        defaults.to;
      if (!from || !to) {
        throw new AemError("USAGE", `${!from ? "--from" : "--to"} is required.`, {
          hint: "Environments: `aem env list`.",
        });
      }
      const input = {
        paths: a.positionals,
        fromFiles: fromFiles(ctx, a),
        from,
        to,
        exclude: list(a.values.exclude),
      };
      const noBackup = bool(a.values["no-backup"]);
      const plan = planContentSync(l.config, input, opts, noBackup);
      if (bool(a.values["dry-run"])) {
        return {
          data: { plan, executed: false },
          human: [
            `[dry run] ${plan.paths.join(", ")}`,
            `  from ${plan.from.name} (${plan.from.origin})`,
            `  into ${plan.to.name} (${plan.to.origin}) - existing content at these paths is replaced`,
            plan.backup
              ? "  a rollback package of the same paths is built on the target first"
              : "  no rollback package",
          ].join("\n"),
        };
      }
      let confirmed = ctx.yes;
      if (!confirmed && ctx.isInteractive && !ctx.json) {
        confirmed = await confirm(
          `Replace content on ${plan.to.name} (${plan.to.origin}) at ${plan.paths.join(", ")} with ${plan.from.name}'s version?`,
        );
        if (!confirmed) {
          throw new AemError("CANCELLED", "Aborted.");
        }
      }
      const r = await syncContent(
        l.config,
        {
          ...input,
          confirm: confirmed,
          confirmEnv: str(a.values["confirm-env"]),
          noBackup,
          keepPackages: bool(a.values.keep),
          acHandling: str(a.values["ac-handling"]),
        },
        { ...opts, onProgress: ctx.progress },
      );
      return {
        data: r,
        human: [
          `Synced ${r.paths.length} path(s) ${r.from} -> ${r.to}, ${(r.bytes / 1024).toFixed(0)} KiB in ${(r.durationMs / 1000).toFixed(1)}s`,
          ...(r.backup ? [`Rollback package on ${r.to}: ${r.backup.group}/${r.backup.name}`] : []),
          ...(r.cleanup.source && r.cleanup.target
            ? []
            : ["Warning: a temporary package could not be removed; see `aem content package ls`."]),
        ].join("\n"),
      };
    },
  };
}

const packageEnv = (ctx: Context, a: Parsed, i: number): string => {
  const n = a.positionals[i] ?? envName(ctx);
  if (!n) {
    throw new AemError("USAGE", "Give an environment (positional or -e).");
  }
  return n;
};

export const contentCommands: Command[] = [
  syncCommand("sync", "Copy content between any two environments via a content package", {}),
  syncCommand("pull", "Sync content from an environment into local (--to defaults to local)", {
    to: "local",
  }),
  syncCommand("push", "Sync content from local into an environment (--from defaults to local)", {
    from: "local",
  }),
  {
    path: ["content", "package", "create"],
    summary: "Build a package of paths on an environment and download the zip",
    positionals: [{ name: "path", description: "JCR path(s)", variadic: true }],
    options: {
      from: {
        type: "string",
        value: "env",
        description: "Environment to read from (default: -e / default environment)",
      },
      out: {
        type: "string",
        value: "dir",
        description: "Directory for the zip (default: working directory)",
      },
      "keep-remote": {
        type: "boolean",
        description: "Keep the temporary package on the environment",
      },
      ...PATH_OPTIONS,
    },
    examples: ["aem content package create /content/mysite --from stage --out ./packages"],
    async run(ctx, a) {
      const { loaded: l, opts } = loaded(ctx);
      const from = str(a.values.from) ?? envName(ctx) ?? l.config.defaultEnvironment ?? "local";
      const r = await createPackage(
        l.config,
        {
          paths: a.positionals,
          fromFiles: fromFiles(ctx, a),
          from,
          exclude: list(a.values.exclude),
          outDir: path.resolve(ctx.cwd, str(a.values.out) ?? "."),
          keepRemote: bool(a.values["keep-remote"]),
        },
        { ...opts, onProgress: ctx.progress },
      );
      return { data: r, human: `Saved ${r.savedTo} (${(r.bytes / 1024).toFixed(0)} KiB)` };
    },
  },
  {
    path: ["content", "package", "install"],
    summary: "Upload and install an existing package zip on an environment",
    positionals: [{ name: "zip", description: "Package zip file", required: true }],
    options: {
      to: {
        type: "string",
        value: "env",
        description: "Target environment (default: -e / default environment)",
      },
      "no-install": { type: "boolean", description: "Upload only" },
      "dry-run": {
        type: "boolean",
        description:
          "Upload, ask Package Manager what installing would do, delete the upload (changes no content)",
      },
      "keep-package": {
        type: "boolean",
        description: "Keep the uploaded package after installing",
      },
      "confirm-env": WRITE_OPTIONS["confirm-env"],
      "ac-handling": WRITE_OPTIONS["ac-handling"],
    },
    async run(ctx, a) {
      const { loaded: l, opts } = loaded(ctx);
      const to = str(a.values.to) ?? envName(ctx) ?? l.config.defaultEnvironment ?? "local";
      const dryRun = bool(a.values["dry-run"]);
      let confirmed = ctx.yes;
      if (!dryRun && !confirmed && ctx.isInteractive && !ctx.json) {
        confirmed = await confirm(
          `Install ${a.positionals[0]} on ${to}, replacing existing content?`,
        );
        if (!confirmed) {
          throw new AemError("CANCELLED", "Aborted.");
        }
      }
      const r = await installPackage(
        l.config,
        {
          to,
          file: path.resolve(ctx.cwd, a.positionals[0]!),
          noInstall: bool(a.values["no-install"]),
          dryRun,
          keepPackage: bool(a.values["keep-package"]),
          acHandling: str(a.values["ac-handling"]),
          confirm: confirmed,
          confirmEnv: str(a.values["confirm-env"]),
        },
        { ...opts, onProgress: ctx.progress },
      );
      if (r.dryRun) {
        return {
          data: r,
          human: `[dry run] ${r.target}: nothing was installed.\n${r.dryRun.report}`.trim(),
        };
      }
      return {
        data: r,
        human: `${r.installed ? "Installed on" : "Uploaded to"} ${r.target} (${(r.bytes / 1024).toFixed(0)} KiB)`,
      };
    },
  },
  {
    path: ["content", "package", "ls"],
    summary: "List packages on an environment (aemkit's group by default)",
    positionals: [{ name: "env", description: "Environment (default: -e / default environment)" }],
    options: { all: { type: "boolean", description: "Include packages from every group" } },
    async run(ctx, a) {
      const { loaded: l, opts } = loaded(ctx);
      const r = await listPackages(
        l.config,
        a.positionals[0] ?? envName(ctx) ?? l.config.defaultEnvironment ?? "local",
        { all: bool(a.values.all) },
        opts,
      );
      return {
        data: r,
        human: r.packages.length
          ? table(
              r.packages.map((p) => [
                `${p.group}/${p.name}`,
                p.size === undefined ? "" : `${(p.size / 1024).toFixed(0)} KiB`,
                p.lastModified ?? "",
              ]),
              ["PACKAGE", "SIZE", "MODIFIED"],
              ctx.style,
            )
          : "No packages.",
      };
    },
  },
  {
    path: ["content", "package", "restore"],
    summary: "Install a package that is already on an environment (for example a rollback package)",
    positionals: [
      { name: "env", description: "Environment", required: true },
      { name: "package", description: "group/name, e.g. aemkit/aemkit-backup-…", required: true },
    ],
    options: {
      "dry-run": {
        type: "boolean",
        description: "Ask Package Manager what installing would do; change nothing",
      },
      "confirm-env": WRITE_OPTIONS["confirm-env"],
      "ac-handling": WRITE_OPTIONS["ac-handling"],
    },
    examples: [
      "aem content package ls dev",
      "aem content package restore dev aemkit/aemkit-backup-20261217200359-c65f --yes",
    ],
    async run(ctx, a) {
      const { loaded: l, opts } = loaded(ctx);
      const ref = a.positionals[1]!;
      const i = ref.indexOf("/");
      if (i <= 0 || i === ref.length - 1) {
        throw new AemError("USAGE", "Package must be given as group/name.");
      }
      const dryRun = bool(a.values["dry-run"]);
      const env = packageEnv(ctx, a, 0);
      let confirmed = ctx.yes;
      if (!dryRun && !confirmed && ctx.isInteractive && !ctx.json) {
        confirmed = await confirm(
          `Restore ${ref} on ${env}, replacing the content in its filters?`,
        );
        if (!confirmed) {
          throw new AemError("CANCELLED", "Aborted.");
        }
      }
      const r = await restorePackage(
        l.config,
        env,
        {
          group: ref.slice(0, i),
          name: ref.slice(i + 1),
          dryRun,
          acHandling: str(a.values["ac-handling"]),
          confirm: confirmed,
          confirmEnv: str(a.values["confirm-env"]),
        },
        { ...opts, onProgress: ctx.progress },
      );
      return {
        data: r,
        human: r.dryRun
          ? `[dry run] ${r.restored} on ${r.environment}: nothing was installed.\n${r.dryRun.report}`.trim()
          : `Restored ${r.restored} on ${r.environment}.`,
      };
    },
  },
  {
    path: ["content", "diff"],
    summary: "Compare pages and assets under paths on two environments (read-only, Query Builder)",
    positionals: [
      { name: "path", description: "JCR path(s), e.g. /content/mysite/en", variadic: true },
    ],
    options: {
      from: { type: "string", value: "env", description: "Source environment" },
      to: { type: "string", value: "env", description: "Target environment" },
      max: {
        type: "string",
        value: "n",
        description: "Most nodes to read per side and type (default 5000)",
      },
      "from-file": PATH_OPTIONS["from-file"],
    },
    examples: ["aem content diff /content/mysite/en --from stage --to dev"],
    async run(ctx, a) {
      const { loaded: l, opts } = loaded(ctx);
      const from = str(a.values.from);
      const to = str(a.values.to);
      if (!from || !to) {
        throw new AemError("USAGE", `${!from ? "--from" : "--to"} is required.`, {
          hint: "Environments: `aem env list`.",
        });
      }
      const max = str(a.values.max);
      const r = await diffContent(
        l.config,
        {
          paths: a.positionals,
          fromFiles: fromFiles(ctx, a),
          from,
          to,
          ...(max ? { max: Number(max) } : {}),
        },
        opts,
      );
      const s = ctx.style;
      const lines = [
        `${r.from} -> ${r.to}  ${r.paths.join(", ")}  (compared: ${r.compared.join(", ")})`,
        ...r.added.map((p) => `${s.green("+")} ${p}`),
        ...r.modified.map(
          (c) => `${s.yellow("~")} ${c.path}  ${s.dim(`${c.from || "?"} -> ${c.to || "?"}`)}`,
        ),
        ...r.removed.map((p) => `${s.red("-")} ${p}`),
        s.dim(
          `${r.added.length} added, ${r.modified.length} modified, ${r.removed.length} would be deleted by a sync, ${r.unchanged} unchanged`,
        ),
        ...(r.truncated ? [s.yellow("Incomplete: a side exceeded --max; raise it.")] : []),
      ];
      return { data: r, human: lines.join("\n") };
    },
  },
  {
    path: ["audit"],
    summary: "Show the log of content writes made with this tool (newest last)",
    options: {
      limit: { type: "string", value: "n", description: "How many entries (default 20)" },
    },
    async run(ctx, a) {
      const n = Number(str(a.values.limit) ?? 20);
      const entries = readAudit(Number.isFinite(n) ? n : 20, ctx.env);
      return {
        data: { entries },
        human: entries.length
          ? table(
              entries.map((e) => [
                e.time,
                e.action,
                e.environments.join(" -> "),
                e.targets.join(", "),
                e.outcome === "ok" ? "ok" : `failed ${e.error ?? ""}`,
              ]),
              ["TIME", "ACTION", "ENV", "TARGET", "RESULT"],
              ctx.style,
            )
          : "No writes recorded yet.",
      };
    },
  },
  {
    path: ["content", "package", "rm"],
    summary: "Delete one named package from an environment",
    positionals: [
      { name: "env", description: "Environment", required: true },
      { name: "package", description: "group/name", required: true },
    ],
    options: { "confirm-env": WRITE_OPTIONS["confirm-env"] },
    async run(ctx, a) {
      const { loaded: l, opts } = loaded(ctx);
      const ref = a.positionals[1]!;
      const i = ref.indexOf("/");
      if (i <= 0 || i === ref.length - 1) {
        throw new AemError("USAGE", "Package must be given as group/name.");
      }
      const r = await removePackage(
        l.config,
        packageEnv(ctx, a, 0),
        {
          group: ref.slice(0, i),
          name: ref.slice(i + 1),
          confirm: ctx.yes,
          confirmEnv: str(a.values["confirm-env"]),
        },
        opts,
      );
      return { data: r, human: `Removed ${r.removed} from ${r.environment}.` };
    },
  },
];

// ---------------------------------------------------------------- content sets

const SET_RUN_OPTIONS = {
  part: {
    type: "string",
    multiple: true,
    value: "name",
    description: "Only this part (repeatable); see `aem content set show`",
  },
  from: { type: "string", value: "env", description: "Source environment (overrides the set)" },
  to: { type: "string", value: "env", description: "Target environment (overrides the set)" },
} as const;

export const contentSetCommands: Command[] = [
  {
    path: ["content", "set", "list"],
    summary:
      "List content sets (shared definitions of content to pull) and when each was last installed",
    async run(ctx) {
      const { loaded: l } = loaded(ctx);
      const key = contentSetProjectKey(l.sources, ctx.cwd);
      const sets = listContentSets(l.config).map((set) => ({
        ...set,
        lastRun: lastRuns(key, set, ctx.env),
      }));
      return {
        data: { sets },
        human: sets.length
          ? sets
              .flatMap((set) => [
                `${set.name}${set.description ? `  ${set.description}` : ""}`,
                ...set.parts.map((p) => {
                  const r = set.lastRun[p.name];
                  const when = !r
                    ? "never installed here"
                    : r.ok
                      ? `installed ${timeAgo(r.at)}`
                      : `failed ${timeAgo(r.at)}${r.lastOkAt ? `, last installed ${timeAgo(r.lastOkAt)}` : ""}`;
                  return `  ${p.name}  ${p.from ?? "?"} -> ${p.to}  ${p.paths.join(" ")}  (${when})`;
                }),
              ])
              .join("\n")
          : "No content sets. Add one with `aem content set add <name> <path>...`.",
      };
    },
  },
  {
    path: ["content", "set", "show"],
    summary: "Show what syncing a content set would do (contacts no server)",
    positionals: [{ name: "name", description: "Content set name", required: true }],
    options: {
      ...SET_RUN_OPTIONS,
      "no-backup": { type: "boolean", description: "Plan without a rollback package" },
    },
    async run(ctx, a) {
      const { loaded: l, opts } = loaded(ctx);
      const name = a.positionals[0]!;
      const set = getContentSet(l.config, name);
      const plan = planContentSet(
        l.config,
        name,
        { parts: list(a.values.part), from: str(a.values.from), to: str(a.values.to) },
        opts,
        bool(a.values["no-backup"]),
      );
      return {
        data: {
          set,
          plan,
          lastRun: lastRuns(contentSetProjectKey(l.sources, ctx.cwd), set, ctx.env),
        },
        human: [
          `${name}${set.description ? `: ${set.description}` : ""}`,
          ...plan.groups.map(
            (g) =>
              `  ${g.parts.join(", ")}: ${g.from} -> ${g.to}${g.plan.backup ? " (rollback package first)" : ""}\n    ${g.paths.join("\n    ")}`,
          ),
        ].join("\n"),
      };
    },
  },
  {
    path: ["content", "set", "add"],
    summary:
      "Create a content set, or add paths, a part, or defaults to one (written to the project file so the team shares it)",
    positionals: [
      { name: "name", description: "Content set name", required: true },
      { name: "path", description: "JCR path(s) to add", variadic: true },
    ],
    options: {
      part: {
        type: "string",
        value: "name",
        description: "Put the paths in this part (created if new)",
      },
      from: {
        type: "string",
        value: "env",
        description: "Default source environment (of the part with --part)",
      },
      to: {
        type: "string",
        value: "env",
        description: "Default target environment (default local)",
      },
      description: {
        type: "string",
        value: "text",
        description: "What this is (of the part with --part)",
      },
      exclude: {
        type: "string",
        multiple: true,
        value: "regex",
        description: "Paths to leave out; replaces the list (repeatable)",
      },
      split: {
        type: "string",
        value: "n",
        description:
          "For content too big for one package: sync each path's direct children, n per package (0 clears)",
      },
      user: {
        type: "boolean",
        description: "Write to your user-level config instead of the project file",
      },
    },
    examples: [
      "aem content set add mysite /content/mysite --from prod --description 'mysite.org'",
      "aem content set add mysite --part bios /content/dam/mysite/bios",
    ],
    async run(ctx, a) {
      const name = a.positionals[0]!;
      const part = str(a.values.part);
      const own = {
        description: str(a.values.description),
        from: str(a.values.from),
        to: str(a.values.to),
        exclude: a.values.exclude === undefined ? undefined : list(a.values.exclude),
        split: a.values.split === undefined ? undefined : Number(a.values.split),
      };
      if (own.split !== undefined && !(Number.isInteger(own.split) && own.split >= 0)) {
        throw new AemError("USAGE", "--split must be a whole number (0 clears it).");
      }
      const r = saveContentSet(
        {
          name,
          scope: bool(a.values.user) ? "user" : "project",
          addPaths: a.positionals.slice(1),
          ...(part ? { part: { name: part, ...own } } : own),
        },
        { cwd: ctx.cwd, env: ctx.env, file: ctx.configFile },
      );
      return {
        data: r,
        human: `${r.created ? "Created" : "Updated"} content set ${name}${r.part ? ` (part ${r.part})` : ""} in ${r.file}`,
      };
    },
  },
  {
    path: ["content", "set", "remove"],
    summary: "Remove a content set, or one of its parts",
    positionals: [{ name: "name", description: "Content set name", required: true }],
    options: {
      part: { type: "string", value: "name", description: "Remove only this part" },
      path: {
        type: "string",
        multiple: true,
        value: "jcr-path",
        description: "Remove only this path (repeatable); with --part, from that part",
      },
    },
    async run(ctx, a) {
      const name = a.positionals[0]!;
      const paths = list(a.values.path);
      const part = str(a.values.part);
      const target = { cwd: ctx.cwd, env: ctx.env, file: ctx.configFile };
      if (paths.length) {
        const r = saveContentSet(
          { name, removePaths: paths, ...(part ? { part: { name: part } } : {}) },
          target,
        );
        return { data: r, human: `Removed ${paths.length} path(s) from ${name} in ${r.file}` };
      }
      const r = removeContentSet(name, { ...target, part });
      return {
        data: r,
        human: `Removed ${r.removed} ${name}${part ? `/${part}` : ""} from ${r.file}`,
      };
    },
  },
  {
    path: ["content", "set", "discover"],
    summary:
      "Find the repository paths a project cares about (vault filters, conventional content paths); a starting point for a content set. Offline",
    options: {
      dir: {
        type: "string",
        value: "dir",
        description: "Project directory (default: the working directory)",
      },
    },
    async run(ctx, a) {
      const dir = path.resolve(ctx.cwd, str(a.values.dir) ?? ".");
      const r = discoverContentPaths(dir);
      const lines = [
        ...r.filters.map((f) => `${f.kind.padEnd(7)} ${f.root}  (${f.module}, ${f.mode})`),
        ...(r.candidates.length
          ? [
              "",
              "Conventional content paths to check on the source:",
              ...r.candidates.map((c) => `  ${c.path}  ${c.reason}`),
            ]
          : []),
        ...(r.references.length
          ? [
              "",
              "Content paths mentioned in the code:",
              ...r.references.map(
                (x) =>
                  `  ${x.path}  ${x.kind}, ${x.files} file(s)${x.covered ? ", covered by a filter" : ""}`,
              ),
            ]
          : []),
      ];
      return {
        data: { dir, ...r },
        human: lines.length ? lines.join("\n") : `No vault filter.xml found under ${dir}.`,
      };
    },
  },
  {
    path: ["content", "set", "sync"],
    summary:
      "Sync a content set (pull its parts from their source into the target, local by default)",
    positionals: [{ name: "name", description: "Content set name", required: true }],
    options: {
      ...SET_RUN_OPTIONS,
      ...WRITE_OPTIONS,
    },
    examples: [
      "aem content set sync mysite --yes",
      "aem content set sync mysite --part bios --from stage --to dev --yes",
    ],
    async run(ctx, a) {
      const { loaded: l, opts } = loaded(ctx);
      const name = a.positionals[0]!;
      const input = { parts: list(a.values.part), from: str(a.values.from), to: str(a.values.to) };
      const noBackup = bool(a.values["no-backup"]);
      const plan = planContentSet(l.config, name, input, opts, noBackup);
      if (bool(a.values["dry-run"])) {
        return {
          data: { plan, executed: false },
          human: [
            `[dry run] ${name}`,
            ...plan.groups.map(
              (g) =>
                `  ${g.parts.join(", ")}: ${g.from} -> ${g.to} (${g.plan.paths.join(", ")})${g.plan.backup ? ", rollback package first" : ""}`,
            ),
          ].join("\n"),
        };
      }
      let confirmed = ctx.yes;
      if (!confirmed && ctx.isInteractive && !ctx.json) {
        confirmed = await confirm(
          `Replace content for ${plan.groups.map((g) => `${g.parts.join("+")} on ${g.to}`).join("; ")} with the version from ${[...new Set(plan.groups.map((g) => g.from))].join(", ")}?`,
        );
        if (!confirmed) {
          throw new AemError("CANCELLED", "Aborted.");
        }
      }
      const r = await syncContentSet(
        l.config,
        name,
        {
          ...input,
          confirm: confirmed,
          confirmEnv: str(a.values["confirm-env"]),
          noBackup,
          keepPackages: bool(a.values.keep),
          acHandling: str(a.values["ac-handling"]),
          projectKey: contentSetProjectKey(l.sources, ctx.cwd),
        },
        { ...opts, onProgress: ctx.progress },
      );
      return {
        data: r,
        human: r.results
          .map(
            (x) =>
              `${x.parts.join(", ")}: ${x.from} -> ${x.to}, ${(x.bytes / 1024).toFixed(0)} KiB in ${(x.durationMs / 1000).toFixed(1)}s${x.backup ? `, rollback ${x.backup.group}/${x.backup.name} on ${x.to}` : ""}`,
          )
          .join("\n"),
      };
    },
  },
];
