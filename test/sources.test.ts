import { Database } from "bun:sqlite";
import { expect, onTestFinished, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { github } from "../sources/github.ts";
import { imessage } from "../sources/imessage.ts";
import { mail } from "../sources/mail.ts";
import { pigeon } from "../sources/pigeon.ts";
import { prompts } from "../sources/prompts.ts";
import raindrop from "../sources/raindrop.ts";
import takeout from "../sources/takeout.ts";
import xArchive, { postedAt } from "../sources/x-archive.ts";
import { x } from "../sources/x.ts";
import { build, paths } from "../src/build.ts";
import { defineConfig } from "../src/config.ts";
import type { Extra, Json, Row } from "../src/schema.ts";
import type { Source } from "../src/source.ts";
import { open } from "../src/store.ts";
import { claude, transcriptLine } from "../src/transcripts.ts";

const folder = (files: Record<string, string>): string => {
  const dir = mkdtempSync(`${tmpdir()}/commonplace-source-`);
  onTestFinished(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(`${dir}/${file}`), { recursive: true });
    writeFileSync(`${dir}/${file}`, text);
  }

  return dir;
};

const rowsOf = async (source: Source, dir: string): Promise<Row[]> =>
  await Array.fromAsync(source.rows({ source: source.name, date: "2026-01-01", dir }));

// SAFETY: an asymmetric matcher stands in for the row it matches.
const like = (fields: Partial<Row>): Row => expect.objectContaining(fields) as Row;

// SAFETY: an asymmetric matcher stands in for the extra it matches.
const likeExtra = (fields: Extra): Extra => expect.objectContaining(fields) as Extra;

const pick = (rows: readonly Row[], type: Row["type"]) => rows.filter((row) => row.type === type);

test("takeout: activity verbs come from title prefixes, places and searches get stable ids", async () => {
  const activity = [
    {
      title: "Searched for  Best  Ramen ",
      titleUrl: "https://www.google.com/search?q=ramen",
      time: "2026-01-02T10:00:00.000Z",
    },
    {
      title: "Watched A talk",
      titleUrl: "https://www.youtube.com/watch?v=abc",
      time: "2026-01-02T11:00:00Z",
      subtitles: [{ name: "A Channel", url: "https://www.youtube.com/channel/UC123" }],
    },
    { title: "Viewed area around Lisbon", time: "2026-01-02T12:00:00Z" },
    {
      title: "Visited example.com/page",
      titleUrl: "https://www.google.com/url?q=https://example.com/page",
      time: "2026-01-02T13:00:00Z",
    },
  ];

  const dir = folder({
    "My Activity/Search/MyActivity.json": JSON.stringify(activity),
    "Saved/Lisbon.csv":
      "Title,Note,URL,Tags,Comment\nA Cafe,good,https://www.google.com/maps/place/A+Cafe/data=!4m2!3m1!1s0x0:0x1f,,\n",
    "YouTube and YouTube Music/comments/comments.csv":
      'Comment ID,Comment Create Timestamp,Video ID,Comment Text\nc1,2026-01-03T00:00:00+00:00,abc,"{""text"":""nice""}"\n',
  });

  const rows = await rowsOf(takeout, dir);

  const unzipped = folder({
    "Takeout/My Activity/Search/MyActivity.json": JSON.stringify(activity),
  });

  expect(await rowsOf(takeout, unzipped)).toEqual(
    await rowsOf(
      takeout,
      folder({ "My Activity/Search/MyActivity.json": JSON.stringify(activity) }),
    ),
  );
  expect(pick(await rowsOf(takeout, unzipped), "event")).not.toEqual([]);

  expect(
    pick(rows, "event").map((row) => (row.type === "event" ? [row.verb, row.thing] : [])),
  ).toEqual([
    ["searched", "query:best ramen"],
    ["watched", "yt:video:abc"],
    ["visited", "url:example.com/page"],
    ["saved", "place:31"],
    ["posted", "yt:comment:c1"],
  ]);
  expect(rows).toContainEqual(like({ id: "yt:video:abc", title: "A talk", author: "A Channel" }));
  expect(rows).toContainEqual(like({ id: "url:example.com/page", title: null }));
  expect(rows).toContainEqual({
    type: "link",
    from: "yt:comment:c1",
    rel: "replies_to",
    to: "yt:video:abc",
  });

  const unknown = folder({
    "My Activity/Search/MyActivity.json": JSON.stringify([
      { title: "Teleported to Mars", time: "2026-01-02T10:00:00Z" },
    ]),
  });

  expect(rowsOf(takeout, unknown)).rejects.toThrow(/no verb for title "Teleported to Mars"/u);
});

test("raindrop: a save per bookmark, folders as collections, tweets named as tweets", async () => {
  const dir = folder({
    "export.csv": [
      "id,title,note,excerpt,url,folder,tags,created,cover,highlights,favorite",
      '1,"A post, quoted",,,https://x.com/someone/status/5?s=20,AI,"agents, tools",2026-01-01T00:00:00.000Z,,,true',
      "2,Page,my note,an excerpt,https://example.com/a,Unsorted,,2026-01-02T00:00:00.000Z,,,false",
    ].join("\n"),
  });

  const rows = await rowsOf(raindrop, dir);

  expect(rows).toContainEqual(
    like({
      type: "thing",
      id: "x:tweet:5",
      kind: "tweet",
      title: "A post, quoted",
    }),
  );
  expect(rows).toContainEqual(
    like({
      verb: "saved",
      thing: "x:tweet:5",
      collections: ["AI"],
      extra: likeExtra({ tags: ["agents", "tools"], favorite: true }),
    }),
  );
  expect(rows).toContainEqual(
    like({
      verb: "saved",
      thing: "url:example.com/a",
      collections: [],
      text: "my note",
    }),
  );
});

const post = (
  id: string,
  user: string,
  text: string,
  legacy: Readonly<Record<string, Json>> = {},
) => ({
  rest_id: id,
  core: { user_results: { result: { rest_id: user, core: { screen_name: `user${user}` } } } },
  legacy: { full_text: text, created_at: "Thu Jan 01 12:00:00 +0000 2026", ...legacy },
});

const timeline = (...posts: readonly object[]) => ({
  timeline: {
    instructions: [
      {
        type: "TimelineAddEntries",
        entries: posts.map((result, i) => ({
          entryId: `tweet-${i}`,
          content: { itemContent: { tweet_results: { result } } },
        })),
      },
    ],
  },
});

const pages = (...data: readonly object[]) =>
  data.map((page) => `${JSON.stringify({ data: page })}\n`).join("");

test("x: bookmarks with their folders, likes, and only your own posts, from the pages x.com sent", async () => {
  const shared = post("10", "7", "a thread on kerning https://t.co/a", {
    entities: { urls: [{ url: "https://t.co/a", expanded_url: "https://example.com/kerning" }] },
  });

  const profile = (...posts: readonly object[]) => ({
    user: { result: { timeline: timeline(...posts) } },
  });

  const dir = folder({
    "viewer.json": JSON.stringify({ id: "1" }),
    "bookmarks.jsonl": pages({ bookmark_timeline_v2: timeline(shared) }),
    "folders.json": pages({
      viewer: {
        user_results: {
          result: { bookmark_collections_slice: { items: [{ id: "55", name: "type" }] } },
        },
      },
    }),
    "folders/55.jsonl": pages({ bookmark_collection_timeline: timeline(shared) }),
    "likes.jsonl": pages(profile(post("11", "8", "liked"))),
    "posts.jsonl": pages(profile(post("12", "1", "mine"), post("13", "9", "someone else's"))),
  });

  const rows = await rowsOf(x(), dir);

  expect(pick(rows, "event")).toEqual([
    like({ verb: "saved", thing: "x:tweet:10", collections: ["x bookmarks"] }),
    like({
      verb: "saved",
      thing: "x:tweet:10",
      collections: ["x bookmarks", "type"],
    }),
    like({ verb: "liked", thing: "x:tweet:11" }),
    like({
      verb: "posted",
      thing: "x:tweet:12",
      ts: "2026-01-01T12:00:00.000Z",
    }),
  ]);
  expect(rows).toContainEqual(
    like({
      id: "x:tweet:10",
      author: "user7",
      url: "https://x.com/user7/status/10",
    }),
  );
  expect(rows).toContainEqual({
    type: "link",
    from: "x:tweet:10",
    rel: "mentions",
    to: "url:example.com/kerning",
  });
  expect(rows).not.toContainEqual(like({ id: "x:tweet:13" }));
});

const js = (name: string, value: Json) => `window.YTD.${name}.part0 = ${JSON.stringify(value)}`;

test("X readers agree on one account’s actions and keep another account’s likes distinct", async () => {
  const profile = (tweet: ReturnType<typeof post>) =>
    pages({ user: { result: { timeline: timeline(tweet) } } });

  const account = (accountId: string) =>
    js("account", [
      { account: { accountId, username: `user${accountId}`, accountDisplayName: "User" } },
    ]);

  const likeFile = js("like", [
    { like: { tweetId: "11", fullText: "walrus", expandedUrl: "https://x.com/user8/status/11" } },
  ]);

  const data = folder({
    "raw/x/2026-01-01/viewer.json": JSON.stringify({ id: "1" }),
    "raw/x/2026-01-01/likes.jsonl": profile(post("11", "8", "walrus")),
    "raw/x/2026-01-01/posts.jsonl": profile(post("12", "1", "mine")),
    "raw/x-archive/2026-01-02/data/account.js": account("1"),
    "raw/x-archive/2026-01-02/data/like.js": likeFile,
    "raw/x-archive/2026-01-02/data/tweets.js": js("tweets", [
      {
        tweet: {
          id_str: "12",
          created_at: "Thu Jan 01 12:00:00 +0000 2026",
          full_text: "mine",
          entities: { urls: [] },
        },
      },
    ]),
    "raw/x-archive/2026-01-03/data/account.js": account("2"),
    "raw/x-archive/2026-01-03/data/like.js": likeFile,
  });

  const built = await build({ sources: [xArchive, x()] }, data);
  expect(built.outcomes.map((o) => o.error).filter(Boolean)).toEqual([]);
  const store = open(paths(data).db);
  const sources = ["x-archive", "x"];
  expect(store.stats().verbs).toEqual([
    { verb: "liked", n: 2 },
    { verb: "posted", n: 1 },
  ]);
  const posts = store.timeline({ verb: "posted" });
  expect(posts).toMatchObject([{ thing_id: "x:tweet:12", sources }]);
  const live = store.search("walrus", { verb: "liked", source: "x" });
  expect(live).toMatchObject([{ thing_id: "x:tweet:11", sources }]);
  const archived = store.timeline({ verb: "liked", source: "x-archive" });
  expect(archived).toHaveLength(2);
  expect(archived.map((hit) => hit.id)).toContain(live[0]?.id ?? "");
  store.close();

  for (const source of [xArchive, x()]) {
    await build({ sources: [source] }, data);
    const single = open(paths(data).db);
    const ids = single.timeline({}).map((hit) => hit.id);
    expect(ids).toContain(live[0]?.id ?? "");
    expect(ids).toContain(posts[0]?.id ?? "");
    single.close();
  }
});

test("x-archive: posts with their full text, likes, follows, DMs and Grok", async () => {
  const dir = folder({
    "data/account.js": js("account", [
      { account: { accountId: "1", username: "me", accountDisplayName: "Me" } },
    ]),
    "data/tweets.js": js("tweets", [
      {
        tweet: {
          id_str: "10",
          created_at: "Fri Jan 02 10:00:00 +0000 2026",
          full_text: "a long post cut sh…",
          in_reply_to_status_id_str: "9",
          in_reply_to_screen_name: "friend",
          entities: { urls: [{ expanded_url: "https://example.com/" }] },
          edit_info: {},
        },
      },
    ]),
    "data/note-tweet.js": js("note_tweet", [
      {
        noteTweet: {
          noteTweetId: "n",
          createdAt: "2026-01-02T10:00:00.000Z",
          core: { text: "a long post cut short no more" },
        },
      },
    ]),
    "data/like.js": js("like", [
      {
        like: {
          tweetId: "20",
          fullText: "a &amp; b",
          expandedUrl: "https://x.com/i/web/status/20",
        },
      },
    ]),
    "data/direct-messages.js": js("direct_messages", [
      {
        dmConversation: {
          conversationId: "1-2",
          messages: [
            {
              messageCreate: {
                id: "m1",
                senderId: "2",
                text: "hi",
                createdAt: "2026-01-03T00:00:00.000Z",
                urls: [],
                mediaUrls: [],
              },
            },
          ],
        },
      },
    ]),
    "data/grok-chat-item.js": js("grok_chat_item", [
      {
        grokChatItem: {
          chatId: "g",
          createdAt: "2026-01-04T00:00:00.000Z",
          sender: { originalName: "USER" },
          message: "why?",
        },
      },
    ]),
  });

  const rows = await rowsOf(xArchive, dir);
  expect(rows).toContainEqual(
    like({
      id: "x:tweet:10",
      text: "a long post cut short no more",
      author: "me",
    }),
  );
  expect(rows).toContainEqual(like({ id: "x:tweet:9", kind: "tweet", author: "friend" }));
  expect(rows).toContainEqual(like({ id: "x:tweet:20", text: "a & b" }));
  expect(rows).toContainEqual({
    type: "link",
    from: "x:tweet:10",
    rel: "mentions",
    to: "url:example.com",
  });
  expect(
    pick(rows, "event").map((row) => (row.type === "event" ? `${row.verb} ${row.thing}` : "")),
  ).toEqual(["posted x:tweet:10", "liked x:tweet:20", "received x:dm:1-2", "sent x:grok:g"]);
});

test("x-archive: a post's ID says when it was made, so likes and the posts you replied to have a date", () => {
  expect(postedAt("1590000000000000000")).toBe("2022-11-08T15:15:15.428Z");
  expect(postedAt("20")).toBeNull();
  expect(postedAt("not a number")).toBeNull();
});

const chatDb = (file: string) => {
  const db = new Database(file, { create: true });
  db.run(`
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, display_name TEXT, service_name TEXT, style INTEGER);
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
    CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, attributedBody BLOB, date INTEGER, is_from_me INTEGER,
      item_type INTEGER, associated_message_type INTEGER, associated_message_guid TEXT, service TEXT, cache_has_attachments INTEGER, handle_id INTEGER);
    INSERT INTO handle VALUES (1, '+15550001'), (2, '+15550002');
    INSERT INTO chat VALUES (1, 'iMessage;-;+15550001', '', 'iMessage', 45);
    INSERT INTO chat_handle_join VALUES (1, 1);
    INSERT INTO chat_message_join VALUES (1, 1), (1, 2);
    INSERT INTO message VALUES
      (1, 'm1', 'see you at 8', NULL, 789000000000000000, 0, 0, 0, NULL, 'iMessage', 0, 1),
      (2, 'm2', NULL, NULL, 789000060000000000, 1, 0, 2001, 'p:0/m1', 'iMessage', 0, 1),
      (3, 'm3', 'no chat row', NULL, 789000120000000000, 0, 0, 0, NULL, 'SMS', 0, 2),
      (4, 'm4', 'renamed', NULL, 789000180000000000, 0, 2, 0, NULL, 'iMessage', 0, 1);
  `);
  db.close();
};

test("imessage: a whole chat.db snapshot gives every chat and message, and drop rules still apply", async () => {
  const dir = folder({});
  chatDb(`${dir}/chat.db`);
  const rows = await rowsOf(imessage({ drop: (message) => message.text === "no chat row" }), dir);

  expect(pick(rows, "thing").map((row) => (row.type === "thing" ? row.id : ""))).toEqual([
    "chat:imessage:any;-;+15550002",
    "chat:imessage:iMessage;-;+15550001",
  ]);
  expect(pick(rows, "event")).toEqual([
    like({
      verb: "received",
      key: "m1",
      ts: "2026-01-01T22:40:00.000Z",
      text: "see you at 8",
    }),
    like({
      verb: "sent",
      key: "m2",
      extra: likeExtra({
        associated: { kind: "like", removed: false, to: "p:0/m1" },
      }),
    }),
  ]);
});

const user = (fields: Readonly<Record<string, Json>>, content: Json) =>
  JSON.stringify({
    type: "user",
    sessionId: "s1",
    cwd: "/work/app",
    timestamp: fields["ts"],
    message: { role: "user", content },
    ...fields,
  });

test("prompts: typed turns and chat messages, not the harness, plugins or scripts", async () => {
  const mixed = user({ ts: "2026-01-01T00:00:00.000Z", entrypoint: "cli" }, [
    { type: "text", text: "<system-reminder>injected</system-reminder>  fix the build  " },
    { type: "text", text: "<bash-stderr>shell output</bash-stderr>" },
  ]);

  expect(transcriptLine(claude, mixed)?.messages).toEqual([
    { speaker: "user", text: "fix the build" },
  ]);

  const home = folder({
    ".claude/projects/app/s1.jsonl": [
      mixed,
      JSON.stringify({ type: "assistant", message: { model: "claude-x" } }),
      user(
        { ts: "2026-01-01T00:01:00.000Z", isMeta: true, origin: { kind: "channel" } },
        '<channel source="plugin:telegram:telegram" chat_id="1" user="me">\nfrom my phone\n</channel>',
      ),
      user(
        { ts: "2026-01-01T00:02:00.000Z", origin: { kind: "task-notification" } },
        "a background task finished",
      ),
      user({ ts: "2026-01-01T00:03:00.000Z", entrypoint: "sdk-cli" }, "a scripted prompt"),
      user({ ts: "2026-01-01T00:04:00.000Z" }, "<command-name>/clear</command-name>"),
    ].join("\n"),
    ".codex/sessions/2026/01/01/rollout.jsonl": [
      JSON.stringify({
        type: "session_meta",
        payload: { id: "c1", cwd: "/work/api", source: "cli" },
      }),
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-01-01T01:00:00.000Z",
        payload: { type: "user_message", message: "add a test" },
      }),
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-x" } }),
    ].join("\n"),
    ".codex/sessions/2026/01/01/scripted.jsonl": [
      JSON.stringify({
        type: "session_meta",
        payload: { id: "c2", cwd: "/work/api", source: "exec" },
      }),
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-01-01T02:00:00.000Z",
        payload: { type: "user_message", message: "Reply with just: ok" },
      }),
    ].join("\n"),
  });

  const saved = {
    HOME: process.env["HOME"],
    CLAUDE_CONFIG_DIR: process.env["CLAUDE_CONFIG_DIR"],
    CLAUDE_CONFIG_DIRS: process.env["CLAUDE_CONFIG_DIRS"],
    CODEX_HOME: process.env["CODEX_HOME"],
    PI_CODING_AGENT_DIR: process.env["PI_CODING_AGENT_DIR"],
  };

  Object.assign(process.env, {
    HOME: home,
    CLAUDE_CONFIG_DIR: `${home}/.claude`,
    CLAUDE_CONFIG_DIRS: `${home}/.claude`,
    CODEX_HOME: `${home}/.codex`,
    PI_CODING_AGENT_DIR: `${home}/.pi/agent`,
  });
  const source = prompts();
  const dir = folder({});

  try {
    await source.fetch?.({ dir, since: null, state: folder({}) });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        Reflect.deleteProperty(process.env, key);
      } else {
        process.env[key] = value;
      }
    }
  }

  const rows = await rowsOf(source, dir);

  expect(
    pick(rows, "event").map((row) =>
      row.type === "event" ? [row.thing, row.text, row.extra] : [],
    ),
  ).toEqual([
    ["session:claude:s1", "fix the build", { cwd: "/work/app", model: "claude-x" }],
    [
      "session:claude:s1",
      "from my phone",
      { cwd: "/work/app", model: "claude-x", channel: "plugin:telegram:telegram", from: "me" },
    ],
    ["session:codex:c1", "add a test", { cwd: "/work/api", model: "gpt-x" }],
  ]);
});

test("prompts: overlapping snapshots agree after stripping shell output", async () => {
  const turn = { session: "s1", ts: "2026-01-01T00:00:00.000Z", cwd: null };
  const prompt = (text: string) => JSON.stringify({ ...turn, text });

  const data = folder({
    "raw/prompts/2026-01-01/prompts.jsonl": prompt(
      "fix the build\n<bash-stderr>juniper</bash-stderr>",
    ),
    "raw/prompts/2026-01-02/prompts.jsonl": prompt("fix the build"),
  });

  const built = await build({ sources: [prompts()] }, data);
  expect(built.events).toBe(1);
  const store = open(paths(data).db);
  expect(store.search("juniper")).toEqual([]);
  expect(store.search("build")).toHaveLength(1);
  store.close();
});

const pr = (repo: string, number: number) => ({
  repository: { nameWithOwner: repo },
  number,
  title: `PR ${number}`,
  body: "",
  state: "merged",
  isDraft: false,
  createdAt: "2026-01-01T00:00:00Z",
  closedAt: "0001-01-01T00:00:00Z",
  url: `https://github.com/${repo}/pull/${number}`,
});

test("github: snapshots from older fetches, with or without reviews, commits, issues and stars", async () => {
  const reviewing = folder({
    "prs.json": JSON.stringify([pr("Me/App", 1)]),
    "reviewed.jsonl": `${JSON.stringify({
      repository_url: "https://api.github.com/repos/Other/Lib",
      number: 2,
      title: "Their PR",
      body: null,
      html_url: "https://github.com/Other/Lib/pull/2",
      user: { login: "them" },
      state: "closed",
      draft: false,
      created_at: "2026-01-02T00:00:00Z",
      closed_at: "2026-01-03T00:00:00Z",
      pull_request: { merged_at: "2026-01-03T00:00:00Z" },
    })}\n`,
    "reviews.jsonl": `${JSON.stringify({ id: 7, repo: "Other/Lib", pr: 2, state: "COMMENTED", body: "looks good", html_url: "u", commit_id: null, submitted_at: "2026-01-02T05:00:00Z" })}\n`,
    "review_comments.jsonl": `${JSON.stringify({ id: 8, pull_request_review_id: 7, body: "nit", path: "a.ts", line: 3, html_url: "u", created_at: "2026-01-02T05:00:00Z" })}\n`,
    "commits.jsonl": ["Me/App", "Me/app-fork"]
      .map((repo) =>
        JSON.stringify({
          sha: "a".repeat(40),
          date: "2026-01-01T10:00:00-05:00",
          author: "me",
          email: "e",
          subject: "fix",
          body: "",
          repo,
          remote: `git@github.com:${repo}.git`,
          path: "/p",
        }),
      )
      .join("\n"),
  });

  const rows = await rowsOf(github(), reviewing);
  expect(rows).toContainEqual(
    like({
      id: "gh:pr:me/app#1",
      extra: { state: "merged", draft: false, closed_at: null },
    }),
  );
  expect(rows).toContainEqual(
    like({
      id: "gh:pr:other/lib#2",
      author: "them",
      extra: likeExtra({ state: "merged" }),
    }),
  );
  expect(rows).toContainEqual(
    like({ verb: "reviewed", key: "review:7", text: "looks good\n\nnit" }),
  );
  expect(rows).toContainEqual(
    like({
      verb: "committed",
      key: `commit:${"a".repeat(40)}`,
      thing: "gh:repo:me/app",
      ts: "2026-01-01T15:00:00.000Z",
    }),
  );

  const starring = folder({
    "prs.json": "[]",
    "issues.json": JSON.stringify([{ ...pr("Me/App", 3), isDraft: undefined }]),
    "stars.jsonl": `${JSON.stringify({ starred_at: "2026-01-05T00:00:00Z", repo: { full_name: "Cool/Tool", description: "d", html_url: "https://github.com/Cool/Tool", language: null, topics: [], created_at: "2020-01-01T00:00:00Z" } })}\n`,
  });

  const starred = await rowsOf(github(), starring);

  expect(starred).toContainEqual(like({ verb: "opened", thing: "gh:issue:me/app#3" }));
  expect(starred).toContainEqual(
    like({ verb: "saved", thing: "gh:repo:cool/tool", collections: ["github stars"] }),
  );
});

const plainMail = [
  "From: Ann Example <Ann@Example.com>",
  "To: me@example.com, Bob <bob@example.com>",
  "Subject: =?utf-8?Q?Caf=C3=A9?= plans",
  "Date: Tue, 03 Nov 2026 10:00:00 -0500 (EST)",
  "Message-ID: <one@example.com>",
  "Content-Type: text/plain; charset=utf-8",
  "Content-Transfer-Encoding: quoted-printable",
  "",
  "Let's meet at the caf=C3=A9 at 8.=",
  "",
].join("\r\n");

const replyMail = [
  "From: me@example.com",
  "To: ann@example.com",
  "Subject: =?utf-8?B?UmU6IENhZsOp?=",
  "Date: Wed, 4 Nov 2026 09:00:00 +0000",
  "Message-ID: <two@example.com>",
  "In-Reply-To: <one@example.com>",
  'Content-Type: multipart/mixed; boundary="b1"',
  "",
  "preamble",
  "--b1",
  'Content-Type: multipart/alternative; boundary="b2"',
  "",
  "--b2",
  "Content-Type: text/html",
  "",
  "<p>See you <b>there</b> &amp; then</p>",
  "--b2--",
  "--b1",
  "Content-Type: text/plain",
  "Content-Disposition: attachment; filename=notes.txt",
  "",
  "not the body",
  "--b1--",
  "epilogue",
].join("\r\n");

test("mail: an email per message, sent or received by its sender, replies linked, text from plain or HTML", async () => {
  const dir = folder({
    "INBOX/7.eml": plainMail,
    "Sent/2.eml": replyMail,
    "Sent/10.eml": "Subject: no id\r\n\r\nhi",
  });

  const rows = await rowsOf(mail({ host: "imap.example.com", user: "me@example.com" }), dir);

  expect(rows).toContainEqual(
    like({
      id: "mail:one@example.com",
      kind: "email",
      title: "Café plans",
      text: "Let's meet at the café at 8.",
      author: "Ann Example <Ann@Example.com>",
      created_at: "2026-11-03T15:00:00.000Z",
      extra: { from: "ann@example.com", to: ["me@example.com", "bob@example.com"], cc: [] },
    }),
  );
  expect(rows).toContainEqual(
    like({
      id: "mail:two@example.com",
      title: "Re: Café",
      text: "See you there & then",
    }),
  );
  expect(rows).toContainEqual({
    type: "link",
    from: "mail:two@example.com",
    rel: "replies_to",
    to: "mail:one@example.com",
  });
  expect(
    pick(rows, "event").map((row) =>
      row.type === "event"
        ? [row.verb, row.thing.replace(/^mail:[0-9a-f]{40}$/u, "mail:<sha1>"), row.collections]
        : [],
    ),
  ).toEqual([
    ["received", "mail:one@example.com", ["INBOX"]],
    ["sent", "mail:two@example.com", ["Sent"]],
    ["received", "mail:<sha1>", ["Sent"]],
  ]);
});

test("mail: fetch signs in with the password in ~/.netrc, keeps each message as it came, and takes only new UIDs", async () => {
  const commands: string[] = [];
  let inbox = false;

  const messages = new Map([
    ["7", plainMail],
    ["9", replyMail],
  ]);

  const server = Bun.listen<{ buffer: string }>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open: (socket) => {
        socket.data = { buffer: "" };
        socket.write("* OK ready\r\n");
      },
      data: (socket, chunk) => {
        socket.data.buffer += chunk.toString();
        let end = socket.data.buffer.indexOf("\r\n");

        while (end !== -1) {
          const line = socket.data.buffer.slice(0, end);
          socket.data.buffer = socket.data.buffer.slice(end + 2);
          end = socket.data.buffer.indexOf("\r\n");
          const [tag, ...words] = line.split(" ");
          const command = words.join(" ");
          commands.push(command);

          if (command.startsWith("LOGIN")) {
            socket.write(
              command === 'LOGIN "me@example.com" "s3cret\\"q"'
                ? `${tag} OK\r\n`
                : `${tag} NO bad\r\n`,
            );
          } else if (command.startsWith("LIST")) {
            socket.write(
              [
                '* LIST (\\HasNoChildren) "/" INBOX',
                '* LIST (\\HasNoChildren \\Sent) "/" "Envoy&AOk-s"',
                '* LIST (\\Junk) "/" "Spam"',
                `${tag} OK`,
                "",
              ].join("\r\n"),
            );
          } else if (command.startsWith("EXAMINE")) {
            inbox = command === 'EXAMINE "INBOX"';
            socket.write(`* OK [UIDVALIDITY 5] UIDs valid\r\n${tag} OK\r\n`);
          } else if (command.startsWith("UID SEARCH")) {
            // oxlint-disable-next-line unicorn/prefer-number-coercion -- parseInt reads the UID before `:*`, where Number gives NaN
            const from = Number.parseInt(words[3] ?? "", 10);
            const uids = inbox ? [...messages.keys()] : [];
            const found = uids.filter((uid) => Number(uid) >= from);
            socket.write(
              `* SEARCH ${(found.length > 0 ? found : uids.slice(-1)).join(" ")}\r\n${tag} OK\r\n`,
            );
          } else if (command.startsWith("UID FETCH")) {
            for (const [i, uid] of (words[2] ?? "").split(",").entries()) {
              const body = messages.get(uid) ?? "";
              socket.write(
                `* ${i + 1} FETCH (UID ${uid} BODY[]<0> {${Buffer.byteLength(body)}}\r\n`,
              );
              socket.write(`${body})\r\n`);
            }

            socket.write(`* 1 FETCH (FLAGS (\\Seen))\r\n${tag} OK\r\n`);
          } else {
            socket.write(`${tag} OK\r\n`);
          }
        }
      },
    },
  });

  onTestFinished(() => {
    server.stop(true);
  });

  const netrc = folder({
    netrc:
      'machine other login x password y\nmachine 127.0.0.1\n  login me@example.com\n  password s3cret"q\n',
  });

  const previous = process.env["NETRC"];
  process.env["NETRC"] = `${netrc}/netrc`;
  onTestFinished(() => {
    process.env["NETRC"] = previous;
  });

  const source = mail({ host: "127.0.0.1", port: server.port, tls: false, user: "me@example.com" });
  const dir = folder({});
  const state = folder({});
  await source.fetch?.({ dir, since: null, state });

  expect(commands).toContain("UID FETCH 7,9 (UID BODY.PEEK[]<0.262144>)");
  expect(commands).toContain('EXAMINE "Envoy&AOk-s"');
  expect(commands.some((c) => c.includes("Spam"))).toBe(false);
  expect(await Bun.file(`${dir}/INBOX/9.eml`).text()).toBe(replyMail);
  expect(pick(await rowsOf(source, dir), "thing")).toHaveLength(2);

  messages.set("12", plainMail.replace("<one@", "<three@"));
  commands.length = 0;
  const next = folder({});
  await source.fetch?.({ dir: next, since: "2026-11-05", state });

  expect(commands).toContain("UID SEARCH UID 10:*");
  expect(commands.filter((c) => c.startsWith("UID FETCH"))).toEqual([
    "UID FETCH 12 (UID BODY.PEEK[]<0.262144>)",
  ]);
  commands.length = 0;
  await source.fetch?.({ dir: folder({}), since: "2026-11-06", state });
  expect(commands.filter((c) => c.startsWith("UID FETCH"))).toEqual([]);

  const cleartext = mail({ host: "imap.example.com", tls: false, user: "me@example.com" });
  expect(
    Promise.resolve(cleartext.fetch?.({ dir: folder({}), since: null, state: folder({}) })),
  ).rejects.toThrow("in the clear");
});

const pigeonChats = [
  {
    id: "+12125550101",
    source: "imessage",
    name: "Mom",
    people: [{ id: "+12125550101", name: "Mom" }],
    group: false,
    date: "2026-11-02T09:15:00-05:00",
  },
  {
    id: "chat204",
    source: "imessage",
    name: "Book club",
    people: [
      { id: "+12125550101", name: "Mom" },
      { id: "sam@example.com", name: "Sam" },
    ],
    group: true,
  },
  {
    id: "-100123",
    source: "telegram",
    name: "",
    people: [{ id: "4242", name: "Ana" }],
    group: false,
  },
  {
    id: "+12125550199",
    source: "imessage",
    name: "Filtered out",
    people: [{ id: "+12125550199", name: "Filtered out" }],
    group: false,
  },
];

const pigeonMessages = [
  {
    id: "p:0/A1",
    source: "imessage",
    chat: { id: "+12125550101", name: "Mom" },
    from: { id: "+12125550101", name: "Mom" },
    text: "landed?",
    date: "2026-11-02T09:15:00.250-05:00",
    attachments: [],
    service: "iMessage",
  },
  {
    id: "p:0/A2",
    source: "imessage",
    chat: { id: "+12125550101", name: "Mom" },
    from: { id: "me", name: "me" },
    text: "yes!",
    date: "2026-11-02T09:16:00-05:00",
    attachments: [],
    replyTo: "p:0/A1",
    service: "SMS",
  },
  {
    id: "p:0/B1",
    source: "imessage",
    chat: { id: "chat204", name: "Book club" },
    from: { id: "sam@example.com", name: "Sam" },
    text: "",
    date: "2026-11-03T20:00:00+01:00",
    attachments: [
      { name: "cover.jpg", mime: "image/jpeg", path: "/Users/you/Library/Messages/cover.jpg" },
      { name: "notes.txt" },
    ],
  },
  {
    id: "77",
    source: "telegram",
    chat: { id: "-100123", name: "" },
    from: { id: "4242", name: "Ana" },
    text: "[redacted]",
    date: "2026-11-04T08:00:00Z",
    attachments: [],
    redacted: true,
  },
];

const jsonLines = (items: readonly object[]) =>
  items.map((item) => `${JSON.stringify(item)}\n`).join("");

test("pigeon: chats and messages from every platform, sent or received, with their contacts", async () => {
  const dir = folder({
    "chats.jsonl": jsonLines(pigeonChats),
    "messages.jsonl": jsonLines(pigeonMessages),
  });

  const rows = await rowsOf(pigeon(), dir);

  expect(pick(rows, "thing")).toEqual([
    like({
      id: "chat:imessage:+12125550101",
      kind: "chat",
      title: "Mom",
      extra: {
        source: "imessage",
        group: false,
        people: [{ id: "+12125550101", name: "Mom" }],
      },
    }),
    like({
      id: "chat:imessage:chat204",
      title: "Book club",
      extra: {
        source: "imessage",
        group: true,
        people: [
          { id: "+12125550101", name: "Mom" },
          { id: "sam@example.com", name: "Sam" },
        ],
      },
    }),
    like({
      id: "chat:telegram:-100123",
      title: "-100123",
      extra: { source: "telegram", group: false, people: [{ id: "4242", name: "Ana" }] },
    }),
  ]);

  expect(pick(rows, "event")).toEqual([
    like({
      verb: "received",
      thing: "chat:imessage:+12125550101",
      ts: "2026-11-02T14:15:00.250Z",
      text: "landed?",
      key: "imessage:p:0/A1",
      extra: {
        source: "imessage",
        from: "+12125550101",
        from_name: "Mom",
        service: "iMessage",
      },
    }),
    like({
      verb: "sent",
      ts: "2026-11-02T14:16:00.000Z",
      text: "yes!",
      key: "imessage:p:0/A2",
      extra: {
        source: "imessage",
        from: null,
        from_name: null,
        service: "SMS",
        reply_to: "p:0/A1",
      },
    }),
    like({
      verb: "received",
      thing: "chat:imessage:chat204",
      ts: "2026-11-03T19:00:00.000Z",
      text: null,
      key: "imessage:p:0/B1",
      extra: {
        source: "imessage",
        from: "sam@example.com",
        from_name: "Sam",
        attachments: [
          {
            name: "cover.jpg",
            mime: "image/jpeg",
            path: "/Users/you/Library/Messages/cover.jpg",
          },
          { name: "notes.txt" },
        ],
      },
    }),
    like({
      verb: "received",
      thing: "chat:telegram:-100123",
      ts: "2026-11-04T08:00:00.000Z",
      key: "telegram:77",
      extra: { source: "telegram", from: "4242", from_name: "Ana", redacted: true },
    }),
  ]);
});

test("pigeon: messages alone name their chats, without guessing group or people, and none are orphaned", async () => {
  const data = folder({ "raw/pigeon/2026-11-05/messages.jsonl": jsonLines(pigeonMessages) });
  const source = pigeon();
  const rows = await rowsOf(source, `${data}/raw/pigeon/2026-11-05`);

  expect(pick(rows, "thing")).toEqual([
    like({ id: "chat:imessage:+12125550101", title: "Mom", extra: { source: "imessage" } }),
    like({ id: "chat:imessage:chat204", title: "Book club", extra: { source: "imessage" } }),
    like({ id: "chat:telegram:-100123", title: "-100123", extra: { source: "telegram" } }),
  ]);

  const built = await build(defineConfig({ sources: [source] }), data);

  expect(built).toMatchObject({ things: 3, events: 4, orphans: 0 });
});

const fakePigeon = (messages: string, chats: string, failing = "") => {
  const dir = folder({ "messages.jsonl": messages, "chats.jsonl": chats });
  const bin = `${dir}/pigeon`;
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      `echo "$*" >> '${dir}/calls'`,
      `if [ "$1" = '${failing}' ]; then echo "  $1 broke  " >&2; exit 3; fi`,
      `if [ "$1" = read ]; then cat '${dir}/messages.jsonl'; else cat '${dir}/chats.jsonl'; fi`,
      "",
    ].join("\n"),
  );
  chmodSync(bin, 0o755);

  return { bin, calls: () => readFileSync(`${dir}/calls`, "utf-8").trim().split("\n") };
};

test("pigeon: fetch reads messages, then chats, a day before the last snapshot, and checks both", async () => {
  const fake = fakePigeon(jsonLines(pigeonMessages), jsonLines(pigeonChats));
  const dir = folder({});
  await pigeon({ bin: fake.bin }).fetch?.({ dir, since: null, state: folder({}) });

  expect(fake.calls()).toEqual(["read --all --json", "chats --all --json"]);
  expect(await Bun.file(`${dir}/messages.jsonl`).text()).toBe(jsonLines(pigeonMessages));
  expect(await Bun.file(`${dir}/chats.jsonl`).text()).toBe(jsonLines(pigeonChats));

  await pigeon({ bin: fake.bin }).fetch?.({
    dir: folder({}),
    since: "2026-10-15",
    state: folder({}),
  });

  expect(fake.calls().slice(2)).toEqual([
    "read --all --since 2026-10-14 --json",
    "chats --all --json",
  ]);

  for (const failing of ["read", "chats"]) {
    const broken = fakePigeon(jsonLines(pigeonMessages), jsonLines(pigeonChats), failing);

    expect(
      Promise.resolve(
        pigeon({ bin: broken.bin }).fetch?.({ dir: folder({}), since: null, state: folder({}) }),
      ),
    ).rejects.toThrow(`exited 3: ${failing} broke`);
  }

  const malformed = fakePigeon(
    `${jsonLines(pigeonMessages.slice(0, 1))}{"id":"x","source":"imessage","text":"cut off`,
    jsonLines(pigeonChats),
  );

  expect(
    Promise.resolve(
      pigeon({ bin: malformed.bin }).fetch?.({ dir: folder({}), since: null, state: folder({}) }),
    ),
  ).rejects.toThrow("messages.jsonl:2 is not a pigeon message");

  const undated = fakePigeon(
    jsonLines([{ ...pigeonMessages[0], date: "yesterday-ish" }]),
    jsonLines(pigeonChats),
  );

  expect(
    Promise.resolve(
      pigeon({ bin: undated.bin }).fetch?.({ dir: folder({}), since: null, state: folder({}) }),
    ),
  ).rejects.toThrow("messages.jsonl:1 is not a pigeon message");
});
