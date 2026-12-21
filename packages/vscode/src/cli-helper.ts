import * as vscode from "vscode";
import {
  AGENT_FILES,
  checkCli,
  cliInstallCommand,
  installAgentFiles,
  toAemError,
  type CliStatus,
} from "@aemkit/core";

const EXTENSION_ID = "windelicato.aemkit-vscode";
const MISSING_DISMISSED = "cli.missingDismissed";
const ignoredKey = (s: CliStatus) => `cli.ignored.${s.version}.${s.expected}`;

const cliBin = () => vscode.workspace.getConfiguration("aem").get<string>("cli.bin", "");

/** Compares the `aem` command line tool with this extension and nudges when it is missing or out of step. */
export function registerCliHelper(context: vscode.ExtensionContext): void {
  const expected = String((context.extension.packageJSON as { version: string }).version);
  const state = context.globalState;

  const status = () => checkCli(expected, { bin: cliBin() });

  function installInTerminal(version: string): void {
    const { command, args } = cliInstallCommand(version);
    const terminal = vscode.window.createTerminal({ name: "AEM Kit: install the aem CLI" });
    context.subscriptions.push(
      vscode.window.onDidCloseTerminal(async (t) => {
        if (t !== terminal) {
          return;
        }
        const s = await status();
        if (s.state === "ok") {
          void vscode.window.showInformationMessage(
            `aem ${s.version} is installed and matches the extension.`,
          );
        } else if (s.state === "missing") {
          void vscode.window.showWarningMessage(
            "The aem command is still not found. If npm installed it, make sure npm's global bin directory is on your PATH, or set `aem.cli.bin`.",
          );
        }
      }),
    );
    terminal.show();
    terminal.sendText(`${command} ${args.join(" ")}`);
  }

  async function check(interactive: boolean): Promise<void> {
    const s = await status();
    if (s.state === "ok") {
      if (interactive) {
        void vscode.window.showInformationMessage(
          `aem ${s.version} (${s.bin}) matches the extension.`,
        );
      }
      return;
    }
    if (s.state === "unknown") {
      if (interactive) {
        void vscode.window.showWarningMessage(
          `Found ${s.bin} but it did not report a version. Reinstall it with "npm install -g aemkit-cli".`,
        );
      }
      return;
    }
    if (s.state === "missing") {
      if (!interactive && state.get<boolean>(MISSING_DISMISSED)) {
        return;
      }
      const pick = await vscode.window.showInformationMessage(
        "Recommended: install the aem command line tool next to this extension. It shares your environments and credentials, and gives AI agents (through MCP) a way to browse, query and help debug your live environments.",
        "Install",
        "Not now",
        "Don't ask again",
      );
      if (pick === "Install") {
        installInTerminal(expected);
      } else if (pick === "Don't ask again") {
        await state.update(MISSING_DISMISSED, true);
      }
      return;
    }
    if (!interactive && state.get<boolean>(ignoredKey(s))) {
      return;
    }
    if (s.state === "older") {
      const pick = await vscode.window.showWarningMessage(
        `The aem command line tool (${s.version}) is older than this extension (${expected}). Settings written by one may not be understood by the other, and features can differ.`,
        "Update CLI",
        "Not now",
        "Ignore this version",
      );
      if (pick === "Update CLI") {
        installInTerminal(expected);
      } else if (pick === "Ignore this version") {
        await state.update(ignoredKey(s), true);
      }
      return;
    }
    const pick = await vscode.window.showWarningMessage(
      `The aem command line tool (${s.version}) is newer than this extension (${expected}). Update the extension so they match.`,
      "Update Extension",
      "Not now",
      "Ignore this version",
    );
    if (pick === "Update Extension") {
      await vscode.commands.executeCommand("workbench.extensions.installExtension", EXTENSION_ID);
    } else if (pick === "Ignore this version") {
      await state.update(ignoredKey(s), true);
    }
  }

  async function addAgentSkills(): Promise<void> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (!folders.length) {
      void vscode.window.showWarningMessage("Open the project folder first.");
      return;
    }
    const folder =
      folders.length === 1
        ? folders[0]!
        : (
            await vscode.window.showQuickPick(
              folders.map((f) => ({ label: f.name, description: f.uri.fsPath, folder: f })),
              { placeHolder: "Add the skills to which project?" },
            )
          )?.folder;
    if (!folder) {
      return;
    }
    const picked = await vscode.window.showQuickPick(
      AGENT_FILES.map((f) => ({ label: f.name, description: f.summary, picked: true })),
      {
        canPickMany: true,
        title: "Claude skills for the aem MCP server",
        placeHolder:
          "Copied to .claude/skills in the project. Existing files are never overwritten.",
      },
    );
    if (!picked?.length) {
      return;
    }
    try {
      const r = installAgentFiles(folder.uri.fsPath, { only: picked.map((p) => p.label) });
      const created = r.filter((f) => f.action === "created");
      const kept = r.length - created.length;
      const msg = `Added ${created.length} skill${created.length === 1 ? "" : "s"} to .claude/skills${
        kept ? ` (${kept} already existed and were left alone)` : ""
      }. Claude Code also needs the MCP server: claude mcp add aem -- aem mcp`;
      const next = await vscode.window.showInformationMessage(
        msg,
        ...(created.length ? ["Open"] : []),
        "Copy MCP Command",
      );
      if (next === "Open" && created[0]) {
        await vscode.window.showTextDocument(
          await vscode.workspace.openTextDocument(created[0].path),
        );
      } else if (next === "Copy MCP Command") {
        await vscode.env.clipboard.writeText("claude mcp add aem -- aem mcp");
      }
    } catch (e) {
      void vscode.window.showErrorMessage(toAemError(e).message);
    }
  }

  context.subscriptions.push(
    vscode.commands.registerCommand("aemkit.checkCli", () => check(true)),
    vscode.commands.registerCommand("aemkit.installCli", () => installInTerminal(expected)),
    vscode.commands.registerCommand("aemkit.installAgentFiles", addAgentSkills),
  );

  if (vscode.workspace.getConfiguration("aem").get<boolean>("cli.check", true)) {
    const timer = setTimeout(() => void check(false).catch(() => undefined), 5000);
    context.subscriptions.push({ dispose: () => clearTimeout(timer) });
  }
}
