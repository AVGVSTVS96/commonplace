---
name: add-source
description: Add an app, account, local file or export to a commonplace archive. Use when the user wants to import or sync bookmarks, notes, browser history, mail, chats or other records.
---

# Add a source to commonplace

Work in the user’s repo. `commonplace root` identifies the linked copy. Without a global command, run `bun src/cli.ts` in the checkout.

## Choose the input

- Check [existing sources](../../sources) and [setup instructions](../../README.md#sources) first. Avoid importing the same messages through both Pigeon and iMessage.
- Identify the intended account and scope. Use an export, local file, read-only database, CLI or API. Ask only for missing decisions or access. Keep credentials outside the repo and snapshots.
- Copy exports into a new `data/raw/<name>/YYYY-MM-DD/` or `YYYY-MM-DD.<label>/` for a second copy that day. Never edit or delete existing snapshots. Use synthetic data for examples and tests.

For [session search](../../README.md#search-past-agent-sessions), add only the requested transcript providers to `sessions` in the config. Omitted or empty means disabled. Each MCP client also needs `--sessions`. Session reads bypass archive redaction. Use `prompts()` only to archive prompts. For a new transcript format, see [`defineTranscript`](../../src/transcripts.ts).

## Write a source if needed

Create `sources/<name>.ts` with [defineSource](../../src/source.ts) and a unique, stable name. See the [Raindrop reader](../../sources/raindrop.ts) and [sample CSV](../../examples/raw/raindrop/2026-08-15/bookmarks.csv).

- Omit `fetch` for exports. Otherwise `fetch({ dir, since, state })` writes original records to `dir`. Check responses and throw on failure. Exclude data here if it must stay off disk.
- `since` is the previous snapshot’s date or null. Read a cursor from `previousDir` when available and write its successor into `dir` alongside the records. A failed fetch then leaves the previous cursor intact. Fetches have a 30-minute budget. The default is daily. Use `every: 7` for weekly snapshots or `every: 0.125` for three hours.
- `rows({ dir })` yields [schema rows](../../src/schema.ts) from that snapshot alone. Use `json`, `jsonl`, `lines` or `csv`. Keep the network and clock out of replay. Report malformed data with file and row.

### Match records across sources

- Identify each `thing` with `urlRef(href)` for HTTP(S) links or a stable ID like `<service>:<kind>:<native id>`.
- Attach each `event` to a thing some source emits. Keep the original `title` and `url` on the action when available, including playback timestamps. Put the page description on the thing, the user’s note on the action and folders in `collections`. Use `iso()` on the action’s own time or leave it null.
- Use a stable action `key` when available. Two bookmarks of one URL need distinct bookmark IDs. Without a key, `saved` and other once-only verbs group by source, verb, target and timestamp, including null. New verbs are repeatable by default and include text in their fallback. Give repeatable actions keys unique across the source. Avoid row numbers and random IDs.
- Use `sharedKey` instead of `key` when two readers observe the same action. Events merge across sources when verb, target and shared key match. The [X reader](../../sources/x.ts) and [X archive](../../sources/x-archive.ts) use the same account ID for a like.
- Reuse existing verbs and relationships when they fit. Otherwise emit a lowercase name such as `attended` or `rescheduled_from` directly in the reader. Indexed verbs appear in `stats` and work as filters.
- `link(from, rel, to)` connects things. The origin must exist. The target may be absent.

## Verify

1. Register the source in [commonplace.config.ts](../../commonplace.config.ts). Preserve order and redaction. Earlier sources win conflicting fields. `redact(row, source)` filters only the built archive.
2. Test overlapping snapshots and distinct actions under `test/`. Run `bun run check` (`bun install` first if needed).
3. Run `commonplace build` after copying an export or `commonplace sync` to fetch all due sources. If adding local files to `watch`, rerun `commonplace install` for an existing macOS LaunchAgent.
4. Check `commonplace stats` for failures. Verify a known result with `commonplace search --source <name>` and `commonplace show <id>`. Report what landed and any gaps without quoting unrelated private records.
