import { Database, SQLiteError } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

import { build, buildInputs, errorMessage, paths, replayCode, snapshotsOf } from "./build.ts";
import type { Built } from "./build.ts";
import type { Config } from "./config.ts";
import { sourceState } from "./source.ts";
import { builtFrom, upgradeMessage } from "./store.ts";

const FETCH_LIMIT_MS = 30 * 60_000;

const within = async <T>(ms: number, work: Promise<T>): Promise<T> => {
  const timer = new AbortController();

  const timeout = async () => {
    await sleep(ms, undefined, { signal: timer.signal });
    throw new Error(`still running after ${ms / 60_000} minutes`);
  };

  try {
    return await Promise.race([work, timeout()]);
  } finally {
    timer.abort();
  }
};

const today = (): string => new Date().toLocaleDateString("sv");

const days = (from: string, to: string): number => (Date.parse(to) - Date.parse(from)) / 86_400_000;

export const locked = async <T>(lock: string, work: () => Promise<T>): Promise<T | null> => {
  using db = new Database(`${lock}.sqlite`, { create: true });

  try {
    db.run("BEGIN IMMEDIATE");
  } catch (error) {
    if (error instanceof SQLiteError && error.code === "SQLITE_BUSY") {
      return null;
    }

    throw error;
  }

  return await work();
};

const readOnly = (dir: string): void => {
  for (const name of readdirSync(dir, { recursive: true, encoding: "utf-8" })) {
    const path = `${dir}/${name}`;
    chmodSync(path, statSync(path).isDirectory() ? 0o555 : 0o444);
  }

  chmodSync(dir, 0o555);
};

export const withArchiveLock = async <T>(
  data: string,
  work: () => Promise<T>,
): Promise<T | null> => {
  mkdirSync(data, { recursive: true });

  return await locked(`${data}/sync.lock`, work);
};

export interface Synced {
  readonly fetched: readonly string[];
  readonly failed: readonly { readonly source: string; readonly error: string }[];
  readonly built: Built | null;
}

export const sync = async (
  config: Config,
  data: string,
  log: (line: string) => void,
  limit = FETCH_LIMIT_MS,
): Promise<Synced | null> =>
  await withArchiveLock(data, async () => {
    const { raw, db } = paths(data);
    const previousBuild = existsSync(db) ? builtFrom(db) : undefined;

    if (previousBuild === null) {
      throw new Error(upgradeMessage);
    }

    const code = replayCode();
    const date = today();
    const fetched: string[] = [];
    const failed: { source: string; error: string }[] = [];

    for (const source of config.sources) {
      const previous = snapshotsOf(raw, source.name).at(-1);
      const every = source.every ?? 1;

      const waited =
        previous === undefined ||
        (every < 1
          ? previous.date < date ||
            Date.now() - statSync(previous.dir).mtimeMs >= every * 86_400_000
          : days(previous.date, date) >= every);

      if (source.fetch === undefined || !waited) {
        continue;
      }

      const name =
        previous?.date === date
          ? `${date}.${new Date().toTimeString().slice(0, 5).replace(":", "")}`
          : date;

      const final = `${raw}/${source.name}/${name}`;
      const partial = `${raw}/${source.name}/.${name}.partial`;
      const { state, failure } = sourceState(data, source.name);
      mkdirSync(state, { recursive: true });
      rmSync(partial, { recursive: true, force: true });
      mkdirSync(partial, { recursive: true });
      log(`fetch ${source.name}`);

      try {
        await within(
          limit,
          source.fetch({
            dir: partial,
            since: previous?.date ?? null,
            previousDir: previous?.dir,
            state,
          }),
        );
        readOnly(partial);
        renameSync(partial, final);
      } catch (error) {
        rmSync(partial, { recursive: true, force: true });
        writeFileSync(failure, "");
        failed.push({ source: source.name, error: errorMessage(error) });
        log(`${source.name} failed: ${errorMessage(error)}`);
        continue;
      }

      rmSync(failure, { force: true });
      fetched.push(source.name);
    }

    const inputs = buildInputs(config, data, code);
    const stale = previousBuild !== inputs.key;

    return { fetched, failed, built: stale ? await build(config, data, inputs) : null };
  });
