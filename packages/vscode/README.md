# AEM Kit for VS Code

Manage **AEM as a Cloud Service** development from the sidebar: local SDK instances, Maven builds, and named remote environments you can browse and sync content between. It is a thin client over the [aemkit](https://github.com/windelicato/aemkit) core, the same code behind the `aem` command line tool and its MCP server for AI agents.

![The AEM sidebar: three SDKs with their instances, environments grouped in folders, and the Maven modules of an archetype project](https://raw.githubusercontent.com/windelicato/aemkit/main/docs/images/overview.png)

## What you get

- **Instances view**: several SDKs side by side, each with its own colour, ports and environment variables. Install the SDK from the zip you downloaded, **update** it from a newer zip, then start, stop, **restart**, debug, open and read the logs of author and publish instances. Status shows live, and an instance that was started outside the extension is recognised too.
- **SDK environment variables**: edit the variables (or a dotenv file) passed to an SDK's AEM processes, and restart the running instances in one step.
- **Maven Modules view**: right-click a module for **Build**, **Build (Skip Tests)**, **Build (Fast)** (a quick local-development preset) and **Show Build Command**. Builds run as VS Code tasks or in your open terminal (`aem.build.runIn`), and per-module goals and flags can be set in `aem.config.json`.
- **Environments view**: your dev, stage and prod authors plus the local SDK, grouped in folders and colour tagged. Browse the repository like CRXDE Lite, open node properties, run Query Builder queries, and pull content from any environment into your local instance. Add an environment with the **+** button; the login button opens the AEM Developer Console to get a token.
- **Content commands**: pull the page or asset you are editing from an author instance into your local instance.
- **Doctor**: checks Java, Maven, configuration, disk space and your instances.

![An author running, with the SDK's environment variable editor](https://raw.githubusercontent.com/windelicato/aemkit/main/docs/images/sdk-env-vars.png)

![A fast build of an archetype project deployed to the running author](https://raw.githubusercontent.com/windelicato/aemkit/main/docs/images/build-fast.png)

![The repository tree expanded to a component, its properties, and a Query Builder result](https://raw.githubusercontent.com/windelicato/aemkit/main/docs/images/crx-properties.png)

Credentials never go into settings or config files: tokens are kept in VS Code's secret storage. Writes to remote environments are off unless you set `access: "write"` for that environment.

## Requirements

- **JDK** matching your SDK (21 by default). Set `aem.java.bin` if it is not found automatically.
- **Maven**, or a project with `mvnw`. Set `aem.maven.bin` if `mvn` is not on your `PATH`.
- The AEM SDK zip from Adobe (**AEM: Download SDK from Adobe**).

## Settings

| Setting                 | Purpose                                                          |
| ----------------------- | ---------------------------------------------------------------- |
| `aem.configFile`        | Use this config file instead of searching for `aem.config.json`. |
| `aem.java.bin`          | Full path to the `java` executable used to run instances.        |
| `aem.maven.bin`         | Full path to `mvn`, for projects without `mvnw`.                 |
| `aem.build.runIn`       | Run Maven as a `task` (default) or in the active `terminal`.     |
| `aem.statusPollSeconds` | How often the Instances view refreshes while visible.            |

Everything is configured in `aem.config.json` (the extension validates and completes it). See the [documentation](https://github.com/windelicato/aemkit#readme).

## Command line and AI agents

`npm install -g aemkit-cli` installs the `aem` command, and `npx -y aemkit-cli mcp` runs the MCP server for AI agents. The extension and the CLI share one configuration.
