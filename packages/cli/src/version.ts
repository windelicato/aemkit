import * as fs from "node:fs";

declare const __AEMKIT_VERSION__: string | undefined;

function fromPackageJson(): string {
  try {
    const url = new URL("../package.json", import.meta.url);
    return (JSON.parse(fs.readFileSync(url, "utf8")) as { version: string }).version;
  } catch {
    return "0.0.0";
  }
}

export const VERSION =
  typeof __AEMKIT_VERSION__ === "string" ? __AEMKIT_VERSION__ : fromPackageJson();
