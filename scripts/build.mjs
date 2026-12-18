import * as esbuild from "esbuild";
import * as fs from "node:fs";

const production = process.argv.includes("--production");
const version = JSON.parse(fs.readFileSync("packages/cli/package.json", "utf8")).version;

// ESM bundle; some CommonJS dependencies call require() on Node built-ins.
const banner = [
  "#!/usr/bin/env node",
  'import { createRequire as __aemCreateRequire } from "node:module";',
  "const require = __aemCreateRequire(import.meta.url);",
].join("\n");

await esbuild.build({
  entryPoints: ["packages/cli/src/main.ts"],
  outfile: "packages/cli/dist/aem.js",
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  minify: production,
  sourcemap: !production,
  banner: { js: banner },
  define: { __AEMKIT_VERSION__: JSON.stringify(version) },
  logLevel: "info",
});
fs.chmodSync("packages/cli/dist/aem.js", 0o755);

// VS Code extension: CommonJS bundle with core inlined (no runtime dependency on node or the CLI).
await esbuild.build({
  entryPoints: ["packages/vscode/src/extension.ts"],
  outfile: "packages/vscode/dist/extension.js",
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  external: ["vscode"],
  minify: production,
  sourcemap: !production,
  logLevel: "info",
});

// Publish the JSON Schema next to the binary so editors can validate aem.config.json.
const tmp = "packages/cli/dist/.schema-tmp.mjs";
await esbuild.build({
  entryPoints: ["packages/core/src/config.ts"],
  outfile: tmp,
  bundle: true,
  platform: "node",
  format: "esm",
  logLevel: "silent",
});
const { configJsonSchema } = await import(new URL(`../${tmp}`, import.meta.url).href);
fs.writeFileSync(
  "packages/cli/dist/aem.config.schema.json",
  JSON.stringify(configJsonSchema(), null, 2) + "\n",
);
fs.rmSync(tmp);
