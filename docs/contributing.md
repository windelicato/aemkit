# Architecture and contributing

## Layout

```
packages/core     the library: config, errors, exec, process, instance, sdk, maven, project,
                  doctor, remote (environments, auth, http, repository, query, packmgr), content
packages/cli      the `aem` command and `aem mcp`; bundled with core into dist/aem.js
packages/vscode   the VS Code extension; imports core directly and is bundled (CommonJS)
scripts/          build.mjs (esbuild) and gen-docs.mts (generates docs/reference)
docs/             guides and reference
```

Node 20 or newer, ESM, TypeScript strict. Runtime dependencies (all bundled, so the published package has none): `zod`, `fast-xml-parser`, `yauzl` (pure-JS zip; no native modules so the bundle is portable), `@modelcontextprotocol/sdk`. CLI parsing is `node:util` `parseArgs`.

## Principles

1. **One implementation.** Logic lives only in `packages/core`. It never prints, prompts or exits and has no VS Code dependency. It takes plain values and returns plain, JSON-serialisable results or throws `AemError`. The CLI, MCP server and extension only translate.
2. **No shell, ever.** Spawn with argument arrays through `run()`. The single exception is Windows `.cmd`/`.bat`, with strict quoting that rejects the unquotable.
3. **No text scraping.** No parsing of `ps`, `tasklist`, `tail` or PowerShell output. Liveness is `process.kill(pid, 0)` and process-group checks; readiness is an HTTP probe; logs are read with Node.
4. **Safe unattended.** Nothing in core prompts. Destructive operations need an explicit flag; every state-changing operation supports a dry run where it makes sense.
5. **Machine-first contract.** Every operation has a typed input, a typed result and a stable error code; human output is a rendering of the same result.
6. **Never touch what we did not create.** State lives in `<instance>/.aemkit/`. Other tools' data (SDKMAN) is read-only.
7. **Fail loud with a next step.** Every `AemError` has a `code`, a `message` and where possible a `hint`.

Error codes are public API: add new ones, never rename or renumber existing ones (`packages/core/src/errors.ts`).

## How requests flow

```
aem crx dev ls /content          MCP crx_ls {env:"dev", path:"/content"}       VS Code tree node
        \                                  |                                    /
         +---- core: resolveEnvironment -> connect (credentials, trust, origin pin) -> SlingRepository.ls
                                       -> AemHttp (timeouts, GET-only retries, 401 refresh, size caps)
```

The environment layer (`packages/core/src/remote/`) is the heart of the remote features: `environments.ts` resolves a name and enforces trust and access, `auth.ts` builds the authentication provider for each type, `credentials.ts` is the credentials file, `http.ts` is the origin-pinned client, `repository.ts` browses, `querybuilder.ts` queries, `packmgr.ts` talks to Package Manager, and `content/sync.ts` plans and runs syncs. The reasoning behind each, with every finding from real systems, is in [design-environments.md](design-environments.md).

## Adding an operation

Every new operation needs all of these, in this order:

1. A function in `packages/core` with typed input and output, throwing `AemError` with a code (add a code and its entry in `scripts/gen-docs.mts` if you need a new one).
2. A CLI command in `packages/cli/src/commands/` (positionals, options, examples, `--json` data shape).
3. An MCP tool in `packages/cli/src/mcp.ts`, with a description an agent can act on, **every parameter described**, and correct annotations (`readOnlyHint`, `destructiveHint`).
4. Tests at each layer: core (mock servers, fake JDK), CLI (runs the bundled binary: JSON shape and exit codes) and MCP (in-memory transport).
5. If it appears in VS Code, a command and menu entry in `packages/vscode/package.json` plus its handler.
6. `npm run docs` to regenerate the reference, and a note in the relevant guide.

## Testing

```sh
npm run check          # typecheck, lint, format check, all tests, generated-docs check
npm test               # tests only
npm run test:vscode    # integration tests inside a downloaded VS Code
```

- Tests use `node:test` with `tsx`. A fake JDK (a script that serves the login page) stands in for AEM; `mockPackMgr()` in `packages/core/src/testing.ts` is a mock AEM (Sling JSON, Query Builder, Package Manager) with switches for failure modes such as a CDN 406 or a 403.
- Tests must pass on Linux, macOS and Windows. Use `{ skip: process.platform === "win32" }` only for tests that need a POSIX shell script fake.
- **Tests must not touch real SDKs or real environments.** The opt-in real-SDK smoke test only uses the paths in `AEM_SMOKE_*` variables.
- Real-system behaviour that tests cannot cover is recorded in `docs/design-environments.md` as findings, each with what was observed.

## Generated documentation

`docs/reference/cli.md`, `mcp-tools.md` and `error-codes.md` are generated from the command registry, the running MCP server's tool list and the error code table. Run `npm run docs` after changing any of them; `npm run docs:check` (part of `npm run check` and CI) fails if they are stale. The generator also fails if an error code lacks a description. Do not edit those files by hand.

## Building

```sh
npm run build                 # packages/cli/dist/aem.js (ESM) and the extension bundle (CJS)
npm run package:vscode        # builds with --production and writes packages/vscode/aemkit.vsix
```

## Working notes for the AEM quickstart

- Its launcher forks the real JVM into the same process group and exits first: track the group, not the leader's PID.
- A first start takes minutes; the login page answering is the readiness signal.
- On macOS `/usr/bin/java` is a stub when no JDK is installed; treat a non-working `java -version` as "not found".
