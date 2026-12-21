import * as vscode from "vscode";
import {
  CredentialStore,
  SlingRepository,
  addEnvironment,
  removeEnvironment,
  moveEnvironment,
  renameEnvironment,
  sortEnvironmentsAlphabetically,
  setEnvironmentColor,
  setEnvironmentGroup,
  connect,
  crxdeUrl,
  describeEnvironments,
  developerConsoleUrl,
  resolveEnvironment,
  runQuery,
  parseQueryString,
  secretFieldFor,
  storeSecret,
  testEnvironment,
  toAemError,
  trustEnvironment,
  validateRemoteUrl,
  type AuthConfig,
  type EnvironmentSummary,
  type NodeEntry,
} from "@aemkit/core";
import {
  defaultQuery,
  describeEnvironment,
  describeRepoNode,
  parseCommandLine,
  parseScopes,
  validateEnvironmentName,
} from "./model";
import { pickColor, tagUri } from "./tags";
import { pickRemoteEnvironment, pullFrom, remoteOptions, secretKey } from "./remote";
import { configFileSetting, loadForWorkspace, reportError } from "./state";

export type EnvNode =
  | { kind: "env"; summary: EnvironmentSummary }
  | { kind: "group"; name: string }
  | { kind: "node"; env: string; entry: NodeEntry }
  | { kind: "error"; env: string; code: string; message: string }
  | { kind: "action" };

const LIMIT = 200;

const DRAG_MIME = "application/vnd.code.tree.aemkit.environments";

const EMPTY_FOLDERS_KEY = "aemkit.emptyFolders";
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const FOLDER_NAME = /^[\p{L}\p{N} ._&()+-]{1,48}$/u;

export class EnvironmentsProvider
  implements vscode.TreeDataProvider<EnvNode>, vscode.TreeDragAndDropController<EnvNode>
{
  readonly dragMimeTypes = [DRAG_MIME];
  readonly dropMimeTypes = [DRAG_MIME];
  private summaries: EnvironmentSummary[] = [];

  /** Environments (not `local`) dragged onto a folder move into it; onto empty space, out of any.  */
  handleDrag(source: readonly EnvNode[], data: vscode.DataTransfer): void {
    const names = source.flatMap((n) =>
      n.kind === "env" && n.summary.kind === "remote" ? [n.summary.name] : [],
    );
    if (names.length) {
      data.set(DRAG_MIME, new vscode.DataTransferItem(JSON.stringify(names)));
      // VS Code expands whatever is hovered during a drag, which would browse that environment's
      // repository over HTTP. Hold the repository back until the drag is over.
      this.dragging = true;
      clearTimeout(this.dragTimer);
      this.dragTimer = setTimeout(() => this.endDrag(), 20_000); // a cancelled drag sends no event
    }
  }

  private dragging = false;
  private dragTimer?: NodeJS.Timeout;
  /** Part of the tree item ids, so a node expanded by a drag comes back collapsed. */
  private epoch = 0;

  private endDrag(): void {
    clearTimeout(this.dragTimer);
    if (this.dragging) {
      this.dragging = false;
      this.epoch++;
      this.refresh();
    }
  }

  /**
   * Dropping on a folder puts the environments in it; on empty space, out of any folder; on another
   * environment, next to it (in its folder): after it when moving down the list, before it when
   * moving up. Anything inside an environment (its repository tree) is not a target.
   */
  async handleDrop(target: EnvNode | undefined, data: vscode.DataTransfer): Promise<void> {
    const raw = data.get(DRAG_MIME);
    let names: string[] = [];
    try {
      const v = raw ? ((await raw.asString()) as unknown) : undefined;
      const parsed = typeof v === "string" ? (JSON.parse(v) as unknown) : v;
      names = Array.isArray(parsed) ? parsed.filter((n): n is string => typeof n === "string") : [];
    } catch {
      names = [];
    }
    if (!names.length) {
      this.endDrag();
      return;
    }
    if (
      (target && target.kind !== "group" && target.kind !== "env") ||
      (target?.kind === "env" && target.summary.kind !== "remote") // `local` stays first
    ) {
      this.endDrag();
      return;
    }
    const group =
      target?.kind === "group"
        ? target.name
        : target?.kind === "env"
          ? target.summary.group
          : undefined;
    try {
      const { cwd } = loadForWorkspace();
      const opts = { cwd, env: process.env, file: configFileSetting() };
      const order = this.summaries.map((s) => s.name);
      for (const name of names) {
        if (this.summaries.find((s) => s.name === name)?.group !== group) {
          setEnvironmentGroup(name, group, opts);
        }
        if (target?.kind === "env" && target.summary.name !== name) {
          const down = order.indexOf(name) < order.indexOf(target.summary.name);
          moveEnvironment(
            name,
            down ? { after: target.summary.name } : { before: target.summary.name },
            opts,
          );
        }
      }
    } catch (e) {
      await reportError(e);
    }
    this.dragging = false;
    this.epoch++;
    this.refresh();
  }

  private readonly emitter = new vscode.EventEmitter<EnvNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(private readonly context: vscode.ExtensionContext) {}

  refresh(): void {
    this.emitter.fire(undefined);
  }

  /** Repository of an environment, with credentials from env vars, the shared file or VS Code secrets. */
  async repo(envName: string): Promise<{ repo: SlingRepository; origin: string }> {
    const loaded = loadForWorkspace();
    const opts = await remoteOptions(this.context, envName, loaded.projectEnvironments);
    const { environment, http } = connect(loaded.config, envName, opts);
    return { repo: new SlingRepository(http), origin: environment.origin };
  }

  /** The environments, sorted, with credentials held in VS Code's secret storage counted. */
  private async load(): Promise<EnvironmentSummary[]> {
    const loaded = loadForWorkspace();
    const summaries = describeEnvironments(loaded.config, {
      env: process.env,
      projectEnvironments: loaded.projectEnvironments,
    });
    for (const s of summaries) {
      if (s.credential === "missing" && (await this.hasSecret(s.name))) {
        s.credential = "stored";
      }
    }
    this.summaries = summaries;
    return summaries;
  }

  environmentsIn(group: string): string[] {
    return this.summaries.filter((s) => s.group === group).map((s) => s.name);
  }

  /** Existing folder names, for the "Move to Folder" picker. */
  folders(): string[] {
    const used = this.summaries.flatMap((s) => (s.group ? [s.group] : []));
    return [...new Set([...used, ...this.emptyFolders()])].sort(collator.compare);
  }

  /** Folders created by hand that no environment is in yet (kept per workspace in VS Code's own storage). */
  emptyFolders(): string[] {
    return this.context.workspaceState.get<string[]>(EMPTY_FOLDERS_KEY, []);
  }

  async setEmptyFolders(names: string[]): Promise<void> {
    await this.context.workspaceState.update(EMPTY_FOLDERS_KEY, [...new Set(names)]);
  }

  async getChildren(node?: EnvNode): Promise<EnvNode[]> {
    try {
      if (!node) {
        const summaries = await this.load();
        const env = (summary: EnvironmentSummary): EnvNode => ({ kind: "env", summary });
        // local and ungrouped environments first, then one folder per group (all sorted already)
        const nodes: EnvNode[] = summaries.filter((s) => !s.group).map(env);
        for (const name of this.folders()) {
          nodes.push({ kind: "group", name });
        }
        nodes.push({ kind: "action" });
        return nodes;
      }
      if (node.kind === "group") {
        const list = this.summaries.length ? this.summaries : await this.load();
        return list
          .filter((s) => s.group === node.name)
          .map((summary) => ({ kind: "env", summary }));
      }
      if (node.kind === "error" || node.kind === "action") {
        return [];
      }
      if (this.dragging) {
        return [];
      }
      const envName = node.kind === "env" ? node.summary.name : node.env;
      if (node.kind === "env" && node.summary.problem) {
        return [
          {
            kind: "error",
            env: envName,
            code: node.summary.problem.code,
            message: node.summary.problem.message,
          },
        ];
      }
      const { repo } = await this.repo(envName);
      const dir = await repo.ls(node.kind === "env" ? "/" : node.entry.path);
      const shown = dir.children
        .slice(0, LIMIT)
        .map((entry) => ({ kind: "node" as const, env: envName, entry }));
      if (dir.children.length > LIMIT) {
        shown.push({
          kind: "node",
          env: envName,
          entry: {
            name: `… ${dir.children.length - LIMIT} more (use Run Query)`,
            path: "",
            primaryType: "nt:file",
          },
        });
      }
      return shown;
    } catch (e) {
      const err = toAemError(e);
      return node && node.kind !== "error" && node.kind !== "action" && node.kind !== "group"
        ? [
            {
              kind: "error",
              env: node.kind === "env" ? node.summary.name : node.env,
              code: err.code,
              message: err.hint ? `${err.message} ${err.hint}` : err.message,
            },
          ]
        : [{ kind: "error", env: "", code: err.code, message: err.message }];
    }
  }

  private async hasSecret(name: string): Promise<boolean> {
    for (const k of ["token", "password", "clientSecret"] as const) {
      if (await this.context.secrets.get(secretKey(name, k))) {
        return true;
      }
    }
    return false;
  }

  getTreeItem(node: EnvNode): vscode.TreeItem {
    if (node.kind === "group") {
      const item = new vscode.TreeItem(node.name, vscode.TreeItemCollapsibleState.Expanded);
      const n = this.summaries.filter((s) => s.group === node.name).length;
      item.id = `group:${node.name}`;
      item.description = String(n);
      item.iconPath = new vscode.ThemeIcon("folder");
      item.contextValue = "envgroup";
      return item;
    }
    if (node.kind === "action") {
      const item = new vscode.TreeItem("Add environment…");
      item.description = "dev, stage, prod or on-prem";
      item.iconPath = new vscode.ThemeIcon("add");
      item.command = { command: "aemkit.envAdd", title: "Add environment" };
      item.contextValue = "action";
      return item;
    }
    if (node.kind === "error") {
      const item = new vscode.TreeItem(node.message.split("\n")[0] ?? "Error");
      item.iconPath = new vscode.ThemeIcon(
        "warning",
        new vscode.ThemeColor("problemsWarningIcon.foreground"),
      );
      item.tooltip = node.message;
      item.contextValue = `env.error.${node.code}`;
      if (
        node.code === "AUTH_REQUIRED" ||
        node.code === "AUTH_EXPIRED" ||
        node.code === "AUTH_FAILED"
      ) {
        item.command = { command: "aemkit.envLogin", title: "Log in", arguments: [node] };
      }
      return item;
    }
    if (node.kind === "env") {
      const v = describeEnvironment(node.summary);
      const item = new vscode.TreeItem(v.label, vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `env:${node.summary.name}:${this.epoch}`;
      item.description = v.description;
      item.tooltip = v.tooltip;
      item.contextValue = v.contextValue;
      item.resourceUri = tagUri(`env/${node.summary.name}`, node.summary.color);
      item.iconPath = new vscode.ThemeIcon(
        v.icon,
        v.color ? new vscode.ThemeColor(v.color) : undefined,
      );
      return item;
    }
    const v = describeRepoNode(node.entry);
    const item = new vscode.TreeItem(
      v.label,
      v.collapsible && node.entry.path
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None,
    );
    item.id = `node:${node.env}:${node.entry.path}`;
    item.description = v.description;
    item.contextValue = node.entry.path
      ? `${v.contextValue}.${node.env === "local" || node.env.startsWith("local:") || node.env.startsWith("local@") ? "local" : "remote"}`
      : "crx.more";
    item.iconPath = new vscode.ThemeIcon(v.icon);
    item.tooltip = node.entry.path;
    return item;
  }
}

/** A masked input box that appears at once; an optional button (re)opens the console page. */
function askSecret(o: {
  title: string;
  prompt: string;
  consoleUrl?: string;
}): Promise<string | undefined> {
  return new Promise((resolve) => {
    const box = vscode.window.createInputBox();
    box.title = o.title;
    box.prompt = o.prompt;
    box.password = true;
    box.ignoreFocusOut = true;
    const url = o.consoleUrl;
    if (url) {
      box.buttons = [
        {
          iconPath: new vscode.ThemeIcon("link-external"),
          tooltip: "Open the AEM Developer Console",
        },
      ];
      box.onDidTriggerButton(() => void vscode.env.openExternal(vscode.Uri.parse(url)));
    }
    let done = false;
    const finish = (value: string | undefined) => {
      if (!done) {
        done = true;
        box.dispose();
        resolve(value);
      }
    };
    box.onDidAccept(() => finish(box.value.trim() || undefined));
    box.onDidHide(() => finish(undefined));
    box.show();
  });
}

const envOf = (n: unknown): string | undefined => {
  const node = n as EnvNode | undefined;
  return node?.kind === "env"
    ? node.summary.name
    : node && "env" in node && node.env
      ? node.env
      : undefined;
};
const pathOf = (n: unknown): string => {
  const node = n as EnvNode | undefined;
  return node?.kind === "node" ? node.entry.path : "/";
};

async function showDoc(name: string, text: string): Promise<void> {
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(`untitled:${name}`));
  const editor = await vscode.window.showTextDocument(doc, { preview: true });
  await editor.edit((b) => b.insert(new vscode.Position(0, 0), text));
}

export function registerEnvironmentCommands(
  context: vscode.ExtensionContext,
  provider: EnvironmentsProvider,
): void {
  const output = vscode.window.createOutputChannel("AEM Environments");
  context.subscriptions.push(output);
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
  const needEnv = async (n: unknown, placeHolder: string, includeLocal = false) =>
    envOf(n) ?? (await pickRemoteEnvironment(placeHolder, includeLocal));

  reg("refreshEnvironments", () => provider.refresh());

  reg("envAdd", async () => {
    const loaded = loadForWorkspace();
    const ask = (title: string, prompt: string, extra: Partial<vscode.InputBoxOptions> = {}) =>
      vscode.window.showInputBox({
        title: `Add environment: ${title}`,
        prompt,
        ignoreFocusOut: true,
        ...extra,
      });
    const name = await ask("name", "A short lower-case name, for example dev, stage or prod", {
      placeHolder: "dev",
      validateInput: (v) =>
        validateEnvironmentName(v.trim(), Object.keys(loaded.config.environments)),
    });
    if (!name) {
      return;
    }
    const url = await ask("URL", "The author URL. Pasting a browser address is fine.", {
      placeHolder: "https://author-p12345-e67890.adobeaemcloud.com",
      validateInput: (v) => {
        try {
          validateRemoteUrl(name.trim(), v.trim());
          return undefined;
        } catch (e) {
          return toAemError(e).message;
        }
      },
    });
    if (!url) {
      return;
    }
    const origin = validateRemoteUrl(name.trim(), url.trim());
    const method = await vscode.window.showQuickPick(
      [
        {
          label: "Local Development Access Token",
          description: "for people: a 24-hour token from the AEM Developer Console",
          type: "token",
        },
        {
          label: "OAuth server-to-server",
          description:
            "for automation: client id, secret and scopes from the AEM Developer Console",
          type: "oauth-s2s",
        },
        {
          label: "User name and password",
          description: "on-prem or SDK-style instances",
          type: "basic",
        },
        {
          label: "Token from a program",
          description: "runs a program that prints a token",
          type: "command",
        },
      ],
      { title: "Add environment: how do you sign in?", ignoreFocusOut: true },
    );
    if (!method) {
      return;
    }
    let auth: AuthConfig;
    let consoleOrg: string | undefined;
    if (method.type === "token") {
      auth = { type: "token" };
      if (developerConsoleUrl(origin)) {
        const org = await ask(
          "organisation (optional)",
          "Your Experience Cloud org slug, the @name in the Developer Console address (for example myorg). Leave empty to skip.",
          {
            validateInput: (v) =>
              !v || /^[A-Za-z0-9._-]{1,64}$/.test(v.trim())
                ? undefined
                : "Letters, digits, . _ - only.",
          },
        );
        if (org === undefined) {
          return;
        }
        consoleOrg = org.trim() || undefined;
      }
    } else if (method.type === "oauth-s2s") {
      const clientId = await ask(
        "client id",
        "The client id from the AEM Developer Console technical account",
      );
      if (!clientId) {
        return;
      }
      const scopes = await ask(
        "scopes",
        "The scopes the console lists, separated by spaces or commas",
      );
      if (!scopes || !parseScopes(scopes).length) {
        return;
      }
      const imsUrl = await ask("IMS URL", "Adobe IMS base URL", {
        value: "https://ims-na1.adobelogin.com",
      });
      if (!imsUrl) {
        return;
      }
      auth = {
        type: "oauth-s2s",
        clientId: clientId.trim(),
        scopes: parseScopes(scopes),
        imsUrl: imsUrl.trim(),
      };
    } else if (method.type === "basic") {
      const user = await ask("user name", "The user name");
      if (!user) {
        return;
      }
      auth = { type: "basic", user: user.trim() };
    } else {
      const line = await ask(
        "program",
        "The program and its arguments, separated by spaces (no shell is used)",
        {
          placeHolder: "get-aem-token dev",
        },
      );
      if (!line || !parseCommandLine(line).length) {
        return;
      }
      auth = { type: "command", command: parseCommandLine(line) };
    }
    const access = await vscode.window.showQuickPick(
      [
        {
          label: "Read-only (recommended)",
          description: "browse, query, and use it as a source",
          value: "read",
        },
        {
          label: "Read and write",
          description: "content sync may change it (each sync still asks)",
          value: "write",
        },
      ],
      { title: "Add environment: what may aemkit do here?", ignoreFocusOut: true },
    );
    if (!access) {
      return;
    }
    let isProtected = false;
    if (access.value === "write") {
      const p = await vscode.window.showQuickPick(
        [
          {
            label: "Yes, protect it",
            description: "writes also require typing the environment name",
            value: true,
          },
          { label: "No", description: "one confirmation is enough", value: false },
        ],
        {
          title: "Add environment: protect it? (recommended for production)",
          ignoreFocusOut: true,
        },
      );
      if (!p) {
        return;
      }
      isProtected = p.value;
    }
    const r = addEnvironment(
      {
        name: name.trim(),
        url: origin,
        auth,
        access: access.value as "read" | "write",
        protected: isProtected,
        consoleOrg,
      },
      { cwd: loaded.cwd, env: process.env, file: configFileSetting() },
    );
    provider.refresh();
    const choices = auth.type === "command" ? ["Test"] : ["Log In…", "Test"];
    const pick = await vscode.window.showInformationMessage(
      `Added "${r.environment.name}" to ${r.file}.`,
      ...choices,
    );
    const node = { kind: "env", summary: { name: r.environment.name } };
    if (pick === "Log In…") {
      await vscode.commands.executeCommand("aemkit.envLogin", node);
    } else if (pick === "Test") {
      await vscode.commands.executeCommand("aemkit.envTest", node);
    }
  });

  reg("envSetGroup", async (n: unknown) => {
    const name = await needEnv(n, "Move which environment?");
    if (!name) {
      return;
    }
    const NEW = "$(new-folder) New folder…";
    const NONE = "$(close) No folder";
    const pick = await vscode.window.showQuickPick(
      [...provider.folders().map((f) => ({ label: f })), { label: NEW }, { label: NONE }],
      { placeHolder: `Folder for ${name}` },
    );
    if (!pick) {
      return;
    }
    let group: string | undefined;
    if (pick.label === NEW) {
      group = await vscode.window.showInputBox({
        title: "New folder",
        prompt: 'A name such as "Site 1"',
        validateInput: (v) =>
          /^[\p{L}\p{N} ._&()+-]{1,48}$/u.test(v.trim())
            ? undefined
            : "1-48 letters, digits, spaces or . _ & ( ) + -",
      });
      if (!group) {
        return;
      }
    } else if (pick.label !== NONE) {
      group = pick.label;
    }
    const { cwd } = loadForWorkspace();
    setEnvironmentGroup(name, group?.trim(), { cwd, env: process.env, file: configFileSetting() });
    provider.refresh();
  });

  reg("envSort", async () => {
    const { cwd } = loadForWorkspace();
    sortEnvironmentsAlphabetically({ cwd, env: process.env, file: configFileSetting() });
    provider.refresh();
  });

  reg("envRename", async (n: unknown) => {
    const old = await needEnv(n, "Rename which environment?");
    if (!old) {
      return;
    }
    const name = (
      await vscode.window.showInputBox({
        title: `Rename environment "${old}"`,
        prompt: "Lower-case letters, digits and -. Its stored credential moves with it.",
        value: old,
        validateInput: (v) =>
          /^[a-z][a-z0-9-]{0,31}$/.test(v.trim()) && v.trim() !== "local"
            ? undefined
            : "Lower-case letters, digits and -, starting with a letter (not local).",
      })
    )?.trim();
    if (!name || name === old) {
      return;
    }
    const { cwd } = loadForWorkspace();
    renameEnvironment(old, name, { cwd, env: process.env, file: configFileSetting() });
    // credentials held in VS Code's own secret storage move too
    for (const k of ["token", "password", "clientSecret"] as const) {
      const v = await context.secrets.get(secretKey(old, k));
      if (v !== undefined) {
        await context.secrets.store(secretKey(name, k), v);
        await context.secrets.delete(secretKey(old, k));
      }
    }
    provider.refresh();
  });

  reg("envSetColor", async (n: unknown) => {
    const name = await needEnv(n, "Colour which environment?");
    if (!name) {
      return;
    }
    const color = await pickColor(`Colour for ${name}`);
    if (color === undefined) {
      return;
    }
    const { cwd } = loadForWorkspace();
    setEnvironmentColor(name, (color ?? undefined) as never, {
      cwd,
      env: process.env,
      file: configFileSetting(),
    });
    provider.refresh();
  });

  reg("envGroupAdd", async () => {
    const name = (
      await vscode.window.showInputBox({
        title: "New folder",
        prompt: 'A name such as "Site 1". Drag environments onto it, or use Move to Folder.',
        validateInput: (v) =>
          !FOLDER_NAME.test(v.trim())
            ? "1-48 letters, digits, spaces or . _ & ( ) + -"
            : provider.folders().some((f) => f.toLowerCase() === v.trim().toLowerCase())
              ? "A folder with this name already exists."
              : undefined,
      })
    )?.trim();
    if (!name) {
      return;
    }
    await provider.setEmptyFolders([...provider.emptyFolders(), name]);
    provider.refresh();
  });

  reg("envGroupDelete", async (n: unknown) => {
    const old =
      (n as EnvNode | undefined)?.kind === "group" ? (n as { name: string }).name : undefined;
    if (!old) {
      return;
    }
    const members = provider.environmentsIn(old);
    if (members.length) {
      const sure = await vscode.window.showWarningMessage(
        `Delete folder "${old}"?`,
        {
          modal: true,
          detail: `${members.join(", ")} will move out of the folder. The environments themselves are kept.`,
        },
        "Delete Folder",
      );
      if (sure !== "Delete Folder") {
        return;
      }
      const { cwd } = loadForWorkspace();
      for (const env of members) {
        setEnvironmentGroup(env, undefined, { cwd, env: process.env, file: configFileSetting() });
      }
    }
    await provider.setEmptyFolders(provider.emptyFolders().filter((f) => f !== old));
    provider.refresh();
  });

  reg("envGroupRename", async (n: unknown) => {
    const old =
      (n as EnvNode | undefined)?.kind === "group" ? (n as { name: string }).name : undefined;
    if (!old) {
      return;
    }
    const name = await vscode.window.showInputBox({
      title: `Rename folder "${old}"`,
      value: old,
      validateInput: (v) =>
        /^[\p{L}\p{N} ._&()+-]{1,48}$/u.test(v.trim())
          ? undefined
          : "1-48 letters, digits, spaces or . _ & ( ) + -",
    });
    if (!name || name.trim() === old) {
      return;
    }
    const { cwd } = loadForWorkspace();
    for (const env of provider.environmentsIn(old)) {
      setEnvironmentGroup(env, name.trim(), { cwd, env: process.env, file: configFileSetting() });
    }
    if (provider.emptyFolders().includes(old)) {
      await provider.setEmptyFolders(
        provider.emptyFolders().map((f) => (f === old ? name.trim() : f)),
      );
    }
    provider.refresh();
  });

  reg("envRemove", async (n: unknown) => {
    const name = await needEnv(n, "Remove which environment?");
    if (!name) {
      return;
    }
    const sure = await vscode.window.showWarningMessage(
      `Remove environment "${name}"?`,
      {
        modal: true,
        detail:
          "Its definition is removed from your config and its stored credential is deleted. Nothing on the server changes.",
      },
      "Remove",
    );
    if (sure !== "Remove") {
      return;
    }
    const loaded = loadForWorkspace();
    const r = removeEnvironment(name, {
      cwd: loaded.cwd,
      env: process.env,
      file: configFileSetting(),
    });
    provider.refresh();
    void vscode.window.showInformationMessage(
      `Removed "${name}" from ${r.file}${r.removedCredential ? " and deleted its stored credential" : ""}.`,
    );
  });

  reg("envTest", async (n: unknown) => {
    const name = await needEnv(n, "Test which environment?");
    if (!name) {
      return;
    }
    const loaded = loadForWorkspace();
    const r = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Testing ${name}` },
      async () =>
        testEnvironment(
          loaded.config,
          name,
          await remoteOptions(context, name, loaded.projectEnvironments),
        ),
    );
    const mark = (c: { ok: boolean }) => (c.ok ? "✔" : "✖");
    const caps = r.capabilities;
    output.appendLine(
      `${r.environment} (${r.url})${r.user ? ` as ${r.user}` : ""}\n  ${mark(caps.sling)} repository  ${mark(caps.querybuilder)} Query Builder  ${mark(caps.packmgr)} Package Manager`,
    );
    for (const [k, c] of Object.entries(caps)) {
      if (!c.ok && c.error) {
        output.appendLine(`  ${k}: ${c.error.message}`);
      }
    }
    void vscode.window.showInformationMessage(
      `${name}${r.user ? ` (${r.user})` : ""}: repository ${mark(caps.sling)}, query ${mark(caps.querybuilder)}, packages ${mark(caps.packmgr)}`,
    );
    provider.refresh();
  });

  reg("envLogin", async (n: unknown) => {
    const name = await needEnv(n, "Log in to which environment?");
    if (!name) {
      return;
    }
    const loaded = loadForWorkspace();
    const opts = await remoteOptions(context, name, loaded.projectEnvironments);
    const e = resolveEnvironment(loaded.config, name, opts);
    if (secretFieldFor(e.auth.type)) {
      const field = secretFieldFor(e.auth.type)!;
      const consoleUrl =
        field === "token" ? developerConsoleUrl(e.origin, e.consoleOrg) : undefined;
      const what = { token: "access token", password: "password", clientSecret: "client secret" }[
        field
      ];
      // Never await the browser: the prompt must appear immediately, whatever the browser does.
      if (consoleUrl) {
        void vscode.env.openExternal(vscode.Uri.parse(consoleUrl));
      }
      const secret = await askSecret({
        title: `Log in to ${name}`,
        prompt: consoleUrl
          ? `Paste the ${what}. In the AEM Developer Console (opened in your browser; use the button to open it again): Integrations > Local token > Get Local Development Token.`
          : `Enter the ${what} for ${name} (${e.origin}).`,
        consoleUrl,
      });
      if (!secret) {
        return;
      }
      // Verifying contacts the environment and can take several seconds: say so, and update the
      // view the moment the credential is stored instead of waiting for the next manual refresh.
      const r = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Verifying the credential for ${name}…`,
        },
        () => storeSecret(loaded.config, name, secret, opts),
      );
      provider.refresh();
      void vscode.window.showInformationMessage(
        `${r.test?.user ? `Authenticated as ${r.test.user}. ` : ""}Credential stored in ${r.file} (shared with the aem CLI).`,
      );
    } else {
      void vscode.window.showInformationMessage(`"${name}" does not use a stored credential.`);
      return;
    }
    provider.refresh();
  });

  reg("envLogout", async (n: unknown) => {
    const name = await needEnv(n, "Remove the stored credential for which environment?");
    if (name) {
      const removed = new CredentialStore(process.env).remove(name);
      for (const k of ["token", "password", "clientSecret"] as const) {
        await context.secrets.delete(secretKey(name, k));
      }
      void vscode.window.showInformationMessage(
        removed ? `Credential for ${name} removed.` : `No stored credential for ${name}.`,
      );
      provider.refresh();
    }
  });

  reg("envTrust", async (n: unknown) => {
    const name = envOf(n);
    if (!name) {
      return;
    }
    const { config } = loadForWorkspace();
    const def = config.environments[name];
    if (!def) {
      return;
    }
    const origin = validateRemoteUrl(name, def.url);
    const ok = await vscode.window.showWarningMessage(
      `This workspace defines environment "${name}" pointing to ${origin}. Trusting it lets your stored credentials for "${name}" be sent there.`,
      { modal: true },
      "Trust",
    );
    if (ok === "Trust") {
      trustEnvironment(name, origin, process.env);
      provider.refresh();
    }
  });

  reg("crxOpen", async (n: unknown) => {
    const name = await needEnv(n, "Open which environment?");
    if (!name) {
      return;
    }
    const loaded = loadForWorkspace();
    const e = resolveEnvironment(loaded.config, name, {
      env: process.env,
      projectEnvironments: loaded.projectEnvironments,
    });
    await vscode.env.openExternal(vscode.Uri.parse(crxdeUrl(e.origin, pathOf(n))));
  });

  reg("crxCopyPath", async (n: unknown) => {
    await vscode.env.clipboard.writeText(pathOf(n));
  });

  reg("crxProperties", async (n: unknown) => {
    const env = envOf(n)!;
    const { repo } = await provider.repo(env);
    const node = await repo.get(pathOf(n));
    await showDoc(
      `${node.path.split("/").pop() || "root"}.json`,
      JSON.stringify({ path: node.path, environment: env, properties: node.properties }, null, 2),
    );
  });

  reg("crxOpenFile", async (n: unknown) => {
    const env = envOf(n)!;
    const p = pathOf(n);
    const { repo } = await provider.repo(env);
    const buf = await repo.cat(p, 2 * 1024 * 1024);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    } catch {
      void vscode.window.showWarningMessage(`${p} is binary (${buf.length} bytes); not opened.`);
      return;
    }
    await showDoc(p.split("/").pop() ?? "file.txt", text);
  });

  reg("crxPull", async (n: unknown) => {
    const env = envOf(n);
    if (!env) {
      return;
    }
    await pullFrom(context, output, env, pathOf(n) === "/" ? "" : pathOf(n));
  });

  reg("envQuery", async (n: unknown) => {
    const name = await needEnv(n, "Run a query on which environment?", true);
    if (!name) {
      return;
    }
    const input = await vscode.window.showInputBox({
      prompt: `Query Builder parameters for ${name}`,
      value: defaultQuery(pathOf(n)),
      ignoreFocusOut: true,
    });
    if (!input) {
      return;
    }
    const loaded = loadForWorkspace();
    const { http } = connect(
      loaded.config,
      name,
      await remoteOptions(context, name, loaded.projectEnvironments),
    );
    const r = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Querying ${name}` },
      () => runQuery(http, { params: parseQueryString(input) }),
    );
    await showDoc(
      `query-${name}.json`,
      JSON.stringify(
        { environment: name, query: input, total: r.total, more: r.more, hits: r.hits },
        null,
        2,
      ),
    );
  });
}
