# Design: environments, repository browsing and queries

Status: **phase 1 implemented** (core, CLI, MCP; VS Code only has the pull command). Differences from the original proposal are listed under _Implementation notes_ at the end. Decisions already made with the owner are marked ✔.

## Goals

- Configure a list of AEM instances ("environments": `dev`, `stage`, `prod`, on-prem, plus the local SDK) and work with them without a browser.
- ✔ `aem crx <env> ls /content/`: navigate the repository like CRXDE, locally and on authors.
- ✔ `aem query <env> '<querybuilder params>'`: run Query Builder queries.
- ✔ Generalise content: create packages and sync between **any** environments (`aem content sync <path>... --from <env> --to <env>`), with `pull`/`push` as shorthand.
- ✔ Works for agents (MCP + `--json`) under the same safety rules as the rest of aemkit.

## Environments

```jsonc
{
  "environments": {
    "dev": { "url": "https://author-p123-e1.adobeaemcloud.com", "auth": { "type": "token" } },
    "stage": {
      "url": "https://author-p123-e2.adobeaemcloud.com",
      "auth": { "type": "oauth-s2s", "clientId": "...", "scopes": ["openid", "AdobeID", "..."] },
    },
    "prod": {
      "url": "https://author-p123-e3.adobeaemcloud.com",
      "auth": { "type": "token" },
      "access": "read",
    },
    "corp": { "url": "https://aem.corp.example", "auth": { "type": "basic", "user": "me" } },
  },
  "defaultEnvironment": "local",
}
```

- Names: `[a-z][a-z0-9-]*` (never contain `/`, `=` or `:`).
- **`local` is implicit**: the SDK instance named `author` (or the first instance); `local:<instance>` addresses others (`local:publish`). Auth is `admin` with `AEM_LOCAL_PASSWORD` (default `admin`), `access: "write"`.
- `access`: `"read"` (default for every non-local environment) or `"write"`. Phase 1 writes only via `content sync/push/package install` (to targets with `access: "write"`).
- `url` must be `https://` (plain `http://` only for localhost). Credentials in the URL are rejected.
- `content.source` / `content.target` are **removed**; see `aem content` (`--from`/`--to`, defaults only for `pull`/`push`).

## Command grammar

✔ Both forms, equivalent:

```
aem crx <env> ls [path]            aem crx ls [path] -e <env>
aem query <env> <params>           aem query <params> -e <env>
```

An optional token directly after the group word is the environment if it is a valid environment name that is not a verb of that group. Paths start with `/`, query parameters contain `=`, so neither can be mistaken for an environment. With neither form, `defaultEnvironment` applies. `-e/--env` is a global option; MCP tools take an `env` argument.

### `aem env`

```
aem env list                       configured + implicit environments, access level, auth type, credential status
aem env show <env>                 resolved settings (never secrets)
aem env test <env>                 authenticate, print the user and token expiry; exit 7 on failure
aem env login <env>                store a credential (interactive, or from stdin / --token-file when not a TTY)
aem env logout <env>               remove the stored credential
aem env trust <env>                approve a project-defined environment (see Trust)
```

`login`, `logout` and `trust` are **CLI-only**; there are no MCP tools for them, so an agent can never read, set or approve credentials.

### `aem crx`

| verb                    | does                                             | endpoint               |
| ----------------------- | ------------------------------------------------ | ---------------------- |
| `ls [path] [-l]`        | children; `-l` adds primary type and child count | `GET <path>.1.json`    |
| `tree [path] --depth N` | subtree, depth capped (default 2, max 5)         | `GET <path>.<N>.json`  |
| `get <path>`            | one node's properties                            | `GET <path>.0.json`    |
| `cat <path>`            | file content to stdout, size-capped              | `GET <path>` (nt:file) |
| `open [path]`           | print/launch the CRXDE Lite URL                  | none                   |
| `stat <path>`           | exists, type, child count (exit 4 if missing)    | `GET <path>.0.json`    |

Output: aligned table for humans; `--json` envelope; `--paths` for line-oriented scripting. Large child lists are truncated for display (`--limit`, default 200) with a note; responses above `maxBytes` (default 5 MiB) fail with `LIMIT_EXCEEDED` and a hint to use `aem query`. Writes (`set rm mkdir mv cp upload`) are **phase 3**.

Known limitation: Sling's JSON rendering flattens JCR property types (dates arrive as strings, binaries as a size under `:name`). `get` reports what the JSON gives.

### `aem query`

```
aem query stage 'path=/content/mysite&type=cq:Page&fulltext=hero&p.limit=20'
aem query stage -p path=/content -p type=cq:Page --props jcr:title,jcr:lastModified
aem query stage --file q.properties        # or JSON object, or `-` for stdin
```

- Parameters are given as a query string, repeated `-p key=value`, a `.properties`/JSON file, or stdin. Convenience flags: `--path --type --fulltext --limit --offset --order-by --props`.
- Endpoint: `GET /bin/querybuilder.json`. Default `p.limit=20`. `--all` pages with `p.offset` until done, bounded by `--max` (default 1000, hard cap 10000). `p.limit=-1` is rejected.
- Output: table (path + chosen props), `--json` (`{total, more, offset, hits[]}`), `--paths`, `--ndjson`, `--count`.
- Per-request timeout (default 30 s) so an expensive query cannot hang a session. Read-only by construction.

### `aem content`

✔ Generalised: any environment can be a source or a target (`local`, `local:publish`, `dev`, `stage`, `prod`, on-prem). The old "author to local" flow is one case of `sync`.

```
aem content package create /content/mysite/en /content/dam/mysite --from stage --out mysite.zip
aem content package ls stage [--group aemkit]
aem content package install <zip|name> --to local [--yes]
aem content package rm stage <group/name> --yes

aem content sync /content/mysite/en --from stage --to dev --yes      # any env -> any env
aem content pull /content/mysite/en --from stage                      # sugar: --to local
aem content push /content/mysite/en --to dev --yes                    # sugar: --from local
```

| verb                                            | does                                                                                                                                                                                                                |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `package create <path>... --from E [--out zip]` | create + build a package on E from the paths, download it; the package on E is deleted afterwards unless `--keep-remote`. With no `--out`, the zip is written to the working directory as `<group>-<timestamp>.zip` |
| `package install <zip> --to E`                  | upload and install a zip that already exists (from `create`, Package Manager, or a build); `--no-install` uploads only                                                                                              |
| `package ls E`, `package rm E <pkg>`            | list or delete packages on E (aemkit-created by default; `--all` to list others, never deleted without naming them)                                                                                                 |
| `sync <path>... --from A --to B`                | create on A, stream the zip to B, install on B, clean up temporary packages on both sides                                                                                                                           |
| `pull` / `push`                                 | `sync` with `--to local` / `--from local` defaults                                                                                                                                                                  |

Options shared by `create` and `sync`:

- `--filter <path>[:include|exclude=<regex>]` (repeatable) for rule-based filters; plain paths become `include` roots.
- `--exclude <regex>` shortcut, `--no-deps`, `--acl-handling ignore|overwrite|merge|clear` (default `ignore`), `--import-mode replace|merge|update` (default `replace`, matching Package Manager defaults).
- `--dry-run`: print the plan (source, target, filters, package names, what would be overwritten); no request is sent.
- `--download-only` is `package create`; `--keep-package` keeps the temporary package on the target for rollback.
- Progress on stderr; the result lists paths, package names, size, durations, and for each side whether cleanup succeeded.

Rules:

- **Source** needs read access only. **Target** needs `access: "write"` and `--yes` (MCP `confirm: true`). `--from` and `--to` may not be the same origin. Targets that are not `local` print the target origin in the confirmation message so a wrong `--to` is visible.
- Optional `protected: true` on an environment (suggested for `prod`) additionally requires `--confirm-env <name>` to repeat the target's name (mismatch: `CONFIRM_ENV_MISMATCH`). Agents must pass it explicitly, so an environment cannot be hit by accident.
- A backup-first default for non-local targets: before installing, `sync` creates a rollback package of the **same filter** on the target (kept, named in the result, and `aem content package install` restores it). `--no-backup` opts out.
- The zip is streamed to a temporary file in the system temp dir (mode `0600`, deleted on exit and on failure) and never held fully in memory; size caps apply (`content.maxPackageMb`, default 500).
- Package names are `aemkit-<uuid-short>`, group `aemkit` (configurable), so cleanup never touches foreign packages.
- The old `content.source` / `content.target` config is removed; `--from` / `--to` replace it.
- **Unverified:** how Package Manager behaves on AEM as a Cloud Service stage/prod (availability, upload size limits, mutable-content-only installs). The verification pass covers it; unsupported combinations fail with `REMOTE_ERROR` and a hint rather than being worked around.

## Authentication

Providers implement one interface: `getAuth(env): Promise<{header: string, expiresAt?: Date}>`.

| type        | config                                                                             | secret                                                   | refresh                                                                                                                                                                |
| ----------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `token`     | none                                                                               | the token (Local Development Access Token or any bearer) | none. Expires in at most 24 h; the JWT `exp` claim is read so we fail with `AUTH_EXPIRED` and the date, before sending a doomed request                                |
| `basic`     | `user`                                                                             | the password                                             | none                                                                                                                                                                   |
| `oauth-s2s` | `clientId`, `scopes`, optional `imsUrl` (default `https://ims-na1.adobelogin.com`) | the client secret                                        | automatic: `POST <ims>/ims/token/v3` (`client_credentials`), token cached until 5 min before expiry, minting serialised by a lock                                      |
| `command`   | `command: [argv...]` (user-level config only)                                      | none stored                                              | runs the program (no shell), reads a token (or `{token, expiresAt}` JSON) from stdout, caches in memory. Lets existing tooling such as Adobe's `aio` CLI supply tokens |

Notes and open points, from Adobe's documentation:

- [Local Development Access Token](https://experienceleague.adobe.com/en/docs/experience-manager-learn/getting-started-with-aem-headless/authentication/local-development-access-token): maximum 24 h, acts as the generating user, positioned for development and testing.
- [OAuth server-to-server](https://experienceleague.adobe.com/en/docs/experience-manager-cloud-service/content/implementing/developing/generating-access-tokens-for-server-side-apis): created in the AEM Developer Console; scopes come from that console entry; the client secret is only shown once.
- **Browser/SSO login was tried and dropped** (2026-12-17); see "SSO findings" below.
- **Unverified:** which of these endpoints are reachable on stage and prod authors. Phase 1 ends with a verification pass against real environments.

### Where credentials come from (first match wins)

1. Environment variables: `AEM_ENV_<NAME>_TOKEN`, `_PASSWORD`, `_CLIENT_SECRET` (`<NAME>` upper-cased, `-` becomes `_`).
2. ✔ **User-level credentials file**: `~/.config/aemkit/credentials.json` (`%APPDATA%\aemkit\credentials.json` on Windows), written by `aem env login`.
3. VS Code secret storage (extension only).
4. The `command` provider.

Credentials file rules:

- Created with mode `0600`, written atomically. On POSIX, a file readable by group/other is **refused** with a hint to `chmod 600` (like `ssh`). On Windows it relies on the per-user profile ACL, and `env login` says so.
- Each entry records the **origin** it was issued for; it is only ever sent to that origin.
- Holds secrets (token, password, client secret, refresh token) and the cached OAuth access token with its expiry; never anything else. `aem env logout` deletes the entry. `--no-store` makes `login` print the result of the check but keep nothing.
- Secrets are redacted from every log line, error and result.

### Trust (a hostile `aem.config.json` must not be able to steal a credential)

A project file could define `"stage": {"url": "https://evil.example"}` and a stored credential for `stage` would then be sent there. So:

- Environments in the **user-level** config are trusted.
- Environments from a **project** config are **untrusted until approved**: `aem env trust <env>` records the environment name plus origin in a user-level state file (like `direnv allow`). If the origin later changes, trust is void.
- Untrusted use fails with `ENVIRONMENT_UNTRUSTED` (exit 5) and the exact command to run. Agents cannot approve.
- The `command` provider is only honoured in the user-level config.

## Availability on AEM as a Cloud Service (from Adobe docs, 2026-12)

- CRXDE Lite is only on **dev** authors and the local SDK; stage and prod intentionally lack it. The supported stage/prod alternative is the Developer Console **Repository Browser**, which is read-only ([development guidelines](https://experienceleague.adobe.com/en/docs/experience-manager-cloud-service/content/implementing/developing/development-guidelines), [KB](https://experienceleague.adobe.com/en/docs/experience-cloud-kcs/kbarticles/ka-35709)). Its backing API is not documented as public.
- **Package Manager** is supported but for **mutable content only** (`/apps` etc. must go through Cloud Manager). Docs describe prod-to-stage content import as a valid one-off use. No hard size cap is published; guidance is a package should transfer within ~1 min, and installs over 10 min may show a UI timeout while continuing in the background ([docs](https://experienceleague.adobe.com/en/docs/experience-manager-cloud-service/content/implementing/developer-tools/package-manager)).
- The **CDN now blocks outside access to Package Manager** unless a `globalSettings` rule allows it, independent of the IP allow list ([docs](https://experienceleague.adobe.com/en/docs/experience-manager-cloud-service/content/security/restricted-access-package-manager-workflow)). Expect `REMOTE_ERROR` here; the hint must point to that page. Creating/downloading packages by default needs administrator privileges.
- `/bin/querybuilder.json` is documented as a general API; a third-party blog says Adobe recommends blocking it on publish/prod dispatchers. **Unverified** for stage/prod authors via the author URL.
- **Not found in docs:** whether `<path>.N.json` GETs are reachable on stage/prod author. Verification pass decides.

Consequences: `content sync` install steps on cloud targets treat `/apps`-style filters as an error (`LIMIT_EXCEEDED`-style plan error: "immutable content, use Cloud Manager"), the install request uses a long timeout and, on timeout, polls the package status instead of retrying; and the 10-minute install note is surfaced in the result.

## Repository backends

`crx` and `query` go through a `Repository` interface so an environment can use whichever backend works:

1. `sling` (default): `.N.json`, plain GET, `/bin/querybuilder.json`.
2. `packmgr` (read-only fallback for browsing): build a temporary package for a path, download and read the zip's `jcr_root` (slow, but works wherever Package Manager does).
3. Later, only if documented and public: OpenAPI-based AEM APIs.

`aem env test` probes each backend and stores the result (`capabilities`) per environment; commands pick the first available one, and `--backend` forces one. Failures name the backend tried and why.

## Safety rules (all phases)

- Default `access: "read"` for remote environments. A write needs `access: "write"` **and** `--yes` (MCP: `confirm: true`). Violations: `READ_ONLY_ENVIRONMENT`.
- Hard caps with clear errors: tree depth, query hits, `cat` size, response size, per-request and total timeouts. Retries only for idempotent GETs; `429`/`Retry-After` is honoured.
- `User-Agent: aemkit/<version>`; requests are sequential per environment.
- HTTPS enforced for remote environments; no automatic redirect to another origin with credentials attached.
- Optional append-only audit log of every write (`~/.local/state/aemkit/audit.log`).

## Code layout (core)

```
remote/http.ts          AemHttp: auth, timeout, retry, redaction, origin pinning, size caps (PackMgr moves onto it)
remote/environments.ts  resolve names -> Environment; implicit local; trust checks; access checks
remote/credentials.ts   env vars, credentials file (0600), origin binding
remote/auth/*.ts        token, basic, oauth-s2s, command providers
remote/repository.ts    ls / tree / get / cat / stat / open
remote/querybuilder.ts  param parsing, paging, output shaping
content/package.ts      create/list/download/upload/install/remove on any environment
content/sync.ts         plan + execute any-env to any-env (backup, cleanup, caps)
```

New error codes (public API, additive): `UNKNOWN_ENVIRONMENT` (3), `ENVIRONMENT_UNTRUSTED` (5), `READ_ONLY_ENVIRONMENT` (5), `LIMIT_EXCEEDED` (5), `AUTH_EXPIRED` (7), `CONFIRM_ENV_MISMATCH` (5).

## MCP tools

Read-only (annotated `readOnlyHint`): `env_list`, `env_test`, `crx_ls`, `crx_tree`, `crx_get`, `crx_cat`, `crx_stat`, `query_run`. Destructive: `content_sync` (`from`/`to`/`paths`, `confirm`, `confirmEnv`), `content_package_install`, `content_package_rm`; read-only: `content_package_ls`, `content_plan` (dry run), `content_package_create` (writes only a local file and a temporary remote package, cleaned up). No tools for login, logout or trust. Phase 3 write tools are registered only for environments with `access: "write"`.

## VS Code (phase 2)

An **Environments** view listing environments with a lazy repository browser (the same `ls` calls), context actions _Open in CRXDE_, _Copy path_, _Pull to local_, _Run query here_, and a query runner (an editor with the parameters and a results table). Credentials via secret storage as another source.

## Phasing

1. **Core + CLI + MCP, read-only**: environments, auth providers `token`, `basic`, `command`, `oauth-s2s`, credentials file, trust, `crx ls|tree|get|cat|stat|open`, `query`, `content package|sync|pull|push`. Then a verification pass against real environments.
2. **VS Code** Environments view, repository browser, query runner.
3. **Gated writes**: `set rm mkdir mv cp upload`, audit log.

## Testing

- A mock AEM server (Sling JSON, Query Builder, userinfo, Package Manager) and a mock IMS server (client-credentials and PKCE) drive the unit, CLI-contract and MCP tests, run on Linux, macOS and Windows.
- Tests for: grammar ambiguity (env vs path vs params), trust and origin pinning, credentials-file permissions, redaction, expiry, paging and every cap.
- An opt-in smoke test (`AEM_SMOKE_ENV_*`) exercises a real environment read-only.

## Implementation notes (what changed during the build)

- **Package filters**: `/crx/packmgr/update.jsp` does not exist on the Cloud Service SDK (404, found by running against the real SDK). Filters are written with a Sling POST to `<package>/jcr:content/vlt:definition`; rules are `include:<regex>` / `exclude:<regex>` string values. `import-mode` was dropped (unverified); `--acl-handling` is passed to the install call.
- **Query Builder**: real AEM answers `more:false` even when `total` exceeds the page, so paging also uses `total`. With `p.hits=selective` hits carry no path unless `jcr:path` is requested; aemkit adds it.
- **Sling JSON** gives no child counts, so `crx ls` shows names and types only. `crx tree` renders what the depth-limited JSON contains.
- Verified against the real local SDK: `env test`, `crx ls/tree/get/stat`, `query` (shortcuts, props, paging), `content package create/install/ls` including exclude rules and cleanup. **Not verified**: any Cloud Service environment, `oauth-s2s` against real IMS, the `command` provider, and sync between two real instances (only mock-to-mock).
- **Not built yet**: the package-based read-only repository backend, `--filter` rule syntax (use `--exclude`), `crx open --launch`, gated repository writes, the audit log.
- `aem env login` verifies the secret against the environment before storing it, so a typo never replaces a working credential. VS Code stores secrets per environment (`aemkit.env.<name>.<kind>`); the old `aemkit.source.*` secrets are no longer read.

* **Verified against a real Cloud Service dev author** (read-only, Local Development Access Token, 2026-12-17): `env login` (verify, then store 0600), `env test`, `crx ls/tree/get/stat/cat/open`, `query` (shortcuts, nested relative properties, `--all` paging, `--count`, `--ndjson`, `--paths`), the MCP tools `env_list`, `env_test`, `crx_*`, `query_run`, `content_plan`, and every safety refusal (read-only target, immutable `/apps` on a cloud target, unknown environment, bad paths, size caps). The Sling JSON endpoints and Query Builder **are reachable on a dev author with a user token**; user access is limited by the user's ACLs (`crx_cat` on `/content/dam` gave 403).
* **Package Manager needs a CDN rule on Cloud Service**: until the environment's CDN config allows it, every `/crx/packmgr/*` request gets an HTML `406 Not Acceptable`, as in Adobe's [restricted access](https://experienceleague.adobe.com/en/docs/experience-manager-cloud-service/content/security/restricted-access-package-manager-workflow) page. aemkit reports `REMOTE_ERROR` "Package Manager is blocked (HTTP 406 from the CDN)" with that link, and `env test` shows `packmgr` as unavailable. The dev author's owner deployed that CDN rule, and then everything worked: `env test`, `package ls`, `package create` (temporary package built, downloaded, deleted) and `content sync /content/utmc-research --from dev --to local` against the real SDK (14 KiB, 1.4 s, no leftovers). `rep:policy` nodes were not installed locally because the referenced principals don't exist there; that is normal Package Manager behaviour. A package-based read backend is pointless for blocked environments (same endpoint), so the Sling backend is the browsing path. **Still unverified**: stage/prod authors, and sync between two real remote instances.
* Query Builder returns relative properties nested (`jcr:content: {jcr:title}`); tables resolve `a/b` paths through `hitValue`.

### SSO findings (browser login, removed)

A browser login (`auth.type: "sso"`: authorization code + PKCE against Adobe IMS, refresh-token storage) was built and then removed after testing against the real dev author with an Adobe Developer Console OAuth Single-Page App credential (scopes `aem.folders`, `AdobeID`, `aem.assets.author`, `openid`, `aem.fragments.management`):

- IMS accepts a loopback redirect only over **HTTPS** (`https://localhost:<port>/callback`; a throwaway self-signed certificate was enough). The original plain-HTTP `127.0.0.1` redirect would not have been accepted.
- The token endpoint issues an access token valid for 24 h and **no refresh token**, so every login would need the browser again, no better than pasting a Local Development Access Token.
- The author's API gateway answers every request with that token, including `/content.1.json`, Query Builder, and the Sites and Folders OpenAPI endpoints, with `403 application/problem+json` "The access token is missing required scopes." Credentials from the Adobe Developer Console are scoped to Adobe's OpenAPI-based APIs, not to the Sling, Query Builder and Package Manager endpoints aemkit uses. `read_pc.dma_aem_ams` and `aem.frontend.all` are not grantable to such a client (`invalid_scope`). Adobe documents only two Bearer routes for those endpoints, both from the **AEM Developer Console**: the Local Development Access Token (`token`) and service credentials (`oauth-s2s`).
- Supported methods are therefore `token`, `basic`, `oauth-s2s` and `command`. The OpenAPI-based APIs (Sites, Assets, Folders, Page Management) could be a separate feature later, with user login, but would be a different command group.
