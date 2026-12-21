# Content sets

A **content set** is a named, shareable group of repository paths: the pages, bios and assets of one site, say. It records where the content normally comes from and where it goes, so pulling it is one command (or one click in VS Code) instead of a list of paths you have to remember. The definition lives in your project's `aem.config.json`, so when someone changes it, everyone on the team gets the change through git.

Typical uses:

- **Local development.** Pull a site's content from prod (or stage) into your local author.
- **Team consistency.** You add a section to the site and add its path to the set; the next time a teammate pulls, their local has it too.
- **Automation.** A nightly CI job refreshes dev from prod.

Content sets use the same machinery as [content sync](content-sync.md): a package is built on the source, downloaded and installed on the target, with a rollback package on remote targets, and every safety rule still applies (write access, confirmation, protected environments, immutable paths on Cloud Service).

## Define a set

```jsonc
{
  "contentSets": {
    "mysite": {
      "description": "mysite.org",
      "from": "prod", // default source; `to` defaults to local
      "exclude": ["^.*/tmp$"], // regexes, applied to every part
      "parts": {
        "pages": { "paths": ["/content/mysite"] },
        "bios": { "paths": ["/content/dam/mysite/bios"], "description": "staff photos" },
        "hero": { "paths": ["/content/dam/mysite/hero"], "from": "stage" }, // this part comes from stage
      },
    },
    "docs": { "from": "prod", "paths": ["/content/docs"] }, // no parts: one part named "all"
  },
}
```

- `from` and `to` are environment names (see [Environments](environments.md)). `to` defaults to `local`. A part can override either.
- `parts` let you pull a piece on its own. Without parts, list `paths` directly; that is a single part named `all`.
- Paths must be absolute (`/content/...`). On Cloud Service, `/apps`, `/libs` and `/oak:index` are refused as targets.

You do not have to edit JSON. The CLI and VS Code write the file for you, to the project file by default (so it is shared) or `--user` for your own config:

```sh
aem content set add mysite /content/mysite --from prod --description "mysite.org"
aem content set add mysite --part bios /content/dam/mysite/bios
aem content set add mysite --part hero --from stage /content/dam/mysite/hero
aem content set remove mysite --part hero
aem content set remove mysite --path /content/mysite
```

Adding a part to a set that lists plain `paths` moves those paths into a part named `all`.

## Pull a set

```sh
aem content set list                       # sets, parts, and when each was last installed here
aem content set show mysite                # what would happen; contacts no server
aem content set sync mysite                # all parts, from -> to as defined (asks to confirm)
aem content set sync mysite --part bios    # just one part (repeat --part for several)
aem content set sync mysite --from stage   # override the source for this run
aem content set sync mysite --yes          # no prompt (scripts, CI)
aem content set sync mysite --dry-run
```

Parts that go between the same two environments with the same excludes share one package, so a set is as few syncs as possible. The sync stops at the first failure; parts that already installed stay installed.

`aem content set list` shows when each part was **last installed on this machine**. That is recorded in your user config directory (`content-sets.json`, per project), not in the repository, because it is about your local content. A failed attempt shows as failed, with the last successful time.

## In VS Code

![The Content Sets view: a set with three parts and their routes, and a second set](../images/content-sets.png)

The **Content Sets** view lists your sets and their parts, with the route (`prod → local`) and when each was last installed. Click the pull icon (or right-click) on a set to pull all of it, or on a part to pull just that part; a dialog shows the plan first, and protected targets ask you to type their name. Right-click a set for **Show Content Set Plan**, **Add Part…**, **Edit Content Set…** (source, target, description, paths) and **Remove**. In the Environments view, right-click a repository node and choose **Add to Content Set…** to put that path into a set (the environment becomes the source of a new set).

Edits go to the project's `aem.config.json` (or the file in the `aem.configFile` setting). Commit the change to share it.

## Share it with your team

1. One person creates the set and commits `aem.config.json`.
2. Environments that the set mentions must exist for everyone. Define them in the project file (credentials are never stored there: each person runs `aem env login <env>` or uses the VS Code extension) or have everybody add the same names to their own config. A project-defined environment needs `aem env trust <name>` once on each machine.
3. When the content footprint changes, edit the set. Teammates pull again and their local matches.

## Run it from CI

Any CI system can run the CLI. A nightly job that refreshes dev from prod (GitHub Actions shown; the commands are the same anywhere):

```yaml
name: nightly-content-sync
on:
  schedule:
    - cron: "0 3 * * *"
  workflow_dispatch: {}
jobs:
  sync:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npm install -g aemkit-cli
      - run: aem content set sync mysite --from prod --to dev --yes --json
        env:
          AEM_CONFIG: aem.config.json # a file named like this is trusted, no `aem env trust` needed
          AEM_ENV_PROD_TOKEN: ${{ secrets.AEM_PROD_TOKEN }} # read access is enough
          AEM_ENV_DEV_TOKEN: ${{ secrets.AEM_DEV_TOKEN }} # dev must be `"access": "write"`
```

- **Credentials.** Use a non-expiring technical account: `oauth-s2s` (`AEM_ENV_<NAME>_CLIENT_SECRET`) rather than a 24-hour developer token. See [Environments and authentication](environments.md).
- **Safety.** Prod is only read. The target (`dev`) needs `"access": "write"`; if it is `protected`, add `--confirm-env dev`. A rollback package is kept on dev before each install.
- **Failures.** The job exits non-zero (see the [exit codes](../reference/error-codes.md)) and `--json` prints the error and hint, so the CI log shows what to fix.
- Syncing into prod is possible only if you give prod `"access": "write"`. Do not.

## Large content: splitting

Each part syncs as one package: built on the source, downloaded, installed. A huge package is slow, restarts from the beginning when it fails, and is refused above `content.maxPackageMb` (default 500 MiB, error `LIMIT_EXCEEDED`, with a hint pointing here). Two ways to break it up:

- **Separate parts.** Give heavy subtrees their own parts and pull them one at a time (`aem content set sync <name> --part <part>`).
- **`split`.** `"split": 10` on a set or part syncs each path itself (without its descendants), then its direct children, ten per package, one package after another. Choose a path whose children are natural units (for example a folder per campaign under `/content/dam/<site>`). A rollback package is built per package. In the CLI: `aem content set add <name> --part assets /content/dam/site --split 10` (`--split 0` clears it).

```json
"assets": { "paths": ["/content/dam/mysite"], "split": 10 }
```

The result lists how many packages each part needed, and the last-installed time is recorded once the whole part succeeds. A failure names the package that failed ("package 3 of 8").

## Let an agent build the set

Ask your agent, for example, "make a content set for everything this repository uses, from prod". With the [skills](../agents.md#example-claude-skills) installed (`aem agent install`) it will:

1. scan the project with `content_set_discover` (Vault `filter.xml` roots, app ids, conventional `/content/<app>`, `/content/dam/<app>`, `/conf/<app>` paths); from the shell, `aem content set discover`. It also scans the source (Java, HTL, JS, JSON, XML) for `/content` and `/conf` paths the code mentions, grouped by site and marked when a filter already covers them. That is how experience fragments, content fragments, tags and assets the code needs but your local instance lacks get found,
2. check each candidate exists on the source and estimate its size,
3. propose parts, and after you agree write them with `content_set_save` into the project config file,
4. show the plan; you pull it.

Skills: `aem-content-set-from-project`, `aem-content-set-maintain` and `aem-content-set-split-large`.

## For agents

`content_set_list`, `content_set_discover` and `content_set_plan` are read-only. `content_set_save` creates a set or adds paths and parts to one in the project config file; it only adds and updates (removing is `aem content set remove`) and touches no environment. `content_set_sync` replaces content and needs `confirm: true` like `content_sync`.
