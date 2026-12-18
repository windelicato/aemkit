# Browse and query: `aem crx` and `aem query`

These commands read an environment's repository and search it with Query Builder, over HTTP, with no browser and no CRXDE Lite. They work the same on your local SDK, Cloud Service dev, stage and prod, and on-prem, because they use only the Sling and Query Builder endpoints every AEM exposes. Everything is read-only.

Choose the environment with the word after the command or `-e`:

```sh
aem crx dev ls /content
aem crx ls /content -e dev
aem query dev 'path=/content&type=cq:Page'
```

Without one, the `defaultEnvironment` is used, then `local`. Check an environment first with `aem env test <env>`.

## What "CRXDE-style" means here

`aem crx` reads nodes through Sling's JSON rendering (`<path>.<depth>.json`), the same data CRXDE Lite shows for a node. Two consequences of that endpoint:

- **Property types are flattened.** JSON shows strings, numbers, booleans and arrays; it does not tell `Date`, `Long`, `Reference` or `Path` apart from strings and numbers. Dates arrive as strings such as `Mon Mar 17 2025 20:14:43 GMT+0000`.
- **There are no child counts.** A listing shows the children (name and `jcr:primaryType`), not how many each has.

For anything that needs typed values, use Query Builder with `--props`, or open the node in the AEM UI.

## `aem crx`

| Command                          | What it does                                                                                                                                       |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `aem crx ls [path]`              | children of a node (default `/`). `-l` adds the primary type, `--paths` prints full paths only, `--limit n` (default 200).                         |
| `aem crx tree [path]`            | a subtree, `--depth 1` to `5` (default 2).                                                                                                         |
| `aem crx get <path>`             | one node's properties.                                                                                                                             |
| `aem crx stat <path>`            | whether a node exists and its primary type. Exits **4** when it does not, so scripts can branch on it.                                             |
| `aem crx cat <path>`             | a file's content (for example a `nt:file` under `/apps`). Refuses files over `--max-bytes` (default 5 MiB).                                        |
| `aem crx open [path] [--launch]` | prints the CRXDE Lite URL for the path, or opens it in your browser with `--launch` (CRXDE Lite is not available on Cloud Service stage and prod). |

```sh
aem crx dev ls /content -l
aem crx dev tree /content/mysite --depth 3
aem crx dev get /content/mysite/en/jcr:content
aem crx dev stat /content/mysite && echo exists
aem crx dev cat /apps/mysite/clientlibs/site/css/main.css
aem crx dev ls /content/dam --paths --json
```

Limits: depth 5 for `tree`, 5 MiB for `cat` by default (the MCP `crx_cat` tool caps at 1 MiB and returns binary as base64). Paths are normalised, `..` segments are rejected (`USAGE`), and a missing node is `NOT_FOUND`. A path your account may not read answers `AUTH_FAILED` ("denied access (HTTP 403)"), not an empty list.

## `aem query`

Runs [Query Builder](https://experienceleague.adobe.com/en/docs/experience-manager-cloud-service/content/implementing/developing/full-stack/search/query-builder-api) (`/bin/querybuilder.json`) and pages through the results.

### Giving the parameters

Any combination:

```sh
aem query dev 'path=/content/mysite&type=cq:Page&fulltext=hero&p.limit=20'      # a query string
aem query dev -p path=/content/mysite -p type=cq:Page -p property=jcr:content/cq:template -p property.value=/conf/mysite/settings/wcm/templates/page
aem query dev --path /content/mysite --type cq:Page --fulltext hero --order-by @jcr:content/jcr:title
aem query dev --file q.properties                    # a .properties file (key=value lines) or a JSON object
cat q.json | aem query dev --file -                  # from stdin
```

Shortcuts (`--path`, `--type`, `--fulltext`, `--order-by`) add `path=`, `type=`, `fulltext=` and `orderby=` unless you already gave that parameter. For descending order add `-p orderby.sort=desc`.

### Choosing what comes back

By default each hit includes AEM's usual properties for the node. Ask for specific ones:

```sh
aem query dev --path /content/mysite --type cq:Page --props jcr:content/jcr:title,jcr:content/cq:lastModified
```

`--props` sets `p.hits=selective` and `p.properties`, and aemkit always adds `jcr:path` so every hit has a path. Relative property paths (`jcr:content/jcr:title`) come back nested in the raw JSON; the table output resolves them for you.

### Paging

```sh
aem query dev --path /content --type cq:Page                    # first page (20 hits)
aem query dev --path /content --type cq:Page --limit 50 --offset 50
aem query dev --path /content --type cq:Page --all              # keep fetching pages (100 at a time), up to --max
aem query dev --path /content --type cq:Page --all --max 5000
```

- Default page size 20; `--all` fetches 100 per request and stops after `--max` hits (default 1000, **hard cap 10000**). A single request is capped at 1000.
- `p.limit=-1` (unlimited) is refused with `LIMIT_EXCEEDED`: use `--all` with `--max`.
- AEM's `more` flag is not always reliable, so aemkit also compares the reported `total` with what it has collected.
- The result says `total` (what AEM reports), the `hits` fetched, whether `more` remain, and `truncated` when `--max` stopped the paging early.

### Output formats

| Flag       | Output                                                                         |
| ---------- | ------------------------------------------------------------------------------ |
| (none)     | a table of paths (and `--props` columns) and a "N of M" footer                 |
| `--paths`  | hit paths, one per line (for `xargs`)                                          |
| `--ndjson` | one JSON object per hit per line (for `jq`, streaming)                         |
| `--count`  | only the total number of hits                                                  |
| `--json`   | one document: `{ok, data:{environment, total, more, offset, hits, truncated}}` |

```sh
aem query dev --path /content/mysite --type cq:Page --count
aem query dev --path /content/mysite --type cq:Page --all --paths | head
aem query dev --path /content/mysite --type cq:Page --all --ndjson | jq -r .path
```

## From an agent

The MCP tools are `crx_ls`, `crx_tree`, `crx_get`, `crx_stat`, `crx_cat` and `query_run`, with the same limits. `query_run` takes a `query` string and/or the shortcut fields (`path`, `type`, `fulltext`, `order_by`, `properties`, `limit`, `offset`, `all`, `max`). See [MCP tool reference](../reference/mcp-tools.md).

## Cloud Service notes

- The author's gateway sits behind a CDN with your organisation's rules; if `crx` or `query` fails but `aem env test` passes for the repository, check the account's permissions on that path.
- Some paths (for example parts of `/content/dam`) are not readable for all roles. That is a `403` from AEM and is reported as `AUTH_FAILED`, with a hint.
- Query Builder queries that scan a lot of the repository can be slow or hit AEM's traversal limits; add a `path`, a `type` and an indexed property.

## Servlet resources are hidden

Sling's JSON also lists resources registered by servlets (for example `/login`, `/api`, `/index.servlet`). They are not repository nodes, CRXDE Lite does not show them and reading them fails, so `crx ls`, `crx tree` and the VS Code Environments view hide any child without a `jcr:primaryType`.
