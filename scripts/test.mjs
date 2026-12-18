// Runs every *.test.ts. Node 20's test runner does not expand globs, so list the files here.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const roots = [
  ["packages/core/src", true],
  ["packages/cli/src", true],
  ["packages/vscode/src", false],
];
const files = [];
const walk = (dir, deep) => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (deep && e.name !== "node_modules") {
        walk(p, deep);
      }
    } else if (e.name.endsWith(".test.ts")) {
      files.push(p);
    }
  }
};
for (const [dir, deep] of roots) {
  walk(dir, deep);
}
const r = spawnSync(process.execPath, ["--import", "tsx", "--test", ...files], {
  stdio: "inherit",
});
process.exit(r.status ?? 1);
