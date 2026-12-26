import { expect, onTestFinished, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { github } from "../sources/github.ts";
import raindrop from "../sources/raindrop.ts";
import takeout from "../sources/takeout.ts";
import { build, paths } from "../src/build.ts";
import { event, link, thing } from "../src/schema.ts";
import type { Source } from "../src/source.ts";
import { open } from "../src/store.ts";

const archive = async (sources: Source[], files: Record<string, string> = {}, updated = files) => {
  const data = mkdtempSync(`${tmpdir()}/commonplace-actions-`);
  onTestFinished(() => {
    rmSync(data, { recursive: true, force: true });
  });

  for (const [date, snapshot] of Object.entries({ "2026-04-01": files, "2026-04-02": updated })) {
    for (const { name } of sources) {
      mkdirSync(`${paths(data).raw}/${name}/${date}`, { recursive: true });
    }

    for (const [file, content] of Object.entries(snapshot)) {
      const target = `${paths(data).raw}/${file.replace("/", `/${date}/`)}`;
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
  }

  const built = await build({ sources }, data);
  expect(built.outcomes.map((o) => o.error).filter(Boolean)).toEqual([]);
  const store = open(paths(data).db);
  onTestFinished(store.close);

  return store;
};

const created = "2025-01-10T00:00:00.000Z";
const first = "2026-01-10T00:00:00.000Z";
const second = "2026-03-10T00:00:00.000Z";

test("a star and a bookmark share a repo but keep separate dates, folders and notes", async () => {
  const url = "https://github.com/Example/Walrus";

  const store = await archive([github(), raindrop], {
    "github/stars.jsonl": JSON.stringify({
      starred_at: first,
      repo: {
        full_name: "Example/Walrus",
        description: "Walrus",
        html_url: url,
        created_at: created,
        language: null,
        topics: [],
      },
    }),
    "raindrop/export.csv": [
      "id,title,note,excerpt,url,folder,tags,created,cover,highlights,favorite",
      `8,Walrus,walrus bookmark,,${url},Reading,,${second},,,false`,
      `9,Walrus,prototype,,${url},Ideas,,${second},,,false`,
    ].join("\n"),
  });

  expect(store.stats().kinds).toEqual([{ kind: "repo", n: 1 }]);
  expect(store.search("walrus", { verb: "saved" })).toHaveLength(3);
  expect(store.search("prototype", { collection: "Reading" })).toEqual([]);

  for (const q of ["", "walrus"]) {
    expect(store.search(q, { source: "github", collection: "Reading" })).toEqual([]);
    expect(store.search(q, { source: "raindrop", verb: "saved", until: second })).toEqual([]);
    expect(store.search(q, { source: "github", verb: "saved", since: second })).toEqual([]);
    expect(store.search(q, { collection: "github stars" })).toMatchObject([
      { sources: ["github"], at: first, created_at: created, what: "saved", text_from: "thing" },
    ]);
  }

  const [star] = store.search("walrus", { collection: "github stars" });
  expect(store.show(star?.id ?? "")).toMatchObject({ event: { title: "Example/Walrus", url } });

  const [hit] = store.search("bookmark", { verb: "saved" });
  expect(hit?.text_from).toBe("event");
  expect(store.search("walrus (bookmark", { verb: "saved" })[0]?.id).toBe(hit?.id);
  expect(store.search("walrus", { collection: "Reading" })[0]?.text).toContain("bookmark");
  expect(store.show(hit?.id ?? "")).toMatchObject({
    event: { text: "walrus bookmark", ts: second, sources: ["raindrop"], collections: ["Reading"] },
    thing: { id: "gh:repo:example/walrus", created_at: created },
  });
  expect(store.search("bookmark", { verb: "saved", source: "github" })).toEqual([]);
});

const bookmark = (id: number, note: string, folder: string) =>
  `${id},Walrus,${note},,https://example.org/walrus,${folder},,${first},,,false`;

const bookmarks = (...rows: string[]) => ({
  "raindrop/export.csv": [
    "id,title,note,excerpt,url,folder,tags,created,cover,highlights,favorite",
    ...rows,
  ].join("\n"),
});

test("a moved bookmark keeps only its latest note and folders, including an empty note", async () => {
  const store = await archive(
    [raindrop],
    bookmarks(
      bookmark(8, "draft", "Reading"),
      bookmark(9, "discard", "Ideas"),
      bookmark(10, "untouched", "Archive"),
    ),
    bookmarks(
      bookmark(8, "revised", "Projects"),
      bookmark(8, "revised", "Research"),
      bookmark(9, "", "Unsorted"),
    ),
  );

  expect(store.search("revised", { collection: "Reading" })).toEqual([]);
  expect(store.search("draft", { collection: "Projects" })).toEqual([]);
  expect(store.search("discard")).toEqual([]);
  expect(store.search("untouched", { collection: "Archive" })).toHaveLength(1);
  expect(store.search("revised", { collection: "Research" })).toMatchObject([
    { collections: ["Projects", "Research"] },
  ]);

  const saves = store.timeline({ verb: "saved" });
  expect(saves).toHaveLength(3);
  expect(saves.find((save) => save.collections.length === 0)?.text).toBeNull();
});

test("an incremental X bookmark update retains previously observed folders", async () => {
  const id = "x:tweet:12";

  const store = await archive([
    {
      name: "x",
      rows: ({ date }) => [
        thing({ id, kind: "tweet" }),
        event({
          verb: "saved",
          thing: id,
          sharedKey: "x:user:1",
          collections: date === "2026-04-01" ? ["x bookmarks", "Reading"] : ["x bookmarks"],
        }),
      ],
    },
  ]);

  expect(store.timeline({ verb: "saved" })).toMatchObject([
    { collections: ["x bookmarks", "Reading"] },
  ]);
});

test("Takeout omits the undated follow when the same export dates the subscription", async () => {
  const channel = "https://www.youtube.com/channel/UC1";
  const membership = "https://www.youtube.com/channel/UC2";

  const store = await archive([takeout], {
    "takeout/My Activity/YouTube/MyActivity.json": JSON.stringify([
      { title: "Subscribed to Cedar", titleUrl: channel, time: second },
      { title: "Subscribed to Pine", titleUrl: channel, time: first },
      { title: "Joined Birch", titleUrl: membership, time: created },
    ]),
    "takeout/YouTube and YouTube Music/subscriptions/subscriptions.csv": [
      "Channel Id,Channel Url,Channel Title",
      `UC1,${channel},Juniper`,
      `UC2,${membership},Birch`,
    ].join("\n"),
  });

  expect(store.timeline({ verb: "followed" })).toMatchObject([
    { thing_id: "yt:channel:UC1", at: second, title: "Cedar" },
    { thing_id: "yt:channel:UC1", at: first, title: "Pine" },
    { thing_id: "yt:channel:UC2", at: created, title: "Birch" },
    { thing_id: "yt:channel:UC2", at: null, title: "Birch" },
  ]);
  expect(store.show("yt:channel:UC1")).toMatchObject({ thing: { title: "Juniper" } });
});

const playlist = (ts: string) => `Video ID,Playlist Video Creation Timestamp\nabc,${ts}\n`;

test("two Takeout playlists keep their own dates across repeated exports", async () => {
  const root = "takeout/YouTube and YouTube Music/playlists";

  const store = await archive([takeout], {
    [`${root}/Watch-videos.csv`]: playlist(first),
    [`${root}/Study-videos.csv`]: playlist(second),
    [`${root}/Teach-videos.csv`]: playlist(second),
  });

  const hits = store.search("abc", { source: "takeout", verb: "saved" });
  expect(new Set(hits.map((hit) => hit.id)).size).toBe(3);
  expect(store.search("abc", { collection: "Study", until: second })).toEqual([]);
  expect(store.search("", { collection: "Watch", since: second })).toEqual([]);
  expect(store.search("abc", { collection: "Teach" })).toMatchObject([
    { thing_id: "yt:video:abc", collections: ["Teach"], at: second },
  ]);
});

test("publication time never dates an undated action, including when its text matches", async () => {
  const id = "x:tweet:12";

  const store = await archive([
    {
      name: "x",
      rows: () => [
        thing({ id, kind: "tweet", text: "walrus", created_at: created }),
        event({ verb: "liked", thing: id, text: "tusk" }),
        link(id, "mentions", "gh:repo:example/walrus"),
      ],
    },
    { name: "other", rows: () => [event({ verb: "saved", thing: id, collections: ["Reading"] })] },
  ]);

  for (const q of ["", "walrus"]) {
    expect(store.search(q, { source: "x", verb: "saved" })).toEqual([]);
    expect(store.search(q, { verb: "liked", collection: "Reading" })).toEqual([]);
    expect(store.search(q, { verb: "saved", since: created })).toEqual([]);
    expect(store.search(q, { verb: "saved", until: first })).toEqual([]);
    expect(store.search(q, { source: "other", verb: "saved" })).toMatchObject([
      { at: null, created_at: created, sources: ["other"] },
    ]);
  }

  const [saved] = store.search("walrus", { verb: "saved" });
  expect(store.show(saved?.id ?? "")).toMatchObject({
    links: [{ rel: "mentions", id: "gh:repo:example/walrus" }],
  });
  expect(store.search("tusk")).toMatchObject([{ at: null, created_at: created }]);
  expect(store.search("walrus")).toMatchObject([{ id, at: created }]);
  expect(store.timeline({ since: created })).toEqual([]);
  expect(store.timeline({}).map((h) => h.at)).toEqual([null, null]);
});

test("each save and visit keeps the title and timestamped link it saw on one video", async () => {
  const intro = "https://youtu.be/abc?t=45";
  const demo = "https://youtu.be/abc?t=90";
  const visit = "https://youtu.be/abc?t=55";
  const id = "yt:video:abc";

  const store = await archive([raindrop, takeout], {
    "raindrop/export.csv": [
      "id,title,note,excerpt,url,folder,tags,created,cover,highlights,favorite",
      `8,Intro,chords,,${intro},Study,,${first},,,false`,
      `9,Demo,scales,,${demo},Practice,,${second},,,false`,
    ].join("\n"),
    "takeout/My Activity/Search/MyActivity.json": JSON.stringify([
      { title: "Visited Tutorial", titleUrl: visit, time: created },
    ]),
  });

  const actions = [
    { title: "Demo", url: demo },
    { title: "Intro", url: intro },
    { title: "Tutorial", url: visit },
  ];

  expect(store.stats().kinds).toEqual([{ kind: "video", n: 1 }]);
  expect(store.show(id)).toMatchObject({ events: actions });
  expect(store.timeline({})).toMatchObject(actions);

  for (const options of [{}, { verb: "saved" }]) {
    expect(store.search("intro", options)).toMatchObject([
      { title: "Intro", url: intro, text_from: "event", text: "«Intro»" },
    ]);
  }

  expect(store.search("demo", { collection: "Study" })).toEqual([]);
  expect(store.search("intro NOT chords", { verb: "saved" })).toEqual([]);
  expect(store.search("intro OR scales", { verb: "saved" })).toHaveLength(2);
  expect(store.search("intro scales")).toEqual([]);
  expect(store.search("90", { verb: "visited" })).toEqual([]);
  expect(store.search("55", { verb: "visited" })).toMatchObject([
    { title: "Tutorial", url: visit, text_from: "event" },
  ]);
  const [hit] = store.search("intro chords");
  expect(hit).toMatchObject({ title: "Intro", url: intro, text_from: "event" });
  expect(store.show(hit?.id ?? "")).toMatchObject({
    event: { title: "Intro", url: intro, text: "chords" },
    thing: { id, title: "Demo" },
  });
});

const ranked = async (a: string, b: string) => {
  const store = await archive([
    { name: a, rows: () => [thing({ id: "item:a", kind: "url", title: "Whisk" })] },
    { name: b, rows: () => [thing({ id: "item:b", kind: "url", title: "Whisk" })] },
  ]);

  return store.search("whisk").map((hit) => hit.id);
};

test("equally relevant items rank consistently regardless of the source name", async () => {
  expect(await ranked("takeout", "other")).toEqual(await ranked("other", "takeout"));
});
