# commonplace

The CLI and MCP server search a local archive built from dated snapshots in `data/raw/`. Local agent sessions have a separate index. See [README.md](README.md).

## Check

```sh
bun run check   # typecheck, lint, format, tests; must pass
bun run fix     # autofix lint and format
```

## Map

```
src/schema.ts           things, events, links, stable IDs and verbs
src/source.ts           defineSource and JSON, JSONL, line and CSV readers
src/build.ts            replays snapshots into data/commonplace.db
src/store.ts            archive queries and stats
src/sync.ts             fetches due sources and rebuilds on changed inputs
src/agent-logs.ts       log directories and text cleanup shared by prompts() and sessions
src/transcripts.ts      opt-in providers for local session search
src/recall.ts           indexes words in data/recall.db and reads excerpts in place
src/commands.ts         shared read commands and argument validation
src/cli.ts, src/mcp.ts  terminal commands and MCP tools
src/install.ts          macOS LaunchAgent for src/launcher.ts
sources/<name>.ts       rows and optional fetch
commonplace.config.ts   sources, redaction and session providers (MCP also needs --sessions)
```

## Rules

| Rule                                                                   | Enforced by                                                      |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------- |
| No comments, no `any`, no unchecked type assertions                    | oxlint (`oxlint.config.ts`), in `check`                          |
| Only `build.ts` writes the archive. Use `store.ts` for shared reads.   | `test/archive.test.ts`                                           |
| Only `recall.ts` accesses `recall.db`. Keep transcript bodies out.     | `test/recall.test.ts`                                            |
| `data/` is never committed                                             | `.gitignore`                                                     |
| Never edit or delete anything in `data/raw/`                           | judgment: it's the user's only copy                              |
| Read the archive through the CLI or MCP, never the database file       | judgment                                                         |
| A new source follows `skills/add-source/SKILL.md`                      | judgment                                                         |
| Public copy, examples and defaults suit anyone who copies the template | judgment: every browser, every mail provider, live services only |
