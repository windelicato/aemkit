import * as vscode from "vscode";
import { registerCliHelper } from "./cli-helper";
import { registerCommands } from "./commands";
import { EnvironmentsProvider, registerEnvironmentCommands } from "./environments";
import { registerTagDecorations } from "./tags";
import { InstancesProvider, ModulesProvider } from "./tree";

export function activate(context: vscode.ExtensionContext): void {
  registerTagDecorations(context);
  const instances = new InstancesProvider();
  const modules = new ModulesProvider();
  const instancesView = vscode.window.createTreeView("aemkit.instances", {
    treeDataProvider: instances,
  });
  const modulesView = vscode.window.createTreeView("aemkit.modules", { treeDataProvider: modules });
  const environments = new EnvironmentsProvider(context);
  const environmentsView = vscode.window.createTreeView("aemkit.environments", {
    treeDataProvider: environments,
    dragAndDropController: environments,
    canSelectMany: true,
  });
  instancesView.onDidChangeVisibility(
    (e) => instances.setVisible(e.visible),
    null,
    context.subscriptions,
  );
  instances.setVisible(instancesView.visible);

  // Reload when project/config files change.
  const watchers = ["**/pom.xml", "**/aem.config.json"].map((glob) => {
    const w = vscode.workspace.createFileSystemWatcher(glob);
    const poke = () => {
      modules.refresh();
      instances.refresh();
      environments.refresh();
    };
    w.onDidChange(poke);
    w.onDidCreate(poke);
    w.onDidDelete(poke);
    return w;
  });

  context.subscriptions.push(
    instances,
    instancesView,
    modulesView,
    environmentsView,
    ...watchers,
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("aem")) {
        instances.refresh();
        modules.refresh();
        environments.refresh();
      }
    }),
    vscode.window.onDidChangeActiveTextEditor(() => modules.refresh()),
  );
  registerCommands({ context, instances, modules });
  registerEnvironmentCommands(context, environments);
  registerCliHelper(context);
}

export function deactivate(): void {
  /* subscriptions are disposed by VS Code */
}
