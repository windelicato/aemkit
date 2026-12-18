import * as vscode from "vscode";
import { AemError, loadConfig, toAemError, type LoadedConfig } from "@aemkit/core";

/** The workspace folder AEM commands act on: the active editor's folder, else the first one. */
export function activeFolder(): vscode.WorkspaceFolder | undefined {
  const doc = vscode.window.activeTextEditor?.document.uri;
  return (
    (doc && vscode.workspace.getWorkspaceFolder(doc)) || vscode.workspace.workspaceFolders?.[0]
  );
}

/** The named SDK a tree node (or a command argument built from one) belongs to. */
export function sdkOf(arg: unknown): string | undefined {
  const sdk = (arg as { sdk?: unknown } | undefined)?.sdk;
  return typeof sdk === "string" && sdk ? sdk : undefined;
}

export function configFileSetting(): string | undefined {
  const v = vscode.workspace.getConfiguration("aem").get<string>("configFile", "").trim();
  return v || undefined;
}

/** Loads the config (same lookup as the CLI); `sdk` picks one of the named SDKs. Throws AemError. */
export function loadForWorkspace(sdk?: string): LoadedConfig & { cwd: string } {
  const cwd = activeFolder()?.uri.fsPath ?? process.cwd();
  const loaded = loadConfig({ cwd, file: configFileSetting(), sdk });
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
