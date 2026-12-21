# Contributing notes (humans and agents)

- All logic lives in `packages/core`. `packages/cli` (CLI + MCP) and `packages/vscode` are thin; do not add logic there that another front end would need.
- Core never prints, prompts, or exits. It returns JSON-serialisable data or throws `AemError` with a stable `code` (see `DESIGN.md`). Add new codes; never rename existing ones.
- Never build shell strings or parse `ps`/`tasklist` output. Use `run()` with argument arrays, `process.kill(pid, 0)` / `isTreeAlive` for liveness, HTTP for readiness.
- Every new operation needs: a core function, a CLI command, an MCP tool (with annotations), and tests at each layer. Exceptions, on purpose: editing config, logging in, and `aem agent install` (writes instruction files into a project).
- Run `npm run check` before committing (typecheck, lint, format, tests). Tests must pass on Linux, macOS and Windows; use `{ skip: process.platform === "win32" }` only for tests that need a POSIX shell fake.
- For the AEM quickstart: its launcher forks the real JVM into the same process group and exits first. Track the group, not the leader PID.
- Tests must not touch real SDKs. The opt-in smoke test uses only the paths in `AEM_SMOKE_*` environment variables.
- Documentation lives in `docs/` (index: `docs/README.md`). `docs/reference/*` is generated: run `npm run docs` after changing a command, an MCP tool or an error code; `npm run check` fails if it is stale. Every MCP parameter needs a `.describe()`.
