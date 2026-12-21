# AEM Kit for VS Code

**Your whole AEM as a Cloud Service workflow in one sidebar.** Run local SDKs, build your project, and browse, query and sync content on dev, stage and prod, without leaving the editor, a terminal or a browser tab.

> **Pair it with the `aem` command line helper.** `npm install -g aemkit-cli` installs a CLI and MCP server that share this extension's configuration, environments and credentials. Point your AI agent at it and it can inspect, query and help debug your live environments, with the same safety rules you see here. [Set it up](#let-your-ai-agent-use-your-environments).

![Several SDKs with colour-tagged instances and environments, and the environment variable editor open](https://raw.githubusercontent.com/windelicato/aemkit/main/docs/images/mp-env-vars.png)

## Why AEM Kit

- **Several SDKs, one click each.** Install from the zip you downloaded, update it from a newer zip, start, stop, restart or debug author and publish, and read their logs. Give every SDK its own colour, ports and environment variables, and switch between client projects without port clashes.
- **Build the right thing.** Right-click any Maven module: **Build**, **Build (Skip Tests)**, **Build (Fast)** or **Show Build Command**. AEM Kit picks the correct install profile (`autoInstallSinglePackage`, `autoInstallPackage` or `autoInstallBundle`) and deploys to the instance you are running.
- **CRXDE Lite, inside VS Code.** Expand the repository of any environment as a tree, open node properties and file contents, and run Query Builder queries with results in an editor. It works the same on your local SDK, Cloud Service and on-prem.
- **Dev, stage and prod side by side.** Group environments in folders, tag them with colours, and see at a glance which ones are read-only. Remote environments are read-only until you opt in, and every write asks for confirmation.
- **Sync content and build packages between any environments.** Pull the page, asset or tree you are looking at from dev, stage or prod into your local author straight from the sidebar. With the `aem` CLI (or your agent) you can create, download, install and restore packages and sync content between any two environments, with a rollback package taken first on remote targets.
- **Built for agents.** The same configuration drives an MCP server and a JSON CLI, so an assistant can list environments, browse the repository, run queries and diff content on your live instances, and it never sees your credentials.

## Build and deploy from the module tree

![A Build (Fast) of the all package deployed to the running author, finishing with BUILD SUCCESS](https://raw.githubusercontent.com/windelicato/aemkit/main/docs/images/mp-build.png)

## Browse the repository, inspect nodes, run queries

![The repository tree expanded to /apps/acme/components/page and the node's properties](https://raw.githubusercontent.com/windelicato/aemkit/main/docs/images/mp-properties.png)

![Query Builder results for a path under /apps/acme](https://raw.githubusercontent.com/windelicato/aemkit/main/docs/images/mp-query.png)

## Get started

1. Install the extension and click the **AEM** icon in the activity bar.
2. **Create aem.config.json** (or use the **Add SDK…** and **+** buttons), then **Install the AEM SDK…** with the zip from Adobe. The view links to the download page.
3. Start the author, then **Build (Fast)** a module to deploy to it.
4. Add a remote environment with the **+** button. The login button opens the AEM Developer Console to get a token.
5. Recommended: `npm install -g aemkit-cli` for the command line and agent tools (below).

Tokens are kept in VS Code's secret storage and never go into settings or config files.

## Let your AI agent use your environments

**We recommend installing the CLI alongside the extension.** It is the same code, the same `aem.config.json`, the same environments and the same credentials, exposed to agents through MCP and to scripts through `--json`:

```sh
npm install -g aemkit-cli                       # the `aem` command
claude mcp add aem -- npx -y aemkit-cli mcp     # Claude Code; other MCP clients take the same command
```

Then ask your agent to check why a component renders differently on stage, find every page using a template on dev, compare a path between stage and prod, or build a package of a content tree. Reads work out of the box; writes need `access: "write"` on the environment plus an explicit confirmation, `/apps` and `/libs` are refused on Cloud Service, and the MCP server has no tools to log in or see tokens.

`aem doctor`, `aem env list`, `aem crx <env> ls /content`, `aem query <env> '<params>'` and `aem content sync` all work from a terminal too. Documentation: [github.com/windelicato/aemkit](https://github.com/windelicato/aemkit#readme).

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
