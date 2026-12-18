import * as vscode from "vscode";
import {
  MavenProject,
  sdkList,
  toAemError,
  type InstanceStatus,
  type MavenModule,
} from "@aemkit/core";
import { describeInstance } from "./model";
import { tagUri } from "./tags";
import { activeFolder, loadForWorkspace } from "./state";

/** `sdk` is the named SDK; every node carries it so commands act on the right one. */
type InstanceNode =
  | {
      kind: "sdk";
      sdk: string;
      home: string;
      selected: boolean;
      statuses: InstanceStatus[];
      color?: string;
    }
  | { kind: "instance"; status: InstanceStatus; sdk?: string }
  | { kind: "error"; message: string; sdk?: string }
  | {
      kind: "action";
      label: string;
      description: string;
      icon: string;
      command: string;
      sdk?: string;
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
      if (parent?.kind === "sdk") {
        return this.sdkChildren(parent.sdk, parent.statuses, true);
      }
      if (parent) {
        return [];
      }
      const { config } = loadForWorkspace();
      // Always grouped: one node per SDK, with its instances inside.
      if (Object.keys(config.sdk.installs).length === 0) {
        await vscode.commands.executeCommand("setContext", "aemkit.configured", false);
        return [];
      }
      await vscode.commands.executeCommand("setContext", "aemkit.configured", true);
      const { sdks } = await sdkList(config);
      this.last = sdks.flatMap((x) => x.instances);
      return sdks.map((x) => ({
        kind: "sdk" as const,
        sdk: x.name,
        home: x.home,
        selected: x.selected,
        statuses: x.instances,
        color: x.color,
      }));
    } catch (e) {
      await vscode.commands.executeCommand("setContext", "aemkit.configured", true);
      return [{ kind: "error", message: toAemError(e).message }];
    } finally {
      this.busy = false;
    }
  }

  private sdkChildren(
    sdk: string | undefined,
    statuses: InstanceStatus[],
    nested: boolean,
  ): InstanceNode[] {
    const own = nested ? sdk : undefined;
    const nodes: InstanceNode[] = statuses.map((status) => ({
      kind: "instance" as const,
      status,
      sdk: own,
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
          sdk: own,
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
      sdk: own,
    });
    return nodes;
  }

  getTreeItem(node: InstanceNode): vscode.TreeItem {
    if (node.kind === "sdk") {
      const item = new vscode.TreeItem(node.sdk, vscode.TreeItemCollapsibleState.Expanded);
      item.id = `sdk:${node.sdk}`;
      const running = node.statuses.filter((s) => s.state === "running").length;
      const busy = node.statuses.some((s) => s.state === "starting" || s.state === "stopping");
      const state = busy ? "starting" : running ? "running" : "stopped";
      item.description = `${state}${running ? ` · ${running}/${node.statuses.length}` : ""}${node.selected ? " · default" : ""}`;
      item.tooltip = node.home;
      item.iconPath = new vscode.ThemeIcon(
        running ? "vm-running" : busy ? "loading~spin" : "server",
        running ? new vscode.ThemeColor("testing.iconPassed") : undefined,
      );
      item.contextValue = `sdk.${state}${node.selected ? ".default" : ""}`;
      item.resourceUri = tagUri(`sdk/${node.sdk}`, node.color);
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
    item.id = `${node.sdk ?? ""}|${node.status.name}`;
    item.description = v.description;
    item.contextValue = v.contextValue;
    item.resourceUri = tagUri(`instance/${node.sdk ?? ""}/${node.status.name}`, node.status.color);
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
