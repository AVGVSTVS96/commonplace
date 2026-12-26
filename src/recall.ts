import { Database, SQLiteError } from "bun:sqlite";
import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";

import { locked } from "./sync.ts";
import type { Speaker, TranscriptProvider } from "./transcripts.ts";
import { clip, transcriptLine } from "./transcripts.ts";

export { speakers } from "./transcripts.ts";

export type { Speaker } from "./transcripts.ts";

export interface Pointer {
  readonly id: string;
  readonly at: string | null;
  readonly agent: string;
  readonly speaker: Speaker;
  readonly project: string | null;
  readonly line: number;
  readonly text: string;
}

const uuid = /[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}/giu;

const sessionOf = (file: string): string => {
  const name = path.basename(file, ".jsonl");

  return name.match(uuid)?.at(-1) ?? name;
};

export interface SessionIndex {
  readonly file: string;
  readonly providers: ReadonlyMap<string, TranscriptProvider>;
}

export const sessionIndex = (
  file: string,
  providers: readonly TranscriptProvider[] = [],
): SessionIndex | undefined => {
  const selected = new Map(providers.map((p) => [p.name, p]));

  if (selected.size !== providers.length) {
    throw new Error("Session providers must have unique names.");
  }

  return selected.size === 0 ? undefined : { file, providers: selected };
};

const VERSION = 7;

const schema = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  CREATE TABLE IF NOT EXISTS files (
    id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, agent TEXT NOT NULL, session TEXT NOT NULL, copy TEXT NOT NULL,
    project TEXT, inode INTEGER, mtime REAL, read INTEGER NOT NULL, lines INTEGER NOT NULL, boundary TEXT
  );
  CREATE INDEX IF NOT EXISTS files_session ON files (session);
  CREATE VIEW IF NOT EXISTS sessions AS
    SELECT *, CASE WHEN EXISTS (
      SELECT 1 FROM files other WHERE other.session = files.session AND other.id != files.id
    ) THEN session || '#' || copy ELSE session END AS handle FROM files;
  CREATE TABLE IF NOT EXISTS lines (
    id INTEGER PRIMARY KEY, file INTEGER NOT NULL, line INTEGER NOT NULL, start INTEGER NOT NULL,
    bytes INTEGER NOT NULL, ts TEXT, speaker TEXT NOT NULL, fingerprint TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS lines_file ON lines (file, line);
  CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5(
    text, content = '', contentless_delete = 1, tokenize = 'porter unicode61'
  );
  PRAGMA user_version = ${VERSION};
`;

type Held = Readonly<{
  id: number;
  read: number;
  inode: number;
  mtime: number;
  lines: number;
  boundary: string;
  project: string | null;
}>;

type Line = Readonly<{
  id: number;
  line: number;
  start: number;
  bytes: number;
  fingerprint: string;
  ts: string | null;
  speaker: Speaker;
}>;

const writer = (db: Database) => {
  const held = db.query<Held & { session: string }, { path: string }>(
    "SELECT id, session, inode, mtime, read, lines, project, boundary FROM files WHERE path = $path",
  );

  const add = db.query<
    { id: number },
    { path: string; agent: string; session: string; copy: string }
  >(
    "INSERT INTO files (path, agent, session, copy, read, lines) VALUES ($path, $agent, $session, $copy, 0, 0) RETURNING id",
  );

  const line = db.query<{ id: number }, Line>(
    "INSERT INTO lines (file, line, start, bytes, ts, speaker, fingerprint) VALUES ($id, $line, $start, $bytes, $ts, $speaker, $fingerprint) RETURNING id",
  );

  const word = db.query("INSERT INTO words (rowid, text) VALUES ($rowid, $text)");

  const mark = db.query<never, Held>(
    "UPDATE files SET read = $read, lines = $lines, project = $project, inode = $inode, mtime = $mtime, boundary = $boundary WHERE id = $id",
  );

  const forget = db.query(
    "DELETE FROM words WHERE rowid IN (SELECT id FROM lines WHERE file = $id)",
  );

  const drop = db.query("DELETE FROM lines WHERE file = $id");
  const remove = db.query("DELETE FROM files WHERE id = $id");

  return {
    held: (file: string) => held.get({ path: file }),
    add: (file: string, agent: string, session: string) =>
      add.get({
        path: file,
        agent,
        session,
        copy: Bun.hash(file).toString(16),
      })?.id ?? 0,
    line: (row: Line, text: string) => {
      const id = line.get(row)?.id;

      if (id !== undefined) {
        word.run({ rowid: id, text });
      }
    },
    mark: (row: Held) => mark.run(row),
    remove: (id: number) => {
      forget.run({ id });
      drop.run({ id });
      remove.run({ id });
    },
  };
};

const NEWLINE = 10;

const boundary = async (file: string, read: number) => {
  const source = Bun.file(file);
  const edge = 4096;
  const start = Math.min(read, edge);
  const head = await source.slice(0, start).bytes();
  const tail = await source.slice(Math.max(start, read - edge), read).bytes();

  return `${Bun.hash(head)}:${Bun.hash(tail)}`;
};

const indexFile = async (
  db: Database,
  write: ReturnType<typeof writer>,
  provider: TranscriptProvider,
  file: string,
  force: boolean,
) => {
  const { size, ino: inode, mtimeMs: mtime } = statSync(file);
  const session = `session:${provider.name}:${provider.id?.(file) ?? sessionOf(file)}`;
  const held = write.held(file);

  const same = !force && held?.session === session && held.inode === inode;

  if (same && held.read === size && held.mtime === mtime) {
    return;
  }

  const kept =
    same && held.read < size && held.boundary === (await boundary(file, held.read)) ? held : null;

  db.run("BEGIN");

  if (held !== null && kept === null) {
    write.remove(held.id);
  }

  const id = kept?.id ?? write.add(file, provider.name, session);
  let { read, lines, project } = kept ?? { read: 0, lines: 0, project: null };
  let pending = new Uint8Array(0);
  const decoder = new TextDecoder();
  let last: number | bigint | undefined;

  const take = (bytes: Uint8Array, begin: number, end: number) => {
    lines += 1;
    const entry = transcriptLine(provider, decoder.decode(bytes.subarray(begin, end)));

    if (entry === null) {
      return;
    }

    project ??= entry.project;

    for (const { speaker, text } of entry.messages) {
      const key = Bun.hash(speaker + text);

      if (key !== last) {
        write.line(
          {
            id,
            line: lines,
            start: read + begin,
            bytes: end - begin,
            ts: entry.at,
            speaker,
            fingerprint: key.toString(16),
          },
          text,
        );
      }

      last = key;
    }
  };

  try {
    for await (const chunk of Bun.file(file).slice(read, size).stream()) {
      const bytes = new Uint8Array(pending.length + chunk.length);
      bytes.set(pending);
      bytes.set(chunk, pending.length);
      let begin = 0;

      for (let end = bytes.indexOf(NEWLINE); end !== -1; end = bytes.indexOf(NEWLINE, begin)) {
        take(bytes, begin, end);
        begin = end + 1;
      }

      read += begin;
      pending = bytes.slice(begin);
    }

    write.mark({ id, read, lines, project, inode, mtime, boundary: await boundary(file, read) });
    db.run("COMMIT");
  } catch (error) {
    db.run("ROLLBACK");
    throw error;
  }
};

const connect = (file: string) => {
  const stale = new Database(file, { create: true, strict: true });
  const held = stale.query<{ user_version: number }, []>("PRAGMA user_version").get();
  stale.close();

  if (held?.user_version !== VERSION) {
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(`${file}${suffix}`, { force: true });
    }
  }

  const db = new Database(file, { create: true, strict: true });
  db.run("PRAGMA busy_timeout = 60000");

  if (held?.user_version !== VERSION) {
    db.run(schema);
  }

  return db;
};

const refresh = async ({ file, providers }: SessionIndex, stale?: string) => {
  using db = connect(file);
  const write = writer(db);
  const seen = new Set<string>();

  for (const provider of providers.values()) {
    for (const { dir, pattern = "**/*.jsonl" } of provider.files()) {
      const found = await Array.fromAsync(
        new Bun.Glob(pattern).scan({ cwd: dir, absolute: true, dot: pattern.startsWith(".") }),
      ).catch(() => []);

      for (const transcript of found) {
        if (!seen.has(transcript)) {
          seen.add(transcript);
          await indexFile(db, write, provider, transcript, transcript === stale);
        }
      }
    }
  }

  db.transaction(() => {
    for (const { id, path: indexed } of db
      .query<{ id: number; path: string }, []>("SELECT id, path FROM files")
      .all()) {
      if (!seen.has(indexed)) {
        write.remove(id);
      }
    }
  })();
};

const stopwords = new Set(
  "a an and are as at be been by did do does for from had has have how i in is it my of on or our that the this to was we were what when where which who why with you".split(
    " ",
  ),
);

const wordsOf = (q: string): string[] => {
  const all = q.split(/\s+/u).filter(Boolean);
  const telling = all.filter((word) => !stopwords.has(word.toLowerCase().replaceAll(/\W/gu, "")));

  return (telling.length > 0 ? telling : all).map((word) => `"${word.replaceAll('"', '""')}"`);
};

const syntax = /["*^():]|\b(?:AND|OR|NOT|NEAR)\b/u;

interface Match extends Omit<Pointer, "text"> {
  readonly path: string;
  readonly start: number;
  readonly bytes: number;
  readonly fingerprint: string;
}

const fields = `f.agent, f.handle AS id, f.project, f.path, l.line, l.start, l.bytes, l.ts AS at, l.speaker, l.fingerprint`;

const speakerFilter =
  "CASE WHEN $speaker IS NULL THEN l.speaker != 'tool_call' ELSE l.speaker = $speaker END";

const AROUND = 240;

const excerpt = (raw: string, q: string) => {
  const text = raw.replaceAll(/\s+/gu, " ").trim();
  const lower = text.toLowerCase();

  const hits = (q.toLowerCase().match(/[\p{L}\p{N}_]{3,}/gu) ?? [])
    .map((term) => lower.indexOf(term))
    .filter((i) => i >= 0);

  const from = Math.max(0, Math.min(text.length, ...hits) - AROUND / 3);
  const to = from + AROUND;

  return `${from > 0 ? "…" : ""}${text.slice(from, to)}${to < text.length ? "…" : ""}`;
};

class StaleHitError extends Error {
  readonly file: string;

  constructor(file: string) {
    super("Session changed or is no longer available. Run a new session search.");
    this.name = "StaleHitError";
    this.file = file;
  }
}

const selected = (provider: TranscriptProvider, source: string) =>
  provider.files().some(({ dir, pattern = "**/*.jsonl" }) => {
    const relative = path.relative(dir, source);

    return !relative.startsWith(`..${path.sep}`) && new Bun.Glob(pattern).match(relative);
  });

const render = async (
  { providers }: SessionIndex,
  matches: readonly Match[],
  query?: string,
): Promise<Pointer[]> =>
  await Promise.all(
    matches.map(async ({ path: source, start, bytes, fingerprint, ...hit }) => {
      const provider = providers.get(hit.agent);

      if (provider === undefined || !selected(provider, source)) {
        throw new StaleHitError(source);
      }

      const raw = await Bun.file(source)
        .slice(start, start + bytes)
        .text()
        .catch(() => "");

      const entry = transcriptLine(provider, raw);
      const text = entry?.messages.find((m) => m.speaker === hit.speaker)?.text;

      if (
        text === undefined ||
        entry?.at !== hit.at ||
        Bun.hash(hit.speaker + text).toString(16) !== fingerprint
      ) {
        throw new StaleHitError(source);
      }

      const snippet =
        query === undefined ? clip(text, 2000, " [truncated] ") : excerpt(text, query);

      return { ...hit, text: snippet };
    }),
  );

export interface RecallOptions {
  readonly speaker?: Speaker | undefined;
  readonly project?: string | undefined;
  readonly limit?: number | undefined;
  readonly since?: string | undefined;
  readonly until?: string | undefined;
}

const instant = (when: string | undefined): string | null =>
  when === undefined ? null : new Date(when).toISOString();

const search = async (
  index: SessionIndex,
  q: string,
  { limit = 10, since, until, speaker, project }: RecallOptions = {},
): Promise<Pointer[]> => {
  using db = new Database(index.file, { readonly: true, strict: true });

  const query = db.query<
    Match,
    {
      q: string;
      speaker: Speaker | null;
      project: string | null;
      since: string | null;
      until: string | null;
    }
  >(`
    SELECT ${fields}
    FROM words JOIN lines l ON l.id = words.rowid JOIN sessions f ON f.id = l.file
    WHERE words MATCH $q AND ($since IS NULL OR l.ts >= $since) AND ($until IS NULL OR l.ts < $until)
    AND ($project IS NULL OR f.project = $project)
    AND ${speakerFilter}
    ORDER BY rank
  `);

  const run = (match: string, previous: readonly Match[] = []) => {
    const sessions = new Map(previous.map((hit) => [hit.id, hit]));

    const rows = query.iterate({
      q: match,
      speaker: speaker ?? null,
      project: project ?? null,
      since: instant(since),
      until: instant(until),
    });

    for (const hit of rows) {
      if (!sessions.has(hit.id)) {
        sessions.set(hit.id, hit);
      }

      if (sessions.size === limit) {
        break;
      }
    }

    return [...sessions.values()];
  };

  const plain = () => {
    const words = wordsOf(q);
    const every = run(words.join(" "));

    return every.length >= limit || words.length < 2 ? every : run(words.join(" OR "), every);
  };

  const best = (() => {
    if (!syntax.test(q)) {
      return plain();
    }

    try {
      return run(q);
    } catch (error) {
      if (error instanceof SQLiteError) {
        return plain();
      }

      throw error;
    }
  })();

  return await render(index, best, q);
};

const refreshedSearch = async (index: SessionIndex, q: string, options?: RecallOptions) => {
  await refresh(index);

  try {
    return await search(index, q, options);
  } catch (error) {
    if (!(error instanceof StaleHitError)) {
      throw error;
    }

    await refresh(index, error.file);

    return await search(index, q, options);
  }
};

export const recall = async (index: SessionIndex, q: string, options?: RecallOptions) => {
  mkdirSync(path.dirname(index.file), { recursive: true });
  const deadline = Date.now() + 60_000;

  do {
    const result = await locked(
      `${index.file}.lock`,
      async () => await refreshedSearch(index, q, options),
    );

    if (result !== null) {
      return result;
    }

    await Bun.sleep(25);
  } while (Date.now() < deadline);

  throw new Error("Session index is still refreshing. Try again shortly.");
};

export const readSession = async (
  index: SessionIndex,
  session: string,
  line: number,
  speaker?: Speaker,
): Promise<Pointer[]> => {
  if (!existsSync(index.file)) {
    throw new Error("No session index yet. Run a session search first.");
  }

  using db = new Database(index.file, { readonly: true, strict: true });

  if (
    db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version !== VERSION
  ) {
    throw new Error("Session index out of date. Run a session search first.");
  }

  const from = `SELECT ${fields} FROM sessions f JOIN lines l ON f.id = l.file
    WHERE f.session IN ($session, $base) AND f.handle = $session`;

  const key = { session, base: session.replace(/#[\da-f]+$/u, ""), line };

  const anchor = db
    .query<Match, typeof key & { speaker: Speaker | null }>(
      `${from} AND l.line = $line AND ${speakerFilter}`,
    )
    .get({ ...key, speaker: speaker ?? null });

  if (anchor === null) {
    throw new Error(
      "Session or line not found. Use a current session search ID and line. For calls, specify speaker tool_call.",
    );
  }

  const prior = anchor.speaker === "tool_call" ? "<=" : "<";

  const nearby = (before: boolean) =>
    db
      .query<Match, typeof key>(
        `${from} AND l.line ${before ? prior : ">"} $line AND l.speaker != 'tool_call'
      ORDER BY l.line ${before ? "DESC" : "ASC"} LIMIT 3`,
      )
      .all(key);

  return await render(index, [...nearby(true).toReversed(), anchor, ...nearby(false)]);
};
