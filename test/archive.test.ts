import { expect, onTestFinished, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";

import { build, paths } from "../src/build.ts";
import { defineConfig } from "../src/config.ts";
import { event, link, thing, urlRef } from "../src/schema.ts";
import type { Row } from "../src/schema.ts";
import { defineSource, jsonl } from "../src/source.ts";
import { open } from "../src/store.ts";
import { locked, sync } from "../src/sync.ts";

const fromFile = (name: string) =>
  defineSource({ name, rows: ({ dir }) => jsonl<Row>(`${dir}/rows.jsonl`) });

const snapshot = (data: string, source: string, date: string, rows: readonly Row[]) => {
  const dir = `${paths(data).raw}/${source}/${date}`;
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/rows.jsonl`, rows.map((row) => JSON.stringify(row)).join("\n"));
};

const scratch = () => {
  const dir = mkdtempSync(`${tmpdir()}/commonplace-`);
  onTestFinished(() => {
    for (const path of readdirSync(dir, { encoding: "utf-8", recursive: true })) {
      chmodSync(`${dir}/${path}`, 0o700);
    }

    rmSync(dir, { recursive: true, force: true });
  });

  return dir;
};

const page = urlRef("https://www.Example.com/post/?utm_source=x&id=1#top")?.id ?? "";

const fixture = () => {
  const data = scratch();

  snapshot(data, "bookmarks", "2026-01-01", [
    thing({ id: page, kind: "url", title: "Old title", text: "from bookmarks" }),
    event({ verb: "saved", thing: page, collections: ["reading"] }),
  ]);
  snapshot(data, "bookmarks", "2026-02-01", [thing({ id: page, kind: "url", title: "New title" })]);
  snapshot(data, "notes", "2026-01-15", [
    thing({ id: page, kind: "url", title: "Notes title", author: "someone" }),
    event({ verb: "saved", thing: page, collections: ["ideas"], ts: "2026-01-15T10:00:00.000Z" }),
    thing({ id: "note:1", kind: "note", text: "private diary" }),
    event({ verb: "posted", thing: "note:1", ts: "2026-01-16T10:00:00.000Z" }),
    link("note:1", "mentions", page),
  ]);
  snapshot(data, "notes", "2026-01-20", [event({ verb: "posted", thing: "note:missing" })]);
  snapshot(data, "notes", "2026-01-21", [thing({ id: "no scheme", kind: "note" })]);

  return data;
};

const config = defineConfig({
  sources: [fromFile("bookmarks"), fromFile("notes")],
});

test("urlRef drops www, tracking, fragments, and trailing slashes", () => {
  expect(page).toBe("url:example.com/post?id=1");
});

const ids = (hrefs: readonly string[]) => hrefs.map((href) => urlRef(href)?.id ?? null);

test("urlRef names posts, videos, repos and pull requests the same from any link", () => {
  expect(
    ids([
      "https://twitter.com/someone/status/123/photo/1?s=20",
      "https://x.com/i/status/123",
      "https://youtu.be/abc",
      "https://m.youtube.com/watch?v=abc&t=4",
      "https://www.youtube.com/shorts/abc",
      "https://github.com/Owner/Repo/pull/7/files",
      "https://github.com/Owner/Repo",
      "https://www.google.com/url?q=https://example.com/a/&sa=D",
      "mailto:someone@example.com",
    ]),
  ).toEqual([
    "x:tweet:123",
    "x:tweet:123",
    "yt:video:abc",
    "yt:video:abc",
    "yt:video:abc",
    "gh:pr:owner/repo#7",
    "gh:repo:owner/repo",
    "url:example.com/a",
    null,
  ]);
});

test("the strongest source wins each field, its newest snapshot first, and nulls never erase", async () => {
  const data = fixture();
  const built = await build(config, data);
  const store = open(paths(data).db);
  const shown = store.show(page);

  expect(shown?.thing).toMatchObject({
    title: "New title",
    text: "from bookmarks",
    author: "someone",
    sources: ["bookmarks", "notes"],
  });
  expect(built.orphans).toBe(1);
});

test("once-verbs merge across sources and keep every collection", async () => {
  const data = fixture();
  await build(config, data);
  const shown = open(paths(data).db).show(`saved:${page}`);

  expect(shown).toMatchObject({
    event: {
      collections: ["ideas", "reading"],
      ts: "2026-01-15T10:00:00.000Z",
      sources: ["bookmarks", "notes"],
    },
  });
});

test("a bad row fails its whole snapshot and the build says where", async () => {
  const built = await build(config, fixture());
  const failed = built.outcomes.filter((o) => o.error !== null);

  expect(failed).toHaveLength(1);
  expect(failed[0]?.error).toContain('thing id "no scheme"');
});

test("redacted rows never reach the database, and their events go with them", async () => {
  const data = fixture();
  await build({ ...config, redact: (row) => row.type === "thing" && row.id === "note:1" }, data);
  const store = open(paths(data).db);

  expect(store.show("note:1")).toBeNull();
  expect(store.search("diary")).toEqual([]);
  expect(store.timeline({ verb: "posted" })).toEqual([]);
});

test("timeline compares times as instants, whatever offset they're written in", async () => {
  const data = fixture();
  await build(config, data);

  const posted = (since: string) =>
    open(paths(data).db)
      .timeline({ verb: "posted", since })
      .map((hit) => hit.id);

  expect(posted("2026-01-16T05:00:00-05:00")).toHaveLength(1);
  expect(posted("2026-01-16T06:00:00-05:00")).toEqual([]);
  expect(posted("2026-01-16")).toHaveLength(1);
});

test("search matches word forms, and a link to a thing no source defined still shows", async () => {
  const data = fixture();
  snapshot(data, "notes", "2026-01-22", [
    thing({ id: "note:2", kind: "note", text: "planning two trips" }),
    link("note:2", "replies_to", "note:elsewhere"),
  ]);
  await build(config, data);
  const store = open(paths(data).db);

  expect(store.search("trip").map((hit) => hit.id)).toEqual(["note:2"]);
  expect(store.show("note:2")).toMatchObject({
    links: [{ rel: "replies_to", direction: "to", id: "note:elsewhere", title: null }],
  });
});

test("search dates an undated thing by its latest event, but never an undated event", async () => {
  const data = fixture();
  snapshot(data, "notes", "2026-01-23", [
    thing({ id: "chat:1", kind: "chat", title: "Lisbon crew" }),
    event({ verb: "received", thing: "chat:1", ts: "2026-03-01T00:00:00.000Z", key: "m1" }),
    event({
      verb: "sent",
      thing: "chat:1",
      ts: "2026-03-05T00:00:00.000Z",
      key: "m2",
      text: "Lisbon soon",
    }),
    event({ verb: "sent", thing: "chat:1", key: "m3", text: "undated Lisbon" }),
    thing({ id: "note:3", kind: "note", text: "Lisbon, never touched" }),
  ]);
  await build(config, data);

  const at = Object.fromEntries(
    open(paths(data).db)
      .search("lisbon")
      .map((hit) => [hit.id, hit.at]),
  );

  expect(at).toEqual({
    "chat:1": "2026-03-05T00:00:00.000Z",
    "notes:m2": "2026-03-05T00:00:00.000Z",
    "notes:m3": null,
    "note:3": null,
  });
});

test("search falls back to plain words when the query isn't FTS5 syntax", async () => {
  const data = fixture();
  await build(config, data);

  expect(
    open(paths(data).db)
      .search("private (diary")
      .map((hit) => hit.id),
  ).toEqual(["note:1"]);
});

test("sync snapshots each source once a day, read-only, and leaves nothing behind on failure", async () => {
  const data = scratch();
  let calls = 0;

  const notes = defineSource({
    name: "notes",
    fetch: async ({ dir, since }) => {
      calls += 1;
      expect(since).toBeNull();
      await Bun.write(`${dir}/rows.jsonl`, JSON.stringify(thing({ id: "note:1", kind: "note" })));
    },
    rows: ({ dir }) => jsonl<Row>(`${dir}/rows.jsonl`),
  });

  const broken = defineSource({
    name: "broken",
    fetch: async () => {
      await Promise.reject(new Error("offline"));
    },
    rows: () => [],
  });

  const both = defineConfig({ sources: [notes, broken] });

  const first = await sync(both, data, () => {});
  const second = await sync(both, data, () => {});
  const [date = ""] = readdirSync(`${paths(data).raw}/notes`);

  expect(first).toMatchObject({
    fetched: ["notes"],
    failed: [{ source: "broken", error: "offline" }],
  });
  expect(second?.fetched).toEqual([]);
  expect(calls).toBe(1);
  expect(statSync(`${paths(data).raw}/notes/${date}/rows.jsonl`).mode % 0o1000).toBe(0o444);
  expect(readdirSync(`${paths(data).raw}/broken`)).toEqual([]);
});

test("a fetch that never ends fails at its limit, and the sources after it still run", async () => {
  const data = scratch();

  const stuck = defineSource({
    name: "stuck",
    fetch: async () => {
      await Promise.withResolvers<undefined>().promise;
    },
    rows: () => [],
  });

  const notes = defineSource({
    name: "notes",
    fetch: async ({ dir }) => {
      await Bun.write(`${dir}/rows.jsonl`, JSON.stringify(thing({ id: "note:1", kind: "note" })));
    },
    rows: ({ dir }) => jsonl<Row>(`${dir}/rows.jsonl`),
  });

  const synced = await sync(defineConfig({ sources: [stuck, notes] }), data, () => {}, 50);

  expect(synced?.fetched).toEqual(["notes"]);
  expect(synced?.failed.map((failure) => failure.source)).toEqual(["stuck"]);
  expect(synced?.failed[0]?.error).toContain("still running after");
});

test("sync rebuilds when a snapshot is dropped in by hand, and only then", async () => {
  const data = scratch();
  const only = defineConfig({ sources: [fromFile("export")] });

  snapshot(data, "export", "2026-01-01", [thing({ id: "note:1", kind: "note" })]);
  const first = await sync(only, data, () => {});
  const unchanged = await sync(only, data, () => {});

  snapshot(data, "export", "2026-01-02", [thing({ id: "note:2", kind: "note" })]);
  const second = await sync(only, data, () => {});

  expect(first?.built?.things).toBe(1);
  expect(unchanged?.built).toBeNull();
  expect(second?.built?.things).toBe(2);
});

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toLocaleDateString("sv");

test("a source with `every` waits that many days, and gets its own state directory", async () => {
  const data = scratch();
  const states: string[] = [];

  const weekly = defineSource({
    name: "weekly",
    every: 7,
    fetch: async ({ dir, state }) => {
      states.push(state);
      await Bun.write(`${dir}/rows.jsonl`, "");
    },
    rows: () => [],
  });

  const only = defineConfig({ sources: [weekly] });

  snapshot(data, "weekly", daysAgo(6), []);
  const early = await sync(only, data, () => {});

  snapshot(data, "weekly", daysAgo(7), []);
  rmSync(`${paths(data).raw}/weekly/${daysAgo(6)}`, { recursive: true });
  const due = await sync(only, data, () => {});

  expect(early?.fetched).toEqual([]);
  expect(due?.fetched).toEqual(["weekly"]);
  expect(states).toEqual([`${data}/state/weekly`]);
});

test("a source with `every` under a day takes later snapshots the same day, named by time", async () => {
  const data = scratch();

  const hourly = defineSource({
    name: "hourly",
    every: 1 / 24,
    fetch: async ({ dir }) => {
      await Bun.write(`${dir}/rows.jsonl`, "");
    },
    rows: () => [],
  });

  const only = defineConfig({ sources: [hourly] });
  const today = daysAgo(0);
  const first = `${paths(data).raw}/hourly/${today}`;

  snapshot(data, "hourly", today, []);
  const early = await sync(only, data, () => {});

  utimesSync(first, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
  const due = await sync(only, data, () => {});

  expect(early?.fetched).toEqual([]);
  expect(due?.fetched).toEqual(["hourly"]);
  expect(
    readdirSync(`${paths(data).raw}/hourly`).filter((name) =>
      /^\d{4}-\d{2}-\d{2}\.\d{4}$/u.test(name),
    ),
  ).toHaveLength(1);
});

test("lines split on newlines only, so JSON text may hold a line separator", async () => {
  const file = `${scratch()}/rows.jsonl`;
  writeFileSync(
    file,
    `${JSON.stringify({ text: "one\u2028two" })}\r\n\n${JSON.stringify({ text: "three" })}`,
  );

  expect(await Array.fromAsync(jsonl<{ text: string }>(file))).toEqual([
    { text: "one\u2028two" },
    { text: "three" },
  ]);
});

test("search filters by kind, verb, source, collection, and dates, and stats lists collections", async () => {
  const data = fixture();
  snapshot(data, "notes", "2026-02-10", [
    thing({ id: "note:recent", kind: "note", text: "memory architecture notes" }),
    event({
      verb: "saved",
      thing: "note:recent",
      collections: ["inspiration"],
      ts: "2026-02-10T10:00:00.000Z",
    }),
  ]);
  snapshot(data, "bookmarks", "2025-01-01", [
    thing({ id: "url:old.example/mem", kind: "url", text: "memory architecture old link" }),
    event({
      verb: "liked",
      thing: "url:old.example/mem",
      ts: "2025-01-01T10:00:00.000Z",
    }),
  ]);
  await build(config, data);
  const store = open(paths(data).db);

  expect(store.search("memory", { kind: "note" }).map((h) => h.id)).toEqual(["note:recent"]);
  expect(store.search("memory", { verb: "liked" }).map((h) => h.id)).toEqual([
    "url:old.example/mem",
  ]);
  expect(store.search("memory", { source: "notes" }).map((h) => h.id)).toEqual(["note:recent"]);
  expect(store.search("memory", { collection: "inspiration" }).map((h) => h.id)).toEqual([
    "note:recent",
  ]);
  expect(store.search("memory", { since: "2026-01-01" }).map((h) => h.id)).toEqual(["note:recent"]);
  expect(store.search("", { collection: "inspiration" }).map((h) => h.id)).toEqual([
    "saved:note:recent",
  ]);
  expect(store.stats().collections).toEqual([
    { collection: "ideas", n: 1 },
    { collection: "inspiration", n: 1 },
    { collection: "reading", n: 1 },
  ]);
});

test("an empty or corrupt sync lock file is replaced instead of blocking forever", async () => {
  const lock = `${scratch()}/sync.lock`;
  writeFileSync(lock, "");
  expect(await locked(lock, async () => await Promise.resolve("ok"))).toBe("ok");

  writeFileSync(lock, "not-a-pid");
  expect(await locked(lock, async () => await Promise.resolve("ok"))).toBe("ok");
});
