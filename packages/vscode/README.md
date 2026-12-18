# AEM Kit for VS Code

Manage **AEM as a Cloud Service** development from the sidebar: local SDK instances, Maven builds, and named remote environments you can browse and sync content between. It is a thin client over the [aemkit](https://github.com/windelicato/aemkit) core, the same code behind the `aem` command line tool and its MCP server for AI agents.

## What you get

- **Instances view**: install the SDK (the view links to Adobe's download page), then start, stop, restart, open, read the logs of and add local author and publish instances. Status shows live.
- **Environments view**: your dev, stage and prod authors plus the local SDK. Browse the repository like CRXDE Lite, run Query Builder queries, and pull content from any environment into your local instance. Add an environment with the **+** button; the login button opens the AEM Developer Console to get a token.
- **Maven Modules view**: build a module with the right AEM install profile, as a VS Code task or typed into your open terminal (`aem.build.runIn`).
- **Content commands**: pull the page or asset you are editing from an author instance into your local instance.
- **Doctor**: checks Java, Maven, configuration, disk space and your instances.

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
