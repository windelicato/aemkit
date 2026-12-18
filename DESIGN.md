# aemkit design

This is the high-level design record. For using aemkit see the [documentation index](docs/README.md); for contributing see [docs/contributing.md](docs/contributing.md). The CLI, MCP and error-code references are generated and live in `docs/reference/`.

`aemkit` manages local AEM as a Cloud Service development: SDK instances, Maven builds, project scaffolding, repository browsing, Query Builder queries and content sync between environments. It ships as one npm package (`aemkit`, command `aem`) with an MCP server built in, plus a VS Code extension. All three are thin front ends over one library, `core`.

## Principles

1. **One implementation.** Logic lives only in `packages/core`. It never prints, never prompts, never calls `process.exit`, and has no VS Code dependency. It takes plain values and returns plain, JSON-serialisable results or throws `AemError`.
2. **No shell, ever.** Programs are spawned with argument arrays. The single exception is Windows `.cmd`/`.bat`, which Node cannot spawn directly; those go through `cmd.exe` with strict quoting that rejects anything unquotable.
3. **No text scraping.** No `ps`/`tasklist`/`tail`/PowerShell output parsing. Liveness is `process.kill(pid, 0)`; readiness is an HTTP probe; logs are read with Node.
4. **Safe for unattended use.** Nothing prompts in core. Destructive operations require an explicit flag (`--yes`) in the CLI and are annotated in MCP. Every operation that changes state supports `--dry-run`.
5. **Machine-first contract.** Every operation has a typed input, a typed result and a stable error code. Human output is a rendering of the same result.
6. **Never touch what we did not create.** State lives in `<instance>/.aemkit/`. We never modify SDK installs we did not set up, never write credentials to disk, and read other tools' data (SDKMAN) read-only.
7. **Fail loud with a next step.** Every `AemError` has a `code`, a `message`, and where possible a `hint` (what to run or change).

## Packages

```
packages/core    library: config, errors, exec, process, instance, sdk, maven, project, content, doctor
packages/cli     `aem` command + `aem mcp`; bundled with core into dist/aem.js
packages/vscode  extension; imports core directly, bundled (does not need `node` on PATH)
```

Node >= 20, ESM, TypeScript strict. Dependencies (all bundled into the published single file, so `npm install aemkit-cli` has none): `zod`, `fast-xml-parser`, `yauzl` (pure-JS zip; native modules are avoided so the bundle is portable), `@modelcontextprotocol/sdk`. CLI parsing uses `node:util` `parseArgs`.

## Command-line

Grammar: `aem <noun> <verb> [args] [flags]`. Binary name `aem`.

```
aem instance list                       configured instances and their state
aem instance start [name...]            start (default: all) and wait until ready
aem instance stop [name...]
aem instance restart [name...]
aem instance status [name...]
aem instance wait [name...]             block until ready (for scripts/agents)
aem instance logs <name> [--file error.log] [--lines 100] [--follow]
aem instance open <name> [--path /aem/start.html]   print or open URL
aem sdk download [--no-open]
aem sdk install --quickstart <zip|jar> [--forms <zip|far>] [--instance name...] [--force]
aem build [module] [--skip-tests] [--no-profile] [-- <extra mvn args>]
aem project create --title "My Site" --package mysite [--dir .]
aem env list | show | test | login | logout | trust <env>
aem crx <env> ls | tree | get | cat | stat | open [path]      (also: aem crx ls /content -e stage)
aem query <env> '<querybuilder params>' [-p k=v] [--file f] [--all] [--paths|--ndjson|--count]
aem content sync <path...> --from <env> --to <env> [--exclude re] [--no-backup] [--confirm-env name]
aem content pull|push <path...>                  sync with --to local / --from local defaults
aem content package create|install|ls|rm        build/download, upload/install, list, delete packages
aem doctor
aem config show | path | init | validate | schema
aem mcp                                 MCP server on stdio
```

Global flags: `--json`, `-q/--quiet`, `-v/--verbose`, `--no-color` (also `NO_COLOR`), `-C/--cwd <dir>`, `--config <file>`, `-y/--yes`, `--dry-run` (where it applies), `-h/--help`, `--version`.

Rules: `--help` on every level; unknown flags are usage errors (exit 2), never ignored; positional arguments are optional where a default is safe; flags have long forms, with short forms only for the common ones.

## Output contract

- Human output goes to **stdout**; progress, warnings and logs go to **stderr**.
- With `--json`, stdout holds exactly one JSON document and nothing else:

```json
{ "ok": true,  "data": { ... } }
{ "ok": false, "error": { "code": "PORT_IN_USE", "message": "...", "hint": "...", "details": { } } }
```

- `instance logs --follow --json` emits newline-delimited JSON events instead of a single document.
- Colour only when stdout is a TTY, `NO_COLOR` is unset and `--no-color` is not given.

### Exit codes

| code | meaning                 | error codes                                                                                                             |
| ---- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 0    | success                 |                                                                                                                         |
| 1    | unexpected failure      | `INTERNAL`, `COMMAND_FAILED`                                                                                            |
| 2    | usage error             | `USAGE`                                                                                                                 |
| 3    | configuration error     | `CONFIG_INVALID`, `CONFIG_UNREADABLE`, `SDK_HOME_UNSET`, `UNKNOWN_INSTANCE`, `UNKNOWN_MODULE`                           |
| 4    | environment problem     | `JAVA_NOT_FOUND`, `MAVEN_NOT_FOUND`, `NOT_INSTALLED`, `NO_PROJECT`, `NOT_FOUND`, `INSUFFICIENT_DISK`, `INVALID_ARCHIVE` |
| 5    | conflict / precondition | `PORT_IN_USE`, `ALREADY_RUNNING`, `NOT_RUNNING`, `NOT_MANAGED`, `ALREADY_EXISTS`, `LOCKED`, `CONFIRMATION_REQUIRED`     |
| 6    | timeout / cancelled     | `TIMEOUT`, `CANCELLED`, `STARTUP_FAILED`                                                                                |
| 7    | remote / auth failure   | `AUTH_REQUIRED`, `AUTH_FAILED`, `REMOTE_ERROR`, `UNREACHABLE`                                                           |

Codes are part of the public API: they may be added, never renamed.

## Configuration

Precedence (high to low): flags, environment, project file, user file, defaults.

- Project: `aem.config.json` in the working directory or any parent (nearest wins).
- User: `$XDG_CONFIG_HOME/aemkit/config.json` (`~/.config/aemkit/` on Linux/macOS, `%APPDATA%\aemkit\` on Windows).
- `--config` or `AEM_CONFIG` selects one file and disables lookup.
- Validated with a strict schema: unknown keys are errors (typos should not pass silently). `aem config schema` prints the JSON Schema; files may set `"$schema"` for editor completion.
- Secrets are never read from config files. They come from the environment (`AEM_ENV_<NAME>_TOKEN`, `_PASSWORD`, `_CLIENT_SECRET`), the user-level credentials file written by `aem env login`, or, in VS Code, secret storage.

```jsonc
{
  "$schema": "https://unpkg.com/aemkit-cli/dist/aem.config.schema.json",
  "sdk": {
    "home": "~/aem-sdk",
    "java": { "home": "", "version": 21, "opts": ["-Xmx2g", "-Djava.awt.headless=true"] },
    "instances": {
      "author": { "port": 4502, "debugPort": 5005 },
      "publish": { "port": 4503, "debugPort": 5006 },
    },
  },
  "maven": { "goals": ["clean", "install"], "args": [], "skipTests": false },
  "project": { "archetypeVersion": "58", "pluginVersion": "3.4.1", "properties": {} },
  "content": { "group": "aemkit", "maxPackageMb": 500 },
  "environments": {
    "stage": { "url": "https://author-p1-e2.adobeaemcloud.com", "auth": { "type": "token" } },
    "dev": {
      "url": "https://author-p1-e1.adobeaemcloud.com",
      "auth": { "type": "oauth-s2s", "clientId": "...", "scopes": ["..."] },
      "access": "write",
    },
  },
}
```

Environment: `AEM_CONFIG`, `AEM_SDK_HOME`, `AEM_JAVA_HOME`, `AEM_LOCAL_PASSWORD`, and per-environment secrets `AEM_ENV_<NAME>_TOKEN` / `_PASSWORD` / `_CLIENT_SECRET`. Secrets can also live in the user-level credentials file written by `aem env login` (mode 0600, bound to the environment's origin). Environments defined by a _project_ file need `aem env trust <env>` before they receive credentials. Full design: [docs/design-environments.md](docs/design-environments.md).

## Instance model

On disk (`<sdk.home>/<name>/`):

```
aem-<name>-p<port>.jar     quickstart jar (named so the jar picks run mode and port)
crx-quickstart/            created by AEM on first start
.aemkit/state.json         { pid, startedAt, jar, java }   written atomically
.aemkit/lock               held during start/stop/install (stale locks are detected)
```

State machine reported by `status`: `stopped` · `starting` (process alive, HTTP not ready) · `running` (login page answers) · `stopping` (a stop is in progress; AEM takes tens of seconds to shut down) · `crashed` (state file present but nothing alive).

**Process groups.** The quickstart launcher forks the real JVM into the same process group and may exit first, so liveness is checked on the whole group (`kill(-pgid, 0)`), signals go to the group, and `stop` only returns once the group is empty.

Start: lock → preflight (jar present, working Java, HTTP and debug ports free) → spawn detached with stdout/stderr to `crx-quickstart/logs/stdout.log` → write state → optionally wait. If the process exits during startup, the error carries the last log lines. Stop: mark `stopping` → SIGTERM to the group (JVM shutdown hooks) → SIGKILL after the timeout; on Windows an OSGi stop request then `taskkill`. A process is only treated as ours if its state file says so and, where the OS permits, its command line contains our jar.

Log reads accept only a bare `*.log` file name inside the instance's `logs/` directory.

## MCP server

`aem mcp` serves stdio. One tool per operation, snake_case, input validated by the same zod schemas the CLI uses, result returned as `structuredContent` plus a short text summary. Errors are tool errors carrying `code`, `message`, `hint`. Annotations: read-only tools (`instance_list`, `instance_status`, `instance_logs`, `doctor`, `config_show`, `build_plan`, `content_plan`) are `readOnlyHint`; `instance_stop`, `instance_restart`, `content_sync`, `content_package_install` and `content_package_rm` are marked destructive/non-idempotent. Environment tools (`env_list`, `env_test`, `crx_*`, `query_run`, `content_package_ls`) are read-only. There are deliberately no tools for login, logout or trust; nothing prompts. Also exposes resources (`aem://config`, `aem://instances`) and a log tail resource.

## Testing

- Unit and integration tests use `node:test` with a fake JDK (a script that serves the login page) and a mock Package Manager HTTP server; the same tests run on Linux, macOS and Windows in CI.
- CLI contract tests run the bundled binary and assert JSON shapes and exit codes.
- MCP tests use the SDK's in-memory transport.
- A manual, opt-in real-SDK smoke test (`AEM_SMOKE_QUICKSTART=...`) boots an actual instance.

## Status

Implemented and tested: core, CLI, MCP server, VS Code extension (reads `aem.config.json`; no parallel settings, so there is one source of truth). Environments, `crx`, `query` and generalised `content` (phase 1, read-only browsing; writes only through `content`) are implemented and were exercised against the real SDK for the local environment; a real Cloud Service dev author was checked (browsing, queries, MCP tools, and package create plus a dev-to-local sync all work; Package Manager needs the CDN rule from Adobe's restricted-access page, and aemkit explains the 406 when it is missing). The VS Code Environments view is implemented but not clicked through by hand. Auth methods verified against the real dev author: `token`, `command`, `oauth-s2s` (browsing and queries; its technical account needs write access to `/etc/packages` for packages). A browser/SSO login was tried and removed, see docs/design-environments.md. Planned: gated repository writes, shell completion, an opt-in real-SDK smoke test in CI.
