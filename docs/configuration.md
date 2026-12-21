# Configuration

aemkit reads JSON configuration, validates it with a strict schema and merges several sources. Wrong values are errors that list every problem. Keys this version does not know are ignored with a warning (in `aem doctor` and `aem config validate`) rather than failing, because the CLI and the VS Code extension can be on different versions and a file written by a newer one must still load; the JSON Schema still marks them, so an editor underlines typos. `aem config show` prints the effective result and the files that contributed. `aem config schema` prints the JSON Schema for editor completion. `aem config validate` checks the files without doing anything else.

## Where configuration comes from

Highest priority first:

1. **Environment variables** that override single values (`AEM_SDK_HOME`, `AEM_JAVA_HOME`; see below).
2. **Project file**: `aem.config.json` in the working directory or the nearest parent directory.
3. **User file**: `~/.config/aemkit/config.json` (Linux, macOS; `$XDG_CONFIG_HOME/aemkit/config.json` if set) or `%APPDATA%\aemkit\config.json` (Windows).
4. **Defaults** built into aemkit.

Objects are merged key by key; arrays and scalars from a higher source replace those below. `--config <file>` (or `AEM_CONFIG`) uses exactly that one file and skips the user and project lookup. `--cwd <dir>` changes where the project file is searched from.

**Which file should hold what.** Anything personal or sensitive in nature belongs in the user file: environments you log in to, `access: "write"`, `command` authentication. Things the whole team shares belong in the project file: instance ports, Maven settings, archetype version. Environments defined in a _project_ file are treated as untrusted until you approve them with `aem env trust <env>`, because a repository you cloned should not be able to point your credentials at a host of its choosing. See [Security](security.md).

## Complete example

```jsonc
{
  "sdk": {
    "home": "~/aem-sdk",
    "java": { "home": "", "version": 21, "opts": ["-Xmx2g", "-Djava.awt.headless=true"] },
    "instances": {
      "author": { "port": 4502, "debugPort": 5005 },
      "publish": { "port": 4503, "debugPort": 5006, "jvmOpts": ["-Xmx1g"] },
    },
  },
  "maven": { "goals": ["clean", "install"], "args": [], "skipTests": false },
  "project": { "archetypeVersion": "58", "pluginVersion": "3.4.1", "properties": {} },
  "content": { "group": "aemkit", "maxPackageMb": 500 },
  "environments": {
    "dev": {
      "url": "https://author-p12345-e67890.adobeaemcloud.com",
      "auth": { "type": "token" },
      "access": "read",
      "consoleOrg": "myorg",
    },
    "prod": {
      "url": "https://author-p12345-e11111.adobeaemcloud.com",
      "auth": { "type": "token" },
      "protected": true,
    },
    "ci": {
      "url": "https://author-p12345-e67890.adobeaemcloud.com",
      "auth": {
        "type": "oauth-s2s",
        "clientId": "cm-p12345-e67890-integration-1",
        "scopes": ["openid", "AdobeID", "read_organizations"],
      },
    },
  },
  "defaultEnvironment": "dev",
}
```

## `sdk`

| Key                                                                           | Type     | Default                           | Meaning                                                                                                                                                                           |
| ----------------------------------------------------------------------------- | -------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sdk.installs.<name>.home`                                                    | string   | required                          | Directory of a named SDK (one sub-directory per instance). `~` is expanded. Names: 1-32 letters, digits, `.` `_` `-`. A plain `sdk.home` is shorthand for an SDK named `default`. |
| `sdk.default`                                                                 | string   | none                              | Which entry of `sdks` is used when no `--sdk`/`AEM_SDK` is given.                                                                                                                 |
| `sdk.exclusive`                                                               | boolean  | `true`                            | Starting an instance stops the managed instances of the other SDKs.                                                                                                               |
| `sdk.installs.<name>.instances`                                               | object   | author 4502, publish 4503         | Instances of that SDK.                                                                                                                                                            |
| `sdk.installs.<name>.color`, `…instances.<n>.color`, `environments.<n>.color` | string   | none                              | Colour tag for the VS Code view: red, orange, yellow, green, blue or purple.                                                                                                      |
| `sdk.java.home`                                                               | string   | `""`                              | Explicit JDK. If empty: `AEM_JAVA_HOME`, `JAVA_HOME`, SDKMAN, `PATH`, then macOS `java_home`.                                                                                     |
| `sdk.java.bin`                                                                | string   | `""`                              | Explicit path to the `java` executable. Wins over everything else; if it is set but broken, aemkit fails instead of using another JDK.                                            |
| `sdk.java.version`                                                            | integer  | `21`                              | Preferred major Java version. A JDK with this version is chosen when one is found; otherwise the first working JDK is used and `aem doctor` warns about the mismatch.             |
| `sdk.java.opts`                                                               | string[] | `["-Djava.awt.headless=true"]`    | JVM options for every instance, one array element per argument.                                                                                                                   |
| `sdk.instances.<name>`                                                        | object   | `author` (4502), `publish` (4503) | One entry per local instance. Names: letters, digits, `-` and `_`, up to 32 characters, starting with a letter or digit.                                                          |
| `sdk.instances.<name>.port`                                                   | integer  | required                          | HTTP port (1-65535). Checked free before start.                                                                                                                                   |
| `…debugPort`                                                                  | integer  | none                              | JVM debug (JDWP) port, used with `--debug` or `debug: true`.                                                                                                                      |
| `…debug`                                                                      | boolean  | `false`                           | Always start with the debug agent. Needs `debugPort`.                                                                                                                             |
| `…jvmOpts`                                                                    | string[] | `[]`                              | Extra JVM options for this instance, appended to `sdk.java.opts`.                                                                                                                 |

Defining `sdk.instances` replaces the default author and publish instances entirely; list every instance you want.

## `maven`

| Key               | Type     | Default                | Meaning                                                                                                                                                        |
| ----------------- | -------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maven.goals`     | string[] | `["clean", "install"]` | Goals for `aem build`.                                                                                                                                         |
| `maven.args`      | string[] | `[]`                   | Extra Maven arguments added to every build.                                                                                                                    |
| `maven.skipTests` | boolean  | `false`                | Add `-DskipTests` to every build (`aem build --skip-tests` does it for one run).                                                                               |
| `maven.bin`       | string   | `""`                   | Explicit path to `mvn`, used when the project has no `mvnw`. Default: `mvn` on `PATH`.                                                                         |
| `maven.fastGoals` | string[] | (same as `goals`)      | Goals for a fast build (`aem build --fast`), for example `["install"]` to skip `clean`.                                                                        |
| `maven.fastArgs`  | string[] | skip tests and checks  | Added for a fast build: `-DskipTests`, `-Dcheckstyle.skip=true`, `-Dspotbugs.skip=true`, `-Drat.skip=true`, `-Djacoco.skip=true`, `-Dmaven.javadoc.skip=true`. |
| `maven.modules`   | object   | `{}`                   | Settings per module, keyed by module path (`core`, `ui.apps`; `all` is the project root).                                                                      |

A module entry can have `goals`, `args`, `fastGoals`, `fastArgs` and `skipTests`. `args` and `fastArgs` are added to the global ones; `goals` and `fastGoals` replace them. Example: a quicker `core` build that keeps `clean` for everything else:

```json
"maven": {
  "fastGoals": ["install"],
  "modules": { "ui.apps": { "fastArgs": ["-Dskip.npm=true"] } }
}
```

`aem build` adds the AEM install profile for the module (`autoInstallSinglePackage` for the root, `autoInstallPackage` for content packages, `autoInstallBundle` for OSGi bundles) unless you pass `--no-profile`. It uses `./mvnw` (or `mvnw.cmd`) when the project root has one, otherwise `mvn` from `PATH`.

## `project`

| Key                        | Type   | Default   | Meaning                                                                                                                              |
| -------------------------- | ------ | --------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `project.archetypeVersion` | string | `"58"`    | Version of `com.adobe.aem:aem-project-archetype`.                                                                                    |
| `project.pluginVersion`    | string | `"3.4.1"` | Version of `maven-archetype-plugin` used to generate.                                                                                |
| `project.properties`       | object | `{}`      | Extra or overriding archetype properties (`-Dkey=value`). `{packageName}` and `{appTitle}` in a value are replaced from the options. |

## `content`

| Key                    | Type    | Default    | Meaning                                                                                       |
| ---------------------- | ------- | ---------- | --------------------------------------------------------------------------------------------- |
| `content.group`        | string  | `"aemkit"` | Package group for temporary packages (and rollback packages). Letters, digits, `.`, `_`, `-`. |
| `content.maxPackageMb` | integer | `500`      | Refuse to download or upload a package larger than this many MiB (`LIMIT_EXCEEDED`).          |

## `environments`

A map from environment name to definition. Names are lower case: a letter, then letters, digits or `-`, up to 32 characters. `local` is reserved; it and `local:<instance>` always exist and refer to your SDK instances.

| Key                           | Type    | Default  | Meaning                                                                                                                                                                              |
| ----------------------------- | ------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `environments.<n>.url`        | string  | required | Base URL. Must be `https` (plain `http` is allowed only for localhost) and must not contain a user name or password. Credentials are sent only to this origin.                       |
| `environments.<n>.auth`       | object  | required | One of the authentication objects below.                                                                                                                                             |
| `environments.<n>.access`     | string  | `"read"` | `"read"` or `"write"`. Content installs, package installs and package deletes need `"write"`.                                                                                        |
| `environments.<n>.protected`  | boolean | `false`  | Writes additionally need `--confirm-env <name>` (MCP: `confirm_env`) repeating the environment name.                                                                                 |
| `environments.<n>.group`      | string  | none     | A folder name for grouping environments in `aem env list` and the VS Code Environments view (letters, digits, spaces, `._&()+-`, up to 48). Set with `aem env group`.                |
| `environments.<n>.consoleOrg` | string  | none     | Your Experience Cloud organisation slug (the `@name` in the Developer Console address). Only used to open the right console page in `aem env login`. Letters, digits, `.`, `_`, `-`. |

`defaultEnvironment` (string, optional) names the environment used when no `-e/--env` or environment word is given. It must be a configured environment or `local`. Without it the default is `local`.

### Authentication objects

| `type`      | Fields                                                                               | Secret            | Notes                                                                                                                                                        |
| ----------- | ------------------------------------------------------------------------------------ | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `token`     | none                                                                                 | the token         | Local Development Access Token or any bearer token. A JWT's `exp` is read: an expired token fails with `AUTH_EXPIRED` before any request.                    |
| `basic`     | `user` (string)                                                                      | the password      | For on-prem or SDK-style instances. Not accepted by Cloud Service author for people.                                                                         |
| `oauth-s2s` | `clientId`, `scopes` (string[]), `imsUrl` (default `https://ims-na1.adobelogin.com`) | the client secret | Client-credentials grant against Adobe IMS (`<imsUrl>/ims/token/v3`). Tokens are cached until five minutes before expiry and re-minted on a 401.             |
| `command`   | `command` (string[], program and arguments)                                          | none stored       | Runs the program (no shell), reads a token (plain text or `{"token","expiresAt"}` JSON) from stdout. **User-level config only**; rejected in a project file. |

The secret is never part of the configuration. See [Environments and authentication](guides/environments.md) for how secrets are supplied.

## Environment variables

| Variable                       | Effect                                                                                                     |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `AEM_CONFIG`                   | Use this config file only (same as `--config`).                                                            |
| `AEM_SDK`                      | Which named SDK to use (like `--sdk`).                                                                     |
| `AEM_SDK_HOME`                 | Overrides `sdk.home`.                                                                                      |
| `AEM_JAVA_HOME`                | Overrides `sdk.java.home`.                                                                                 |
| `AEM_JAVA_BIN`                 | Overrides `sdk.java.bin`.                                                                                  |
| `AEM_MAVEN_BIN`                | Overrides `maven.bin`.                                                                                     |
| `JAVA_HOME`                    | Used when `sdk.java.home` and `AEM_JAVA_HOME` are unset.                                                   |
| `AEM_LOCAL_PASSWORD`           | Password of the local SDK `admin` user (default `admin`) for `crx`, `query` and `content` against `local`. |
| `AEM_ENV_<NAME>_TOKEN`         | Token for a `token` environment. `<NAME>` is the environment name in upper case with `-` turned into `_`.  |
| `AEM_ENV_<NAME>_PASSWORD`      | Password for a `basic` environment.                                                                        |
| `AEM_ENV_<NAME>_CLIENT_SECRET` | Client secret for an `oauth-s2s` environment.                                                              |
| `XDG_CONFIG_HOME` / `APPDATA`  | Move the user config directory (config, credentials and trust files).                                      |
| `NO_COLOR`                     | Disable colours (same as `--no-color`).                                                                    |

For example, the environment `dev-eu` reads `AEM_ENV_DEV_EU_TOKEN`.

## Files aemkit writes

| File                                       | Purpose                                                                                                                                                 |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<user config dir>/credentials.json`       | Secrets stored by `aem env login` (mode 0600; refused if group- or world-readable on Linux and macOS). Each entry is bound to the environment's origin. |
| `<user config dir>/trust.json`             | Which project-defined environments you approved, keyed by name and origin.                                                                              |
| `<sdk.home>/<instance>/.aemkit/state.json` | Process id, start time, jar and Java of an instance aemkit started.                                                                                     |
| `<sdk.home>/<instance>/.aemkit/lock`       | Held while starting, stopping or installing.                                                                                                            |

aemkit never writes to `aem.config.json` except `aem config init` (which refuses to overwrite without `--force`).
