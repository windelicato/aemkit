import * as vscode from "vscode";
import { AemError, loadConfig, toAemError, type LoadedConfig } from "@aemkit/core";

/** The workspace folder AEM commands act on: the active editor's folder, else the first one. */
export function activeFolder(): vscode.WorkspaceFolder | undefined {
  const doc = vscode.window.activeTextEditor?.document.uri;
  return (
    (doc && vscode.workspace.getWorkspaceFolder(doc)) || vscode.workspace.workspaceFolders?.[0]
  );
}

/** The project folder a tree node or command argument belongs to (set on nodes of multi-folder workspaces). */
export function cwdOf(arg: unknown): string | undefined {
  const cwd = (arg as { cwd?: unknown } | undefined)?.cwd;
  return typeof cwd === "string" && cwd ? cwd : undefined;
}

/** Ports claimed by the other workspace folders' SDKs, so a new instance or SDK doesn't collide. */
export function portsUsedElsewhere(cwd: string): number[] {
  const ports: number[] = [];
  for (const f of vscode.workspace.workspaceFolders ?? []) {
    if (f.uri.fsPath === cwd) {
      continue;
    }
    try {
      const { config } = loadConfig({ cwd: f.uri.fsPath, file: configFileSetting() });
      if (!config.sdk.home) {
        continue;
      }
      for (const i of Object.values(config.sdk.instances)) {
        ports.push(i.port, ...(i.debugPort ? [i.debugPort] : []));
      }
    } catch {
      // an unreadable config in another folder is not this command's problem
    }
  }
  return ports;
}

export function configFileSetting(): string | undefined {
  const v = vscode.workspace.getConfiguration("aem").get<string>("configFile", "").trim();
  return v || undefined;
}

/** Loads aem.config.json (same lookup as the CLI). Throws AemError. */
export function loadForWorkspace(cwdOverride?: string): LoadedConfig & { cwd: string } {
  const cwd = cwdOverride ?? activeFolder()?.uri.fsPath ?? process.cwd();
  const loaded = loadConfig({ cwd, file: configFileSetting() });
  // Editor settings win over the config files for the executables.
  const settings = vscode.workspace.getConfiguration("aem");
  const javaBin = settings.get<string>("java.bin", "").trim();
  const mavenBin = settings.get<string>("maven.bin", "").trim();
  if (javaBin) {
    loaded.config.sdk.java.bin = javaBin;
  }
  if (mavenBin) {
    loaded.config.maven.bin = mavenBin;
  }
  return { ...loaded, cwd };
}

/** Shows an error with a hint and a context-appropriate action button. */
export async function reportError(e: unknown): Promise<void> {
  const err = toAemError(e);
  const actions: { label: string; run: () => Thenable<unknown> }[] = [];
  if (
    err.code === "CONFIG_INVALID" ||
    err.code === "CONFIG_UNREADABLE" ||
    err.code === "SDK_HOME_UNSET"
  ) {
    actions.push({
      label: "Open Config",
      run: () => vscode.commands.executeCommand("aemkit.openConfig"),
    });
  }
  if (err.code === "NOT_INSTALLED") {
    actions.push({
      label: "Install SDK",
      run: () => vscode.commands.executeCommand("aemkit.sdkInstall"),
    });
  }
  if (err.code === "JAVA_NOT_FOUND" || err.code === "PORT_IN_USE") {
    actions.push({
      label: "Run Doctor",
      run: () => vscode.commands.executeCommand("aemkit.doctor"),
    });
  }
  const text = err.hint ? `${err.message} ${err.hint}` : err.message;
  const pick = await vscode.window.showErrorMessage(`AEM: ${text}`, ...actions.map((a) => a.label));
  await actions.find((a) => a.label === pick)?.run();
}

export function isAemError(e: unknown): e is AemError {
  return e instanceof AemError;
}
