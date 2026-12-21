# Local SDK: instances, builds, projects, doctor

This guide covers everything that runs on your machine: installing the AEM as a Cloud Service SDK, running author and publish, reading logs, building with Maven, scaffolding a project and diagnosing problems. Every command has `--json` for scripts and agents; every option is in the [CLI reference](../reference/cli.md).

## Requirements

- Node 20+, a JDK (21 by default; see `sdk.java.version`) and `sdk.home` set in your config.
- Maven or a project `mvnw` for `aem build`.
- Several GiB of disk per instance. `aem sdk install` checks free space first and fails with `INSUFFICIENT_DISK`.

## Get the SDK

```sh
aem sdk download
```

Opens Adobe's Software Distribution page (`https://experience.adobe.com/#/downloads/content/software-distribution/en/aemcloud.html`) in your default browser and prints the next steps. You sign in with your Adobe ID and download the AEM as a Cloud Service SDK zip and, if you need Forms, the Forms add-on zip. aemkit cannot download these for you: Adobe requires the sign-in. `--no-open` only prints the URL, and aemkit never opens a browser when it is not running in an interactive terminal (so agents and scripts get the URL back in `--json`).

## Install it

```sh
aem sdk install --quickstart ~/Downloads/aem-sdk-2026.11.zip
aem sdk install --quickstart ~/Downloads/aem-sdk.zip --forms ~/Downloads/aem-forms-addon.zip
aem sdk install --quickstart ~/Downloads/aem-sdk.zip --instance author
```

- `--quickstart` accepts the zip as downloaded (aemkit finds the quickstart jar inside it) or the jar itself.
- `--forms` accepts the add-on zip or the `.far`. It is copied into the instance's `install` directory, where the quickstart picks it up on first start.
- One directory per instance is created under `sdk.home`, containing a jar named `aem-<instance>-p<port>.jar`. The name matters: the quickstart reads its run mode (`author` or `publish`) and port from it.
- Running it again keeps existing jars (the result says `kept`); `--force` replaces them. Existing `crx-quickstart` directories are never touched.
- The result lists each instance and whether it was created.

## Several SDKs

You can keep several named SDKs, for example one per project or per SDK version. Each has its own directory and its own instances (usually just author and publish, but any number).

```sh
aem sdk add my-site                                   # ~/aem-sdk/my-site, author 4502, publish 4503
aem sdk add legacy --home ~/aem-sdk/2024.3 --port 4602 --debug-port 5105
aem sdk install --sdk my-site --quickstart ~/Downloads/aem-sdk-2026.11.zip
aem instance start --sdk my-site
aem sdk list                                          # which SDK is running
aem sdk use my-site                                   # the one commands use without --sdk
aem sdk remove legacy                                 # config entry only, files stay
```

Everything about SDKs lives in one `sdk` section (in `aem.config.json` or your user config):

```json
{
  "sdk": {
    "default": "my-site",
    "exclusive": true,
    "installs": {
      "my-site": {
        "home": "~/aem-sdk/my-site",
        "instances": { "author": { "port": 4502 }, "publish": { "port": 4503, "color": "orange" } },
        "color": "green"
      },
      "legacy": { "home": "~/aem-sdk/2024.3", "instances": { "author": { "port": 4602 } } }
    }
  }
}
```

`sdk.default` is the SDK commands use when you give none. A plain `"sdk": { "home": "…" }` still works and counts as an SDK named `default`. (Version 0.2.0 used a top-level `sdks` map; it is read as `sdk.installs` and rewritten the next time aemkit edits the file.)

Rename with `aem sdk rename <old> <new>` (the directory stays), `aem instance rename <old> <new>` (the instance must be stopped; its directory is renamed too) and `aem env rename <old> <new>` (the stored credential moves with it). Colour tags for the VS Code view: `aem sdk color`, `aem instance color`, `aem env color` (red, orange, yellow, green, blue, purple; `--none` clears).

Which SDK a command uses: `--sdk <name>` (MCP: the `sdk` parameter), else `AEM_SDK`, else `sdk.default`, else the only one. With several and no choice, SDK commands fail with `SDK_NOT_SELECTED` and tell you to pick. A plain `sdk.home` still works and counts as an SDK named `default`.

Only one SDK runs at a time by default: starting an instance first stops the managed instances of the other SDKs (`sdk.exclusive: false` turns that off). That is why two SDKs may both use ports 4502/4503. If you turn it off, give them different ports. `aem instance add` adds an instance to the chosen SDK.

## Update the SDK from a zip

Download the new SDK, stop the instances, then:

```sh
aem sdk update --quickstart ~/Downloads/aem-sdk-2026.12.zip [--forms ~/Downloads/aem-forms-addon.zip] [--sdk my-site]
```

Each installed instance gets the new jar (and Forms add-on). The old jar and any old Forms add-on are moved to `<instance>/.aemkit/previous/`, so you can undo the update by moving them back. The repository is left alone: AEM upgrades it itself on the next start. Running instances are refused (`ALREADY_RUNNING`). Take a copy of the instance directory first if its content matters. In VS Code: right-click a stopped SDK, **Update SDK from Zip…**.

## Environment variables

AEM reads variables such as `$[env:NAME]` placeholders from the environment of its JVM. Set them per SDK, and they are applied each time an instance starts:

```sh
aem sdk env-set MOCK_EPIC_HOST=localhost API_MODE=mock --sdk my-site
aem sdk env-unset API_MODE --sdk my-site
aem sdk env-file mock.env --sdk my-site     # NAME=value lines, relative to the SDK directory
aem sdk env --sdk my-site                   # names only; --reveal shows values
```

In `aem.config.json` these are `sdk.installs.<name>.env` and `envFile`; an instance can have its own `env`/`envFile` (they win over the SDK's). Order: SDK file, SDK `env`, instance file, instance `env`. Variables are read once when the JVM starts, so restart to apply them: `aem instance restart`. In VS Code, right-click an SDK and choose **Environment Variables…**, then **Restart** when asked. Put secrets in a file outside the repository rather than in `aem.config.json`. Variables are intentionally not exposed over MCP.

## Add another instance

`aem sdk install` creates one directory per configured instance (author and publish by default). To add another, for example a second publish:

```sh
aem instance add publish2                       # picks the next free HTTP and debug ports
aem instance add publish2 --port 4504 --debug-port 5007
aem sdk install --quickstart ~/Downloads/aem-sdk.zip --instance publish2
aem instance start publish2
```

`instance add` writes the project's `aem.config.json` (creating it if needed), keeps the built-in author and publish, and refuses a name or port that is already in use. VS Code: **Add instance…** in the Instances view.

## Run instances

```sh
aem instance start                 # all configured instances, in parallel, wait until ready
aem instance start author --debug  # only author, with the JVM debug port open (sdk.instances.author.debugPort)
aem instance start --no-wait       # return right after launching
aem instance wait                  # block until ready (for scripts)
aem instance status                # same data as list, for chosen instances
aem instance list
aem instance stop                  # graceful, then forced after --timeout seconds (default 90)
aem instance restart
```

A first start of a fresh SDK takes several minutes while AEM unpacks and indexes. `--timeout` bounds the wait (default 900 seconds); the instance keeps starting if the wait runs out, so run `aem instance wait` again.

### States

| State      | Meaning                                                           |
| ---------- | ----------------------------------------------------------------- |
| `stopped`  | no state file, nothing running                                    |
| `starting` | the process is alive but the login page does not answer yet       |
| `running`  | the login page answers                                            |
| `stopping` | a stop is in progress (AEM can take tens of seconds to shut down) |
| `crashed`  | a state file exists but no process of that instance is alive      |

`list` also shows PID, port and URL. An HTTP answer on the port from a process aemkit did not start is reported as `NOT_MANAGED`, and aemkit will not touch it.

### How starting and stopping work

- **Start**: takes the instance lock, checks that the jar exists, Java works and the HTTP and debug ports are free (`PORT_IN_USE` names the port; aemkit never kills the owner), spawns `java -jar` detached with output going to `crx-quickstart/logs/stdout.log`, writes `.aemkit/state.json` and optionally waits. If the process dies during startup you get `STARTUP_FAILED` with the last log lines.
- **Process groups**: the quickstart launcher forks the real JVM into the same process group and may exit first, so aemkit tracks and signals the whole group, not one PID.
- **Stop**: sends SIGTERM to the group so the JVM shutdown hooks run, then SIGKILL after the timeout. On Windows it requests a stop and then uses `taskkill`. It only acts on instances whose state file says aemkit started them.
- **Locks**: concurrent `start`, `stop` and `install` of the same instance are serialised; a stale lock from a dead process is detected and removed.

### Logs

```sh
aem instance logs author                       # last 100 lines of error.log
aem instance logs author --file stdout.log     # JVM output; the place to look when startup fails
aem instance logs author --lines 500
aem instance logs author --follow              # stream new lines (Ctrl+C); with --json, newline-delimited JSON events
aem instance logs author --list                # which log files exist
```

Only bare `*.log` file names inside the instance's log directory are accepted, so a log argument cannot read other files. `--lines` is capped at 10000.

### Open in a browser

```sh
aem instance open author                       # prints http://localhost:4502/aem/start.html
aem instance open author --path /crx/de --launch   # also opens it in your browser
```

## Build with Maven

```sh
aem build                      # the module containing the working directory
aem build ui.apps              # by directory, path or artifactId
aem build all                  # the project root
aem build core --skip-tests
aem build ui.apps --dry-run    # print the exact Maven command, run nothing
aem build core -- -X           # everything after -- goes to Maven unchanged
```

aemkit reads the project's `pom.xml` files and chooses the AEM auto-install profile for the module:

| Module                                                                  | Profile added              |
| ----------------------------------------------------------------------- | -------------------------- |
| the project root, or a module that defines `autoInstallSinglePackage`   | `autoInstallSinglePackage` |
| a content package (`packaging` of `content-package`, or a vault plugin) | `autoInstallPackage`       |
| an OSGi bundle whose parent defines `autoInstallBundle`                 | `autoInstallBundle`        |
| anything else                                                           | none                       |

Maven always runs from the **project root**, with `-pl <module>` selecting the module (so `aem build ui.apps` runs `mvn … -pl ui.apps` in the root). That is what makes relative paths in `.mvn/maven.config`, such as `-gs .mvn/settings.xml`, resolve: Maven resolves them against the directory it runs in, so running from inside a module fails with "The specified global settings file does not exist". `--no-profile` skips the profile. The goals default to `clean install` (`maven.goals`), `maven.args` and `maven.skipTests` apply to every build, and a project `mvnw` (`mvnw.cmd` on Windows) is preferred over `mvn`. Arguments are passed as an array: nothing is parsed by a shell, so quoting never differs between platforms. `--dry-run` (MCP: `build_plan`) shows the command and the profile that would run. A missing Maven gives `MAVEN_NOT_FOUND` with a hint.

**Fast builds.** `aem build core --fast` uses `maven.fastGoals`/`maven.fastArgs` (by default it skips tests and checkstyle, spotbugs, rat, jacoco and javadoc) and per-module overrides from `maven.modules`; see [Configuration](../configuration.md). Do not use it for release builds. In VS Code: **Build Current Module (Fast)**.

## Create a project

```sh
aem project create --title "My Site" --package mysite --dir ~/projects
aem project create --title "My Site" --package mysite --dry-run     # show the Maven command only
```

Runs `maven-archetype-plugin:generate` for `com.adobe.aem:aem-project-archetype` with the versions from `project.archetypeVersion` and `project.pluginVersion` and any `project.properties`. The title is passed as a single argument, so spaces and quotes survive on every platform.

## Doctor

```sh
aem doctor
aem doctor --json
```

Checks Node, Java (found where, which version, whether it matches), Maven, whether the config is valid, `sdk.home`, free disk space, every instance and every configured environment. It does not contact remote environments (use `aem env test <env>` for that). Exit code 0 means no check failed; warnings do not fail it. Each check has a `status` (`ok`, `warn`, `fail`), a `message` and, when something is wrong, a `hint`.

## Where state lives

```
<sdk.home>/<instance>/aem-<instance>-p<port>.jar     quickstart jar
<sdk.home>/<instance>/crx-quickstart/                created by AEM on first start
<sdk.home>/<instance>/.aemkit/state.json             pid, start time, jar, java
<sdk.home>/<instance>/.aemkit/lock                   held during start, stop, install
```

aemkit never modifies an SDK it did not install, never writes outside these paths, and reads SDKMAN's directories only to find a JDK.
