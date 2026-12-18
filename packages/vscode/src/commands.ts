import * as path from "node:path";
import * as vscode from "vscode";
import {
  AemError,
  CONFIG_FILE_NAME,
  doctor,
  failureOf,
  followLog,
  SDK_DOWNLOADS_URL,
  addInstance,
  installSdk,
  nextFreePort,
  setupProjectSdk,
  suggestPorts,
  instanceLogFiles,
  instanceRestart,
  instanceStart,
  instanceStop,
  instanceUrl,
  jcrPathFromFile,
  layout,
  assertMavenAvailable,
  planBuildFor,
  planCreateProject,
  selectInstances,
  type Config,
  type Follower,
  type InstanceConfig,
  type InstanceStatus,
  type MultiResult,
} from "@aemkit/core";
import { shellKind, terminalCommandLine, validateInstanceName, validatePort } from "./model";
import { pickRemoteEnvironment, pullFrom, secretKey } from "./remote";
import {
  activeFolder,
  configFileSetting,
  cwdOf,
  loadForWorkspace,
  portsUsedElsewhere,
  reportError,
} from "./state";
import type { InstancesProvider, ModuleNode, ModulesProvider } from "./tree";

interface Deps {
  context: vscode.ExtensionContext;
  instances: InstancesProvider;
  modules: ModulesProvider;
}

/** Wraps a command so failures become messages (never unhandled rejections). */
function safe<A extends unknown[]>(fn: (...a: A) => Promise<unknown> | unknown) {
  return async (...a: A): Promise<void> => {
    try {
      await fn(...a);
    } catch (e) {
      await reportError(e);
    }
  };
}

function throwIfFailed(r: MultiResult<unknown>): void {
  const err = failureOf(r);
  if (err) {
    throw err;
  }
}

/** Tree-view commands receive the clicked node; palette invocations get nothing and fall back to a picker. */
async function pickInstances(
  arg: unknown,
  config: Config,
  placeHolder: string,
  many = true,
): Promise<InstanceConfig[]> {
  const node = arg as { kind?: string; status?: InstanceStatus } | undefined;
  if (node?.kind === "instance" && node.status) {
    return selectInstances(config, [node.status.name]);
  }
  const all = selectInstances(config);
  if (all.length <= 1) {
    return all;
  }
  const picked = await vscode.window.showQuickPick(
    all.map((i) => ({ label: i.name, description: `:${i.port}`, inst: i })),
    { canPickMany: many, placeHolder },
  );
  return !picked ? [] : (Array.isArray(picked) ? picked : [picked]).map((p) => p.inst);
}

const fileTarget = (arg: unknown): string | undefined =>
  arg instanceof vscode.Uri
    ? arg.fsPath
    : (vscode.window.activeTextEditor?.document.uri.fsPath ?? activeFolder()?.uri.fsPath);

export function registerCommands({ context, instances, modules }: Deps): void {
  const reg = (id: string, fn: (...a: never[]) => unknown) =>
    context.subscriptions.push(
      vscode.commands.registerCommand(`aemkit.${id}`, fn as (...a: unknown[]) => unknown),
    );
  const logs = new Map<string, { channel: vscode.OutputChannel; follower: Follower }>();
  context.subscriptions.push({
    dispose: () => logs.forEach((l) => (l.follower.stop(), l.channel.dispose())),
  });
  const output = vscode.window.createOutputChannel("AEM");
  context.subscriptions.push(output);

  // ---- Maven ----
  async function runBuild(
    target: string | undefined,
    opts: { skipTests?: boolean; noProfile?: boolean },
  ): Promise<void> {
    const { config } = loadForWorkspace();
    if (!target) {
      throw new AemError("NO_PROJECT", "Open a folder containing an AEM Maven project.");
    }
    const plan = planBuildFor(config, { cwd: target, ...opts });
    assertMavenAvailable(plan); // a task or terminal would only fail with "command not found"
    if (
      vscode.workspace.getConfiguration("aem").get<string>("build.runIn", "task") === "terminal"
    ) {
      // The user's own terminal: type the command into it (a new one if none is open).
      const term =
        vscode.window.activeTerminal ??
        vscode.window.createTerminal({ name: "AEM Maven", cwd: plan.cwd });
      const shellPath =
        (term.creationOptions as vscode.TerminalOptions).shellPath ?? vscode.env.shell;
      term.show(true);
      term.sendText(terminalCommandLine(shellKind(shellPath), plan.cwd, plan.command, plan.args));
      return;
    }
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(plan.cwd));
    const task = new vscode.Task(
      { type: "aemkit-maven", module: plan.module.path },
      folder ?? vscode.TaskScope.Workspace,
      `Maven: ${plan.module.artifactId}`,
      "AEM",
      // ShellQuoting.Strong lets VS Code quote each argument correctly for the user's shell (bash, zsh, pwsh, cmd).
      new vscode.ShellExecution(
        { value: plan.command, quoting: vscode.ShellQuoting.Strong },
        plan.args.map((value) => ({ value, quoting: vscode.ShellQuoting.Strong })),
        { cwd: plan.cwd },
      ),
    );
    task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, clear: true };
    await vscode.tasks.executeTask(task);
  }
  reg(
    "build",
    safe((uri?: vscode.Uri) => runBuild(fileTarget(uri), {})),
  );
  reg(
    "buildSkipTests",
    safe((uri?: vscode.Uri) => runBuild(fileTarget(uri), { skipTests: true })),
  );
  reg(
    "buildModule",
    safe(async (node?: ModuleNode) => {
      if (node?.mod) {
        return runBuild(node.mod.dir, {});
      }
      const project = modules.project();
      if (!project) {
        throw new AemError("NO_PROJECT", "No Maven project found in this workspace.");
      }
      const pick = await vscode.window.showQuickPick(
        project.all().map((m) => ({ label: m.artifactId, description: m.profile, dir: m.dir })),
        { placeHolder: "Module to build" },
      );
      if (pick) {
        await runBuild(pick.dir, {});
      }
    }),
  );
  reg(
    "dryRunBuild",
    safe(async (uri?: vscode.Uri) => {
      const { config } = loadForWorkspace();
      const plan = planBuildFor(config, { cwd: fileTarget(uri) ?? "", dryRun: true });
      void vscode.window.showInformationMessage(`${plan.display}  (in ${plan.cwd})`);
    }),
  );

  // ---- SDK / instances ----
  reg(
    "instanceAdd",
    safe(async (arg?: unknown) => {
      const { config, cwd } = loadForWorkspace(cwdOf(arg));
      const used = (key: "port" | "debugPort") =>
        Object.values(config.sdk.instances).flatMap((i) => (i[key] ? [i[key] as number] : []));
      // Other projects' SDKs may be running at the same time, so their ports count as taken.
      const elsewhere = portsUsedElsewhere(cwd);
      const allPorts = [...used("port"), ...used("debugPort"), ...elsewhere];
      const name = await vscode.window.showInputBox({
        title: "Add instance: name",
        prompt: "A name for the new local instance, for example author2 or publish-eu",
        validateInput: (v) => validateInstanceName(v.trim(), Object.keys(config.sdk.instances)),
        ignoreFocusOut: true,
      });
      if (!name) {
        return;
      }
      const port = await vscode.window.showInputBox({
        title: "Add instance: HTTP port",
        prompt: "The port the instance will listen on",
        value: String(nextFreePort(config, "http", elsewhere)),
        validateInput: (v) => validatePort(v.trim(), allPorts),
        ignoreFocusOut: true,
      });
      if (!port) {
        return;
      }
      const debugPort = await vscode.window.showInputBox({
        title: "Add instance: debug port",
        prompt: "The JVM debug port used by Start (Debug)",
        value: String(nextFreePort(config, "debug", elsewhere)),
        validateInput: (v) => validatePort(v.trim(), [...allPorts, Number(port)]),
        ignoreFocusOut: true,
      });
      if (!debugPort) {
        return;
      }
      const r = addInstance(
        { name: name.trim(), port: Number(port), debugPort: Number(debugPort) },
        { cwd, env: process.env, file: configFileSetting() },
      );
      instances.refresh();
      const pick = await vscode.window.showInformationMessage(
        `Added instance "${r.instance.name}" to ${r.file}. It has no SDK yet.`,
        "Install SDK…",
      );
      if (pick === "Install SDK…") {
        await vscode.commands.executeCommand("aemkit.sdkInstall", { cwd });
      }
    }),
  );

  reg("sdkDownload", async () => {
    await vscode.env.openExternal(vscode.Uri.parse(SDK_DOWNLOADS_URL));
  });

  reg(
    "sdkInstall",
    safe(async (arg?: unknown) => {
      const cwd = cwdOf(arg);
      let { config } = loadForWorkspace(cwd);
      if (!config.sdk.home) {
        throw new AemError("SDK_HOME_UNSET", "sdk.home is not set.", {
          hint: `Create ${CONFIG_FILE_NAME} first.`,
        });
      }
      const pickFile = async (label: string, exts: string[], optional = false) => {
        const r = await vscode.window.showOpenDialog({
          canSelectMany: false,
          openLabel: label,
          title: label + (optional ? " (Esc to skip)" : ""),
          filters: { Archives: exts },
        });
        return r?.[0]?.fsPath;
      };
      const quickstart = await pickFile("Select the AEM SDK quickstart .zip", ["zip", "jar"]);
      if (!quickstart) {
        return;
      }
      const forms = await pickFile("Select the Forms add-on .zip", ["zip", "far"], true);
      ({ config } = loadForWorkspace(cwd));
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Installing AEM SDK" },
        async (progress) => {
          await installSdk(config, {
            quickstart,
            forms,
            onProgress: (m) => (output.appendLine(m), progress.report({ message: m })),
          });
        },
      );
      instances.refresh();
      void vscode.window.showInformationMessage(
        "AEM SDK installed. Start an instance from the AEM view.",
      );
    }),
  );

  async function start(arg: unknown, debug: boolean): Promise<void> {
    const { config } = loadForWorkspace(cwdOf(arg));
    const targets = await pickInstances(arg, config, "Start which instance(s)?");
    if (!targets.length) {
      return;
    }
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Starting AEM ${targets.map((t) => t.name).join(", ")}`,
        cancellable: true,
      },
      async (progress, token) => {
        const ac = new AbortController();
        token.onCancellationRequested(() => ac.abort());
        const r = await instanceStart(
          config,
          { names: targets.map((t) => t.name), debug, wait: true },
          {
            onProgress: (m) => (output.appendLine(m), progress.report({ message: m })),
            signal: ac.signal,
          },
        );
        instances.refresh();
        throwIfFailed(r);
        void vscode.window.showInformationMessage(
          `AEM ${targets.map((t) => t.name).join(", ")} ready at ${targets.map((t) => instanceUrl(t)).join(", ")}`,
        );
      },
    );
  }
  reg(
    "start",
    safe((arg?: unknown) => start(arg, false)),
  );
  reg(
    "startDebug",
    safe((arg?: unknown) => start(arg, true)),
  );

  reg(
    "stop",
    safe(async (arg?: unknown) => {
      const { config } = loadForWorkspace(cwdOf(arg));
      const targets = await pickInstances(arg, config, "Stop which instance(s)?");
      if (!targets.length) {
        return;
      }
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Stopping AEM ${targets.map((t) => t.name).join(", ")}`,
        },
        async (progress) => {
          const r = await instanceStop(
            config,
            { names: targets.map((t) => t.name) },
            { onProgress: (m) => progress.report({ message: m }) },
          );
          instances.refresh();
          throwIfFailed(r);
        },
      );
    }),
  );

  reg(
    "restart",
    safe(async (arg?: unknown) => {
      const { config } = loadForWorkspace(cwdOf(arg));
      const targets = await pickInstances(arg, config, "Restart which instance(s)?");
      if (!targets.length) {
        return;
      }
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Restarting AEM ${targets.map((t) => t.name).join(", ")}`,
          cancellable: true,
        },
        async (progress, token) => {
          const ac = new AbortController();
          token.onCancellationRequested(() => ac.abort());
          const r = await instanceRestart(
            config,
            { names: targets.map((t) => t.name), wait: true },
            { onProgress: (m) => progress.report({ message: m }), signal: ac.signal },
          );
          instances.refresh();
          throwIfFailed(r);
        },
      );
    }),
  );

  reg(
    "logs",
    safe(async (arg?: unknown) => {
      const { config } = loadForWorkspace(cwdOf(arg));
      const [inst] = await pickInstances(arg, config, "Instance", false);
      if (!inst) {
        return;
      }
      const files = instanceLogFiles(config, inst);
      const file = await vscode.window.showQuickPick(
        files.length ? files : ["error.log", "stdout.log"],
        { placeHolder: `Log file for ${inst.name}` },
      );
      if (!file) {
        return;
      }
      const key = `${inst.name}/${file}`;
      let entry = logs.get(key);
      if (!entry) {
        const channel = vscode.window.createOutputChannel(`AEM ${inst.name}: ${file}`);
        const follower = followLog(
          path.join(layout(config, inst).logDir, file),
          (l) => channel.appendLine(l),
          { initialLines: 200 },
        );
        entry = { channel, follower };
        logs.set(key, entry);
      }
      entry.channel.show(true);
    }),
  );

  reg(
    "open",
    safe(async (arg?: unknown) => {
      const { config } = loadForWorkspace(cwdOf(arg));
      const [inst] = await pickInstances(arg, config, "Instance", false);
      if (inst) {
        await vscode.env.openExternal(vscode.Uri.parse(`${instanceUrl(inst)}/aem/start.html`));
      }
    }),
  );

  // ---- Project ----
  reg(
    "projectCreate",
    safe(async () => {
      const { config } = loadForWorkspace();
      const title = await vscode.window.showInputBox({
        prompt: "Project title",
        placeHolder: "My Site",
        ignoreFocusOut: true,
      });
      if (!title) {
        return;
      }
      const pkg = await vscode.window.showInputBox({
        prompt: "Java package (used as com.<package>)",
        placeHolder: "mysite",
        ignoreFocusOut: true,
        validateInput: (v) => {
          try {
            planCreateProject(config, { title, package: v });
            return undefined;
          } catch (e) {
            return (e as Error).message;
          }
        },
      });
      if (!pkg) {
        return;
      }
      const dest = await vscode.window.showOpenDialog({
        canSelectFolders: true,
        canSelectFiles: false,
        defaultUri: activeFolder()?.uri,
        openLabel: "Create project here",
      });
      if (!dest?.[0]) {
        return;
      }
      const plan = planCreateProject(config, { title, package: pkg });
      const task = new vscode.Task(
        { type: "aemkit-maven", create: pkg },
        vscode.TaskScope.Workspace,
        `Create ${pkg}`,
        "AEM",
        new vscode.ShellExecution(
          { value: plan.command, quoting: vscode.ShellQuoting.Strong },
          plan.args.map((value) => ({ value, quoting: vscode.ShellQuoting.Strong })),
          { cwd: dest[0].fsPath },
        ),
      );
      await vscode.tasks.executeTask(task);
    }),
  );

  // ---- Content ----
  reg(
    "setCredentials",
    safe(async () => {
      const name = await pickRemoteEnvironment("Store a secret for which environment?");
      if (!name) {
        return;
      }
      const type = loadForWorkspace().config.environments[name]?.auth.type;
      const kind =
        type === "basic"
          ? "password"
          : type === "oauth-s2s"
            ? "clientSecret"
            : type === "token"
              ? "token"
              : undefined;
      if (!kind) {
        void vscode.window.showInformationMessage(`"${name}" does not use a stored secret.`);
        return;
      }
      const value = await vscode.window.showInputBox({
        prompt: `${{ token: "Access token", password: "Password", clientSecret: "Client secret" }[kind]} for ${name}`,
        password: true,
        ignoreFocusOut: true,
      });
      if (value) {
        await context.secrets.store(secretKey(name, kind), value);
        void vscode.window.showInformationMessage(
          "Saved to VS Code secret storage (environment variables and the shared credentials file take precedence).",
        );
      }
    }),
  );
  reg(
    "contentPull",
    safe(() =>
      pullFrom(
        context,
        output,
        undefined,
        ((f) => (f && jcrPathFromFile(f)) || "")(
          vscode.window.activeTextEditor?.document.uri.fsPath,
        ),
      ),
    ),
  );
  reg(
    "contentPullFromFile",
    safe((uri?: vscode.Uri) =>
      pullFrom(
        context,
        output,
        undefined,
        jcrPathFromFile(uri?.fsPath ?? vscode.window.activeTextEditor?.document.uri.fsPath ?? "") ??
          "",
      ),
    ),
  );

  // ---- Diagnostics / config ----
  reg(
    "doctor",
    safe(async (arg?: unknown) => {
      const { config, sources } = loadForWorkspace(cwdOf(arg));
      const report = await doctor(config, { configSources: sources });
      output.clear();
      for (const c of report.checks) {
        output.appendLine(
          `${{ ok: "✔", warn: "!", fail: "✖" }[c.status]} ${c.message}${c.hint ? `\n    ${c.hint}` : ""}`,
        );
      }
      output.show(true);
      const fails = report.checks.filter((c) => c.status === "fail").length;
      void vscode.window.showInformationMessage(
        fails
          ? `AEM doctor: ${fails} problem(s). See the AEM output.`
          : "AEM doctor: no blocking problems.",
      );
    }),
  );

  reg(
    "openConfig",
    safe(async (arg?: unknown) => {
      const explicit = configFileSetting();
      const { sources, cwd } = (() => {
        try {
          return loadForWorkspace(cwdOf(arg));
        } catch {
          return { sources: [] as string[], cwd: cwdOf(arg) ?? activeFolder()?.uri.fsPath ?? "" };
        }
      })();
      const existing = explicit ?? sources.at(-1);
      if (existing) {
        await vscode.window.showTextDocument(vscode.Uri.file(path.resolve(cwd, existing)));
        return;
      }
      const choice = await vscode.window.showInformationMessage(
        `No ${CONFIG_FILE_NAME} found. Create one?`,
        "Create",
      );
      if (choice === "Create" && cwd) {
        await vscode.commands.executeCommand("aemkit.createConfig", { cwd });
      }
    }),
  );

  reg(
    "createConfig",
    safe(async (arg?: unknown) => {
      const cwd = cwdOf(arg) ?? activeFolder()?.uri.fsPath;
      if (!cwd) {
        throw new AemError("NO_PROJECT", "Open a folder first.");
      }
      // Each project gets its own SDK directory and ports, so several can run side by side.
      const home = await vscode.window.showInputBox({
        title: "Set up an AEM SDK for this project",
        prompt: "Directory for this project's SDK instances (sdk.home)",
        value: `~/aem-sdk/${path.basename(cwd)}`,
        ignoreFocusOut: true,
      });
      if (!home) {
        return;
      }
      const r = setupProjectSdk(
        { home, ports: suggestPorts(portsUsedElsewhere(cwd)) },
        { cwd, env: process.env },
      );
      instances.refresh();
      await vscode.window.showTextDocument(vscode.Uri.file(r.file));
    }),
  );

  reg("refresh", () => {
    instances.refresh();
    modules.refresh();
    void vscode.commands.executeCommand("aemkit.refreshEnvironments");
  });
}
