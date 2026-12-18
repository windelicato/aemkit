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

type InstanceNode =
  | { kind: "instance"; status: InstanceStatus }
  | { kind: "error"; message: string }
  | { kind: "action"; label: string; description: string; icon: string; command: string };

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

  async getChildren(): Promise<InstanceNode[]> {
    this.busy = true;
    try {
      const { config } = loadForWorkspace();
      await vscode.commands.executeCommand(
        "setContext",
        "aemkit.configured",
        Boolean(config.sdk.home),
      );
      if (!config.sdk.home) {
        return [];
      }
      this.last = (await instanceList(config)).instances;
      const nodes: InstanceNode[] = this.last.map((status) => ({
        kind: "instance" as const,
        status,
      }));
      // Make the next step visible without right-clicking: no SDK yet means install it.
      if (this.last.length > 0 && this.last.every((i) => !i.installed)) {
        nodes.unshift(
          {
            kind: "action",
            label: "Install the AEM SDK…",
            description: "pick the SDK zip you downloaded",
            icon: "package",
            command: "aemkit.sdkInstall",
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
      });
      return nodes;
    } catch (e) {
      await vscode.commands.executeCommand("setContext", "aemkit.configured", true);
      return [{ kind: "error", message: toAemError(e).message }];
    } finally {
      this.busy = false;
    }
  }

  getTreeItem(node: InstanceNode): vscode.TreeItem {
    if (node.kind === "error") {
      const item = new vscode.TreeItem(node.message.split("\n")[0] ?? "Configuration error");
      item.iconPath = new vscode.ThemeIcon(
        "warning",
        new vscode.ThemeColor("problemsWarningIcon.foreground"),
      );
      item.tooltip = node.message;
      item.command = { command: "aemkit.openConfig", title: "Open Config" };
      return item;
    }
    if (node.kind === "action") {
      const item = new vscode.TreeItem(node.label);
      item.description = node.description;
      item.iconPath = new vscode.ThemeIcon(node.icon);
      item.command = { command: node.command, title: node.label };
      item.contextValue = "action";
      return item;
    }
    const v = describeInstance(node.status);
    const item = new vscode.TreeItem(v.label);
    item.id = node.status.name;
    item.description = v.description;
    item.contextValue = v.contextValue;
    item.tooltip = v.tooltip;
    item.iconPath = new vscode.ThemeIcon(
      v.icon,
      v.color ? new vscode.ThemeColor(v.color) : undefined,
    );
    if (!node.status.installed) {
      item.command = { command: "aemkit.sdkInstall", title: "Install the AEM SDK" };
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
