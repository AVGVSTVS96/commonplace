#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import config from "../commonplace.config.ts";
import pkg from "../package.json";
import { build, errorMessage, paths, report } from "./build.ts";
import { commands, read } from "./commands.ts";
import { install } from "./install.ts";
import { serve } from "./mcp.ts";
import { sessionIndex } from "./recall.ts";
import type { Pointer } from "./recall.ts";
import { open } from "./store.ts";
import type { Hit, Store } from "./store.ts";
import { sync, withArchiveLock } from "./sync.ts";

const usage = `commonplace: your personal data kit for agents

  commonplace stats              sources, indexed snapshots, failures, kinds, verbs and collections
  commonplace search [query]     full-text search (FTS5) or browse actions with a filter
  commonplace timeline           actions, newest first, undated last
  commonplace show <id>          verify one item or action by its exact id
  commonplace sync               fetch due sources and index new snapshots
  commonplace install            sync automatically on macOS
  commonplace build              rebuild the archive from data/raw
  commonplace mcp                archive tools on stdio  --sessions adds local session search and read
  commonplace sql <query>        read-only SQL, local only
  commonplace root               where this commonplace lives

  commonplace sessions search <query>       --speaker --project --since --until
  commonplace sessions read <id> --line N   --speaker
  commonplace recall <query>                alias for sessions search

  Enable providers in commonplace.config.ts, e.g. sessions: [codex].
  Session search reads dialogue outside archive redaction.
  Pass --speaker user, assistant or tool_call to select a speaker.
  Date filters use midnight UTC for YYYY-MM-DD.

  search and timeline filters    --kind --verb --source --collection --since --until
  --json                         machine-readable results
  --limit n                      positive number of results

  commonplace search 'coffee OR espresso' --verb saved --json
  commonplace timeline --source github --since 2026-01-01`;

const root = path.dirname(import.meta.dir);
const data = process.env["COMMONPLACE_DATA"] ?? `${root}/data`;
const { db } = paths(data);
const sessions = () => sessionIndex(`${data}/recall.db`, config.sessions);

const archive = (): string => {
  if (!existsSync(db)) {
    throw new Error(
      "No archive yet. Add an export under data/raw/<source>/<YYYY-MM-DD>/ or configure a source, then run `commonplace sync`. See the README for a local example.",
    );
  }

  return db;
};

const store = () => open(archive(), config);

const date = (hit: Hit) => {
  if (hit.thing_id !== null) {
    return hit.at?.slice(0, 10) ?? "undated";
  }

  if (hit.created_at !== null) {
    return `created ${hit.created_at.slice(0, 10)}`;
  }

  return hit.at === null ? "undated" : `last activity ${hit.at.slice(0, 10)}`;
};

const inline = (s: string | null) => s?.replaceAll(/\s+/gu, " ").trim() ?? "";

const renderHit = (hit: Hit) => {
  const snippet = inline(hit.text);
  const plain = snippet.replaceAll(/[«»]/gu, "");
  const url = inline(hit.url);
  const title = inline(hit.title);
  const label = title === plain || title === url ? "" : title;
  const detail = plain === url ? "" : snippet;
  const item = [label, hit.text_from === "thing" ? detail : ""].filter(Boolean).join(" · ");

  return [
    `${date(hit)}  ${hit.what}  [${hit.sources.join(", ")}]  ${hit.id}`,
    item && `  ${hit.thing_id === null ? "" : "Item  "}${item}`,
    hit.text_from === "event" && detail && `  Action  ${detail}`,
    url && `  ${url}`,
  ]
    .filter(Boolean)
    .join("\n");
};

const local = (at: string | null): string =>
  at === null
    ? ""
    : new Date(at).toLocaleString("sv-SE", { dateStyle: "short", timeStyle: "long" });

const pointers = (hits: readonly Pointer[]): string =>
  hits
    .map((hit) =>
      [
        `${hit.id}  line ${hit.line}  ${hit.at ?? "undated"}  ${hit.speaker}  ${hit.project ?? ""}`.trim(),
        `  ${inline(hit.text)}`,
      ].join("\n"),
    )
    .join("\n\n");

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

const summary = (stats: ReturnType<Store["stats"]>) => {
  if (stats.sources.length === 0) {
    return "No indexed sources yet. Add an export or configure a source and run `commonplace sync`.";
  }

  return [
    ...stats.sources.map((s) =>
      [
        s.source.padEnd(14),
        s.latest_snapshot === null ? "no indexed snapshot" : `indexed ${s.latest_snapshot}`,
        count(s.things, "item"),
        count(s.events, "action"),
        s.fetch_failed_at !== null && `last fetch failed ${local(s.fetch_failed_at)}`,
        s.failed > 0 && `${count(s.failed, "skipped snapshot")}, last ${s.latest_failed_snapshot}`,
      ]
        .filter(Boolean)
        .join("  "),
    ),
    stats.kinds.length > 0 && `kinds  ${stats.kinds.map((k) => `${k.kind} ${k.n}`).join(" · ")}`,
    stats.verbs.length > 0 && `verbs  ${stats.verbs.map((v) => `${v.verb} ${v.n}`).join(" · ")}`,
    stats.collections.length > 0 &&
      `collections  ${stats.collections
        .slice(0, 20)
        .map((c) => `${c.collection} ${c.n}`)
        .join(" · ")}`,
    stats.collections.length > 20 &&
      `  ${stats.collections.length - 20} more collections in stats --json`,
  ]
    .filter(Boolean)
    .join("\n");
};

const syncArchive = async () => {
  const synced = await sync(config, data, (line) => {
    console.error(`${new Date().toISOString()} ${line}`);
  });

  if (synced === null) {
    console.error("Another build or sync is running. Skipping sync.");

    return;
  }

  const broken = synced.built?.outcomes.some((o) => o.error !== null) ?? false;
  console.log(synced.built === null ? "Archive unchanged." : report(synced.built));

  if (synced.failed.length > 0) {
    console.log(`Fetch failed for ${synced.failed.map((f) => f.source).join(", ")}.`);
  }

  process.exit(synced.failed.length === 0 && !broken ? 0 : 1);
};

const format = (result: Awaited<ReturnType<typeof read>>, json: boolean) => {
  if (json || result.name === "show") {
    return JSON.stringify(result.value, null, 1);
  }

  if (result.name === "stats") {
    return summary(result.value);
  }

  if (result.name === "sessions_read" || result.name === "sessions_search") {
    return pointers(result.value);
  }

  return result.value.map(renderHit).join("\n");
};

const flags = () =>
  parseArgs({
    allowPositionals: true,
    options: {
      json: { type: "boolean" },
      sessions: { type: "boolean" },
      line: { type: "string" },
      speaker: { type: "string" },
      project: { type: "string" },
      limit: { type: "string" },
      since: { type: "string" },
      until: { type: "string" },
      verb: { type: "string" },
      kind: { type: "string" },
      source: { type: "string" },
      collection: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });

const request = (command: string, rest: string[], values: ReturnType<typeof flags>["values"]) => {
  const { json: _json, help: _help, sessions: _sessions, line: at, limit, ...filters } = values;
  const args = limit === undefined ? filters : { ...filters, limit: Number(limit) };
  const options = at === undefined ? args : { ...args, line: Number(at) };

  if (command === "search" || command === "sessions_search") {
    return { ...options, query: rest.join(" ") };
  }

  if (command === "show" || command === "sessions_read") {
    if (rest.length !== 1) {
      throw new Error(
        command === "show"
          ? "Usage: commonplace show <id>"
          : "Usage: commonplace sessions read <id> --line N",
      );
    }

    return { ...options, id: rest[0] ?? "" };
  }

  if (rest.length > 0) {
    throw new Error(`Unexpected argument to ${command}. Use commonplace search <query> for text.`);
  }

  return options;
};

const printRead = async (
  command: string,
  rest: string[],
  values: ReturnType<typeof flags>["values"],
) => {
  const args = request(command, rest, values);
  const sessionCommand = command.startsWith("sessions_");
  const index = sessionCommand ? sessions() : undefined;

  if (sessionCommand && index === undefined) {
    throw new Error(
      'Session access is disabled. In commonplace.config.ts, import { codex } from "./src/transcripts.ts" and set sessions: [codex] to enable Codex.',
    );
  }

  if (
    command === "sessions_search" &&
    index !== undefined &&
    !existsSync(index.file) &&
    rest.length > 0
  ) {
    console.error("Indexing local agent sessions. Later searches read only what's new.");
  }

  const result = await read(store, index, command, args);
  console.log(format(result, values.json === true) || "No matches.");
};

const main = async () => {
  const { values, positionals } = flags();
  const [first, ...rest] = positionals;

  if (first === undefined || values.help === true) {
    console.log(usage);

    return;
  }

  if (values.sessions === true && first !== "mcp") {
    throw new Error("--sessions is only valid with commonplace mcp");
  }

  const alias = first === "recall" ? "sessions_search" : first;
  const command = first === "sessions" ? `sessions_${rest.shift()}` : alias;

  if (commands.some((c) => c.name === command)) {
    await printRead(command, rest, values);

    return;
  }

  const unused = Object.keys(values).find(
    (key) => key !== "sessions" && !(key === "json" && command === "sql"),
  );

  if (unused !== undefined) {
    throw new Error(`commonplace ${command} does not accept --${unused}`);
  }

  if (command !== "sql" && rest.length > 0) {
    throw new Error(`Unexpected argument to ${command}`);
  }

  switch (command) {
    case "sync": {
      await syncArchive();
      break;
    }

    case "build": {
      const built = await withArchiveLock(data, async () => await build(config, data));

      if (built === null) {
        throw new Error("Another build or sync is running. Retry the build when it finishes.");
      }

      console.log(report(built));
      process.exitCode = built.outcomes.some((o) => o.error !== null) ? 1 : 0;
      break;
    }

    case "install": {
      console.log(await install(config, root, data));
      break;
    }

    case "mcp": {
      await serve(store, pkg.version, values.sessions === true ? sessions() : undefined);
      break;
    }

    case "sql": {
      const rows = new Database(archive(), { readonly: true }).query(rest.join(" ")).all();
      console.log(JSON.stringify(rows, null, 1));
      break;
    }

    case "root": {
      console.log(root);
      break;
    }

    default: {
      throw new Error(usage);
    }
  }
};

try {
  await main();
} catch (error) {
  console.error(errorMessage(error));
  process.exitCode = 1;
}
