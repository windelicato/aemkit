# Using aemkit from an AI agent

aemkit is built to be driven by agents as well as people. Two equivalent interfaces sit over the same code:

- the **MCP server** (`aem mcp`, stdio), with one tool per operation;
- the **JSON CLI** (`--json` on every command), for agents that run shell commands.

Neither ever prompts, both return the same result document, and both use the same stable error codes. Pick whichever your agent supports; mixing them is fine.

This page is written for agents and for the people configuring them. Exact parameters are in the [MCP tool reference](reference/mcp-tools.md), exact flags in the [CLI reference](reference/cli.md), and every code in the [error code reference](reference/error-codes.md).

## Connect

Pick the line that matches how you run your agent. All of them start the same server, `aem mcp`.

**Claude Code (terminal).** Registers the server for the current project only (`--scope local`, the default), for everyone in the project (`--scope project`, writes `.mcp.json`) or for you everywhere (`--scope user`):

```sh
claude mcp add aem -- aem mcp                     # aemkit installed globally (npm install -g aemkit-cli)
claude mcp add aem -- npx -y aemkit-cli mcp       # no install needed
claude mcp list                                   # should show: aem ... Connected
```

**Claude Code in VS Code, or any setup where the `claude` command is not on your `PATH`.** The extension bundles the binary at `~/.vscode/extensions/anthropic.claude-code-*/resources/native-binary/claude`, so run `claude mcp add` through that path, or skip the command and write the file yourself. Put this in `.mcp.json` at the project root (Claude Code asks you to approve project servers the first time):

```jsonc
{ "mcpServers": { "aem": { "command": "aem", "args": ["mcp"] } } }
```

**Claude Desktop, Cursor, Windsurf and other MCP clients.** Add the same block to the client's MCP config (for Claude Desktop that is `claude_desktop_config.json`). If the client does not inherit your shell `PATH`, use the full path to `aem` (`which aem`) as the `command`, or use `npx` as below:

```jsonc
{ "mcpServers": { "aem": { "command": "npx", "args": ["-y", "aemkit-cli", "mcp"] } } }
```

**Check it by hand.** The server speaks JSON-RPC on stdin and stdout. This should print the server's instructions and a `doctor` result:

```sh
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"doctor","arguments":{}}}' | aem mcp
```

When stdin closes, the server finishes the calls it is running before it exits, so piped scripts like this get every reply.

**What the server tells an agent.** On connection it sends instructions (visible to the client as the server's `instructions`): the tool naming scheme, the order to start in (`doctor`, `env_list`, `env_test`), that remote environments are read-only unless configured otherwise, that replacing content needs `confirm: true`, and that the agent cannot log in. Tool names are `instance_*`, `build_*`, `crx_*`, `query_run`, `content_*`, `env_*`, `audit_log`, `doctor` and `config_show`. Note that `query_run` takes its Query Builder string as `query` and `content_sync` takes `from`/`to`; the [tool reference](reference/mcp-tools.md) lists every parameter.

**Troubleshooting registration**

| Symptom                                                                               | Cause and fix                                                                                                                       |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `claude: command not found`                                                           | The CLI is not on `PATH` (common when you only use the VS Code extension). Use the bundled binary path above, or write `.mcp.json`. |
| `aem: command not found` in the client's log, or the server shows "Failed to connect" | The client does not see your shell's `PATH`. Use the absolute path from `which aem`, or the `npx` form.                             |
| Server connects but tools fail with `AUTH_REQUIRED`                                   | The user has no token stored for that environment. They run `aem env login <env>` (or use the VS Code extension); agents cannot.    |
| Tools use the wrong project's config                                                  | Start the server in the project directory, or pass `cwd` to the tool.                                                               |
| Unknown tool or `USAGE` error after guessing a name                                   | Use the names above, or read the tool list the client got at connection time; do not guess.                                         |

- **Working directory.** Start the server in the AEM project, or pass `cwd` (an absolute path) to each tool, so `aem.config.json` and the Maven project are found.
- **Credentials.** The server reads secrets from its own environment (`AEM_ENV_<NAME>_TOKEN`, `_PASSWORD`, `_CLIENT_SECRET`) or the user's credentials file. They are never passed as tool arguments, never returned, and never logged. Put them in the MCP server's `env` block or have the user run `aem env login <env>` first.
- **Environments.** They must be defined in the user's own config (`~/.config/aemkit/config.json`), or in a project config the user approved with `aem env trust`. There are **no** tools to log in, log out, trust, or add and remove environments: if a credential or an environment is missing, ask the user (`aem env add`, `aem env login`).
- **Not interactive.** If a tool needs something only the user can provide (an SDK zip, a token, an approval), it returns an error with a `hint` instead of waiting.

## Example Claude skills

`aem agent install` copies seven example [Claude Code skills](https://docs.claude.com/en/docs/claude-code/skills) into the project's `.claude/skills/` (the VS Code command **AEM: Add Claude Skills for AI Agents to Project…** does the same). Each is a short playbook for the tools on this page:

| Skill                          | For                                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------------ |
| `aem-debug-environment`        | read-only investigation of dev, stage, prod or local: browse, query, compare, logs   |
| `aem-build-and-deploy`         | plan, build (fast or full) and verify a deploy to the local SDK                      |
| `aem-content-and-packages`     | compare, plan and (only on explicit request) sync content, with the rollback package |
| `aem-local-sdk`                | start, stop, restart and diagnose local author and publish instances                 |
| `aem-content-set-from-project` | discover what content a repository uses and save it as a content set                 |
| `aem-content-set-maintain`     | keep the content set in step with the code (new sites, filters)                      |
| `aem-content-set-split-large`  | break a content set that is too big for one package into parts or `split`            |

```sh
aem agent list                       # names and one-line summaries
aem agent install                    # into ./.claude/skills
aem agent install --dir ~/work/site --skill aem-debug-environment
aem agent install --dry-run
```

It never overwrites or edits an existing file, so you can change the skills freely and run it again to pick up new ones; a skill whose file exists is reported as `exists`. This command is deliberately not an MCP tool: it writes instructions into the project, which should be a decision the user makes.

## Content sets

If the project defines [content sets](guides/content-sets.md), `content_set_list` shows them with their parts and last-installed times, `content_set_plan` shows what a sync would do, and `content_set_sync` runs it (`confirm: true`, like `content_sync`). Prefer them to hand-built path lists: they carry the team's agreed source, target and excludes. To build a set for a repository, an agent calls `content_set_discover` (Vault filters, app ids and conventional paths in a project directory), checks the candidates on the source with `crx_stat`, then `content_set_save` writes the project config file. That tool only adds and updates, and touches no environment.

## The result contract

Every tool result and every `--json` CLI run is exactly one JSON object.

```json
{ "ok": true, "data": { "environment": "dev", "path": "/content", "children": [ ... ] } }
```

An error (message text illustrative):

```json
{
  "ok": false,
  "error": {
    "code": "AUTH_EXPIRED",
    "message": "The token for \"dev\" expired at 2026-12-18T10:00:00.000Z.",
    "hint": "Run `aem env login dev` for a new one (tokens last at most 24 hours).",
    "details": { "environment": "dev" }
  }
}
```

- `code` is stable and meant for logic; `message` is for humans; `hint` says what to do next; `details` is structured context (never secrets).
- In MCP, `ok:false` also sets `isError: true`.
- Multi-instance operations return `data.results[]`, one `{name, ok, data | error}` per instance, **even when the overall result is an error**, so a partial success is never hidden.
- CLI exit codes follow the code: 0 ok, 1 unexpected, 2 usage, 3 config, 4 environment, 5 conflict or precondition, 6 timeout or cancelled, 7 remote or authentication.
- In `--json` mode stdout holds only the document. Progress and warnings go to stderr.

## Recommended workflow

### First contact

1. **`doctor`**: Java (and where it was found), Maven, `sdk.home`, disk, instances, environments, each failure with a `hint`.
2. **`config_show`**: the effective configuration and which files contributed.
3. **`env_list`**: environments, their access level, authentication type and whether a credential is available. **`env_test`** `{env}`: signs in and reports which of repository, Query Builder and Package Manager work, and why not.

### Local instances

1. **`sdk_install`** once, with the absolute path of the downloaded quickstart zip. Ask the user for the path; do not search their disk. If they have not downloaded it, tell them to run `aem sdk download`.
2. **`instance_start`** with `wait: false`, then **`instance_wait`**. A first boot takes minutes; splitting the calls keeps each one under client timeouts. Pass a progress token to `instance_wait` to receive progress notifications.
3. After a failure read **`instance_logs`** with `file: "stdout.log"` (JVM and startup errors); once AEM is up, `error.log`.
4. **`instance_stop`** / **`instance_restart`** are destructive and only act on instances aemkit started.

### Building

**`build_plan`** shows the exact Maven command and AEM profile; **`build_run`** runs it. Build output is not returned (it can be huge); on failure the error carries the Maven exit code, and the user can read the terminal or re-run with `aem build`.

### Reading a remote environment

- Browse: **`crx_ls`**, **`crx_tree`** (depth 1-5), **`crx_get`**, **`crx_stat`**, **`crx_cat`** (1 MiB cap; binary returned as base64).
- Search: **`query_run`** with a `query` string and/or the `path`, `type`, `fulltext`, `order_by`, `properties` fields. Default page size is 20; set `all: true` with `max` (default 1000, hard cap 10000) to page. Always give a `path` and a `type`.
- These tools never change anything, so use them freely to explore before acting. A `403` from AEM comes back as `AUTH_FAILED` with the path in `details`: the account cannot read that path, which is not the same as the path being empty.

### Changing content

1. **`content_plan`** `{paths, from, to}`: validates everything and returns the plan (source, target, filters, whether a rollback package is built) **without contacting any server**.
2. Show the plan to the user and get a clear yes.
3. **`content_sync`** with `confirm: true` (and `confirm_env` equal to the target name when it is `protected`). It replaces content at those paths on the target.
4. Report the rollback package name from the result so the user can restore it.

Other package tools: **`content_package_create`** (builds and downloads a zip to an `out_dir`; changes no content), **`content_package_ls`**, **`content_package_install`** (destructive), **`content_package_rm`** (destructive).

## Error codes and what to do

| Code                                                       | Meaning                                         | What the agent should do                                            |
| ---------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------- |
| `SDK_HOME_UNSET`, `CONFIG_INVALID`                         | configuration problem                           | read `message`; use `config_show`; tell the user what to change     |
| `UNKNOWN_ENVIRONMENT`, `UNKNOWN_INSTANCE`                  | no such name                                    | call `env_list` / `instance_list`; pick from `details`              |
| `NOT_INSTALLED`                                            | no quickstart jar for the instance              | ask the user for the SDK zip, then `sdk_install`                    |
| `JAVA_NOT_FOUND`                                           | no working JDK                                  | tell the user to install JDK 21 or set `sdk.java.home`              |
| `PORT_IN_USE`                                              | something else is on the port                   | do **not** kill it; report `details.port` and ask the user          |
| `ALREADY_RUNNING`                                          | instance is up or starting                      | use `instance_wait` / `instance_list`                               |
| `NOT_MANAGED`                                              | instance answers but aemkit did not start it    | leave it alone and tell the user                                    |
| `STARTUP_FAILED`                                           | the process died while starting                 | read `details.logTail`, then `instance_logs` with `stdout.log`      |
| `TIMEOUT`                                                  | not ready in time                               | it may still be starting: call `instance_wait` again                |
| `CONFIRMATION_REQUIRED`                                    | a destructive step was not confirmed            | show `details.plan` to the user and ask                             |
| `AUTH_REQUIRED`, `AUTH_EXPIRED`                            | no credential, or the 24 h token ran out        | ask the user to run `aem env login <env>`                           |
| `AUTH_FAILED`                                              | rejected, or HTTP 403 for a path                | try another path; if everything fails, ask the user to log in again |
| `ENVIRONMENT_UNTRUSTED`                                    | project-defined environment not approved        | ask the user to review the URL and run `aem env trust <env>`        |
| `READ_ONLY_ENVIRONMENT`, `CONFIRM_ENV_MISMATCH`            | target not writable, or protected               | **do not work around it**; tell the user which setting controls it  |
| `IMMUTABLE_CONTENT`                                        | `/apps`, `/libs`, `/oak:index` on Cloud Service | explain that code deploys through Cloud Manager, not packages       |
| `LIMIT_EXCEEDED`                                           | a size, depth or result cap was hit             | narrow the path, lower `max`, add filters                           |
| `REMOTE_ERROR` (HTTP 406 "Package Manager blocked")        | the CDN blocks `/crx/packmgr`                   | tell the user; browsing and queries still work                      |
| `REMOTE_ERROR` ("tree for /etc/packages … does not exist") | the account cannot create packages              | tell the user the account needs write access to `/etc/packages`     |
| `UNREACHABLE`                                              | network, DNS or VPN                             | report; retry once if it may be transient                           |

## Rules for acting safely

- **Never retry a refused write with different flags.** A refusal (`READ_ONLY_ENVIRONMENT`, `CONFIRM_ENV_MISMATCH`, `IMMUTABLE_CONTENT`, `ENVIRONMENT_UNTRUSTED`) is the user's configuration speaking. Report it.
- **Plan, then confirm, then act** for anything destructive. `confirm: true` means the user said yes to this specific plan.
- **Read before you write.** Use `crx_*` and `query_run` to see what the target holds before replacing it.
- **Prefer narrow paths.** A sync replaces everything under each path.
- **Do not search the filesystem for SDKs or tokens.** Ask the user.
- **Do not print secrets.** aemkit never returns them; do not ask the user to paste them into the conversation.

## Using the CLI instead of MCP

```sh
aem doctor --json
aem env test dev --json
aem crx dev ls /content --json
aem query dev 'path=/content/mysite&type=cq:Page&p.limit=5' --json
aem content sync /content/mysite/en --from stage --to dev --dry-run --json     # plan
aem content sync /content/mysite/en --from stage --to dev --yes --json         # act
```

Parse stdout as JSON and branch on `ok`, `error.code` and the exit code. Use `--quiet` to drop progress from stderr. `aem instance logs <name> --follow --json` is the one command that streams: newline-delimited JSON events.

## Safety properties you can rely on

- `instance_stop` only signals a process aemkit started and verified; it never kills strangers.
- Log tools accept only bare `*.log` names inside the instance's log directory.
- Read-only tools are annotated `readOnlyHint`; `instance_stop`, `instance_restart`, `content_sync`, `content_package_install` and `content_package_rm` are annotated destructive.
- Credentials are only sent over HTTPS (or to localhost), only to the environment's own origin, and never appear in results.
- Writes need the target configured `access: "write"` by the user, explicit confirmation, and (for `protected` environments) the exact environment name.

See [Security](security.md) for the full model.
