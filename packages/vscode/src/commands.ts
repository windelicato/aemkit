import * as os from "node:os";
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
  sdkUpdate,
  nextFreePort,
  addSdk,
  instanceRename,
  removeSdk,
  renameSdk,
  setInstanceColor,
  setSdkColor,
  editSdkEnv,
  setDefaultSdk,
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
import { pickColor } from "./tags";
import { shellKind, terminalCommandLine, validateInstanceName, validatePort } from "./model";
import { pickRemoteEnvironment, pullFrom, secretKey } from "./remote";
import { activeFolder, configFileSetting, sdkOf, loadForWorkspace, reportError } from "./state";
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
  if (node?.kind === "sdk") {
    return selectInstances(config); // the whole SDK: all of its instances
  }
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
    opts: { skipTests?: boolean; fast?: boolean; noProfile?: boolean },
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
  // From the explorer a Uri, from the Maven Modules view a module node, else the active file/folder.
  const buildTarget = (arg: unknown): string | undefined =>
    (arg as ModuleNode | undefined)?.mod?.dir ?? fileTarget(arg);
  reg(
    "build",
    safe((arg?: unknown) => runBuild(buildTarget(arg), {})),
  );
  reg(
    "buildSkipTests",
    safe((arg?: unknown) => runBuild(buildTarget(arg), { skipTests: true })),
  );
  reg(
    "buildFast",
    safe((arg?: unknown) => runBuild(buildTarget(arg), { fast: true })),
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
    safe(async (arg?: unknown) => {
      const { config } = loadForWorkspace();
      const plan = planBuildFor(config, { cwd: buildTarget(arg) ?? "", dryRun: true });
      void vscode.window.showInformationMessage(`${plan.display}  (in ${plan.cwd})`);
    }),
  );

  // SDKs are also environments (local@<sdk>), so changing them refreshes both views.
  const refreshSdks = () => {
    instances.refresh();
    void vscode.commands.executeCommand("aemkit.refreshEnvironments");
  };

  // ---- SDK / instances ----
  reg(
    "instanceAdd",
    safe(async (arg?: unknown) => {
      let sdk = sdkOf(arg);
      if (!sdk) {
        const names = Object.keys(loadForWorkspace().config.sdk.installs);
        sdk =
          names.length > 1
            ? await vscode.window.showQuickPick(names, {
                placeHolder: "Add the instance to which SDK?",
              })
            : names[0];
        if (!sdk) {
          return;
        }
      }
      const { config, cwd } = loadForWorkspace(sdk);
      const used = (key: "port" | "debugPort") =>
        Object.values(config.sdk.instances).flatMap((i) => (i[key] ? [i[key] as number] : []));
      const allPorts = [...used("port"), ...used("debugPort")];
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
        value: String(nextFreePort(config)),
        validateInput: (v) => validatePort(v.trim(), allPorts),
        ignoreFocusOut: true,
      });
      if (!port) {
        return;
      }
      const debugPort = await vscode.window.showInputBox({
        title: "Add instance: debug port",
        prompt: "The JVM debug port used by Start (Debug)",
        value: String(nextFreePort(config, "debug")),
        validateInput: (v) => validatePort(v.trim(), [...allPorts, Number(port)]),
        ignoreFocusOut: true,
      });
      if (!debugPort) {
        return;
      }
      const r = addInstance(
        { name: name.trim(), port: Number(port), debugPort: Number(debugPort), sdk },
        { cwd, env: process.env, file: configFileSetting() },
      );
      refreshSdks();
      const pick = await vscode.window.showInformationMessage(
        `Added instance "${r.instance.name}" to ${r.file}. It has no SDK yet.`,
        "Install SDK…",
      );
      if (pick === "Install SDK…") {
        await vscode.commands.executeCommand("aemkit.sdkInstall", { sdk });
      }
    }),
  );

  reg(
    "add",
    safe(async () => {
      const hasSdk = Object.keys(loadForWorkspace().config.sdk.installs).length > 0;
      const pick = await vscode.window.showQuickPick(
        [
          {
            label: "$(server) Add SDK…",
            description: "a named SDK with its own directory",
            id: "aemkit.sdkAdd",
          },
          ...(hasSdk
            ? [
                {
                  label: "$(add) Add instance…",
                  description: "another author or publish in an SDK",
                  id: "aemkit.instanceAdd",
                },
              ]
            : []),
        ],
        { placeHolder: "Add" },
      );
      if (pick) {
        await vscode.commands.executeCommand(pick.id);
      }
    }),
  );

  reg(
    "sdkAdd",
    safe(async () => {
      const { config, cwd } = loadForWorkspace();
      const existing = Object.keys(config.sdk.installs);
      const name = (
        await vscode.window.showInputBox({
          title: "Add SDK: name",
          prompt:
            "A short name, for example the project or the SDK version (my-site, 2026.11). Commands and the view use it.",
          validateInput: (v) =>
            !/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(v.trim())
              ? "1-32 letters, digits, . _ - (starting with a letter or digit)."
              : existing.includes(v.trim())
                ? "An SDK with this name already exists."
                : undefined,
          ignoreFocusOut: true,
        })
      )?.trim();
      if (!name) {
        return;
      }
      const how = await vscode.window.showQuickPick(
        [
          {
            label: "$(folder-opened) Use an existing SDK folder…",
            description: "already installed; its instances and ports are picked up",
            existing: true,
          },
          {
            label: "$(new-folder) Create a new directory",
            description: `default ~/aem-sdk/${name}`,
            existing: false,
          },
        ],
        { title: `Add SDK "${name}"`, placeHolder: "Where are its instances?" },
      );
      if (!how) {
        return;
      }
      const home = how.existing
        ? (
            await vscode.window.showOpenDialog({
              canSelectFolders: true,
              canSelectFiles: false,
              canSelectMany: false,
              openLabel: "Use this SDK folder",
              title: "The folder that holds the author and publish directories",
              defaultUri: vscode.Uri.file(os.homedir()),
            })
          )?.[0]?.fsPath
        : await vscode.window.showInputBox({
            title: "Add SDK: directory",
            prompt: "A fresh directory for this SDK's instances",
            value: `~/aem-sdk/${name}`,
            ignoreFocusOut: true,
          });
      if (!home) {
        return;
      }
      const scope = vscode.workspace.workspaceFolders?.length
        ? await vscode.window.showQuickPick(
            [
              { label: "Every project", description: "your user config", value: "user" as const },
              {
                label: "This project only",
                description: CONFIG_FILE_NAME,
                value: "project" as const,
              },
            ],
            { placeHolder: "Where should this SDK be available?" },
          )
        : { value: "user" as const };
      if (!scope) {
        return;
      }
      const r = addSdk(
        { name, home, scope: scope.value },
        { cwd, env: process.env, file: configFileSetting() },
      );
      refreshSdks();
      const list = Object.entries(r.sdk.instances)
        .map(([n, i]) => `${n} :${i.port}`)
        .join(", ");
      const installed = r.discovered;
      const pick = await vscode.window.showInformationMessage(
        installed
          ? `Added SDK "${name}" with the instances it already has: ${list}.`
          : r.homeExists
            ? `Added SDK "${name}" (${list}). No installed instances were found in ${r.sdk.home}; install the SDK there, or check the folder.`
            : `Added SDK "${name}" (${list}). ${r.sdk.home} does not exist yet; installing the SDK creates it.`,
        ...(installed ? [] : ["Install SDK…"]),
      );
      if (pick === "Install SDK…") {
        await vscode.commands.executeCommand("aemkit.sdkInstall", { sdk: name });
      }
    }),
  );

  reg(
    "sdkRemove",
    safe(async (arg?: unknown) => {
      const sdk = sdkOf(arg);
      if (!sdk) {
        return;
      }
      const sure = await vscode.window.showWarningMessage(
        `Remove SDK "${sdk}" from the config?`,
        {
          modal: true,
          detail:
            "Only the config entry goes. The files in its directory are kept, and any running instance keeps running until you stop it.",
        },
        "Remove",
      );
      if (sure === "Remove") {
        const { cwd } = loadForWorkspace();
        removeSdk(sdk, { cwd, env: process.env, file: configFileSetting() });
        refreshSdks();
      }
    }),
  );

  reg(
    "rename",
    safe(async (arg?: unknown) => {
      const node = arg as { kind?: string; sdk?: string; status?: InstanceStatus } | undefined;
      const { config, cwd } = loadForWorkspace(node?.sdk);
      const opts = { cwd, env: process.env, file: configFileSetting() };
      if (node?.kind === "sdk" && node.sdk === "default" && process.env.AEM_SDK_HOME) {
        // This SDK comes from the AEM_SDK_HOME environment variable, so there is no config entry to rename.
        const name = (
          await vscode.window.showInputBox({
            title: "Save the SDK from AEM_SDK_HOME under a name",
            prompt: `Adds an SDK for ${process.env.AEM_SDK_HOME} to your config and makes it the default. Afterwards remove AEM_SDK_HOME from your shell profile so "default" disappears.`,
            validateInput: (v) =>
              !/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(v.trim())
                ? "1-32 letters, digits, . _ - (starting with a letter or digit)."
                : Object.keys(config.sdk.installs).includes(v.trim())
                  ? "An SDK with this name already exists."
                  : undefined,
          })
        )?.trim();
        if (name) {
          const author = config.sdk.instances.author;
          addSdk(
            {
              name,
              home: process.env.AEM_SDK_HOME,
              ...(author ? { port: author.port, debugPort: author.debugPort } : {}),
            },
            opts,
          );
          setDefaultSdk(name, opts);
          refreshSdks();
          void vscode.window.showInformationMessage(
            `Saved "${name}". Remove AEM_SDK_HOME from your shell profile (and restart VS Code) to drop the old "default" entry.`,
          );
        }
      } else if (node?.kind === "instance" && node.status) {
        const old = node.status.name;
        const name = (
          await vscode.window.showInputBox({
            title: `Rename instance "${old}"`,
            prompt: "Its directory is renamed too, so it must be stopped.",
            value: old,
            validateInput: (v) =>
              v.trim() === old
                ? undefined
                : validateInstanceName(v.trim(), Object.keys(config.sdk.instances)),
          })
        )?.trim();
        if (name && name !== old) {
          await instanceRename(config, { from: old, to: name }, opts);
          refreshSdks();
        }
      } else if (node?.kind === "sdk" && node.sdk) {
        const old = node.sdk;
        const name = (
          await vscode.window.showInputBox({
            title: `Rename SDK "${old}"`,
            prompt: "Only the name changes; the directory stays where it is.",
            value: old,
            validateInput: (v) =>
              !/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(v.trim())
                ? "1-32 letters, digits, . _ - (starting with a letter or digit)."
                : v.trim() !== old && Object.keys(config.sdk.installs).includes(v.trim())
                  ? "An SDK with this name already exists."
                  : undefined,
          })
        )?.trim();
        if (name && name !== old) {
          renameSdk(old, name, opts);
          refreshSdks();
        }
      }
    }),
  );

  reg(
    "setColor",
    safe(async (arg?: unknown) => {
      const node = arg as { kind?: string; sdk?: string; status?: InstanceStatus } | undefined;
      const { cwd } = loadForWorkspace(node?.sdk);
      const opts = { cwd, env: process.env, file: configFileSetting() };
      if (node?.kind === "instance" && node.status) {
        const color = await pickColor(`Colour for ${node.status.name}`, node.status.color);
        if (color !== undefined) {
          setInstanceColor(node.sdk, node.status.name, (color ?? undefined) as never, opts);
        }
      } else if (node?.kind === "sdk" && node.sdk) {
        const color = await pickColor(`Colour for ${node.sdk}`);
        if (color !== undefined) {
          setSdkColor(node.sdk, (color ?? undefined) as never, opts);
        }
      }
      refreshSdks();
    }),
  );

  reg(
    "sdkEnv",
    safe(async (arg?: unknown) => {
      const node = arg as { kind?: string; sdk?: string; statuses?: InstanceStatus[] } | undefined;
      const sdk = sdkOf(arg);
      if (!sdk) {
        return;
      }
      const { cwd } = loadForWorkspace(sdk);
      const opts = { cwd, env: process.env, file: configFileSetting() };
      const edit = (e: Parameters<typeof editSdkEnv>[1]) => editSdkEnv(sdk, e, opts);
      let changed = false;
      for (;;) {
        const fresh = loadForWorkspace(sdk).config;
        const def = fresh.sdk.installs[sdk];
        const vars = def?.env ?? {};
        const picks: (vscode.QuickPickItem & { act: string; name?: string })[] = [
          { label: "$(add) Add variable…", act: "add" },
          { label: "$(file) Variables file…", description: def?.envFile ?? "none", act: "file" },
          ...Object.entries(vars).map(([name, value]) => ({
            label: name,
            description: value,
            act: "edit",
            name,
          })),
          { label: "$(check) Done", act: "done" },
        ];
        const pick = await vscode.window.showQuickPick(picks, {
          title: `Environment variables of ${sdk} (applied when instances start)`,
          placeHolder: "Pick a variable to change or remove",
        });
        if (!pick || pick.act === "done") {
          break;
        }
        if (pick.act === "add") {
          const name = await vscode.window.showInputBox({
            prompt: "Variable name",
            validateInput: (v) =>
              /^[A-Za-z_][A-Za-z0-9_]*$/.test(v) ? undefined : "Letters, digits and _ only",
          });
          if (!name) {
            continue;
          }
          const value = await vscode.window.showInputBox({ prompt: `Value of ${name}` });
          if (value !== undefined) {
            edit({ set: { [name]: value } });
            changed = true;
          }
        } else if (pick.act === "file") {
          const file = await vscode.window.showInputBox({
            prompt:
              "Dotenv file (NAME=value per line), relative to the SDK directory; empty to stop using one",
            value: def?.envFile ?? "",
          });
          if (file !== undefined) {
            edit({ envFile: file.trim() });
            changed = true;
          }
        } else if (pick.name) {
          const what = await vscode.window.showQuickPick(["Change value", "Remove"], {
            title: pick.name,
          });
          if (what === "Remove") {
            edit({ unset: [pick.name] });
            changed = true;
          } else if (what) {
            const value = await vscode.window.showInputBox({
              prompt: `Value of ${pick.name}`,
              value: vars[pick.name],
            });
            if (value !== undefined) {
              edit({ set: { [pick.name]: value } });
              changed = true;
            }
          }
        }
      }
      refreshSdks();
      const anyRunning = (node?.statuses ?? []).some((s) => s.state === "running");
      if (changed && anyRunning) {
        const go = await vscode.window.showInformationMessage(
          `Variables are read when AEM starts. Restart ${sdk} now?`,
          "Restart",
          "Later",
        );
        if (go === "Restart") {
          await vscode.commands.executeCommand("aemkit.restart", node);
        }
      }
    }),
  );

  reg(
    "sdkUnuse",
    safe(async () => {
      const { cwd } = loadForWorkspace();
      setDefaultSdk(undefined, { cwd, env: process.env, file: configFileSetting() });
      refreshSdks();
    }),
  );

  reg(
    "sdkUse",
    safe(async (arg?: unknown) => {
      const sdk = sdkOf(arg);
      if (!sdk) {
        return;
      }
      const { cwd } = loadForWorkspace();
      setDefaultSdk(sdk, { cwd, env: process.env, file: configFileSetting() });
      refreshSdks();
    }),
  );

  reg("sdkDownload", async () => {
    await vscode.env.openExternal(vscode.Uri.parse(SDK_DOWNLOADS_URL));
  });

  reg(
    "sdkInstall",
    safe(async (arg?: unknown) => {
      const sdk = sdkOf(arg);
      let { config } = loadForWorkspace(sdk);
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
      ({ config } = loadForWorkspace(sdk));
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

  reg(
    "sdkUpdate",
    safe(async (arg?: unknown) => {
      const sdk = sdkOf(arg);
      const { config } = loadForWorkspace(sdk);
      const pickFile = async (label: string, exts: string[], optional = false) => {
        const r = await vscode.window.showOpenDialog({
          canSelectMany: false,
          openLabel: label,
          title: label + (optional ? " (Esc to skip)" : ""),
          filters: { Archives: exts },
        });
        return r?.[0]?.fsPath;
      };
      const quickstart = await pickFile("Select the NEW AEM SDK quickstart .zip", ["zip", "jar"]);
      if (!quickstart) {
        return;
      }
      const forms = await pickFile("Select the new Forms add-on .zip", ["zip", "far"], true);
      const ok = await vscode.window.showWarningMessage(
        `Update ${config.selectedSdk ?? "the SDK"} from ${path.basename(quickstart)}? The old jar is kept in each instance's .aemkit/previous folder. The instances must be stopped.`,
        { modal: true },
        "Update",
      );
      if (ok !== "Update") {
        return;
      }
      const node = arg as { statuses?: InstanceStatus[] } | undefined;
      const running = (node?.statuses ?? []).filter(
        (s) => (s.state === "running" || s.state === "starting") && s.managed,
      );
      if (running.length) {
        const stop = await vscode.window.showWarningMessage(
          `${running.map((s) => s.name).join(", ")} must be stopped before updating. Stop now? (Start them again afterwards.)`,
          { modal: true },
          "Stop and Update",
        );
        if (stop !== "Stop and Update") {
          return;
        }
        await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: "Stopping AEM" },
          async () => {
            throwIfFailed(await instanceStop(config, { names: running.map((s) => s.name) }, {}));
          },
        );
      }
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Updating AEM SDK" },
        async (progress) => {
          await sdkUpdate(config, {
            quickstart,
            forms,
            onProgress: (m) => (output.appendLine(m), progress.report({ message: m })),
          });
        },
      );
      instances.refresh();
      void vscode.window.showInformationMessage(
        "AEM SDK updated. AEM upgrades the repository the next time an instance starts.",
      );
    }),
  );

  async function start(arg: unknown, debug: boolean): Promise<void> {
    const { config } = loadForWorkspace(sdkOf(arg));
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
      const { config } = loadForWorkspace(sdkOf(arg));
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
      const { config } = loadForWorkspace(sdkOf(arg));
      const node = arg as { kind?: string; statuses?: InstanceStatus[] } | undefined;
      const running = new Set(
        (node?.statuses ?? [])
          .filter((s) => s.state === "running" || s.state === "starting")
          .map((s) => s.name),
      );
      const targets = (await pickInstances(arg, config, "Restart which instance(s)?")).filter(
        (t) => node?.kind !== "sdk" || running.has(t.name),
      );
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
      const { config } = loadForWorkspace(sdkOf(arg));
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
      const { config } = loadForWorkspace(sdkOf(arg));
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
      const { config, sources } = loadForWorkspace(sdkOf(arg));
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
          return loadForWorkspace(sdkOf(arg));
        } catch {
          return { sources: [] as string[], cwd: activeFolder()?.uri.fsPath ?? "" };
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
        await vscode.commands.executeCommand("aemkit.createConfig");
      }
    }),
  );

  reg("createConfig", () => vscode.commands.executeCommand("aemkit.sdkAdd"));

  reg("refresh", () => {
    instances.refresh();
    modules.refresh();
    void vscode.commands.executeCommand("aemkit.refreshEnvironments");
  });
}
