# Security model

aemkit holds credentials for your AEM environments and can change content on them. This page lists what it does to keep that safe, and what it deliberately does not do. Each statement is enforced in `packages/core`, so the CLI, the MCP server and the VS Code extension behave identically.

## What it protects against

| Risk                                                                  | Control                                                                                                                                                                                                                 |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A credential being sent to the wrong host                             | Every environment's HTTP client is pinned to its own origin. Requests to other origins are refused; redirects are followed only within the origin.                                                                      |
| A stored token being redirected by editing a URL                      | Each credential entry records the origin it was issued for and is only returned for that origin.                                                                                                                        |
| Sending secrets in clear text                                         | Remote URLs must be `https` (plain `http` only for localhost). URLs containing a user name or password are rejected.                                                                                                    |
| A cloned repository pointing your credentials at an attacker's server | Environments defined in a **project** `aem.config.json` are untrusted until you run `aem env trust <env>`; approval is keyed by name **and** origin, so a changed URL asks again.                                       |
| A cloned repository running programs                                  | `command` authentication is allowed only in the **user-level** config; a project file that defines one is rejected.                                                                                                     |
| Secrets in config files, logs and output                              | Config files never hold secrets (the schema has no field for them). Secrets come from environment variables, the credentials file or VS Code secret storage, and are redacted from error messages and results.          |
| World-readable credentials                                            | `credentials.json` is written atomically with mode 0600 and aemkit refuses to read it if it is group- or world-readable (Linux, macOS).                                                                                 |
| Accidental writes to a shared or production instance                  | Environments are read-only by default; writing needs `access: "write"` in the config, an explicit confirmation, and for `protected` environments the exact name.                                                        |
| Overwriting code on Cloud Service                                     | `/apps`, `/libs` and `/oak:index` are refused as targets on `*.adobeaemcloud.com`.                                                                                                                                      |
| Not knowing what was changed from this machine                        | Every attempted write is appended to a 0600 audit log (`aem audit`); it holds names and paths, never credentials.                                                                                                       |
| Losing content in a sync                                              | A rollback package of the same paths is built on a remote target first.                                                                                                                                                 |
| Runaway downloads and reads                                           | Size and count caps: packages (`content.maxPackageMb`, default 500 MiB), `crx cat` (5 MiB; MCP 1 MiB), tree depth 5, query results (10000 hits, page 1000), log lines (10000).                                          |
| Shell injection                                                       | Nothing is run through a shell. Programs are started with argument arrays. The one exception, Windows `.cmd` and `.bat` files, goes through `cmd.exe` with strict quoting that rejects anything it cannot quote safely. |
| Path tricks                                                           | Repository paths are normalised and `..` segments are rejected; log reads accept only bare `*.log` names in the instance's log directory.                                                                               |
| Killing the wrong process                                             | `instance stop` signals only processes aemkit started (state file) and, where the OS permits, whose command line contains the instance's jar.                                                                           |
| Leftovers on disk                                                     | Downloaded packages go to a private temporary directory (mode 0700) and are deleted afterwards; temporary packages on the servers are removed even after failures.                                                      |

## What an agent can and cannot do

- Agents (via MCP or the CLI) can read environments, run queries, and, with explicit confirmation, change content on environments the **user** configured as writable.
- There are **no** MCP tools to log in, log out, trust an environment, add or remove environments or instances, or change configuration. Secrets are never accepted as tool arguments and never returned.
- Destructive tools (`content_sync`, `content_package_install`, `content_package_rm`, `instance_stop`, `instance_restart`) are annotated as destructive so clients can ask the user, and the destructive content tools refuse to run without `confirm: true`.
- A refusal is final: the codes `READ_ONLY_ENVIRONMENT`, `CONFIRM_ENV_MISMATCH`, `IMMUTABLE_CONTENT` and `ENVIRONMENT_UNTRUSTED` say the user's configuration forbids the action.

## Credentials in practice

- Prefer `token` environments for people (24-hour tokens limit exposure) and `oauth-s2s` with a least-privilege technical account for automation.
- Put `access: "write"`, `command` authentication and anything personal in the **user** config, not in a repository.
- Mark production `protected: true`, and leave it at `access: "read"` unless you truly write to it.
- Delete downloaded credential files (for example the `…-secret.json` the AEM Developer Console offers) after storing the secret.
- `aem env logout <env>` removes a stored credential. Rotate an `oauth-s2s` secret in the AEM Developer Console if it may have leaked.
- In CI, supply secrets through your CI's secret store as `AEM_ENV_<NAME>_…` variables; do not write a credentials file.

## What aemkit does not protect against

- A compromised machine or user account: anything that can read your user-level files or environment can use your credentials.
- A token's own power: a Local Development Access Token acts as you, with your permissions, until it expires.
- Mistakes inside the permissions you granted: a user with `access: "write"` who confirms a sync replaces content. The rollback package limits the damage; it does not prevent it.
- The trustworthiness of AEM and the network beyond TLS: aemkit relies on normal certificate validation and does not pin certificates.

## Reporting a vulnerability

Please report security problems privately to the maintainers rather than in a public issue, and include the aemkit version (`aem --version`) and steps to reproduce.
