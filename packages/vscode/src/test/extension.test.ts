import * as assert from "assert";
import * as vscode from "vscode";

const EXT_ID = "windelicato.aemkit-vscode";

suite("AEM Kit extension", () => {
  suiteSetup(async () => {
    await vscode.extensions.getExtension(EXT_ID)?.activate();
  });

  test("activates", () => {
    assert.ok(vscode.extensions.getExtension(EXT_ID)?.isActive);
  });

  test("registers every command declared in package.json", async () => {
    const declared: string[] =
      vscode.extensions
        .getExtension(EXT_ID)
        ?.packageJSON.contributes.commands.map((c: { command: string }) => c.command) ?? [];
    assert.ok(declared.length >= 15, "manifest lists the commands");
    const registered = await vscode.commands.getCommands(true);
    for (const id of declared) {
      assert.ok(registered.includes(id), `missing command ${id}`);
    }
  });

  test("every menu entry points at a declared command", () => {
    const contributes = vscode.extensions.getExtension(EXT_ID)?.packageJSON.contributes;
    const declared = new Set<string>(
      contributes.commands.map((c: { command: string }) => c.command),
    );
    for (const [menu, items] of Object.entries<{ command?: string }[]>(contributes.menus)) {
      for (const item of items) {
        if (item.command) {
          assert.ok(declared.has(item.command), `${menu} references undeclared ${item.command}`);
        }
      }
    }
  });

  test("contributes the environments view and its commands", async () => {
    const pkg = vscode.extensions.getExtension(EXT_ID)?.packageJSON.contributes;
    assert.ok(pkg.views.aemkit.some((v: { id: string }) => v.id === "aemkit.environments"));
    const registered = await vscode.commands.getCommands(true);
    for (const id of [
      "envTest",
      "envLogin",
      "envQuery",
      "crxPull",
      "crxOpen",
      "refreshEnvironments",
      "checkCli",
      "installCli",
      "installAgentFiles",
      "contentSetAdd",
      "contentSetPull",
      "contentSetPlan",
      "contentSetEdit",
      "contentSetRemove",
      "contentSetAddPart",
      "contentSetAddPaths",
    ]) {
      assert.ok(registered.includes(`aemkit.${id}`), id);
    }
    await vscode.commands.executeCommand("aemkit.refreshEnvironments");
  });

  test("doctor runs against the fixture config without throwing", async () => {
    await vscode.commands.executeCommand("aemkit.doctor");
  });

  test("refresh is safe with an uninstalled SDK", async () => {
    await vscode.commands.executeCommand("aemkit.refresh");
  });
});
