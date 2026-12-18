// npm only packs files inside the package directory, so copy the repo's README and LICENSE in.
import { copyFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const cli = new URL("../packages/cli/", import.meta.url);
for (const f of ["README.md", "LICENSE"]) {
  copyFileSync(fileURLToPath(new URL(f, root)), fileURLToPath(new URL(f, cli)));
}
