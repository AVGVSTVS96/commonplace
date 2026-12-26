import { Database, SQLiteError } from "bun:sqlite";
import { statSync } from "node:fs";
import path from "node:path";

import type { Config } from "./config.ts";
import { iso, onceVerbs, verbs } from "./schema.ts";
import { sourceState } from "./source.ts";

interface Evidence {
  readonly sources: string;
  readonly collections: string;
}

interface Truncation {
  has_more_events?: true;
  has_more_links?: true;
}

const strings = (json: string): readonly string[] =>
  // SAFETY: build serializes sources and collections from string arrays.
  JSON.parse(json) as readonly string[];

const evidence = <T extends Evidence>({ sources, collections, ...row }: T) => ({
  ...row,
  sources: strings(sources),
  collections: strings(collections),
});

export interface Hit {
  readonly sources: readonly string[];
  readonly collections: readonly string[];
  readonly thing_id: string | null;
  readonly created_at: string | null;
  readonly id: string;
  readonly what: string;
  readonly at: string | null;
  readonly title: string | null;
  readonly url: string | null;
  readonly text: string | null;
  readonly text_from: "event" | "thing" | null;
}

export interface SearchOptions {
  readonly limit?: number | undefined;
  readonly kind?: string | undefined;
  readonly verb?: string | undefined;
  readonly source?: string | undefined;
  readonly collection?: string | undefined;
  readonly since?: string | undefined;
  readonly until?: string | undefined;
}

type BrowseBindings = Readonly<{
  kind: string | null;
  verb: string | null;
  source: string | null;
  collection: string | null;
  since: string | null;
  until: string | null;
  limit: number;
}>;

type StoredHit = Omit<Hit, keyof Evidence> & Evidence;

type SearchBindings = BrowseBindings & Readonly<{ q: string }>;

type Columns = Readonly<Record<string, string | number | null>>;

const clip = (column: string, length: number) =>
  `CASE WHEN length(${column}) > ${length} THEN substr(${column}, 1, ${length}) || '…' ELSE ${column} END`;

const parsed = (row: Columns | null) =>
  row === null
    ? null
    : Object.fromEntries(
        Object.entries(row).map(([key, value]) => [
          key,
          ["sources", "extra", "collections"].includes(key) ? JSON.parse(String(value)) : value,
        ]),
      );

const at = (value: string | undefined): string | null =>
  value === undefined ? null : (iso(value) ?? value);

const quoted = (q: string) =>
  q
    .split(/\s+/u)
    .filter(Boolean)
    .map((word) => `"${word.replaceAll('"', '""')}"`)
    .join(" ");

const actionColumn = (title: string, url: string) => `CASE
    WHEN s.note IS NOT NULL AND highlight(search, 5, '«', '»') <> s.note THEN 5
    WHEN s.title IS NOT ${title} AND highlight(search, 2, '«', '»') <> s.title THEN 2
    WHEN s.url IS NOT ${url} AND highlight(search, 4, '«', '»') <> s.url THEN 4
    ELSE -1 END`;

const snippet = (column: string) => `
    snippet(search, ${column}, '«', '»', '…', 24) AS text,
    CASE WHEN ${column} = -1 THEN 'thing' ELSE 'event' END AS text_from`;

const inputs = (db: Database): string | null => {
  if (db.query("PRAGMA table_info(actions)").get() === null) {
    return null;
  }

  return db.query<{ inputs: string }, []>("SELECT inputs FROM build").get()?.inputs ?? null;
};

export const upgradeMessage =
  "This index needs a one-time rebuild. Review your sources and redaction rules in commonplace.config.ts, then run `commonplace build`. See the README upgrade instructions.";

export const builtFrom = (file: string): string | null => {
  using db = new Database(file, { readonly: true });

  return inputs(db);
};

export const open = (file: string, config?: Config) => {
  const db = new Database(file, { readonly: true, strict: true });

  if (inputs(db) === null) {
    db.close();
    throw new Error(upgradeMessage);
  }

  const matched = actionColumn("t.title", "t.url");

  const searchQuery = db.query<StoredHit, Omit<SearchBindings, "verb" | "collection">>(`
    WITH hits AS (
      SELECT s.id, e.thing_id, coalesce(e.verb, t.kind) AS what, t.created_at,
        CASE WHEN e.id IS NOT NULL THEN e.ts ELSE coalesce(t.created_at,
          (SELECT max(l.ts) FROM events l WHERE l.thing_id = t.id
            AND ($source IS NULL OR $source IN (SELECT value FROM json_each(l.sources))))) END AS at,
        s.title, s.url, ${snippet(matched)},
        coalesce(e.sources, t.sources) AS sources, coalesce(e.collections, '[]') AS collections, rank
      FROM search s
      LEFT JOIN events e ON s.tbl = 'events' AND e.id = s.id
      JOIN things t ON t.id = coalesce(e.thing_id, s.id)
      WHERE search MATCH $q
        AND (s.tbl = 'things' OR ${matched} != -1)
        AND ($kind IS NULL OR t.kind = $kind)
        AND ($source IS NULL OR $source IN (SELECT value FROM json_each(coalesce(e.sources, t.sources))))
    )
    SELECT id, thing_id, what, at, created_at, title, url, text, text_from, sources, collections
    FROM hits
    WHERE ($since IS NULL OR at >= $since)
      AND ($until IS NULL OR at < $until)
    ORDER BY rank - coalesce(0.5 / (1.0 + max(0.0, julianday('now') - julianday(at)) / 180.0), 0), id
    LIMIT $limit
  `);

  const eventFields = `e.id, e.thing_id, e.verb AS what, e.ts AS at, e.sources, e.collections,
    e.created_at, e.title, e.url`;

  const eventFilters = `
    WHERE ($kind IS NULL OR e.kind = $kind)
      AND ($verb IS NULL OR e.verb = $verb)
      AND ($source IS NULL OR $source IN (SELECT value FROM json_each(e.sources)))
      AND ($collection IS NULL OR $collection IN (SELECT value FROM json_each(e.collections)))
      AND ($since IS NULL OR e.ts >= $since)
      AND ($until IS NULL OR e.ts < $until)`;

  const browseQuery = db.query<StoredHit, BrowseBindings>(`
    SELECT ${eventFields}, ${clip("coalesce(e.note, e.text)", 300)} AS text,
      CASE WHEN e.note IS NOT NULL THEN 'event' WHEN e.text IS NOT NULL THEN 'thing' END AS text_from
    FROM actions e
    ${eventFilters}
    ORDER BY e.ts DESC, e.id
    LIMIT $limit
  `);

  const actionQuery = db.query<StoredHit, SearchBindings>(`
    SELECT ${eventFields}, ${snippet(actionColumn("e.item_title", "e.item_url"))}
    FROM search s
    CROSS JOIN actions e ON (s.tbl = 'events' AND e.id = s.id)
      OR (s.tbl = 'things' AND e.thing_id = s.id AND NOT e.own_doc)
    ${eventFilters}
      AND search MATCH $q
    ORDER BY rank, e.ts DESC, e.id
    LIMIT $limit
  `);

  const thingQuery = db.query<Columns, { id: string }>(`SELECT * FROM things t WHERE id = $id`);

  const eventQuery = db.query<Columns, { id: string }>(`SELECT * FROM events e WHERE id = $id`);

  const legacyQuery = db.query<Columns, { id: string; verb: string }>(
    "SELECT * FROM events WHERE thing_id = $id AND verb = $verb LIMIT 2",
  );

  const eventLimit = 100;
  const linkLimit = 200;

  const eventsOfQuery = db.query<
    Evidence & {
      id: string;
      verb: string;
      ts: string | null;
      title: string | null;
      url: string | null;
      text: string | null;
    },
    { id: string; verb: string | null }
  >(`
    SELECT e.id, e.verb, e.ts, e.title, e.url, e.sources, e.collections, ${clip("e.text", 300)} AS text
    FROM events e WHERE thing_id = $id AND ($verb IS NULL OR e.verb = $verb)
    ORDER BY e.ts DESC, e.id LIMIT ${eventLimit + 1}
  `);

  const linksQuery = db.query<
    { rel: string; direction: string; id: string; title: string | null },
    { id: string }
  >(`
    SELECT l.rel, 'to' AS direction, l.to_id AS id, t.title FROM links l LEFT JOIN things t ON t.id = l.to_id
      WHERE l.from_id = $id
    UNION ALL
    SELECT l.rel, 'from' AS direction, t.id, t.title FROM links l JOIN things t ON t.id = l.from_id
      WHERE l.to_id = $id
    LIMIT ${linkLimit + 1}
  `);

  const fetchers = config?.sources.filter((s) => s.fetch !== undefined).map((s) => s.name) ?? [];

  const snapshotsQuery = db.query<
    {
      source: string;
      snapshots: number;
      latest: string | null;
      latest_snapshot: string | null;
      latest_failed_snapshot: string | null;
      things: number;
      events: number;
      failed: number;
    },
    [string]
  >(`
    WITH names(source) AS (SELECT source FROM snapshots UNION SELECT value FROM json_each(?))
    SELECT s.*, coalesce(t.n, 0) AS things, coalesce(e.n, 0) AS events
    FROM (
      SELECT source, count(snapshot) AS snapshots,
        max(date) FILTER (WHERE error IS NULL) AS latest,
        max(snapshot) FILTER (WHERE error IS NULL) AS latest_snapshot,
        max(snapshot) FILTER (WHERE error IS NOT NULL) AS latest_failed_snapshot,
        sum(error IS NOT NULL) AS failed
      FROM names LEFT JOIN snapshots USING (source)
      GROUP BY source
    ) s
    LEFT JOIN (SELECT j.value AS source, count(*) AS n FROM things, json_each(things.sources) j GROUP BY 1) t USING (source)
    LEFT JOIN (SELECT j.value AS source, count(*) AS n FROM events, json_each(events.sources) j GROUP BY 1) e USING (source)
    ORDER BY s.source
  `);

  const hasVerb = db.query<{ verb: string }, [string]>(
    "SELECT verb FROM events WHERE verb = ? LIMIT 1",
  );

  const verbsQuery = db.query<{ verb: string; n: number }, []>(
    `SELECT verb, count(*) AS n FROM events GROUP BY verb ORDER BY n DESC`,
  );

  const kindsQuery = db.query<{ kind: string; n: number }, []>(
    `SELECT kind, count(*) AS n FROM things GROUP BY kind ORDER BY n DESC`,
  );

  const collectionsQuery = db.query<{ collection: string; n: number }, []>(
    `SELECT j.value AS collection, count(*) AS n FROM events, json_each(events.collections) j WHERE events.collections != '[]' GROUP BY j.value ORDER BY n DESC, collection ASC`,
  );

  const search = (q: string, options: SearchOptions = {}): Hit[] => {
    const { verb } = options;

    if (verb !== undefined && !verbs.includes(verb) && hasVerb.get(verb) === null) {
      throw new Error(`Unknown verb ${verb}. Use saved for bookmarks or check stats for verbs.`);
    }

    const common = {
      kind: options.kind ?? null,
      source: options.source ?? null,
      since: at(options.since),
      until: at(options.until),
      limit: options.limit ?? 20,
    };

    const filters = {
      ...common,
      verb: verb ?? null,
      collection: options.collection ?? null,
    };

    if (q.trim() === "") {
      return browseQuery.all(filters).map(evidence);
    }

    const run = (query: string) =>
      filters.verb === null && filters.collection === null
        ? searchQuery.all({ ...common, q: query })
        : actionQuery.all({ ...filters, q: query });

    try {
      return run(q).map(evidence);
    } catch (error) {
      if (error instanceof SQLiteError) {
        return run(quoted(q)).map(evidence);
      }

      throw error;
    }
  };

  return {
    search,
    timeline: (options: SearchOptions): Hit[] =>
      search("", { ...options, limit: options.limit ?? 50 }),

    show: (id: string) => {
      let event = parsed(eventQuery.get({ id }));
      let thingId = event === null ? id : String(event["thing_id"]);
      let thing = parsed(thingQuery.get({ id: thingId }));
      const verb = thing === null ? onceVerbs.find((v) => id.startsWith(`${v}:`)) : undefined;

      if (verb !== undefined) {
        thingId = id.slice(verb.length + 1);
        const matches = legacyQuery.all({ id: thingId, verb });

        if (matches.length === 0) {
          return null;
        }

        event = matches.length === 1 ? parsed(matches[0] ?? null) : null;
        thing = parsed(thingQuery.get({ id: thingId }));
      }

      if (thing === null) {
        return null;
      }

      const more: Truncation = {};
      const links = linksQuery.all({ id: thingId });
      const events = event === null ? eventsOfQuery.all({ id: thingId, verb: verb ?? null }) : [];

      if (links.length > linkLimit) {
        links.pop();
        more.has_more_links = true;
      }

      if (events.length > eventLimit) {
        events.pop();
        more.has_more_events = true;
      }

      const record =
        event === null ? { thing, events: events.map(evidence), links } : { event, thing, links };

      return { ...more, ...record };
    },

    stats: () => ({
      sources: snapshotsQuery.all(JSON.stringify(fetchers)).map((row) => ({
        ...row,
        fetch_failed_at: fetchers.includes(row.source)
          ? (statSync(sourceState(path.dirname(file), row.source).failure, {
              throwIfNoEntry: false,
            })?.mtime.toISOString() ?? null)
          : null,
      })),
      kinds: kindsQuery.all(),
      verbs: verbsQuery.all(),
      collections: collectionsQuery.all(),
    }),

    close: () => {
      db.close();
    },
  };
};

export type Store = ReturnType<typeof open>;
