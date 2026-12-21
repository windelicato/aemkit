# Troubleshooting

Find the symptom, then the fix. Every aemkit error has a stable `code` and usually a `hint`; run the command with `--json` to see both, and with `--verbose` for diagnostics on stderr. The meaning of every code is in the [error code reference](reference/error-codes.md). When in doubt, run `aem doctor` (local setup) and `aem env test <env>` (a remote environment).

## Setup and Java

| Symptom                                            | Cause and fix                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SDK_HOME_UNSET`                                   | `sdk.home` is empty. Set it in `aem.config.json` (`aem config init` writes one), or set `AEM_SDK_HOME`.                                                                                                                                                                                                        |
| `JAVA_NOT_FOUND`                                   | No working JDK. Install JDK 21 (SDKMAN works: `sdk install java 21-tem`), or set `sdk.java.home` or `AEM_JAVA_HOME`. `aem doctor` lists where it looked.                                                                                                                                                       |
| `aem doctor` warns the Java version does not match | aemkit prefers `sdk.java.version` (21) and falls back to any working JDK. Install the matching one, or change `sdk.java.version` if your SDK needs a different major version.                                                                                                                                  |
| macOS: Java "found" but nothing runs               | `/usr/bin/java` is a stub that prints an install prompt when no JDK is installed. aemkit ignores stubs; install a real JDK.                                                                                                                                                                                    |
| `MAVEN_NOT_FOUND`                                  | Install Maven, put it on `PATH`, or add the Maven wrapper (`mvnw`) to the project.                                                                                                                                                                                                                             |
| `INSUFFICIENT_DISK`                                | `sdk install` needs several GiB per instance. Free space or move `sdk.home`.                                                                                                                                                                                                                                   |
| `INVALID_ARCHIVE`                                  | The file is not a quickstart or Forms add-on archive (or is truncated). Download it again with `aem sdk download`.                                                                                                                                                                                             |
| `CONFIG_INVALID`                                   | The message lists every problem with its path. Keys this version does not know are not errors: they are ignored and listed by `aem doctor` and `aem config validate` (a typo, or a file written by a newer aemkit: update the CLI and the extension so they match). `aem config schema` shows what is allowed. |

## Local instances

| Symptom                     | Cause and fix                                                                                                                                                                  |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PORT_IN_USE`               | Another process owns the port. aemkit never kills it. Stop that process, or change `port` for the instance. If it is a leftover AEM from before, find it yourself and stop it. |
| `NOT_MANAGED`               | Something answers on the port but aemkit did not start it (for example AEM started from a terminal). Stop it the way you started it.                                           |
| `STARTUP_FAILED`            | The process exited while starting. The error includes the last log lines; read the whole file with `aem instance logs <name> --file stdout.log`.                               |
| `TIMEOUT` waiting for ready | A first start takes several minutes. The instance keeps starting; run `aem instance wait`. Raise `--timeout` if your machine is slow.                                          |
| State is `crashed`          | A state file exists but no process of that instance is alive. Read `stdout.log`, then `aem instance start` (it clears the stale state).                                        |
| `LOCKED`                    | Another aemkit command is starting, stopping or installing that instance. Wait for it. A lock left by a dead process is detected and removed automatically.                    |
| Stop seems slow             | AEM takes tens of seconds to shut down; `stop` waits (`--timeout`, default 90) and then forces. The state shows `stopping` meanwhile.                                          |
| Logs are empty              | `error.log` appears once AEM is up. JVM output and early failures are in `stdout.log`. `aem instance logs <name> --list` shows what exists.                                    |

## Build and project

| Symptom                                                               | Cause and fix                                                                                                                                                                                |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NO_PROJECT`                                                          | No Maven `pom.xml` from the working directory upward. Run from the project or pass `--cwd`.                                                                                                  |
| Wrong or no AEM profile                                               | `aem build <module> --dry-run` shows the command and profile. `--no-profile` removes it; `maven.args` adds your own flags.                                                                   |
| `UNKNOWN_MODULE`                                                      | The name does not match a module path, directory or artifactId. `aem build all` builds the root.                                                                                             |
| "The specified global settings file does not exist: …/ui.apps/.mvn/…" | Fixed in aemkit: builds now run from the project root with `-pl <module>`. If you still see it, you are running Maven by hand from inside a module; run it from the root or use `aem build`. |
| Quoting differs between shells                                        | It should not: arguments are passed as an array, never through a shell. Report it if it does.                                                                                                |

## Remote environments

| Symptom                                                  | Cause and fix                                                                                                                                                                                                                                                                                |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `UNKNOWN_ENVIRONMENT`                                    | The name is not in the config. `aem env list` shows what is configured. For `crx` and `query` the environment word comes right after the command (`aem crx dev ls /x`).                                                                                                                      |
| `ENVIRONMENT_UNTRUSTED`                                  | The environment comes from a project `aem.config.json`. Review the URL, then `aem env trust <env>`.                                                                                                                                                                                          |
| `AUTH_REQUIRED`                                          | No credential for the environment. `aem env login <env>` or set `AEM_ENV_<NAME>_TOKEN`.                                                                                                                                                                                                      |
| `AUTH_EXPIRED`                                           | A Local Development Access Token lasts at most 24 hours. `aem env login <env>` again.                                                                                                                                                                                                        |
| `AUTH_FAILED` on everything                              | The credential is for another environment, or the account lacks the product profile. Check with `aem env test <env>`.                                                                                                                                                                        |
| `AUTH_FAILED` ("denied access (HTTP 403)") on one path   | Your account cannot read that path (often parts of `/content/dam` or `/home`). Not an outage: choose another path or ask for access.                                                                                                                                                         |
| HTML "406 Not Acceptable" / "Package Manager is blocked" | Cloud Service's CDN blocks `/crx/packmgr` from outside until your CDN configuration allows it. See [Adobe's page](https://experienceleague.adobe.com/en/docs/experience-manager-cloud-service/content/security/restricted-access-package-manager-workflow). Browsing and queries still work. |
| "The tree for /etc/packages/aemkit does not exist"       | The account cannot create packages: it needs write access to `/etc/packages` (for example the AEM Administrators profile). A read-only technical account can browse and query but not build packages.                                                                                        |
| `REMOTE_ERROR` "non-JSON reply"                          | A login page or CDN page came back instead of JSON: the credential was rejected or the endpoint is blocked. `aem env test <env>` shows which.                                                                                                                                                |
| `UNREACHABLE`                                            | DNS, VPN or an IP allow list on the environment. From a browser on the same network, can you open the author URL?                                                                                                                                                                            |
| `oauth-s2s`: `invalid_client`, `invalid_scope`           | The client id, secret or scopes differ from what the AEM Developer Console shows. Re-copy them exactly as the console shows them (`scopes` in the config is an array of those values).                                                                                                       |
| `oauth-s2s` works for `crx` but not `content`            | The technical account has read access only. Give it write access to `/etc/packages` (and permissions on the content you read).                                                                                                                                                               |
| `crx` shows fewer nodes than CRXDE                       | The Sling JSON endpoint hides nodes your account cannot read, and `ls` is capped at `--limit` (default 200).                                                                                                                                                                                 |

## Writing and syncing

| Symptom                      | Cause and fix                                                                                                                            |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `READ_ONLY_ENVIRONMENT`      | The target has `access: "read"`. Set `"access": "write"` in the user-level config **only if** you intend to write there.                 |
| `CONFIRMATION_REQUIRED`      | Add `--yes` (MCP `confirm: true`) after reading the plan.                                                                                |
| `CONFIRM_ENV_MISMATCH`       | The target is `protected`: add `--confirm-env <exact name>`.                                                                             |
| `IMMUTABLE_CONTENT`          | `/apps`, `/libs` and `/oak:index` cannot be written on Cloud Service through packages. Deploy code through Cloud Manager.                |
| `USAGE` "same instance"      | Source and target have the same origin.                                                                                                  |
| `LIMIT_EXCEEDED`             | A package or response exceeded its cap (`content.maxPackageMb`, 5 MiB for `crx cat`, 10000 hits). Narrow the request or raise the limit. |
| Leftover `aemkit-…` packages | A run was killed before cleanup. `aem content package ls <env>` and `aem content package rm <env> aemkit/<name> --yes`.                  |

## VS Code

| Symptom                                   | Cause and fix                                                                                                                  |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Instances view says no SDK directory      | Create or fix `aem.config.json` (`sdk.home`), or set `aem.configFile`.                                                         |
| Environments view shows a red entry       | Hover or run **Test Environment**; the message and hint are the CLI's. Often an expired token: **Log In to Environment…**.     |
| Login works in VS Code but not in a shell | You chose "Set Author Credentials…" (VS Code's own secret storage), which the CLI cannot read. Use **Log In to Environment…**. |
| Details                                   | View > Output, channels **AEM** and **AEM Environments**.                                                                      |

## Collecting information for a bug report

```sh
aem --version
aem doctor --json
aem config show --json          # secrets are never in the config, so this is safe to share after checking the URLs
aem env test <env> --json
aem <the failing command> --verbose --json
```

Include the exit code and the `code` and `hint` from the error. Do not include tokens; aemkit never prints them, but check anything you paste.
