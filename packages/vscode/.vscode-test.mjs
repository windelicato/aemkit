import { defineConfig } from "@vscode/test-cli";

export default defineConfig({
  files: "out/**/*.test.js",
  workspaceFolder: "./src/test/fixture",
  mocha: { ui: "tdd", timeout: 20000 },
});
