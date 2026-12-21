import * as vscode from "vscode";
import { envVarName, planContentSync, syncContent, type ConnectOptions } from "@aemkit/core";
import { splitPaths } from "./model";
import { loadForWorkspace } from "./state";

export const secretKey = (env: string, kind: "token" | "password" | "clientSecret") =>
  `aemkit.env.${env}.${kind}`;

/** Connection options for an environment: process env, trust state, and VS Code-held secrets. */
export async function remoteOptions(
  context: vscode.ExtensionContext,
  name: string,
  projectEnvironments: readonly string[],
): Promise<ConnectOptions> {
  return {
    env: process.env,
    projectEnvironments,
    userAgent: "aemkit-vscode",
    extra: {
      token: await context.secrets.get(secretKey(name, "token")),
      password: await context.secrets.get(secretKey(name, "password")),
      clientSecret: await context.secrets.get(secretKey(name, "clientSecret")),
    },
  };
}

export async function pickRemoteEnvironment(
  placeHolder: string,
  includeLocal = false,
): Promise<string | undefined> {
  const { config } = loadForWorkspace();
  const sdks = Object.keys(config.sdk.installs);
  // `local` is the SDK on this machine (`local@<sdk>` when several SDKs exist)
  const local = !includeLocal ? [] : sdks.length > 1 ? sdks.map((s) => `local@${s}`) : ["local"];
  const names = [...local, ...Object.keys(config.environments)];
  if (names.length === 0) {
    void vscode.window.showWarningMessage(
      'No environments configured. Add one under "environments" in aem.config.json or your user config.',
    );
    return undefined;
  }
  return vscode.window.showQuickPick(names, { placeHolder });
}

/** Asks for paths, confirms, and syncs `from` into the local instance. */
export async function pullFrom(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  from: string | undefined,
  initial: string,
): Promise<void> {
  let loaded = loadForWorkspace();
  if (loaded.config.ambiguousSdks) {
    // "local" means the author of one SDK, so with several and no default, ask which.
    const sdk = await vscode.window.showQuickPick(loaded.config.ambiguousSdks, {
      placeHolder: "Pull into which SDK? (Make Default SDK skips this question)",
    });
    if (!sdk) {
      return;
    }
    loaded = loadForWorkspace(sdk);
  }
  const source = from ?? (await pickRemoteEnvironment("Pull content from which environment?"));
  if (!source) {
    return;
  }
  const opts = await remoteOptions(context, source, loaded.projectEnvironments);
  const input = await vscode.window.showInputBox({
    prompt: `Content paths to pull from ${source}`,
    value: initial,
    placeHolder: "/content/mysite/en, /content/dam/mysite",
    ignoreFocusOut: true,
  });
  if (!input) {
    return;
  }
  const plan = planContentSync(
    loaded.config,
    { paths: splitPaths(input), from: source, to: "local" },
    opts,
  );
  const ok = await vscode.window.showWarningMessage(
    `Replace content on ${plan.to.name}${loaded.config.selectedSdk && Object.keys(loaded.config.sdk.installs).length > 1 ? ` of SDK "${loaded.config.selectedSdk}"` : ""} (${plan.to.origin}) with ${source}'s version of:\n${plan.paths.join("\n")}`,
    { modal: true },
    "Pull",
  );
  if (ok !== "Pull") {
    return;
  }
  output.show(true);
  const r = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "AEM content pull" },
    (progress) =>
      syncContent(
        loaded.config,
        { paths: plan.paths, from: source, to: "local", confirm: true },
        {
          ...opts,
          onProgress: (m: string) => (output.appendLine(m), progress.report({ message: m })),
        },
      ),
  );
  void vscode.window.showInformationMessage(
    `Pulled ${r.paths.length} path(s) (${(r.bytes / 1024).toFixed(0)} KiB) from ${source} into ${r.to}.`,
  );
}

/**
 * Connection options for an operation that touches several environments (a content set can read
 * from one remote and write to another). Each environment's VS Code-held secret is handed over as
 * its own `AEM_ENV_<NAME>_*` variable, so the credentials of one are never used for another.
 */
export async function remoteOptionsFor(
  context: vscode.ExtensionContext,
  names: readonly string[],
  projectEnvironments: readonly string[],
): Promise<ConnectOptions> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of new Set(names)) {
    if (name === "local" || name.startsWith("local:") || name.startsWith("local@")) {
      continue;
    }
    for (const [kind, suffix] of [
      ["token", "TOKEN"],
      ["password", "PASSWORD"],
      ["clientSecret", "CLIENT_SECRET"],
    ] as const) {
      const v = await context.secrets.get(secretKey(name, kind));
      if (v && !env[envVarName(name, suffix)]) {
        env[envVarName(name, suffix)] = v;
      }
    }
  }
  return { env, projectEnvironments, userAgent: "aemkit-vscode" };
}
