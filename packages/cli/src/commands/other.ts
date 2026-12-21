import * as fs from "node:fs";
import * as path from "node:path";
import {
  AemError,
  AGENT_FILES,
  CONFIG_FILE_NAME,
  installAgentFiles,
  build,
  configJsonSchema,
  createProject,
  doctor,
  SDK_DOWNLOADS_URL,
  installSdk,
  sdkUpdate,
  openExternal,
  addSdk,
  removeSdk,
  renameSdk,
  setSdkColor,
  editSdkEnv,
  instanceEnv,
  listInstances,
  sdkList,
  setDefaultSdk,
  planBuildFor,
  toAemError,
  type DoctorReport,
} from "@aemkit/core";
import { bool, list, str, type Command } from "../framework.js";
import { table, type Style } from "../output.js";
import { loadFor, tagColor } from "../runtime.js";

function requireSelectedSdk(config: { selectedSdk?: string }): string {
  if (!config.selectedSdk) {
    throw new AemError("SDK_NOT_SELECTED", "No SDK is selected.", {
      hint: "Pass --sdk <name>, or add one with `aem sdk add <name>`.",
    });
  }
  return config.selectedSdk;
}

const SCHEMA_FILE_NAME = "aem.config.schema.json";

export const sdkCommands: Command[] = [
  {
    path: ["sdk", "download"],
    summary: "Open Adobe's Software Distribution page to download the SDK and the Forms add-on",
    options: {
      "no-open": { type: "boolean", description: "Only print the URL; do not open the browser" },
    },
    examples: ["aem sdk download", "aem sdk download --no-open --json"],
    async run(ctx, a) {
      const interactive = process.stdin.isTTY || ctx.isInteractive;
      const open = interactive && !bool(a.values["no-open"]);
      if (open) {
        await openExternal(SDK_DOWNLOADS_URL).catch(() => undefined);
      }
      return {
        data: { url: SDK_DOWNLOADS_URL, opened: open },
        human: [
          `${open ? "Opened" : "Open"} ${SDK_DOWNLOADS_URL}`,
          "Sign in with your Adobe ID, then download the AEM as a Cloud Service SDK (a .zip) and, if you need Forms, the Forms add-on (a .zip).",
          "Then run: aem sdk install --quickstart <the sdk .zip> [--forms <the forms .zip>]",
        ].join("\n"),
      };
    },
  },
  {
    path: ["sdk", "list"],
    summary: "List the configured SDKs and whether each is running",
    examples: ["aem sdk list", "aem sdk list --json"],
    async run(ctx) {
      const { config } = loadFor(ctx);
      const { sdks } = await sdkList(config);
      return {
        data: { selected: config.selectedSdk ?? null, sdks },
        human: sdks.length
          ? table(
              sdks.map((x) => [
                x.selected ? "*" : " ",
                x.name,
                x.state,
                x.instances.map((i) => `${i.name}:${i.port}`).join(" "),
                x.home,
              ]),
              ["", "SDK", "STATE", "INSTANCES", "HOME"],
              ctx.style,
            )
          : "No SDKs configured. Add one with `aem sdk add <name> --home <dir>`.",
      };
    },
  },
  {
    path: ["sdk", "add"],
    summary: "Add a named SDK (its own directory and instances) to the config",
    positionals: [{ name: "name", description: "e.g. my-site or 2026.11", required: true }],
    options: {
      home: {
        type: "string",
        value: "dir",
        description: "Where the instances live (default: ~/aem-sdk/<name>)",
      },
      port: {
        type: "string",
        value: "port",
        description: "Author HTTP port; publish gets the next one (default 4502)",
      },
      "debug-port": {
        type: "string",
        value: "port",
        description: "Author debug port; publish gets the next one (default 5005)",
      },
      project: {
        type: "boolean",
        description: "Write to this project's aem.config.json instead of your user config",
      },
      force: { type: "boolean", description: "Replace an SDK of the same name" },
    },
    examples: [
      "aem sdk add my-site",
      "aem sdk add legacy --home ~/aem-sdk/2024.3 --port 4602 --debug-port 5105",
    ],
    async run(ctx, a) {
      const num = (v: string | undefined, label: string): number | undefined => {
        if (v === undefined) {
          return undefined;
        }
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1 || n > 65534) {
          throw new AemError("USAGE", `${label} must be a port number (1-65534).`);
        }
        return n;
      };
      const name = a.positionals[0]!;
      const r = addSdk(
        {
          name,
          home: str(a.values.home) ?? `~/aem-sdk/${name}`,
          port: num(str(a.values.port), "--port"),
          debugPort: num(str(a.values["debug-port"]), "--debug-port"),
          scope: bool(a.values.project) ? "project" : "user",
          force: bool(a.values.force),
        },
        { cwd: ctx.cwd, env: ctx.env, file: ctx.configFile },
      );
      return {
        data: r,
        human: `Added SDK "${name}" (${r.sdk.home}) to ${r.file}${
          r.discovered
            ? `, with the instances found there: ${Object.entries(r.sdk.instances)
                .map(([n, i]) => `${n}:${i.port}`)
                .join(" ")}`
            : r.homeExists
              ? " (no installed instances found there)"
              : " (the directory does not exist yet)"
        }.\nNext: \`aem sdk install --sdk ${name} --quickstart <zip>\`, then \`aem instance start --sdk ${name}\`.`,
      };
    },
  },
  {
    path: ["sdk", "remove"],
    summary: "Remove a named SDK from the config (its files stay on disk)",
    positionals: [{ name: "name", description: "SDK name", required: true }],
    async run(ctx, a) {
      const r = removeSdk(a.positionals[0]!, { cwd: ctx.cwd, env: ctx.env, file: ctx.configFile });
      return {
        data: r,
        human: `Removed SDK "${r.removed}" from ${r.file}. Its files were not touched.`,
      };
    },
  },
  {
    path: ["sdk", "rename"],
    summary: "Rename a named SDK (its directory is not moved)",
    positionals: [
      { name: "old", description: "Current name", required: true },
      { name: "new", description: "New name", required: true },
    ],
    async run(ctx, a) {
      const r = renameSdk(a.positionals[0]!, a.positionals[1]!, {
        cwd: ctx.cwd,
        env: ctx.env,
        file: ctx.configFile,
      });
      return { data: r, human: `Renamed SDK "${r.from}" to "${r.to}" (${r.file}).` };
    },
  },
  {
    path: ["sdk", "color"],
    summary: "Set a colour tag for an SDK in the VS Code view (or clear it with --none)",
    positionals: [
      { name: "name", description: "SDK name", required: true },
      { name: "color", description: "red, orange, yellow, green, blue or purple" },
    ],
    options: { none: { type: "boolean", description: "Clear the colour" } },
    async run(ctx, a) {
      const name = a.positionals[0]!;
      const r = setSdkColor(name, tagColor(a.positionals[1], bool(a.values.none)), {
        cwd: ctx.cwd,
        env: ctx.env,
        file: ctx.configFile,
      });
      return {
        data: { sdk: name, ...r },
        human: r.color ? `SDK "${name}" is now ${r.color}.` : `SDK "${name}" has no colour.`,
      };
    },
  },
  {
    path: ["sdk", "use"],
    summary: "Choose the SDK commands use when --sdk is not given",
    positionals: [{ name: "name", description: "SDK name (omit with --none to clear)" }],
    options: {
      none: { type: "boolean", description: "Clear the default" },
      project: {
        type: "boolean",
        description: "Save it in this project's aem.config.json instead of your user config",
      },
    },
    examples: ["aem sdk use my-site", "aem sdk use legacy --project"],
    async run(ctx, a) {
      const name = a.positionals[0];
      if (!name && !bool(a.values.none)) {
        throw new AemError("USAGE", "Give an SDK name, or --none to clear the default.");
      }
      const r = setDefaultSdk(bool(a.values.none) ? undefined : name, {
        cwd: ctx.cwd,
        env: ctx.env,
        file: ctx.configFile,
        scope: bool(a.values.project) ? "project" : "user",
      });
      return {
        data: r,
        human: r.default
          ? `Commands now use SDK "${r.default}" (${r.file}).`
          : `Cleared the default SDK (${r.file}).`,
      };
    },
  },
  {
    path: ["sdk", "env"],
    summary: "Show the environment variables set for an SDK's instances (values are hidden)",
    options: {
      reveal: { type: "boolean", description: "Show the values too (they may be secrets)" },
    },
    examples: ["aem sdk env --sdk my-site", "aem sdk env --reveal"],
    async run(ctx, a) {
      const { config } = loadFor(ctx);
      const reveal = bool(a.values.reveal);
      const instances = listInstances(config).map((inst) => {
        const e = instanceEnv(config, inst);
        return {
          instance: inst.name,
          files: e.files,
          variables: reveal
            ? e.env
            : Object.fromEntries(Object.keys(e.env).map((k) => [k, "(hidden)"])),
        };
      });
      return {
        data: { sdk: config.selectedSdk ?? null, instances },
        human:
          instances
            .map(
              (i) =>
                `${i.instance}: ${Object.keys(i.variables).length} variable(s)` +
                (i.files.length ? ` (files: ${i.files.join(", ")})` : "") +
                Object.entries(i.variables)
                  .map(([k, v]) => `\n  ${k}${reveal ? `=${v}` : ""}`)
                  .join(""),
            )
            .join("\n") || "No instances.",
      };
    },
  },
  {
    path: ["sdk", "env-set"],
    summary: "Set environment variables for an SDK's instances (restart to apply)",
    positionals: [
      { name: "assignment", description: "NAME=value", required: true, variadic: true },
    ],
    options: {
      instance: {
        type: "string",
        short: "i",
        value: "name",
        description: "Only this instance (default: every instance of the SDK)",
      },
    },
    examples: ["aem sdk env-set MOCK_EPIC_HOST=localhost --sdk my-site"],
    async run(ctx, a) {
      const { config } = loadFor(ctx);
      const set: Record<string, string> = {};
      for (const item of a.positionals) {
        const eq = item.indexOf("=");
        if (eq < 1) {
          throw new AemError("USAGE", `"${item}" must look like NAME=value.`);
        }
        set[item.slice(0, eq)] = item.slice(eq + 1);
      }
      const r = editSdkEnv(
        requireSelectedSdk(config),
        { set, instance: str(a.values.instance) },
        {
          cwd: ctx.cwd,
          env: ctx.env,
          file: ctx.configFile,
        },
      );
      return {
        data: { sdk: config.selectedSdk, ...r },
        human: `Set ${Object.keys(set).join(", ")} in ${r.file}. Restart the instances to apply.`,
      };
    },
  },
  {
    path: ["sdk", "env-unset"],
    summary: "Remove environment variables from an SDK's instances (restart to apply)",
    positionals: [{ name: "name", description: "Variable name", required: true, variadic: true }],
    options: {
      instance: { type: "string", short: "i", value: "name", description: "Only this instance" },
    },
    async run(ctx, a) {
      const { config } = loadFor(ctx);
      const r = editSdkEnv(
        requireSelectedSdk(config),
        { unset: a.positionals, instance: str(a.values.instance) },
        { cwd: ctx.cwd, env: ctx.env, file: ctx.configFile },
      );
      return {
        data: { sdk: config.selectedSdk, ...r },
        human: `Removed ${a.positionals.join(", ")} from ${r.file}. Restart the instances to apply.`,
      };
    },
  },
  {
    path: ["sdk", "env-file"],
    summary: "Load variables from a dotenv file (NAME=value lines) when instances start",
    positionals: [
      { name: "file", description: "Path relative to the SDK directory (omit with --none)" },
    ],
    options: {
      none: { type: "boolean", description: "Stop using a file" },
      instance: { type: "string", short: "i", value: "name", description: "Only this instance" },
    },
    async run(ctx, a) {
      const file = a.positionals[0];
      if (!file && !bool(a.values.none)) {
        throw new AemError("USAGE", "Give a file, or --none to stop using one.");
      }
      const { config } = loadFor(ctx);
      const r = editSdkEnv(
        requireSelectedSdk(config),
        { envFile: bool(a.values.none) ? "" : file, instance: str(a.values.instance) },
        { cwd: ctx.cwd, env: ctx.env, file: ctx.configFile },
      );
      return {
        data: { sdk: config.selectedSdk, ...r },
        human: r.envFile ? `Using ${r.envFile} (${r.file}).` : `No variables file (${r.file}).`,
      };
    },
  },
  {
    path: ["sdk", "update"],
    summary: "Update installed instances to a newer SDK zip (instances must be stopped)",
    options: {
      quickstart: {
        type: "string",
        value: "file",
        description: "New quickstart .zip (as downloaded) or .jar",
      },
      forms: {
        type: "string",
        value: "file",
        description: "New Forms add-on .zip or .far (optional)",
      },
      instance: {
        type: "string",
        short: "i",
        multiple: true,
        value: "name",
        description: "Only these instances (repeatable)",
      },
    },
    examples: ["aem sdk update --quickstart ~/Downloads/aem-sdk-2026.12.zip --sdk my-site"],
    async run(ctx, a) {
      const quickstart = str(a.values.quickstart);
      if (!quickstart) {
        throw new AemError("USAGE", "--quickstart is required.");
      }
      const { config } = loadFor(ctx);
      const forms = str(a.values.forms);
      const r = await sdkUpdate(config, {
        quickstart: path.resolve(ctx.cwd, quickstart),
        forms: forms ? path.resolve(ctx.cwd, forms) : undefined,
        instances: list(a.values.instance),
        onProgress: ctx.progress,
      });
      return {
        data: r,
        human: r.instances.map((i) => `updated ${i.name}  (old jar: ${i.previousJar})`).join("\n"),
      };
    },
  },
  {
    path: ["sdk", "install"],
    summary: "Unpack the quickstart (and Forms add-on) into each instance directory",
    options: {
      quickstart: {
        type: "string",
        value: "file",
        description: "Quickstart .zip (as downloaded) or .jar",
      },
      forms: { type: "string", value: "file", description: "Forms add-on .zip or .far (optional)" },
      instance: {
        type: "string",
        short: "i",
        multiple: true,
        value: "name",
        description: "Only these instances (repeatable)",
      },
      force: { type: "boolean", description: "Replace jars that already exist" },
    },
    examples: ["aem sdk install --quickstart ~/Downloads/aem-sdk-2026.11.zip"],
    async run(ctx, a) {
      const quickstart = str(a.values.quickstart);
      if (!quickstart) {
        throw new AemError("USAGE", "--quickstart is required.", {
          hint: "Download the SDK with `aem sdk download`, then pass the .zip here.",
        });
      }
      const { config } = loadFor(ctx);
      const r = await installSdk(config, {
        quickstart: path.resolve(ctx.cwd, quickstart),
        forms: str(a.values.forms) ? path.resolve(ctx.cwd, str(a.values.forms)!) : undefined,
        instances: list(a.values.instance),
        force: bool(a.values.force),
        onProgress: ctx.progress,
      });
      return {
        data: r,
        human: r.instances
          .map((i) => `${i.created ? "installed" : "kept     "} ${i.name}  ${i.jar}`)
          .join("\n"),
      };
    },
  },
];

export const buildCommands: Command[] = [
  {
    path: ["build"],
    summary: "Run Maven for a module with the right AEM profile",
    positionals: [
      {
        name: "module",
        description:
          'Module path, directory or artifactId; "all" = root (default: module containing the working directory)',
      },
    ],
    options: {
      "skip-tests": { type: "boolean", description: "Add -DskipTests" },
      fast: {
        type: "boolean",
        description: "Quick local build: maven.fastArgs (skips tests and static checks)",
      },
      "no-profile": { type: "boolean", description: "Do not add the AEM auto-install profile" },
      "dry-run": { type: "boolean", description: "Print the command instead of running it" },
    },
    rest: "<extra maven args>",
    examples: [
      "aem build",
      "aem build ui.apps --skip-tests",
      "aem build core --fast",
      "aem build core -- -X",
    ],
    async run(ctx, a) {
      const { config } = loadFor(ctx);
      const input = {
        cwd: ctx.cwd,
        module: a.positionals[0],
        skipTests: bool(a.values["skip-tests"]),
        fast: bool(a.values.fast),
        noProfile: bool(a.values["no-profile"]),
        dryRun: bool(a.values["dry-run"]),
        extraArgs: a.rest,
      };
      if (input.dryRun) {
        const plan = planBuildFor(config, input);
        return {
          data: { plan, executed: false },
          human: `[dry run] ${plan.display}\n  in ${plan.cwd}`,
        };
      }
      ctx.progress(`$ ${planBuildFor(config, input).display}`);
      const data = await build(config, input, {
        inherit: !ctx.json,
        onOutput: ctx.raw,
        signal: ctx.signal,
      });
      return { data, human: "" };
    },
  },
];

export const projectCommands: Command[] = [
  {
    path: ["project", "create"],
    summary: "Create a new project from the Adobe AEM project archetype",
    options: {
      title: { type: "string", value: "text", description: 'Project title, e.g. "My Site"' },
      package: {
        type: "string",
        value: "name",
        description: 'Java package suffix, e.g. "mysite" (used as com.mysite)',
      },
      dir: {
        type: "string",
        value: "dir",
        description: "Parent directory (default: working directory)",
      },
      "dry-run": { type: "boolean", description: "Print the command instead of running it" },
    },
    async run(ctx, a) {
      const title = str(a.values.title);
      const pkg = str(a.values.package);
      if (!title || !pkg) {
        throw new AemError("USAGE", "--title and --package are required.");
      }
      const { config } = loadFor(ctx);
      const data = await createProject(
        config,
        {
          title,
          package: pkg,
          dir: path.resolve(ctx.cwd, str(a.values.dir) ?? "."),
          dryRun: bool(a.values["dry-run"]),
        },
        { inherit: !ctx.json, onOutput: ctx.raw, signal: ctx.signal },
      );
      return {
        data,
        human: data.executed
          ? `Created ${path.join(data.dir, pkg)}`
          : `[dry run] ${data.plan.display}`,
      };
    },
  },
];

function renderDoctor(r: DoctorReport, ctx: { style: Style }): string {
  const s = ctx.style;
  const mark = { ok: s.green("✔"), warn: s.yellow("!"), fail: s.red("✖") };
  const lines = r.checks.map(
    (c) => `${mark[c.status]} ${c.message}${c.hint ? `\n    ${s.dim(c.hint)}` : ""}`,
  );
  lines.push("", r.ok ? s.green("No blocking problems found.") : s.red("Problems found."));
  return lines.join("\n");
}

export const doctorCommands: Command[] = [
  {
    path: ["doctor"],
    summary: "Check Java, Maven, config, disk space and instances",
    async run(ctx) {
      let report: DoctorReport;
      try {
        const { config, sources } = loadFor(ctx);
        report = await doctor(config, { configSources: sources, env: ctx.env });
      } catch (e) {
        const err = toAemError(e);
        if (!["CONFIG_INVALID", "CONFIG_UNREADABLE"].includes(err.code)) {
          throw err;
        }
        report = {
          ok: false,
          checks: [
            {
              id: "config",
              status: "fail",
              message: err.message,
              ...(err.hint ? { hint: err.hint } : {}),
            },
          ],
        };
      }
      return {
        data: report,
        human: renderDoctor(report, ctx),
        ...(report.ok
          ? {}
          : { error: new AemError("CONFIG_INVALID", "doctor found blocking problems.") }),
      };
    },
  },
];

export const configCommands: Command[] = [
  {
    path: ["config", "show"],
    summary: "Print the fully resolved configuration",
    async run(ctx) {
      const { config, sources } = loadFor(ctx);
      return {
        data: { config, selectedSdk: config.selectedSdk ?? null, sources },
        human: JSON.stringify(config, null, 2),
      };
    },
  },
  {
    path: ["config", "path"],
    summary: "Print the config files in use",
    async run(ctx) {
      const { sources } = loadFor(ctx);
      return { data: { sources }, human: sources.join("\n") || "(none; using defaults)" };
    },
  },
  {
    path: ["config", "validate"],
    summary: "Validate the configuration (exit 3 if invalid)",
    async run(ctx) {
      const { sources, unknownKeys } = loadFor(ctx);
      return {
        data: { valid: true, sources, unknownKeys },
        human: unknownKeys.length
          ? `Configuration is valid. Ignored settings this version does not know (typos, or written by a newer aemkit): ${unknownKeys.join(", ")}`
          : "Configuration is valid.",
      };
    },
  },
  {
    path: ["config", "schema"],
    summary: "Print the JSON Schema for aem.config.json",
    async run() {
      const schema = configJsonSchema();
      return { data: schema, human: JSON.stringify(schema, null, 2) };
    },
  },
  {
    path: ["config", "init"],
    summary: `Create ${CONFIG_FILE_NAME} in the working directory`,
    options: {
      force: { type: "boolean", description: "Overwrite an existing file" },
      "no-schema": {
        type: "boolean",
        description: `Do not write ${SCHEMA_FILE_NAME} (editor completion and validation) next to the config`,
      },
    },
    async run(ctx, a) {
      const file = path.join(ctx.cwd, CONFIG_FILE_NAME);
      if (fs.existsSync(file) && !bool(a.values.force)) {
        throw new AemError("ALREADY_EXISTS", `${file} already exists.`, {
          hint: "Use --force to overwrite.",
        });
      }
      const withSchema = !bool(a.values["no-schema"]);
      const template = {
        ...(withSchema ? { $schema: `./${SCHEMA_FILE_NAME}` } : {}),
        sdk: {
          home: "~/aem-sdk",
          java: { version: 21 },
          instances: {
            author: { port: 4502, debugPort: 5005 },
            publish: { port: 4503, debugPort: 5006 },
          },
        },
      };
      fs.writeFileSync(file, JSON.stringify(template, null, 2) + "\n");
      // The schema ships with the CLI, so a local copy always matches the installed version.
      const schemaFile = path.join(ctx.cwd, SCHEMA_FILE_NAME);
      if (withSchema) {
        fs.writeFileSync(schemaFile, JSON.stringify(configJsonSchema(), null, 2) + "\n");
      }
      return {
        data: { file, ...(withSchema ? { schemaFile } : {}) },
        human: `Wrote ${file}${withSchema ? ` and ${schemaFile}` : ""}`,
      };
    },
  },
];

export const agentCommands: Command[] = [
  {
    path: ["agent", "install"],
    summary:
      "Copy example Claude Code skills for the aem MCP server into .claude/skills (never overwrites)",
    options: {
      dir: {
        type: "string",
        value: "dir",
        description: "Project directory (default: the working directory)",
      },
      skill: {
        type: "string",
        multiple: true,
        value: "name",
        description: "Only this skill (repeatable); see `aem agent list`",
      },
      "dry-run": { type: "boolean", description: "Show what would be created, change nothing" },
    },
    async run(ctx, a) {
      const dir = path.resolve(ctx.cwd, str(a.values.dir) ?? ".");
      const r = installAgentFiles(dir, {
        only: list(a.values.skill),
        dryRun: bool(a.values["dry-run"]),
      });
      const label = {
        created: "created",
        exists: "exists (left alone)",
        "would-create": "would create",
      };
      return {
        data: { dir, files: r },
        human: r.map((f) => `${label[f.action]}  ${path.relative(dir, f.path)}`).join("\n"),
      };
    },
  },
  {
    path: ["agent", "list"],
    summary: "List the example Claude Code skills",
    async run() {
      const files = AGENT_FILES.map(({ name, summary, path: p }) => ({ name, summary, path: p }));
      return {
        data: { skills: files },
        human: files.map((f) => `${f.name}  ${f.summary}`).join("\n"),
      };
    },
  },
];
