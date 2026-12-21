import * as vscode from "vscode";
import {
  contentSetProjectKey,
  getContentSet,
  lastRuns,
  listContentSets,
  planContentSet,
  removeContentSet,
  saveContentSet,
  syncContentSet,
  timeAgo,
  type ResolvedPart,
  type ResolvedSet,
  type SetRun,
} from "@aemkit/core";
import { remoteOptionsFor } from "./remote";
import { configFileSetting, loadForWorkspace, reportError } from "./state";

type Runs = Record<string, SetRun | undefined>;
export type ContentSetNode =
  | { kind: "set"; set: ResolvedSet; runs: Runs }
  | { kind: "part"; set: ResolvedSet; part: ResolvedPart; run?: SetRun }
  | { kind: "path"; set: ResolvedSet; part: ResolvedPart; path: string };

const IMPLICIT = "all";

/** True for a set that lists its paths directly (one part named "all" that is not worth showing). */
const isFlat = (set: ResolvedSet) => set.parts.length === 1 && set.parts[0]!.name === IMPLICIT;

function whenText(run: SetRun | undefined): string {
  if (!run) {
    return "never installed here";
  }
  return run.ok
    ? `installed ${timeAgo(run.at)}`
    : `failed ${timeAgo(run.at)}${run.lastOkAt ? `, last installed ${timeAgo(run.lastOkAt)}` : ""}`;
}

function newest(runs: Runs): SetRun | undefined {
  return Object.values(runs)
    .filter((r): r is SetRun => r !== undefined)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
}

const route = (p: ResolvedPart) => `${p.from ?? "?"} → ${p.to}`;

export class ContentSetsProvider implements vscode.TreeDataProvider<ContentSetNode> {
  private readonly emitter = new vscode.EventEmitter<ContentSetNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  refresh(): void {
    this.emitter.fire(undefined);
  }

  getChildren(node?: ContentSetNode): ContentSetNode[] {
    try {
      if (!node) {
        const loaded = loadForWorkspace();
        const key = contentSetProjectKey(loaded.sources, loaded.cwd);
        return listContentSets(loaded.config).map((set) => ({
          kind: "set" as const,
          set,
          runs: lastRuns(key, set),
        }));
      }
      if (node.kind === "set") {
        if (isFlat(node.set)) {
          return node.set.parts[0]!.paths.map((path) => ({
            kind: "path" as const,
            set: node.set,
            part: node.set.parts[0]!,
            path,
          }));
        }
        return node.set.parts.map((part) => ({
          kind: "part" as const,
          set: node.set,
          part,
          run: node.runs[part.name],
        }));
      }
      if (node.kind === "part") {
        return node.part.paths.map((path) => ({
          kind: "path" as const,
          set: node.set,
          part: node.part,
          path,
        }));
      }
    } catch {
      /* an unreadable config is reported by the other views */
    }
    return [];
  }

  getTreeItem(node: ContentSetNode): vscode.TreeItem {
    if (node.kind === "set") {
      const item = new vscode.TreeItem(node.set.name, vscode.TreeItemCollapsibleState.Collapsed);
      const routes = [...new Set(node.set.parts.map(route))];
      const last = newest(node.runs);
      item.description = `${routes.length === 1 ? routes[0] : "several sources"} · ${last ? whenText(last) : "never installed here"}`;
      item.tooltip = new vscode.MarkdownString(
        [
          `**${node.set.name}**${node.set.description ? `: ${node.set.description}` : ""}`,
          ...node.set.parts.map(
            (p) => `- \`${p.name}\` ${route(p)}, ${whenText(node.runs[p.name])}`,
          ),
          "",
          "Shared through the project's `aem.config.json`. The install times are only for this machine.",
        ].join("\n"),
      );
      item.iconPath = new vscode.ThemeIcon("package");
      item.contextValue = "contentSet";
      return item;
    }
    if (node.kind === "part") {
      const item = new vscode.TreeItem(node.part.name, vscode.TreeItemCollapsibleState.Collapsed);
      item.description = `${route(node.part)} · ${whenText(node.run)}`;
      item.tooltip = new vscode.MarkdownString(
        [
          `**${node.set.name} / ${node.part.name}**${node.part.description ? `: ${node.part.description}` : ""}`,
          ...node.part.paths.map((p) => `- \`${p}\``),
          ...(node.part.exclude.length ? ["", `Excludes: ${node.part.exclude.join(", ")}`] : []),
          ...(node.run && !node.run.ok && node.run.error
            ? ["", `Last error: ${node.run.error}`]
            : []),
        ].join("\n"),
      );
      item.iconPath = new vscode.ThemeIcon(node.run && !node.run.ok ? "warning" : "files");
      item.contextValue = "contentPart";
      return item;
    }
    const item = new vscode.TreeItem(node.path, vscode.TreeItemCollapsibleState.None);
    item.iconPath = new vscode.ThemeIcon("symbol-folder");
    item.contextValue = "contentPath";
    return item;
  }
}

// ---- commands ---------------------------------------------------------------------------------

const editOpts = () => ({
  cwd: loadForWorkspace().cwd,
  file: configFileSetting(),
});

async function environmentNames(includeLocal: boolean): Promise<string[]> {
  const { config } = loadForWorkspace();
  const sdks = Object.keys(config.sdk.installs);
  const local = !includeLocal ? [] : sdks.length > 1 ? sdks.map((s) => `local@${s}`) : ["local"];
  return [...local, ...Object.keys(config.environments)];
}

async function pickEnvironment(
  placeHolder: string,
  opts: { includeLocal: boolean; none?: string },
): Promise<string | undefined | null> {
  const names = await environmentNames(opts.includeLocal);
  const items = [
    ...(opts.none ? [{ label: opts.none, none: true }] : []),
    ...names.map((label) => ({ label, none: false })),
  ];
  const pick = await vscode.window.showQuickPick(items, { placeHolder });
  return !pick ? undefined : pick.none ? null : pick.label;
}

const splitPathList = (s: string) =>
  s
    .split(/[\s,]+/)
    .map((p) => p.trim().replace(/(.)\/+$/, "$1"))
    .filter(Boolean);

function validPaths(s: string): string | undefined {
  const paths = splitPathList(s);
  if (!paths.length) {
    return "Enter at least one path";
  }
  const bad = paths.find((p) => !p.startsWith("/"));
  return bad ? `${bad} is not an absolute repository path (like /content/mysite)` : undefined;
}

function nodeSet(node: unknown): { set?: string; part?: string; path?: string } {
  const n = node as ContentSetNode | undefined;
  return n && typeof n === "object" && "kind" in n
    ? {
        set: n.set.name,
        part: n.kind === "set" ? undefined : n.part.name,
        path: n.kind === "path" ? n.path : undefined,
      }
    : {};
}

async function pickSet(placeHolder: string): Promise<ResolvedSet | undefined> {
  const sets = listContentSets(loadForWorkspace().config);
  if (!sets.length) {
    void vscode.window
      .showInformationMessage("This project has no content sets yet.", "Create One")
      .then((a) => {
        if (a) {
          void vscode.commands.executeCommand("aemkit.contentSetAdd");
        }
      });
    return undefined;
  }
  const pick = await vscode.window.showQuickPick(
    sets.map((s) => ({ label: s.name, description: s.description, set: s })),
    { placeHolder },
  );
  return pick?.set;
}

export function registerContentSetCommands(
  context: vscode.ExtensionContext,
  provider: ContentSetsProvider,
  output: vscode.OutputChannel,
): void {
  const reg = (id: string, fn: (...a: never[]) => unknown) =>
    context.subscriptions.push(
      vscode.commands.registerCommand(`aemkit.${id}`, async (...a: unknown[]) => {
        try {
          await (fn as (...a: unknown[]) => unknown)(...a);
        } catch (e) {
          await reportError(e);
        }
      }),
    );

  async function planFor(setName: string, parts: string[] | undefined) {
    const loaded = loadForWorkspace();
    const set = getContentSet(loaded.config, setName);
    const probe = planContentSet(loaded.config, setName, { parts });
    const names = probe.groups.flatMap((g) => [g.from, g.to]);
    const opts = await remoteOptionsFor(context, names, loaded.projectEnvironments);
    return { loaded, set, plan: planContentSet(loaded.config, setName, { parts }, opts), opts };
  }

  async function pull(node: unknown): Promise<void> {
    const { part } = nodeSet(node);
    let setName = nodeSet(node).set;
    let parts = part ? [part] : undefined;
    if (!setName) {
      const set = await pickSet("Pull which content set?");
      if (!set) {
        return;
      }
      setName = set.name;
      if (set.parts.length > 1) {
        const picked = await vscode.window.showQuickPick(
          set.parts.map((p) => ({
            label: p.name,
            description: `${route(p)}  ${p.paths.join(" ")}`,
            picked: true,
          })),
          { canPickMany: true, placeHolder: "Which parts? (all are selected)" },
        );
        if (!picked?.length) {
          return;
        }
        parts = picked.length === set.parts.length ? undefined : picked.map((p) => p.label);
      }
    }
    const { loaded, plan, opts } = await planFor(setName, parts);
    const lines = plan.groups.map(
      (g) => `${g.parts.join(" + ")}: ${g.from} → ${g.to}\n   ${g.paths.join("\n   ")}`,
    );
    const protectedTargets = [
      ...new Set(plan.groups.filter((g) => g.plan.to.protected).map((g) => g.to)),
    ];
    const ok = await vscode.window.showWarningMessage(
      `Replace content for "${setName}"?\n\n${lines.join("\n\n")}\n\nExisting content at these paths on the target is replaced${plan.groups.some((g) => g.plan.backup) ? " (a rollback package is built first)" : ""}.`,
      { modal: true },
      "Pull",
    );
    if (ok !== "Pull") {
      return;
    }
    let confirmEnv: string | undefined;
    if (protectedTargets.length) {
      confirmEnv = await vscode.window.showInputBox({
        prompt: `${protectedTargets.join(", ")} is protected. Type its name to confirm.`,
        ignoreFocusOut: true,
      });
      if (!confirmEnv) {
        return;
      }
    }
    output.show(true);
    try {
      const r = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Content set ${setName}` },
        (progress) =>
          syncContentSet(
            loaded.config,
            setName!,
            {
              parts,
              confirm: true,
              confirmEnv,
              projectKey: contentSetProjectKey(loaded.sources, loaded.cwd),
            },
            {
              ...opts,
              onProgress: (m: string) => (output.appendLine(m), progress.report({ message: m })),
            },
          ),
      );
      void vscode.window.showInformationMessage(
        `Content set ${setName}: ${r.results.map((x) => `${x.parts.join(", ")} (${(x.bytes / 1024).toFixed(0)} KiB, ${x.from} → ${x.to})`).join("; ")}.`,
      );
    } finally {
      provider.refresh();
    }
  }

  reg("contentSetPull", pull);

  reg("contentSetPlan", async (node: unknown) => {
    const { set: name, part } = nodeSet(node);
    const setName = name ?? (await pickSet("Show the plan for which content set?"))?.name;
    if (!setName) {
      return;
    }
    const { plan } = await planFor(setName, part ? [part] : undefined);
    const doc = await vscode.workspace.openTextDocument({
      language: "json",
      content: JSON.stringify(plan, null, 2),
    });
    await vscode.window.showTextDocument(doc, { preview: true });
  });

  reg("contentSetAdd", async () => {
    const name = await vscode.window.showInputBox({
      prompt: "Name of the content set (for example the site: mysite)",
      validateInput: (v) =>
        /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(v) ? undefined : "Use letters, digits, - _ .",
      ignoreFocusOut: true,
    });
    if (!name) {
      return;
    }
    const from = await pickEnvironment(
      "Where does the content come from? (the source; changeable per part)",
      {
        includeLocal: false,
        none: "(decide later)",
      },
    );
    if (from === undefined) {
      return;
    }
    const paths = await vscode.window.showInputBox({
      prompt: "Repository paths to include, separated by spaces or commas",
      placeHolder: "/content/mysite /content/dam/mysite",
      validateInput: validPaths,
      ignoreFocusOut: true,
    });
    if (!paths) {
      return;
    }
    const r = saveContentSet(
      { name, ...(from ? { from } : {}), addPaths: splitPathList(paths) },
      editOpts(),
    );
    provider.refresh();
    void vscode.window.showInformationMessage(
      `Created content set ${name} in ${r.file}. Commit that file so your team gets it too.`,
    );
  });

  reg("contentSetAddPart", async (node: unknown) => {
    const setName = nodeSet(node).set ?? (await pickSet("Add a part to which content set?"))?.name;
    if (!setName) {
      return;
    }
    const part = await vscode.window.showInputBox({
      prompt: `Name of the new part of ${setName} (for example bios, pages, assets)`,
      validateInput: (v) =>
        /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(v) ? undefined : "Use letters, digits, - _ .",
      ignoreFocusOut: true,
    });
    if (!part) {
      return;
    }
    const paths = await vscode.window.showInputBox({
      prompt: `Paths in ${setName} / ${part}`,
      validateInput: validPaths,
      ignoreFocusOut: true,
    });
    if (!paths) {
      return;
    }
    const from = await pickEnvironment(`Source for ${part}`, {
      includeLocal: false,
      none: "(same as the set)",
    });
    if (from === undefined) {
      return;
    }
    saveContentSet(
      {
        name: setName,
        part: { name: part, ...(from ? { from } : {}) },
        addPaths: splitPathList(paths),
      },
      editOpts(),
    );
    provider.refresh();
  });

  reg("contentSetAddPaths", async (node: unknown) => {
    // from the Environments view: add this repository path (and its environment) to a set
    const n = node as
      { kind?: string; env?: string; entry?: { path: string }; path?: string } | undefined;
    const path = n?.entry?.path ?? n?.path;
    const env = n?.env;
    if (!path) {
      return;
    }
    const sets = listContentSets(loadForWorkspace().config);
    const pick = await vscode.window.showQuickPick(
      [
        { label: "$(add) New content set…", set: undefined as ResolvedSet | undefined },
        ...sets.map((s) => ({
          label: s.name,
          description: s.description,
          set: s as ResolvedSet | undefined,
        })),
      ],
      { placeHolder: `Add ${path} to which content set?` },
    );
    if (!pick) {
      return;
    }
    let name = pick.set?.name;
    if (!name) {
      name = await vscode.window.showInputBox({
        prompt: "Name of the new content set",
        validateInput: (v) =>
          /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(v) ? undefined : "Use letters, digits, - _ .",
        ignoreFocusOut: true,
      });
      if (!name) {
        return;
      }
    }
    const existing = pick.set;
    let part: string | undefined;
    if (existing && !isFlat(existing)) {
      const parts = await vscode.window.showQuickPick(
        [...existing.parts.map((p) => p.name), "$(add) New part…"],
        { placeHolder: "Which part?" },
      );
      if (!parts) {
        return;
      }
      part = parts.startsWith("$(add)")
        ? await vscode.window.showInputBox({ prompt: "Name of the new part", ignoreFocusOut: true })
        : parts;
      if (!part) {
        return;
      }
    }
    const fromEnv = env && env !== "local" && !env.startsWith("local") ? env : undefined;
    saveContentSet(
      {
        name,
        ...(!existing && fromEnv ? { from: fromEnv } : {}),
        ...(part
          ? {
              part: {
                name: part,
                ...(existing?.parts.find((p) => p.name === part)
                  ? {}
                  : fromEnv && existing?.parts.every((p) => p.from !== fromEnv)
                    ? { from: fromEnv }
                    : {}),
              },
            }
          : {}),
        addPaths: [path],
      },
      editOpts(),
    );
    provider.refresh();
    void vscode.window.showInformationMessage(`Added ${path} to content set ${name}.`);
  });

  reg("contentSetEdit", async (node: unknown) => {
    const { set: setName, part } = nodeSet(node);
    const name = setName ?? (await pickSet("Edit which content set?"))?.name;
    if (!name) {
      return;
    }
    const target = part ? `${name} / ${part}` : name;
    const action = await vscode.window.showQuickPick(
      [
        "Change source…",
        "Change target…",
        "Add paths…",
        "Edit description…",
        "Open aem.config.json",
      ],
      { placeHolder: `Edit ${target}` },
    );
    if (!action) {
      return;
    }
    const scope = part ? { part: { name: part } } : {};
    const save = (extra: {
      from?: string;
      to?: string;
      description?: string;
      addPaths?: string[];
    }) => {
      const { from, to, description, addPaths } = extra;
      saveContentSet(
        {
          name,
          ...(addPaths ? { addPaths } : {}),
          ...(part
            ? {
                part: {
                  name: part,
                  ...(from !== undefined ? { from } : {}),
                  ...(to !== undefined ? { to } : {}),
                  ...(description !== undefined ? { description } : {}),
                },
              }
            : {
                ...(from !== undefined ? { from } : {}),
                ...(to !== undefined ? { to } : {}),
                ...(description !== undefined ? { description } : {}),
              }),
        },
        editOpts(),
      );
      provider.refresh();
    };
    void scope;
    if (action === "Open aem.config.json") {
      await vscode.commands.executeCommand("aemkit.openConfig");
    } else if (action === "Change source…") {
      const v = await pickEnvironment(`Source for ${target}`, {
        includeLocal: false,
        none: part ? "(same as the set)" : "(none, ask each time)",
      });
      if (v !== undefined) {
        save({ from: v ?? "" });
      }
    } else if (action === "Change target…") {
      const v = await pickEnvironment(`Target for ${target}`, {
        includeLocal: true,
        none: part ? "(same as the set)" : "(local)",
      });
      if (v !== undefined) {
        save({ to: v ?? "" });
      }
    } else if (action === "Add paths…") {
      const v = await vscode.window.showInputBox({
        prompt: `Paths to add to ${target}`,
        validateInput: validPaths,
        ignoreFocusOut: true,
      });
      if (v) {
        save({ addPaths: splitPathList(v) });
      }
    } else {
      const v = await vscode.window.showInputBox({
        prompt: `Description of ${target}`,
        ignoreFocusOut: true,
      });
      if (v !== undefined) {
        save({ description: v });
      }
    }
  });

  reg("contentSetRemove", async (node: unknown) => {
    const { set: name, part, path } = nodeSet(node);
    if (!name) {
      return;
    }
    const what = path
      ? `the path ${path} from ${name}${part && part !== IMPLICIT ? ` / ${part}` : ""}`
      : part
        ? `the part ${part} of ${name}`
        : `the content set ${name}`;
    const ok = await vscode.window.showWarningMessage(
      `Remove ${what} from the config file? Content already pulled is not touched.`,
      { modal: true },
      "Remove",
    );
    if (ok !== "Remove") {
      return;
    }
    if (path) {
      saveContentSet(
        {
          name,
          removePaths: [path],
          ...(part && part !== IMPLICIT ? { part: { name: part } } : {}),
        },
        editOpts(),
      );
    } else {
      removeContentSet(name, { ...editOpts(), ...(part ? { part } : {}) });
    }
    provider.refresh();
  });
}
