import * as vscode from "vscode";
import {
  MavenProject,
  instanceList,
  toAemError,
  type InstanceStatus,
  type MavenModule,
} from "@aemkit/core";
import { describeInstance } from "./model";
import { activeFolder, loadForWorkspace } from "./state";

/** `cwd` is the project folder; every node carries it so commands act on the right project's SDK. */
type InstanceNode =
  | { kind: "project"; cwd: string; name: string }
  | { kind: "instance"; status: InstanceStatus; cwd: string }
  | { kind: "error"; message: string; cwd?: string }
  | {
      kind: "action";
      label: string;
      description: string;
      icon: string;
      command: string;
      cwd?: string;
    };

export class InstancesProvider implements vscode.TreeDataProvider<InstanceNode>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private timer?: NodeJS.Timeout;
  private busy = false;
  last: InstanceStatus[] = [];

  refresh(): void {
    this.emitter.fire();
  }

  /** Poll only while the view is visible. */
  setVisible(visible: boolean): void {
    clearInterval(this.timer);
    this.timer = undefined;
    if (visible) {
      this.refresh();
      const seconds = vscode.workspace.getConfiguration("aem").get<number>("statusPollSeconds", 5);
      this.timer = setInterval(
        () => {
          if (!this.busy) {
            this.refresh();
          }
        },
        Math.max(2, seconds) * 1000,
      );
    }
  }

  async getChildren(parent?: InstanceNode): Promise<InstanceNode[]> {
    this.busy = true;
    try {
      const folders = vscode.workspace.workspaceFolders ?? [];
      // One project: the flat list. Several: one node per folder, each with its own SDK.
      if (!parent && folders.length > 1) {
        await vscode.commands.executeCommand("setContext", "aemkit.configured", true);
        return folders.map((f) => ({ kind: "project", cwd: f.uri.fsPath, name: f.name }));
      }
      const cwd = parent?.kind === "project" ? parent.cwd : undefined;
      return await this.projectChildren(cwd, folders.length > 1);
    } finally {
      this.busy = false;
    }
  }

  private async projectChildren(cwd: string | undefined, multi: boolean): Promise<InstanceNode[]> {
    const own = multi ? cwd : undefined; // single-folder nodes stay folder-less, as before
    try {
      const { config } = loadForWorkspace(cwd);
      if (!multi) {
        await vscode.commands.executeCommand(
          "setContext",
          "aemkit.configured",
          Boolean(config.sdk.home),
        );
      }
      if (!config.sdk.home) {
        return multi
          ? [
              {
                kind: "action",
                label: "Set up an SDK for this project…",
                description: "its own directory and ports",
                icon: "gear",
                command: "aemkit.createConfig",
                cwd: own,
              },
            ]
          : [];
      }
      const statuses = (await instanceList(config)).instances;
      this.last = statuses;
      const nodes: InstanceNode[] = statuses.map((status) => ({
        kind: "instance" as const,
        status,
        cwd: own ?? "",
      }));
      // Make the next step visible without right-clicking: no SDK yet means install it.
      if (statuses.length > 0 && statuses.every((i) => !i.installed)) {
        nodes.unshift(
          {
            kind: "action",
            label: "Install the AEM SDK…",
            description: "pick the SDK zip you downloaded",
            icon: "package",
            command: "aemkit.sdkInstall",
            cwd: own,
          },
          {
            kind: "action",
            label: "Download the SDK from Adobe",
            description: "opens the download page (sign in required)",
            icon: "link-external",
            command: "aemkit.sdkDownload",
          },
        );
      }
      nodes.push({
        kind: "action",
        label: "Add instance…",
        description: "another author or publish",
        icon: "add",
        command: "aemkit.instanceAdd",
        cwd: own,
      });
      return nodes;
    } catch (e) {
      if (!multi) {
        await vscode.commands.executeCommand("setContext", "aemkit.configured", true);
      }
      return [{ kind: "error", message: toAemError(e).message, cwd: own }];
    }
  }

  getTreeItem(node: InstanceNode): vscode.TreeItem {
    if (node.kind === "project") {
      const item = new vscode.TreeItem(node.name, vscode.TreeItemCollapsibleState.Expanded);
      item.id = `project:${node.cwd}`;
      item.iconPath = new vscode.ThemeIcon("root-folder");
      item.tooltip = node.cwd;
      item.contextValue = "project";
      return item;
    }
    if (node.kind === "error") {
      const item = new vscode.TreeItem(node.message.split("\n")[0] ?? "Configuration error");
      item.iconPath = new vscode.ThemeIcon(
        "warning",
        new vscode.ThemeColor("problemsWarningIcon.foreground"),
      );
      item.tooltip = node.message;
      item.command = { command: "aemkit.openConfig", title: "Open Config", arguments: [node] };
      return item;
    }
    if (node.kind === "action") {
      const item = new vscode.TreeItem(node.label);
      item.description = node.description;
      item.iconPath = new vscode.ThemeIcon(node.icon);
      item.command = { command: node.command, title: node.label, arguments: [node] };
      item.contextValue = "action";
      return item;
    }
    const v = describeInstance(node.status);
    const item = new vscode.TreeItem(v.label);
    item.id = `${node.cwd}|${node.status.name}`;
    item.description = v.description;
    item.contextValue = v.contextValue;
    item.tooltip = v.tooltip;
    item.iconPath = new vscode.ThemeIcon(
      v.icon,
      v.color ? new vscode.ThemeColor(v.color) : undefined,
    );
    if (!node.status.installed) {
      item.command = {
        command: "aemkit.sdkInstall",
        title: "Install the AEM SDK",
        arguments: [node],
      };
    }
    return item;
  }

  dispose(): void {
    clearInterval(this.timer);
    this.emitter.dispose();
  }
}

export interface ModuleNode {
  mod: MavenModule;
}

export class ModulesProvider implements vscode.TreeDataProvider<ModuleNode> {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;

  refresh(): void {
    this.emitter.fire();
  }

  project(): MavenProject | undefined {
    const folder = activeFolder();
    if (!folder) {
      return undefined;
    }
    try {
      return MavenProject.load(folder.uri.fsPath);
    } catch {
      return undefined;
    }
  }

  getChildren(node?: ModuleNode): ModuleNode[] {
    if (node) {
      return node.mod.children.map((mod) => ({ mod }));
    }
    const p = this.project();
    return p ? [{ mod: p.root }] : [];
  }

  getTreeItem({ mod }: ModuleNode): vscode.TreeItem {
    const item = new vscode.TreeItem(
      mod.isRoot ? `${mod.artifactId} (all)` : mod.artifactId,
      mod.children.length
        ? vscode.TreeItemCollapsibleState.Expanded
        : vscode.TreeItemCollapsibleState.None,
    );
    item.description = mod.profile;
    item.contextValue = "module";
    item.iconPath = new vscode.ThemeIcon(mod.children.length ? "package" : "file-code");
    item.resourceUri = vscode.Uri.file(mod.dir);
    item.tooltip = mod.dir;
    return item;
  }
}
