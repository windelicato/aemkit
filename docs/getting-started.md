# Getting started

This page takes you from nothing to a running local AEM, a connected remote environment and your first content sync. Each step links to the guide with the full detail.

## 1. Install

You need **Node 20+**, a **JDK 21** (or whatever your SDK release requires) and, for builds, **Maven** or a project `mvnw`.

```sh
npm install -g aemkit-cli
aem --version
aem doctor
```

`aem doctor` checks Node, Java (and which of the lookup rules found it), Maven, your config, free disk space, your instances and your environments. Every problem has a `hint` with the next step. If you would rather not install globally, prefix commands with `npx aemkit` instead of `aem`.

## 2. Create a config

In your AEM project (or any directory; `aem.config.json` is found by searching upward):

```sh
aem config init
```

This writes a minimal file: an SDK home of `~/aem-sdk` and the standard author (4502) and publish (4503) instances. Edit `sdk.home` to wherever you want the instances to live. See [Configuration](configuration.md) for every key.

## 3. Install the SDK

Adobe distributes the AEM as a Cloud Service SDK behind an Adobe sign-in, so aemkit cannot fetch it for you. It opens the page:

```sh
aem sdk download
```

Sign in, download the SDK `.zip` (and the Forms add-on `.zip` if you need Forms), then:

```sh
aem sdk install --quickstart ~/Downloads/aem-sdk-<version>.zip [--forms ~/Downloads/aem-forms-addon-<version>.zip]
```

Each configured instance gets its own directory under `sdk.home`. Installing again is safe: existing jars are kept unless you pass `--force`.

## 4. Start and use local instances

```sh
aem instance start            # all instances, waits until each serves its login page
aem instance list
aem instance logs author --file stdout.log
aem instance stop
```

A first start takes several minutes. See [Local SDK](guides/local-sdk.md).

## 5. Add a remote environment

Add Cloud Service author instances to your config. Put personal environments in the user-level file (`~/.config/aemkit/config.json`, or `%APPDATA%\aemkit\config.json` on Windows) and shared ones in the project's `aem.config.json`:

```jsonc
{
  "environments": {
    "dev": {
      "url": "https://author-p12345-e67890.adobeaemcloud.com",
      "auth": { "type": "token" },
      "consoleOrg": "myorg",
    },
  },
}
```

Then log in. For a `token` environment this opens the AEM Developer Console page where you click **Integrations > Local token > Get Local Development Token**; paste the token at the prompt:

```sh
aem env login dev
aem env test dev        # shows which endpoints work: repository, Query Builder, Package Manager
```

Tokens last at most 24 hours. See [Environments and authentication](guides/environments.md) for OAuth server-to-server and the other methods.

## 6. Browse, query, sync

```sh
aem crx dev ls /content -l
aem crx dev tree /content/mysite --depth 3
aem query dev 'path=/content/mysite&type=cq:Page&p.limit=10'

aem content pull /content/mysite/en --from dev --dry-run     # show the plan, contact nothing
aem content pull /content/mysite/en --from dev --yes         # dev -> local author
```

See [Browse and query](guides/browse-and-query.md) and [Content sync](guides/content-sync.md).

## 7. Build and scaffold

```sh
aem project create --title "My Site" --package mysite --dir ~/projects
cd ~/projects/mysite
aem build                       # builds the module containing the working directory
aem build ui.apps --skip-tests
```

## 8. Connect an AI agent

```sh
claude mcp add aem -- npx -y aemkit-cli mcp
```

See [Agents and MCP](agents.md).

## Next

- Something failing? [Troubleshooting](troubleshooting.md).
- Want to know exactly what a command accepts? [CLI reference](reference/cli.md).
- Wondering what is safe on production? [Security](security.md).
