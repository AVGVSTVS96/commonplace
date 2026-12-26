<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/commonplace-dark.svg">
    <img alt="commonplace" src=".github/assets/commonplace.svg" width="320">
  </picture>
</h1>

**Your personal data kit for agents.**

commonplace puts your bookmarks, messages and other records in one local archive. Search from the terminal or ask an agent to find the original and show its work. Keep the code in a private repo and [add sources](#add-a-source) one file at a time.

[Website](https://commonplace-eight-sable.vercel.app) · [Start](#start) · [Sources](#sources) · [Connect an agent](#connect-an-agent) · [How it works](#how-it-works)

## Start

> What was that cardamom recipe I saved for Dad’s birthday? What did I want to change?

Try the two sample exports with Git and [Bun](https://bun.sh) (tested with 1.4.3). The demo writes to `examples/` and leaves `data/` alone.

```sh
git clone https://github.com/AVGVSTVS96/commonplace
cd commonplace
(
  export COMMONPLACE_DATA=examples
  bun src/cli.ts build
  bun src/cli.ts search cardamom
  bun src/cli.ts timeline
)
```

`search` finds **Cardamom waffles**. The timeline shows a [visit on August 5](<examples/raw/takeout/2026-08-15/My Activity/Search/MyActivity.json>) from Google Takeout and a [bookmark on August 10](examples/raw/raindrop/2026-08-15/bookmarks.csv) from Raindrop with this note.

> For Dad's birthday. Double the orange zest.

The visit URL includes `www.` and a tracking parameter. Both records still point to one page. Check the dates, sources and bookmark folder with `show`.

```sh
COMMONPLACE_DATA=examples bun src/cli.ts show url:example.org/waffles
```

## Make it yours

On macOS or Linux, link the CLI from this repo to use it anywhere.

```sh
mkdir -p ~/.local/bin
ln -s "$PWD/src/cli.ts" ~/.local/bin/commonplace
export PATH="$HOME/.local/bin:$PATH"
commonplace root
```

Check that `root` prints your copy. Put Bun and `~/.local/bin` on your agent’s `PATH`.

Git ignores `data/`. Back it up separately. To keep your code on GitHub, sign in with [`gh`](https://cli.github.com) and run this from a fresh clone. It keeps `upstream` for [updates](#upgrade-an-existing-archive).

```sh
git remote rename origin upstream
gh repo create my-commonplace --private --source=. --remote=origin --push
```

## Sources

The [default config](commonplace.config.ts) reads only the exports you supply. Copy one into a new dated folder. Use the layout below and keep older snapshots intact.

| Export                                       | Where to put it                                                                | What you can find                                                 |
| -------------------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| Raindrop CSV                                 | `data/raw/raindrop/2026-08-15/bookmarks.csv`                                   | Bookmarks, folders, notes and highlights                          |
| [Google Takeout](https://takeout.google.com) | `data/raw/takeout/2026-08-15/Takeout/`                                         | My Activity in JSON, saved places, YouTube playlists and comments |
| X archive                                    | `data/raw/x-archive/2026-08-15/data/` containing `account.js` and its siblings | Posts, likes, follows, DMs and Grok chats                         |

```sh
commonplace build
commonplace stats
commonplace timeline --limit 5
```

Run `build` after each manual import, especially if a sync ran during the copy. Check `stats` for the latest indexed snapshot and failures.

### Connect an account or local file

Add a named import and a source to [commonplace.config.ts](commonplace.config.ts), then run `commonplace sync`. For GitHub, sign in with `gh` and make these edits.

```diff
+import { github } from "./sources/github.ts";
 import raindrop from "./sources/raindrop.ts";
```

```diff
-  sources: [xArchive, raindrop, takeout],
+  sources: [github(), xArchive, raindrop, takeout],
```

| Source                                    | What it reads                                                          | Setup                                                                               |
| ----------------------------------------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| [`github()`](sources/github.ts)           | PRs, issues, reviews and stars, plus commits from local clones         | Use `github({ clones: [] })` to skip local repos.                                   |
| [`prompts()`](sources/prompts.ts)         | Your prompts from Claude Code, Codex and Pi                            | Local sessions or `prompts({ ssh: "you@server" })`                                  |
| [`imessage()`](sources/imessage.ts)       | iMessage and SMS on your Mac                                           | Grant Full Disk Access to the process running sync.                                 |
| [`mail({ host, user })`](sources/mail.ts) | IMAP mail, up to 256 KiB per message                                   | [Set up mail](#mail)                                                                |
| [`x()`](sources/x.ts)                     | Bookmarks, folders, likes, posts and replies                           | [Sign in to X](#x)                                                                  |
| [`pigeon()`](sources/pigeon.ts)           | Chats available through [Pigeon](https://github.com/AVGVSTVS96/pigeon) | Optional. For SSH use `pigeon({ ssh: "you@mac" })`. Avoid importing Messages twice. |

GitHub rereads your history each time. Use `{ ...github(), every: 7 }` to fetch weekly.

### Mail

For IMAP password login, edit `~/.netrc` directly or use the file named by `$NETRC`. Restrict access with `chmod 600 ~/.netrc`.

```text
machine imap.example.org login you@example.org password YOUR_APP_PASSWORD
```

Add `mail({ host: "imap.example.org", user: "you@example.org" })` with your own values. Set `mailboxes` for folders, `addresses` for aliases and `name` for additional accounts. Large mailboxes resume across syncs.

### X

Sign in with [agent-browser](https://github.com/vercel-labs/agent-browser), close the window and add `x()`. Changes to X’s web interface can break this source. The first sync after upgrading from a version that kept `heads.json` outside the snapshot may fetch older pages again. Subsequent syncs resume from the last published snapshot.

```sh
npm install -g agent-browser
agent-browser install
agent-browser --session x --restore --headed open https://x.com/login
```

## Connect an agent

**Connected agents can read the built archive** and may send results to their model provider. Agents with shell access may also read raw files.

- Omit a source to exclude it from the next build.
- `imessage({ drop: (message, chat) => … })` skips messages in future snapshots. Chat metadata remains.
- `redact(row, source)` keeps matching rows out of the database. Redacting an item hides all rows for that ID **within that snapshot**, including its actions and links in either direction. Other snapshots and sources can still supply their own copies. Raw files remain intact.

The [sample rule](src/config.ts) checks text for some secret patterns. It skips titles, URLs and metadata and can miss secrets.

Run `commonplace build` and inspect the results. The [search skill](skills/search-archive/SKILL.md) shows how to verify answers with `stats`, `search`, `timeline` and `show` in the CLI or MCP.

Any stdio MCP client can run `commonplace mcp`. For Codex, use this command.

```sh
codex mcp add commonplace -- commonplace mcp
```

The Claude Code plugin adds MCP, both skills and a hook that runs `sync` when a session ends.

```sh
claude plugin marketplace add AVGVSTVS96/commonplace
claude plugin install commonplace@commonplace
```

The plugin runs `commonplace mcp` without session access. After [choosing transcript providers](#search-past-agent-sessions), run this in the project where you want Claude Code to use both archive and session tools.

```sh
claude mcp add --scope local commonplace-sessions -- commonplace mcp --sessions
```

### Search past agent sessions

`prompts()` copies your prompts into the archive. Session search reads conversations directly from disk. **Your archive’s `redact` rule doesn’t apply.** Omit `sessions` or set it to `[]` to keep session access off. To search only Codex, edit [commonplace.config.ts](commonplace.config.ts).

```diff
 import { defineConfig, sampleRedaction } from "./src/config.ts";
+import { codex } from "./src/transcripts.ts";

 export default defineConfig({
+  sessions: [codex],
   sources: [xArchive, raindrop, takeout],
```

Run `commonplace sessions search "signing error" --json`. Pass a result’s ID and line to `commonplace sessions read <id> --line <number>` to check the surrounding dialogue.

- Each MCP client also needs `commonplace mcp --sessions` to expose `sessions_search` and `sessions_read`. Restart the server after changing providers.
- Search indexes words and positions in `data/recall.db` and assumes new records are appended. Edits in the middle of a growing file can go unnoticed until a search hits an edited line. Reads verify the indexed messages against the file. Search again for fresh context.
- Session search masks some suspected secrets in dialogue and skips matching tool calls. The filter can hide ordinary code and miss credentials.
- Search and read cover dialogue by default. For tool names and shortened arguments, pass `--speaker tool_call` to both commands. Tool output, reasoning and images are omitted.
- Other [providers](src/transcripts.ts) include `claude`, `pi` and `antigravity` (CLI and T3 logs). Use `--project` for the working directory’s name where available.

## How it works

`commonplace sync` fetches due sources into read-only snapshots, usually daily. On macOS, `commonplace install` triggers sync at login and when watched files change. Each source’s schedule still applies.

`commonplace build` replays snapshots into `data/commonplace.db` using Bun’s built-in SQLite. Sync rebuilds on snapshot, config and source changes. Run `build` explicitly for changes to external inputs like environment variables.

SQLite uses a separate `*.lock.sqlite` file for each index so only one process can update it at a time. Keep these files even when empty. A crash releases the lock automatically.

- **Things**, like pages or conversations, merge by ID. For each field, earlier sources win. Within a source the newest non-null value wins.
- **Events** record actions. Two apps can each record a save. Unknown dates stay unknown.
- **Links** connect things, like a reply and its parent.

Try `commonplace search cardamom --verb saved` or `commonplace timeline --source raindrop`. Pass an event ID to `show` for full text. In archive and session searches, `--since` includes the start and `--until` excludes the end. Dates without a time mean midnight UTC. See `commonplace --help` for filters and read-only SQL.

## Upgrade an existing archive

**Keep your entire `commonplace.config.ts`.** Even a clean merge can replace your sources with the new export-only defaults. Sync pauses before fetching or replacing an old index until you run `build` once. Stop MCP and let any builds, syncs and session searches finish first. Older versions use different locks. Commit your local changes privately before merging.

```sh
git fetch upstream
git diff HEAD upstream/main -- commonplace.config.ts
git merge --no-ff --no-commit upstream/main
```

While the merge is in progress, restore your previous config, even if Git reports a conflict in that file.

```sh
git restore --source=HEAD --staged --worktree -- commonplace.config.ts
git status
```

Resolve any other conflicts. Review ID-based redactions and stage any edits before rebuilding. Ordinary URLs now keep `?s=` values. GitHub `/issues/N` and X `/i/web/status/N` links now use native issue and post IDs.

If you use `prompts()`, review text-based redactions too. Rebuilding strips recognized shell output and injected instructions from old prompts before redaction. Edited prompts get new event IDs. A rule that matched only the removed text can now leave the rest of the prompt visible.

Run `commonplace build`, check `commonplace stats` and test your redactions before finishing the merge with `git commit` and restarting MCP. Old IDs like `saved:url:example.org/waffles` resolve to a single save or a page with its matching saves. Search again if the URL’s ID changed.

CLI `recall` now needs [explicit session providers](#search-past-agent-sessions). For MCP, enable `--sessions` and replace `recall` calls with `sessions_search`.

## Add a source

> Use [add-source](skills/add-source/SKILL.md) to import my browser history. Show me a page I both visited and bookmarked.

Ask a coding agent in your private repo or start with [Raindrop](sources/raindrop.ts). A source’s `rows` function reads one snapshot. An optional `fetch` collects records from a file, CLI or API. Fix a reader once and rebuild your history.

For development, run `bun install` and `bun run check`.

[MIT](LICENSE)
