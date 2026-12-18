# Content sync and packages

`aem content` moves content between any two environments through AEM content packages: build a package of some paths on the **source**, download it, upload and install it on the **target**. It replaces the old "pull from author" feature and generalises it: dev to local, stage to dev, local to dev, prod to stage, any pair.

## The commands

| Command                                          | What it does                                                            |
| ------------------------------------------------ | ----------------------------------------------------------------------- |
| `aem content sync <path...> --from A --to B`     | the general form: A and B are any two environments                      |
| `aem content pull <path...> --from A`            | `sync` with `--to local`                                                |
| `aem content push <path...> --to B`              | `sync` with `--from local`                                              |
| `aem content package create <path...>`           | build a package on an environment and download the zip, install nothing |
| `aem content package install <zip>`              | upload an existing zip to an environment and install it                 |
| `aem content package ls [env]`                   | list packages (aemkit's group by default, `--all` for every group)      |
| `aem content package restore <env> <group/name>` | install a package already on the environment (the rollback path)        |
| `aem content package rm <env> <group/name>`      | delete one package                                                      |
| `aem content diff <path...> --from A --to B`     | compare pages and assets on two environments (read-only)                |
| `aem audit`                                      | the log of writes made with aemkit on this machine                      |

```sh
aem content pull /content/mysite/en /content/dam/mysite --from dev --yes
aem content sync /content/mysite/en --from stage --to dev --yes
aem content push /content/mysite/en --to dev --yes
aem content package create /content/mysite --from prod --out ./packages
aem content package install ./packages/mysite.zip --to local --yes
aem content package ls dev
aem content package ls dev --all
```

All options are in the [CLI reference](../reference/cli.md#aem-content).

## What a sync does, step by step

1. **Plan.** aemkit validates every path, checks the access rules below and works out the filters. `--dry-run` (MCP `content_plan`) stops here and prints the plan without contacting any server.
2. **Rollback package** (remote targets only). A package of the same paths is built **on the target** and kept there, so you can restore the previous content. `--no-backup` skips it. Local targets get no rollback package.
3. **Build** a temporary package on the source (group from `content.group`, default `aemkit`, name `aemkit-<timestamp>-<id>`), with one filter per path plus any `--exclude` rules.
4. **Download** it to a private temporary directory (mode 0700), refusing anything over `content.maxPackageMb` (default 500 MiB).
5. **Upload and install** it on the target.
6. **Clean up.** The temporary packages on both sides and the local zip are deleted, even when something failed. `--keep` keeps the packages on both sides. The rollback package is always kept (its name is printed).

The command finishes with a summary: paths, source, target, size and duration, and the rollback package's name.

## Choosing paths

- Give one or more JCR paths: `/content/mysite/en`, `/content/dam/mysite`.
- `--from-file <file>` derives the path from a file inside a `jcr_root` directory (this is how the VS Code Explorer action "Pull this content from author" works); repeatable.
- `--exclude <regex>` excludes paths matching the regular expression from the package (repeatable). It becomes an `exclude` rule in the package filter.
- Paths are normalised; `..` segments and non-absolute paths are rejected.

## Safety rules

These are enforced in the core library, so the CLI, the MCP server and VS Code all obey them.

| Rule                                                                                           | Error when violated                           |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------- |
| The **target** needs `access: "write"` in the user's config (`local` always has it)            | `READ_ONLY_ENVIRONMENT`                       |
| The command needs `--yes` (MCP: `confirm: true`)                                               | `CONFIRMATION_REQUIRED` (with `details.plan`) |
| A `protected` target also needs `--confirm-env <name>` repeating its name (MCP: `confirm_env`) | `CONFIRM_ENV_MISMATCH`                        |
| `/apps`, `/libs` and `/oak:index` are never written on `*.adobeaemcloud.com` targets           | `IMMUTABLE_CONTENT`                           |
| Source and target must not be the same instance (same origin)                                  | `USAGE`                                       |
| The package must not exceed `content.maxPackageMb`                                             | `LIMIT_EXCEEDED`                              |
| A **project-defined** environment must have been approved with `aem env trust`                 | `ENVIRONMENT_UNTRUSTED`                       |

The source only needs read access. Creating the temporary package on a read-only source is allowed: it is how Package Manager reads content, it changes no content, and it is removed afterwards.

**What "replace" means.** The package filters use Package Manager's default `replace` mode: at each filter path, nodes in the package overwrite the target's, and nodes under that path that are **not** in the package are removed from the target. The plan says so ("existing content at these paths is replaced"). Choose the narrowest paths you can, and use `--exclude` for subtrees you want left alone. Use `--ac-handling ignore|overwrite|merge|clear` to control access-control nodes (`rep:policy`), or leave it unset for Package Manager's default. When content is moved to an environment that lacks the users and groups an ACL refers to, AEM skips those ACLs; that is normal and not an error.

## Working with packages directly

```sh
aem content package create /content/mysite --from prod --out ./packages    # saves ./packages/aemkit-<id>.zip, deletes the temp package on prod
aem content package install ./packages/x.zip --to local --yes              # upload and install
aem content package install ./packages/x.zip --to local --no-install       # upload only (inspect it in Package Manager)
aem content package ls local
aem content package rm local aemkit/aemkit-backup-20261217200359-c65f --yes
```

`--out` is a **directory**. `package install` deletes the uploaded package after installing unless you pass `--keep-package`. `package rm` takes `group/name` and needs write access (and `--yes`).

### Restoring from a rollback package

The rollback package is named `aemkit-backup-<timestamp>-<id>` in your content group and stays on the target (the sync prints its name, and `aem content package ls <env>` lists it). To undo a sync, install that package again:

```sh
aem content package ls dev --all                         # find the aemkit-backup-... name
aem content package restore dev aemkit/aemkit-backup-20261217200359-c65f --dry-run
aem content package restore dev aemkit/aemkit-backup-20261217200359-c65f --yes
```

Restoring replaces the content in the package's filters with the backed-up version (the same `replace` semantics as a sync), so it needs the same write access, `--yes` and, for protected environments, `--confirm-env`. `--dry-run` asks Package Manager what installing would do and changes nothing; it does not need `--yes`. The restore itself is recorded in the [audit log](#audit-log). Delete old backups with `aem content package rm <env> <group/name> --yes` when you no longer need them.

## Cloud Service specifics

- **The CDN must allow Package Manager.** On Cloud Service every `/crx/packmgr` request is answered `406 Not Acceptable` by the CDN until your CDN configuration allows it. aemkit then reports `REMOTE_ERROR` "Package Manager is blocked (HTTP 406 from the CDN)" with a link to [Adobe's restricted-access page](https://experienceleague.adobe.com/en/docs/experience-manager-cloud-service/content/security/restricted-access-package-manager-workflow). `aem env test <env>` shows it before you try.
- **Permissions.** Creating packages needs write access to `/etc/packages` (typically an administrator). A technical account without it fails with "The tree for /etc/packages/aemkit does not exist", and aemkit adds a hint saying so.
- **Code is not content.** Cloud Service deploys `/apps`, `/libs` and indexes through Cloud Manager pipelines; packages cannot write them there, which is why they are refused (`IMMUTABLE_CONTENT`).
- **Prod.** Mark it `protected: true` and keep `access: "read"` unless you truly write there. Reading from prod to sync into dev or local is the normal direction.

## What was verified against real systems

Package create and download from a Cloud Service dev and prod author; sync from dev into a local SDK author; sync from prod into dev (two real Cloud Service instances) including the rollback package; clean-up of temporary packages on both sides in each case. Not verified: a sync that targets prod, and stage.

## Comparing before you sync

```sh
aem content diff /content/mysite/en --from prod --to dev
```

Lists pages (`cq:Page`) and assets (`dam:Asset`) under the paths that a sync would **add** (`+`), **change** (`~`, different last-modified date) or **delete** (`-`, only on the target, because a sync replaces whole subtrees), and counts the unchanged ones. It only reads, using Query Builder, so it also works where Package Manager is blocked by the CDN. Limits: it compares last-modified dates, not content; other node types are not compared; each side is capped at `--max` nodes per type (default 5000, hard cap 10000) and the output says when that cut it short. Query Builder only returns what the signed-in account may read.

## Dry runs

- `aem content sync ... --dry-run` prints the plan without contacting any server.
- `aem content package install <zip> --to <env> --dry-run` uploads the zip, asks Package Manager what installing would do, **deletes the upload** and installs nothing. The environment must still be `access: "write"` (an upload happens), but no `--yes` is needed.
- `aem content package restore <env> <group/name> --dry-run` does the same for a package already on the environment, without uploading.

## Audit log

Every sync, install, upload, restore and package removal that was attempted is appended to `~/.config/aemkit/audit.log` (`%APPDATA%\aemkit\audit.log` on Windows, mode 0600): one JSON line with the time, action, environments, paths or package names, outcome and error code. It never contains credentials. Refusals before anything was attempted (read-only environment, missing `--yes`) are not logged. Read it with `aem audit [--limit n]`; set `AEM_AUDIT_LOG=off` to disable it. It records what this machine did, not what other people did on the server.
