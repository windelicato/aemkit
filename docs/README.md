# aemkit documentation

Start with [Getting started](getting-started.md). Everything here describes the code as it is; the generated reference is rebuilt from the code and checked in CI, so it cannot drift.

## Guides

| Document                                                  | Read it when you want to                                                        |
| --------------------------------------------------------- | ------------------------------------------------------------------------------- |
| [Getting started](getting-started.md)                     | install aemkit and run through the first useful tasks                           |
| [Local SDK](guides/local-sdk.md)                          | install the SDK, run author and publish, read logs, build, scaffold, run doctor |
| [Environments and authentication](guides/environments.md) | define dev, stage and prod, log in, understand access levels and trust          |
| [Browse and query](guides/browse-and-query.md)            | explore a repository like CRXDE Lite and run Query Builder queries              |
| [Content sets](guides/content-sets.md)                    | shareable groups of paths to pull, in VS Code, the CLI and CI                   |
| [Content sync](guides/content-sync.md)                    | copy content between any two environments, safely                               |
| [VS Code extension](guides/vscode.md)                     | use the sidebar views and commands                                              |
| [Agents and MCP](agents.md)                               | connect an AI agent, follow the workflow, handle every error code               |
| [Troubleshooting](troubleshooting.md)                     | fix a specific symptom                                                          |
| [Security](security.md)                                   | understand what protects your credentials and your environments                 |

## Reference

| Document                                | Contents                                              |
| --------------------------------------- | ----------------------------------------------------- |
| [Configuration](configuration.md)       | every config key, default, file location and variable |
| [CLI reference](reference/cli.md)       | every command, argument and option (generated)        |
| [MCP tools](reference/mcp-tools.md)     | every tool and parameter (generated)                  |
| [Error codes](reference/error-codes.md) | every code, its exit code and the fix (generated)     |

## Design and contributing

| Document                                         | Contents                                                                                                                       |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| [Architecture and contributing](contributing.md) | layout, principles, how to add an operation, tests, releases                                                                   |
| [DESIGN.md](../DESIGN.md)                        | the overall design                                                                                                             |
| [Environments design](design-environments.md)    | why environments, CRX, query and content work as they do, plus every real-system finding, including what was tried and removed |
