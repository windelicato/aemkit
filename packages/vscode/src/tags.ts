import * as vscode from "vscode";
import { TAG_COLORS } from "@aemkit/core";

const SCHEME = "aemkit-tag";

/** The theme colour behind each tag name (they adapt to light and dark themes). */
const THEME_COLOR: Record<string, string> = {
  red: "charts.red",
  orange: "charts.orange",
  yellow: "charts.yellow",
  green: "charts.green",
  blue: "charts.blue",
  purple: "charts.purple",
};

/** A resource URI that makes VS Code colour the tree item's label (and add a dot badge). */
export function tagUri(id: string, color: string | undefined): vscode.Uri | undefined {
  return color && THEME_COLOR[color]
    ? vscode.Uri.from({ scheme: SCHEME, path: `/${id}`, query: color })
    : undefined;
}

export function registerTagDecorations(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.window.registerFileDecorationProvider({
      provideFileDecoration(uri) {
        const id = uri.scheme === SCHEME ? THEME_COLOR[uri.query] : undefined;
        return id
          ? { color: new vscode.ThemeColor(id), badge: "●", tooltip: `Tagged ${uri.query}` }
          : undefined;
      },
    }),
  );
}

/** Asks for a colour; resolves to the name, null for "No colour", undefined when cancelled. */
export async function pickColor(
  title: string,
  current?: string,
): Promise<string | null | undefined> {
  const items = [
    ...TAG_COLORS.map((c) => ({
      label: c[0]!.toUpperCase() + c.slice(1),
      description: c === current ? "current" : undefined,
      value: c as string | null,
    })),
    { label: "$(close) No colour", description: undefined, value: null as string | null },
  ];
  const pick = await vscode.window.showQuickPick(items, { title, placeHolder: "Colour tag" });
  return pick === undefined ? undefined : pick.value;
}
