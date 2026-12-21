# Environments and authentication

An **environment** is a named AEM instance that `aem crx`, `aem query` and `aem content` can talk to. This guide explains how to define one, the four ways to authenticate, where secrets live, and the rules that keep writes safe.

## The environments you always have

| Name                     | What it is                                                                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `local`                  | the author of your SDK. With several SDKs: the one given with `--sdk`/`AEM_SDK`, else the one that is running, else `sdk.default`. Always write access. |
| `local:<instance>`       | a specific instance of that SDK, for example `local:publish`.                                                                                           |
| `local@<sdk>`            | the author of a named SDK, for example `local@my-site`. With more than one SDK, every SDK is listed this way automatically (and shows its colour tag).  |
| `local@<sdk>:<instance>` | a specific instance of a named SDK, for example `local@my-site:publish`.                                                                                |

Local environments authenticate as `admin`, with `AEM_LOCAL_PASSWORD` or `admin` if that is unset. You do not configure them.

## Define a remote environment

The quickest way is the command (or **Add Environment…** in the VS Code Environments view, which asks the same questions):

```sh
aem env add dev --url https://author-p12345-e67890.adobeaemcloud.com
aem env add prod --url https://author-p12345-e11111.adobeaemcloud.com --protected --console-org myorg
aem env add ci --url https://author-p12345-e67890.adobeaemcloud.com --auth oauth-s2s --client-id cm-p12345-e67890-integration-1 --scope openid --scope AdobeID
aem env add onprem --url https://aem.example.com --auth basic --user admin
aem env add dev --url https://author-p1-e1.adobeaemcloud.com --auth command -- get-aem-token dev
```

It writes to your **user-level** config by default (`--project` writes the project's `aem.config.json` instead, and then needs `aem env trust`). A pasted browser address is fine: only the origin is stored. It refuses to replace an existing name without `--force`, validates everything before writing (nothing is written on error), and never touches a file it cannot parse. Remove one with `aem env remove dev --yes`, which also deletes its stored credential (`--keep-credential` keeps it). `aem env add` and `remove` are not available as MCP tools, by design.

You can also add it by hand under `environments` in your config (see [Configuration](../configuration.md#environments)):

```jsonc
{
  "environments": {
    "dev": {
      "url": "https://author-p12345-e67890.adobeaemcloud.com",
      "auth": { "type": "token" },
      "access": "read",
      "consoleOrg": "myorg",
    },
  },
  "defaultEnvironment": "dev",
}
```

- Names are lower case (`dev`, `stage`, `prod`, `dev-eu`). `local` is reserved.
- A name is unique across your user and project config, whatever its folder: folders only organise the list, they do not make names distinct. Adding a second `stage` fails with `ALREADY_EXISTS` (pass `--force` to define it in the other file too, in which case the two definitions are merged key by key). Use `stage-2` or similar instead.
- The URL must be `https` (plain `http` only for localhost) and must not contain credentials.
- **Where to put it.** Personal environments you log in to belong in the user file (`~/.config/aemkit/config.json`). An environment in a project's `aem.config.json` works only after you review the URL and run `aem env trust <name>`. See [Trust](#trust-for-project-defined-environments).

Check what you have:

```sh
aem env list              # every environment with URL, access, auth type and whether a credential is available
aem env show dev          # one environment's resolved settings (never secrets)
aem env test dev          # signs in and probes: repository, Query Builder, Package Manager
```

`aem env test` is the first command to run when something does not work: it reports who you are signed in as and which of the three capabilities respond, with a `hint` for each one that does not.

## Folders

With many environments, put them in folders: `aem env add dev --group "Site 1" …` or `aem env group dev "Site 1"` (`--none` removes it). `aem env list` shows `local` first, then ungrouped environments, then each folder, each in the order of your config file, and adds a GROUP column when any is set. Reorder with `aem env move prod --after stage`, or sort everything with `aem env sort`. The VS Code Environments view shows them as folders you can drag environments into.

## Choosing an environment in commands

```sh
aem crx dev ls /content          # the environment word after crx or query
aem crx ls /content -e dev       # or -e/--env anywhere
aem query dev 'path=/content&type=cq:Page'
aem content sync /content/mysite --from stage --to dev --yes
```

Without either, the `defaultEnvironment` is used, then `local`.

## Authentication methods

### `token`: a Local Development Access Token (for people)

This is the normal way for a person to use a Cloud Service author, and the only one that needs no setup on the AEM side.

1. Run `aem env login dev`. In an interactive terminal it prints the instructions and opens the AEM Developer Console page for that environment in your browser (the program and environment numbers come from the URL; set `consoleOrg` so it goes to the right organisation; `--no-open` skips the browser).
2. In the console open **Integrations > Local token** and click **Get Local Development Token**.
3. Paste the token at the hidden prompt. aemkit signs in with it first and stores it only if the sign-in works.

A token acts as the user who created it and **expires within 24 hours**. aemkit reads the expiry from the token and fails with `AUTH_EXPIRED` and the date before sending a request that cannot succeed. Log in again for a new one. For scripts: `aem env login dev --token-file token.txt`, or pipe it in (`pbpaste | aem env login dev`), or set `AEM_ENV_DEV_TOKEN`.

You need to be in the **AEM Users** or **AEM Administrators** product profile of that environment's author tier to see the Integrations tab.

### `oauth-s2s`: OAuth Server-to-Server (for automation)

For CI, scheduled jobs and unattended agents. aemkit exchanges a client id and secret for short-lived tokens itself (Adobe IMS `client_credentials` grant), caches them until five minutes before expiry and refreshes on a 401, so nothing expires at 24 hours.

Create the credential in the **AEM Developer Console** (not the general Adobe Developer Console):

1. Open the AEM Developer Console for the environment from Cloud Manager and go to **Integrations**.
2. Choose **Create new technical account** and pick **OAuth Server-to-Server**. (Needs the IMS organisation administrator role and the AEM Users or AEM Administrators product profile; at most 20 technical accounts per customer.)
3. Save the values it shows: the **client id**, the **client secret** (shown **once**) and the **scopes** and **IMS endpoint** (for example `ims-na1.adobelogin.com`). Treat the secret like a password.
4. In the Adobe Admin Console add the technical account's email address to a product profile for AEM as a Cloud Service. After its first request the account appears in AEM under **Tools > Security**; set its permissions there. Give it the least that works: browsing and queries need read access; creating packages additionally needs write access to `/etc/packages` (otherwise Package Manager answers "The tree for /etc/packages/aemkit does not exist").

Configure it, with the values from step 3:

```jsonc
"ci": {
  "url": "https://author-p12345-e67890.adobeaemcloud.com",
  "auth": {
    "type": "oauth-s2s",
    "clientId": "cm-p12345-e67890-integration-1",
    "scopes": ["openid", "AdobeID", "read_organizations"],   // exactly the scopes the console lists
    "imsUrl": "https://ims-na1.adobelogin.com"               // default; match the IMS endpoint shown
  }
}
```

Supply the secret with `aem env login ci` (hidden prompt) or `AEM_ENV_CI_CLIENT_SECRET`. aemkit requests a token before storing anything, so a wrong secret or scope fails immediately. Delete any downloaded `…-secret.json` file once the secret is stored.

> Credentials from the general **Adobe Developer Console** (for the Assets, Folders, Sites OpenAPIs and similar) are a different product: their tokens are scoped to Adobe's OpenAPI-based APIs and the author's gateway rejects them for the endpoints aemkit uses. See [the SSO findings](../design-environments.md#sso-findings-browser-login-removed).

### `basic`: user name and password

```jsonc
"onprem": { "url": "https://aem.example.com", "auth": { "type": "basic", "user": "admin" } }
```

For on-prem or SDK-style instances. The password comes from `AEM_ENV_ONPREM_PASSWORD` or `aem env login onprem`. Cloud Service author does not accept passwords for people.

### `command`: any program that prints a token

For token helpers and secret managers.

```jsonc
"dev": {
  "url": "https://author-p12345-e67890.adobeaemcloud.com",
  "auth": { "type": "command", "command": ["/usr/local/bin/get-aem-token", "dev"] }
}
```

aemkit runs the program (an argument array; no shell), reads a token from stdout (plain text, or JSON such as `{"token":"…","expiresAt":"2026-12-18T10:00:00Z"}`), and keeps it in memory. The program runs again when the token expires. **User-level config only**: a project file defining a `command` environment is rejected, because it would let a repository run programs on your machine.

## Where secrets come from

For every authentication type that has a secret, aemkit looks in this order and uses the first it finds:

1. the environment variable `AEM_ENV_<NAME>_TOKEN`, `_PASSWORD` or `_CLIENT_SECRET` (name in upper case, `-` becomes `_`);
2. the user-level credentials file (`~/.config/aemkit/credentials.json`, `%APPDATA%\aemkit\credentials.json` on Windows), written by `aem env login`;
3. VS Code secret storage, when running inside the extension (the "Store secret in VS Code only" option);
4. for `command`, the program.

The credentials file is created with mode 0600 and aemkit refuses to read it if it is group- or world-readable (Linux and macOS). Every entry records the origin it was issued for and is only ever sent there, so editing a URL in a config cannot redirect a stored token. `aem env login` prints nothing secret, and `aem env logout <env>` removes an entry. Secrets never appear in `--json` output, error messages or logs.

## Access levels and protection

| Setting           | Effect                                                                                                                                             |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `access: "read"`  | (default) browsing, queries, listing packages, and using the environment as a **source**. Creating a temporary package to read content is allowed. |
| `access: "write"` | the environment may be a **target**: `content sync/pull/push`, `content package install`, `content package rm`.                                    |
| `protected: true` | writes also need `--confirm-env <name>` (MCP `confirm_env`) with the exact environment name.                                                       |

Every write also needs `--yes` (MCP `confirm: true`). Refusals have their own error codes (`READ_ONLY_ENVIRONMENT`, `CONFIRM_ENV_MISMATCH`, `CONFIRMATION_REQUIRED`) so you can tell which rule applied. Writes to `/apps`, `/libs` and `/oak:index` on `*.adobeaemcloud.com` are refused outright (`IMMUTABLE_CONTENT`): Cloud Service deploys code through Cloud Manager, not packages. Set `access: "write"` only in your user file, and only for environments you actually write to; mark production `protected`.

## Trust for project-defined environments

An environment defined in a project's `aem.config.json` (as opposed to your user file) is untrusted: using it fails with `ENVIRONMENT_UNTRUSTED` and sends no credential anywhere. Review the URL, then:

```sh
aem env trust staging
```

The approval is stored in `trust.json` keyed by name **and origin**, so if the URL later changes in the repository you are asked again. There is deliberately no MCP tool for trust, login or logout: those decisions are yours.

## Cloud Service specifics

- **Package Manager is blocked by default** at the CDN for outside access on Cloud Service. Every `/crx/packmgr` request gets an HTML `406 Not Acceptable` until your CDN configuration allows it ([Adobe's restricted-access page](https://experienceleague.adobe.com/en/docs/experience-manager-cloud-service/content/security/restricted-access-package-manager-workflow)). `aem env test` shows Package Manager as unavailable and the content commands explain it. Browsing and queries are not affected. Once your CDN rule is deployed, no aemkit change is needed.
- Creating and downloading packages normally needs administrator privileges.
- Your account's permissions apply to everything: a path you cannot read in CRXDE (`/content/dam` for some roles) answers 403, which aemkit reports as `AUTH_FAILED` with a hint, not as an empty result.
- Tokens from the AEM Developer Console are per environment; a dev token does not work on stage or prod.

## Token expiry

`aem env list` shows when a stored token stops working (for example `expires in 5h`), and `aem env test` warns when it has under an hour left. aemkit reads the expiry from the token itself, including Adobe's tokens that state `created_at` and `expires_in` instead of a standard `exp`; an expired token fails fast with `AUTH_EXPIRED` instead of a confusing 401. Tokens from a `command` provider or environment variable are read the same way when it is a JWT; OAuth server-to-server tokens are renewed automatically.

## Troubleshooting login

| Symptom                                                | Likely cause and fix                                                                   |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| `AUTH_REQUIRED`                                        | no credential found: `aem env login <env>` or set `AEM_ENV_<NAME>_TOKEN`               |
| `AUTH_EXPIRED`                                         | the 24-hour token ran out: `aem env login <env>`                                       |
| `AUTH_FAILED` right after login                        | wrong environment's token, or the account lacks the product profile or path permission |
| `invalid_client` or `invalid_scope` from IMS           | `oauth-s2s`: client id, secret or scopes differ from what the console shows            |
| `ENVIRONMENT_UNTRUSTED`                                | a project-defined environment: review it, `aem env trust <env>`                        |
| `REMOTE_ERROR` "Package Manager is blocked (HTTP 406)" | the CDN rule for Package Manager is not deployed                                       |

More in [Troubleshooting](../troubleshooting.md).
