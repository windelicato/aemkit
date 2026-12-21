# aemkit

[![CI](https://github.com/windelicato/aemkit/actions/workflows/ci.yml/badge.svg)](https://github.com/windelicato/aemkit/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/aemkit-cli.svg)](https://www.npmjs.com/package/aemkit-cli)
[![VS Code Marketplace](https://img.shields.io/visual-studio-marketplace/v/windelicato.aemkit-vscode.svg?label=VS%20Code)](https://marketplace.visualstudio.com/items?itemName=windelicato.aemkit-vscode)
[![license](https://img.shields.io/npm/l/aemkit-cli.svg)](LICENSE)

**Your whole AEM as a Cloud Service workflow in one tool, for you and for your AI agent.** Run local SDKs, build your project, and browse, query and sync content on dev, stage and prod, from the VS Code sidebar, the `aem` command line, or an MCP server. All three are the same code with the same configuration and credentials, so they never disagree.

![Several SDKs with colour-tagged instances and environments, and the environment variable editor open](docs/images/mp-env-vars.png)

## Why aemkit

- **Several SDKs, one click each.** Install from the zip you downloaded, update it from a newer zip, start, stop, restart or debug author and publish, and read their logs. Give every SDK its own colour, ports and environment variables, and switch between client projects without port clashes. Java is spawned directly and tracked by process id and process group, so it behaves the same on macOS, Linux and Windows.
- **Build the right thing.** `aem build` (or right-click a module in VS Code) picks the correct install profile for the module you are in, with a quick `--fast` preset for local development and per-module overrides. `aem project create` scaffolds a project from the Adobe archetype.
- **CRXDE Lite without the browser.** Browse the repository as a tree, open node properties and file contents, and run Query Builder queries with paging and machine-readable output, on your local SDK, Cloud Service and on-prem alike: `aem crx stage ls /content`, `aem query stage 'path=/content&type=cq:Page'`.
- **Dev, stage and prod side by side.** A named list of environments, grouped in folders and tagged with colours. Remote environments are read-only until you opt in, and every write asks for confirmation.
- **Sync content and build packages between any environments.** Build a package on the source, download it and install it on the target, with a rollback package, access levels and confirmations. `pull` and `push` are sync with a local end, and `aem content package` creates, installs, lists, restores and removes packages on their own.
- **Built for agents.** `aem mcp` is an MCP server and `--json` on every command gives a stable `{ok, data}` or `{ok:false, error:{code, message, hint}}` document, so an assistant can list environments, browse, query, diff and help debug your live instances, and it never sees your credentials.

> **Install the CLI alongside the VS Code extension.** `npm install -g aemkit-cli` gives your agent the same environments and credentials you use in the sidebar, so it can interact with your live environments and help debug them. See [Using it from an AI agent](#using-it-from-an-ai-agent).

Everything is one implementation (`packages/core`). The CLI, the MCP server and the VS Code extension are thin front ends over it.

## Contents

- [Install](#install)
- [Five-minute tour](#five-minute-tour)
- [What it does, in detail](#what-it-does-in-detail)
- [Documentation](#documentation)
- [Command cheat sheet](#command-cheat-sheet)
- [Configuration in one page](#configuration-in-one-page)
- [Authentication in one page](#authentication-in-one-page)
- [Safety model](#safety-model)
- [Using it from an AI agent](#using-it-from-an-ai-agent)
- [VS Code](#vs-code)
- [Platform support and verification status](#platform-support-and-verification-status)
- [Development](#development)

## Install

Requirements: **Node 20 or newer**, a **JDK** matching your SDK (21 by default), and **Maven** or a project `mvnw` for builds.

```sh
npx aemkit-cli doctor          # try it without installing (the package is aemkit-cli; the command it installs is `aem`)
npm install -g aemkit-cli      # installs the `aem` command
aem --version
```

The package bundles all its dependencies into one file, so installing it pulls in nothing else. Java is found, in order, from `sdk.java.home` in the config, `AEM_JAVA_HOME`, `JAVA_HOME`, [SDKMAN](https://sdkman.io), `PATH`, and on macOS `/usr/libexec/java_home`. `aem doctor` tells you which one it picked.

## Five-minute tour

```sh
aem config init                                    # writes a starter aem.config.json
aem sdk download                                   # opens Adobe's SDK download page: sign in, download the zip
aem sdk install --quickstart ~/Downloads/aem-sdk-2026.11.zip
aem instance start                                 # starts author and publish, waits until both answer
aem instance list

aem env login dev                                  # opens the AEM Developer Console; paste the 24 h token
aem crx dev ls /content -l                         # browse the dev author
aem query dev 'path=/content/mysite&type=cq:Page&p.limit=5'
aem content pull /content/mysite/en --from dev --yes    # dev -> your local author

aem build ui.apps --skip-tests                     # right AEM profile chosen for you
aem instance stop
```

The `dev` environment must exist in your config first; see [Environments and authentication](docs/guides/environments.md). Add `--json` to any command to get one JSON document on stdout. Add `--help` to any command for its options.

## What it does, in detail

### Local instances

`aem sdk install` unpacks the quickstart jar (and optionally the Forms add-on) into one directory per instance under `sdk.home`. `aem instance start` launches `java -jar` directly (no shell, no wrapper scripts), writes a state file, and waits until the login page answers. Instances have a state: `stopped`, `starting`, `running`, `stopping`, `crashed`. `stop` only signals processes aemkit started and verified. See the [Local SDK guide](docs/guides/local-sdk.md).

### Environments

An _environment_ is a named AEM instance: `local` (your SDK author, implicit), `local:publish`, and any you define under `environments` in the config (Cloud Service dev, stage, prod, or on-prem). Each has a URL, an authentication method, an access level (`read` by default, or `write`) and an optional `protected` flag. See [Environments and authentication](docs/guides/environments.md).

### Browsing and queries

`aem crx` lists, shows and reads repository nodes through Sling JSON, the same data CRXDE Lite shows. `aem query` runs Query Builder queries and pages through results. Neither needs a browser. See [Browse and query](docs/guides/browse-and-query.md).

### Content sync

`aem content sync --from stage --to dev /content/mysite/en` builds a package of the paths on the source, downloads it and installs it on the target. Remote targets get a rollback package of the same paths first. `pull` is `sync` with a local target, `push` is `sync` with a local source, and `aem content package` creates, installs, lists and removes packages on their own. **Content sets** name a site's paths once (pages, bios, assets, split into parts), committed with the project so the whole team pulls the same content, and runnable from CI: `aem content set sync mysite`. See [Content sync](docs/guides/content-sync.md) and [Content sets](docs/guides/content-sets.md).

### For agents

Every operation exists as an MCP tool and as a `--json` CLI command, returns the same `{ok, data}` or `{ok:false, error:{code, message, hint, details}}` document, and never prompts. See [Agents](docs/agents.md) and the [MCP tool reference](docs/reference/mcp-tools.md).

## Documentation

Everything is under [docs/](docs/README.md). The main entry points:

| Document                                                                   | What it covers                                                 |
| -------------------------------------------------------------------------- | -------------------------------------------------------------- |
| [Getting started](docs/getting-started.md)                                 | install, first run, and the first useful things to try         |
| [Configuration](docs/configuration.md)                                     | every config key, files, precedence, environment variables     |
| [Local SDK guide](docs/guides/local-sdk.md)                                | SDK install, instances, logs, builds, projects, doctor         |
| [Environments and authentication](docs/guides/environments.md)             | defining environments, tokens, OAuth, access levels, trust     |
| [Browse and query](docs/guides/browse-and-query.md)                        | `aem crx` and `aem query`                                      |
| [Content sets](docs/guides/content-sets.md)                                | shared groups of paths to pull, by hand or from CI             |
| [Content sync](docs/guides/content-sync.md)                                | packages, sync, rollback, safety rules                         |
| [VS Code extension](docs/guides/vscode.md)                                 | views, commands, credentials                                   |
| [Agents and MCP](docs/agents.md)                                           | connecting an agent, the workflow, the error playbook          |
| [Troubleshooting](docs/troubleshooting.md)                                 | symptoms and fixes, including Cloud Service specifics          |
| [Security](docs/security.md)                                               | how credentials, trust and writes are protected                |
| [CLI reference](docs/reference/cli.md)                                     | every command and option (generated from the code)             |
| [MCP tool reference](docs/reference/mcp-tools.md)                          | every tool and parameter (generated from the code)             |
| [Error codes](docs/reference/error-codes.md)                               | every error code, its exit code, and what to do (generated)    |
| [Architecture and contributing](docs/contributing.md)                      | design principles, layout, tests, how to add an operation      |
| [DESIGN.md](DESIGN.md), [environments design](docs/design-environments.md) | design records, including what was tried and rejected, and why |

The three files under `docs/reference/` are generated from the code. `npm run docs` regenerates them and `npm run docs:check` (part of `npm run check`) fails if they are stale.

## Command cheat sheet

| Command                                                             | What it does                                                                       |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `aem instance list\|status\|start\|stop\|restart\|wait\|logs\|open` | manage local instances                                                             |
| `aem sdk download`                                                  | open Adobe's SDK download page in the browser                                      |
| `aem sdk install`                                                   | unpack the quickstart (and Forms add-on) into each instance                        |
| `aem sdk update --quickstart <zip>`                                 | swap in a newer quickstart (and Forms add-on), keeping the repository              |
| `aem sdk env\|env-set\|env-unset\|env-file`                         | environment variables passed to an SDK's AEM processes                             |
| `aem build [module] [--fast] [-- mvn args]`                         | Maven with `autoInstallSinglePackage` / `autoInstallPackage` / `autoInstallBundle` |
| `aem project create`                                                | new project from the Adobe archetype                                               |
| `aem env list\|show\|add\|remove\|test\|login\|logout\|trust`       | environments and credentials                                                       |
| `aem crx <env> ls\|tree\|get\|cat\|stat\|open`                      | browse the repository over HTTP                                                    |
| `aem query <env> '<params>'`                                        | Query Builder                                                                      |
| `aem content sync\|pull\|push`                                      | copy content between environments                                                  |
| `aem content package create\|install\|ls\|restore\|rm`              | work with packages directly; `restore` reinstalls a rollback package               |
| `aem content set list\|show\|add\|remove\|sync`                     | shared groups of paths to pull, with last-installed times                          |
| `aem content diff <paths> --from A --to B`                          | compare pages and assets before syncing (read-only)                                |
| `aem audit`                                                         | log of writes made with aemkit on this machine                                     |
| `aem completion bash\|zsh\|fish\|powershell`                        | shell completion script                                                            |
| `aem doctor`                                                        | diagnose Java, Maven, config, disk, instances, environments                        |
| `aem agent install\|list`                                           | copy example Claude Code skills for the MCP server into `.claude/skills`           |
| `aem config show\|path\|validate\|schema\|init`                     | configuration                                                                      |
| `aem mcp`                                                           | MCP server on stdio                                                                |

Global options on every command: `--json`, `-q/--quiet`, `-v/--verbose`, `--no-color`, `-C/--cwd <dir>`, `--config <file>`, `-e/--env <name>`, `-y/--yes`, `-h/--help`, `--version`. Exit codes: 0 ok, 1 unexpected, 2 usage, 3 config, 4 environment, 5 conflict or precondition, 6 timeout or cancelled, 7 remote or authentication. The full list is in the [error code reference](docs/reference/error-codes.md).

## Configuration in one page

`aem.config.json` in the project (found by searching upward) is merged over the user file (`~/.config/aemkit/config.json`, or `%APPDATA%\aemkit\config.json` on Windows), which is merged over the defaults. Keys this version does not know are ignored with a warning, so a config written by a newer aemkit still loads; wrong values are errors. `aem config schema` prints the JSON Schema, `aem config init` writes a starter file plus a copy of the schema next to it (`"$schema": "./aem.config.schema.json"`, for editor completion), and `aem config show` prints the effective values.

```jsonc
{
  "sdk": {
    "home": "~/aem-sdk",
    "instances": {
      "author": { "port": 4502, "debugPort": 5005 },
      "publish": { "port": 4503, "debugPort": 5006 },
    },
  },
  "environments": {
    "dev": { "url": "https://author-p1-e1.adobeaemcloud.com", "auth": { "type": "token" } },
    "prod": {
      "url": "https://author-p1-e2.adobeaemcloud.com",
      "auth": { "type": "token" },
      "protected": true,
    },
  },
}
```

Every key, its default and its meaning is in [Configuration](docs/configuration.md). Secrets are never read from config files.

## Authentication in one page

| `auth.type` | Use it for                                                              | Where the secret comes from                                                                              |
| ----------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `token`     | people: a Local Development Access Token from the AEM Developer Console | `AEM_ENV_<NAME>_TOKEN`, or `aem env login <env>` (which opens the console page and stores it, mode 0600) |
| `oauth-s2s` | automation: an OAuth Server-to-Server credential (technical account)    | `AEM_ENV_<NAME>_CLIENT_SECRET`, or `aem env login <env>`; access tokens are minted and cached for you    |
| `basic`     | on-prem or SDK instances with a username and password                   | `AEM_ENV_<NAME>_PASSWORD`, or `aem env login <env>`                                                      |
| `command`   | anything else: runs a program that prints a token                       | the program (user-level config only)                                                                     |

Cloud Service author instances do not accept passwords for people, and Adobe Developer Console "user authentication" credentials are scoped to Adobe's OpenAPI-based AEM APIs, not to the endpoints aemkit uses. A browser SSO login was built, tested against a real author and removed; see [the findings](docs/design-environments.md#sso-findings-browser-login-removed). Setup steps and the order credentials are looked up in are in [Environments and authentication](docs/guides/environments.md).

## Safety model

- Remote environments are **read-only by default**. Writing needs `"access": "write"` in your configuration, `--yes` (or MCP `confirm: true`), and for `protected` environments also `--confirm-env <name>`.
- Content sync to a remote target builds a **rollback package** of the same paths first.
- `/apps`, `/libs` and `/oak:index` are refused as targets on `*.adobeaemcloud.com` (deploy code through Cloud Manager).
- Credentials are only sent to the environment's own https origin, are never written to the config, never appear in output, and a project file cannot make aemkit send your credentials anywhere new until you run `aem env trust`.
- `aem instance stop` only signals processes aemkit started. Nothing is run through a shell.
- The MCP server has no tools to log in, log out or trust an environment, and its destructive tools require explicit confirmation.

Details: [Security](docs/security.md).

## Using it from an AI agent

This is the point of installing the CLI next to the extension: your agent works with the same configured environments and stored credentials you do, and the same safety rules apply.

```sh
npm install -g aemkit-cli                        # the `aem` command
claude mcp add aem -- npx -y aemkit-cli mcp      # Claude Code
```

```jsonc
{ "mcpServers": { "aem": { "command": "npx", "args": ["-y", "aemkit-cli", "mcp"] } } }
```

Then ask it to check why a component renders differently on stage, find every page that uses a template on dev, compare a path between stage and prod, or build a package of a content tree. Start with the `doctor` tool, then `env_list` and `env_test`. Read [Agents](docs/agents.md) for the recommended workflow and what to do for each error code.

## VS Code

The **AEM Kit** extension adds an AEM sidebar with three views, over the same `aem.config.json` and the same code as the CLI. The code is bundled into the extension, so it runs without `node` or the CLI, but install `aemkit-cli` as well so your agent can use the same environments and credentials (they are shared through the user-level credentials file). See [VS Code extension](docs/guides/vscode.md). Build it locally with `npm run package:vscode` (writes `packages/vscode/aemkit.vsix`).

**Instances**: several SDKs side by side, each with its own colour, ports and environment variables. Live status, start, stop, restart, debug, logs, open, install and update from a zip.

![An author running with its PID and port, next to the SDK's environment variable editor](docs/images/sdk-env-vars.png)

**Maven Modules**: build the module you are in. Right-click for Build, Build (Skip Tests), Build (Fast) and Show Build Command. Builds are VS Code tasks, so the output lands in the terminal panel.

![Build (Fast) of an archetype project deployed to the running author](docs/images/build-fast.png)

**Environments**: your local SDK and every remote environment, with a lazy CRXDE-style repository browser, node properties and a Query Builder runner.

![The repository tree expanded to a component, its properties, and a Query Builder result](docs/images/crx-properties.png)

## Platform support and verification status

aemkit is written to behave identically on macOS, Linux and Windows (no shell, no text scraping of `ps` or `tasklist`, Windows `.cmd` handled explicitly). The continuous-integration workflow runs the tests on all three with Node 20 and 22 (plus the VS Code extension tests), and passes. It has also been run by hand on Windows and macOS; Linux has been covered by CI only.

What has actually been run against real systems, so you know how far to trust each part:

| Area                                                                                            | Status                                                                               |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Unit, contract and MCP tests (mock servers, fake JDK)                                           | pass on macOS, Linux and Windows (CI)                                                |
| Real SDK on macOS: install, start/stop, logs, builds, browsing, queries, package create/install | verified                                                                             |
| Real Cloud Service author, token login: browse, query, package create and download, MCP tools   | verified on a dev and a prod author (nothing was written to prod)                    |
| Real sync dev to local, and prod to dev (two real instances) with rollback package              | verified                                                                             |
| `content diff` (real prod vs dev), token expiry display on real Adobe tokens                    | verified                                                                             |
| `content package restore`, install dry run, audit log, shell completion                         | mock server and syntax checks only; not yet run against a real author                |
| `oauth-s2s` against Adobe IMS                                                                   | verified for browsing and queries; package create needs `/etc/packages` write access |
| `command` auth provider                                                                         | verified                                                                             |
| Windows on a real machine                                                                       | verified                                                                             |
| Linux on a real machine, a stage environment, a real agent over MCP                             | not yet verified                                                                     |

## Development

```sh
npm ci
npm run check        # typecheck, lint, format, tests, generated-docs check
npm run build        # packages/cli/dist/aem.js
npm run docs         # regenerate docs/reference/*
```

See [Architecture and contributing](docs/contributing.md). MIT licensed.
