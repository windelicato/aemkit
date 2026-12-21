# VS Code extension

The **AEM Kit** extension is a thin client over the same core library as the CLI. It does not shell out to `aem` and does not need `node` on your `PATH`: the library is bundled into the extension. It reads the same `aem.config.json` and the same user-level files as the CLI, so there is one set of settings and one set of credentials.

> Status: the extension's tests (activation, command registration, menu validity, view contributions, doctor, refresh) pass in a real VS Code, but the views have not yet been exercised by hand against real instances. Report anything that behaves differently from this page.

## Install

Build and install the extension from this repository (it is not on the Marketplace yet):

```sh
npm ci
npm run package:vscode                       # writes packages/vscode/aemkit.vsix
code --install-extension packages/vscode/aemkit.vsix
```

Requires VS Code 1.100 or newer. Open a folder that contains (or has a parent containing) `aem.config.json`, or run **AEM: Create aem.config.json**.

## The AEM sidebar

Click the AEM icon in the activity bar. There are three views.

![The AEM sidebar: three SDKs with their instances, environments grouped in folders, and the Maven modules of an archetype project](../images/overview.png)

### Instances

If the SDK is not installed yet, the view says so at the top, with two clickable lines: **Install the AEM SDK…** (pick the zip you downloaded) and **Download the SDK from Adobe** (opens the download page). An instance that has no SDK shows "SDK not installed · click to install" and clicking it starts the install; it also has an install button on the row. **Add instance…** at the bottom of the view, and the **+** in the title bar, add another local instance (name and ports, written to `aem.config.json`).

**Add SDK…** (the **+** in the title bar) adds a named SDK: a name, a fresh directory (default `~/aem-sdk/<name>`), and whether it is available in every project (your user config) or only this one. It writes the same `sdks` entry that `aem sdk add` does, so the CLI and MCP server see it too. With more than one SDK the view shows one node per SDK, with its state and its own instances; start or stop a whole SDK from its row, or one instance at a time. Starting an instance stops the other SDKs that are running first (`sdk.exclusive`, on by default). **Make Default SDK** sets what commands without `--sdk` use. **Rename…** (also F2) renames an SDK, an instance (it must be stopped; its directory is renamed) or an environment (its stored credential moves with it). **Set Colour…** tags an SDK, instance or environment with a colour; the label and a dot take that colour so production, stage and the SDK you are running stand out. **Remove SDK…** drops the config entry and keeps the files. **Environment Variables…** edits the variables passed to the SDK's AEM processes (add, change, remove, or point at a dotenv file) and offers to restart the running instances, since AEM reads them only at start. **Restart** on a running SDK restarts all of its running instances. **Update SDK from Zip…** (stopped SDKs) swaps in a newer quickstart; see [Update the SDK](local-sdk.md#update-the-sdk-from-a-zip). See [Several SDKs](local-sdk.md#several-sdks).

![A running author with its PID and port, and the Environment Variables editor for an SDK](../images/sdk-env-vars.png)

Your local SDK instances with live state (stopped, starting, running, stopping, crashed), refreshed every `aem.statusPollSeconds` seconds while visible.

| Action (right-click or inline) | When it appears        | Same as                             |
| ------------------------------ | ---------------------- | ----------------------------------- |
| Start Instance                 | stopped or crashed     | `aem instance start <name>`         |
| Start Instance (Debug)         | stopped or crashed     | `aem instance start <name> --debug` |
| Stop Instance                  | starting or running    | `aem instance stop <name>`          |
| Restart Instance               | running                | `aem instance restart <name>`       |
| Show Instance Log              | any installed instance | `aem instance logs <name>`          |
| Open Instance in Browser       | running                | `aem instance open <name> --launch` |
| Install SDK…                   | not installed          | `aem sdk install`                   |
| Environment Variables…         | SDK row                | `aem sdk env-set` / `env-file`      |
| Update SDK from Zip…           | stopped SDK row        | `aem sdk update`                    |

The view title bar has **Pull Content from Author…**, **Run Doctor** and **Refresh**. When no SDK directory is configured the view offers **Create aem.config.json**, **Download SDK** (opens Adobe's download page) and **Install SDK…**.

### Environments

Every environment from your config, plus `local` (the running SDK) and, when you have several SDKs, one `local@<sdk>` entry per SDK that appears by itself when you add the SDK. **Add environment…** at the bottom of the view, and the **+** in the title bar, walk you through name, URL, how you sign in and whether aemkit may write there, save it to your user-level config and offer to log in. **Remove Environment…** (right-click) deletes it and its stored credential. The order is the order in your config file, with `local` first, then environments without a folder, then the folders. Arrange them by dragging: onto another environment to put it next to that one (in its folder), onto a folder to put it in the folder, onto empty space to take it out of a folder. The view's `…` menu has **Sort Environments A–Z**. **Move to Folder…** (right-click) is the menu version; folders are saved as the environment's `group` in your config, exist only while they contain an environment, and can be renamed with **Rename Folder…**. Saving a token shows a progress notification while it is verified, then the view refreshes by itself. Each shows its URL, access level, authentication type and whether a credential is available. Expand one to browse its repository lazily, like CRXDE Lite: folders load when opened.

| Action                   | On                               | What it does                                                                                                                                              |
| ------------------------ | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Test Environment         | an environment                   | signs in and shows which of repository, Query Builder and Package Manager work (`aem env test`)                                                           |
| Log In to Environment…   | a remote environment             | for `token`: opens the AEM Developer Console page, asks for the token and stores it after verifying it. For `oauth-s2s` and `basic`: asks for the secret. |
| Remove Stored Credential | a remote environment             | `aem env logout`                                                                                                                                          |
| Trust Environment…       | an untrusted project environment | `aem env trust`, after showing the URL                                                                                                                    |
| Run Query…               | environment or node              | prompts for Query Builder parameters (pre-filled with `path=<node>&type=nt:base&p.limit=20`) and shows the hits                                           |
| Show Properties          | a node or file                   | the node's properties                                                                                                                                     |
| Open File                | a file                           | opens its text content in an editor (files up to 2 MiB; binary files are not opened)                                                                      |
| Copy Path                | any node                         | copies the repository path                                                                                                                                |
| Open in CRXDE Lite       | environment or node              | opens the CRXDE Lite URL in your browser                                                                                                                  |
| Pull to Local Instance…  | remote environment or node       | content sync from that path into your local author (confirms first; same rules as `aem content pull`)                                                     |

![Environments view expanded down to /apps/acme/components/page](../images/crx-tree.png)

**Show Properties** opens a node's properties next to the tree, and **Run Query…** shows the hits as JSON:

![Properties of a component node, beside the expanded repository tree](../images/crx-properties.png)

![Query Builder results for a path under /apps/acme](../images/query-results.png)

Errors appear on the node itself (for example an expired token shows the `AUTH_EXPIRED` message with the fix), and an untrusted environment offers **Trust**.

### Content Sets

The project's [content sets](content-sets.md): named groups of paths (a site's pages, bios, assets) with a default source and target. Each set and part shows its route and when it was last installed on this machine. Pull a set or a single part from the inline button or the right-click menu, after a confirmation that shows the plan. **Add to Content Set…** on a repository node in the Environments view adds that path to a set. Definitions are written to the project's `aem.config.json`, so committing the file shares them with your team.

### Maven Modules

The modules of the Maven project in your workspace (read from `pom.xml`). **Build Module…** on a module runs `aem build` for it. Builds run as VS Code tasks, so output is in the terminal panel, with arguments quoted correctly for your shell. Right-click a module for **Build**, **Build (Skip Tests)**, **Build (Fast)** (the quick local-development preset, see [fast builds](local-sdk.md)) and **Show Build Command**.

![A Build (Fast) of the all package, deployed to the running author, finishing with BUILD SUCCESS](../images/build-fast.png)

The extension follows your theme, including light themes:

![The same sidebar in a light theme](../images/light-theme.png)

## Explorer actions

Right-click a file or folder in the Explorer, under **AEM**:

- **Build Current Module** and **Build Current Module (Skip Tests)**: builds the Maven module that contains the file.
- **Pull This Content from Author**: for files under a `jcr_root` directory, derives the repository path and pulls it from an environment into your local instance.

## Command palette

All commands are under the **AEM** category: Build Current Module, Build Current Module (Skip Tests), Build Module…, Show Build Command, Open SDK Downloads Page, Install SDK…, Add Instance…, Add Environment…, Remove Environment…, Start Instance, Start Instance (Debug), Stop Instance, Restart Instance, Show Instance Log, Open Instance in Browser, Create Project…, Pull Content from Author…, Pull This Content from Author, Set Author Credentials…, Run Doctor, Open aem.config.json, Create aem.config.json, Refresh, Test Environment, Log In to Environment…, Remove Stored Credential, Trust Environment…, Run Query…, Open in CRXDE Lite, Copy Path, Show Properties, Open File, Pull to Local Instance…, Refresh Environments.

## Credentials

Log in from the Environments view or with `aem env login` in a terminal: both write the same user-level credentials file (mode 0600, bound to the environment's origin), so you log in once for both. **Set Author Credentials…** stores a secret in VS Code's own secret storage instead (not shared with the CLI); use it when you do not want a file on disk. Lookup order and details: [Environments and authentication](environments.md#where-secrets-come-from).

## Settings

| Setting                 | Default | Meaning                                                                                                                                                                                                                                                                    |
| ----------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `aem.configFile`        | `""`    | Path to an `aem.config.json` to use instead of searching upward from the workspace folder. Relative paths resolve from the workspace folder.                                                                                                                               |
| `aem.build.runIn`       | `task`  | Where builds run: `task` (a VS Code task with its own reused terminal panel) or `terminal` (the command is typed into the active terminal, quoted for its shell, or a new terminal if none is open; if that terminal is busy, the text goes to the program running in it). |
| `aem.cli.check`         | `true`  | Check at startup that the `aem` command line tool is installed and matches the extension's version.                                                                                                                                                                        |
| `aem.cli.bin`           | empty   | Full path to `aem`, if it is not on `PATH`.                                                                                                                                                                                                                                |
| `aem.java.bin`          | empty   | Full path to the `java` executable (overrides `sdk.java.bin`). Empty means automatic lookup.                                                                                                                                                                               |
| `aem.maven.bin`         | empty   | Full path to `mvn` (overrides `maven.bin`), used when the project has no `mvnw`.                                                                                                                                                                                           |
| `aem.statusPollSeconds` | `5`     | How often the Instances view refreshes while visible (minimum 2).                                                                                                                                                                                                          |

The extension contributes a JSON schema for `aem.config.json`, so editing it gives completion and validation.

## The command line tool next to the extension

The extension works on its own, but the `aem` command line tool shares its configuration and credentials, and is how an AI agent reaches your environments (MCP). Five seconds after startup the extension looks for `aem` and compares its version with its own:

- **Not installed**: a one-time suggestion to install it (**Install** runs `npm install -g aemkit-cli@<version>` in a terminal you can see; **Don't ask again** stops it).
- **Older than the extension**: a warning with **Update CLI**, which runs the same command.
- **Newer than the extension**: a warning with **Update Extension**.

**AEM: Check the Command Line Tool** runs the check on demand, and **AEM: Install or Update the Command Line Tool** installs the matching version. Set `aem.cli.check` to `false` to turn the startup check off, or `aem.cli.bin` if `aem` is not on the `PATH` VS Code sees. Config files stay compatible across versions: keys a version does not know are ignored with a warning (see [Configuration](../configuration.md)).

**AEM: Add Claude Skills for AI Agents to Project…** copies example [Claude Code skills](../agents.md#example-claude-skills) into the project's `.claude/skills/`. It never overwrites a file that exists.

## Troubleshooting

- **A view is empty or says no SDK directory is configured**: create or fix `aem.config.json` (`sdk.home`), or set `aem.configFile`.
- **An environment shows an error**: expand **Show Properties** on it or run **Test Environment**; the message and hint are the same as the CLI's. See [Troubleshooting](../troubleshooting.md).
- **Output**: details go to the **AEM** and **AEM Environments** output channels (View > Output).
