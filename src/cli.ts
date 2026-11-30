#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import config from "../commonplace.config.ts";
import pkg from "../package.json";
import { build, paths, report } from "./build.ts";
import { install } from "./install.ts";
import { serve } from "./mcp.ts";
import { recall } from "./recall.ts";
import type { Pointer } from "./recall.ts";
import { open } from "./store.ts";
import type { Hit, Store } from "./store.ts";
import { sync } from "./sync.ts";

const usage = `commonplace: your personal data kit for agents

  commonplace search <query>     full-text search (FTS5 syntax works too)  --kind --verb --source --collection --since --until
  commonplace timeline           what you did, newest first  --since --until --verb
  commonplace show <id>          one record with its events and links
  commonplace recall <query>     what agents said and did: the session file and line of each match  --since --until (local time)
  commonplace stats              sources, freshness, kinds, verbs, collections
  commonplace sync               snapshot every source due today, then rebuild if anything is new
  commonplace install            sync on its own: at login, on new messages, when a hook kicks it (macOS)
  commonplace build              rebuild the database from data/raw
  commonplace mcp                MCP server on stdio
  commonplace sql <query>        read-only SQL, local only
  commonplace root               where this commonplace lives

  --json      machine-readable output
  --limit n   how many results`;

const root = path.dirname(import.meta.dir);
const data = process.env["COMMONPLACE_DATA"] ?? `${root}/data`;
const { db } = paths(data);
const sessions = `${data}/recall.db`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    json: { type: "boolean" },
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

const [command, ...rest] = positionals;
const limit = values.limit === undefined ? undefined : Number(values.limit);

const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};

const archive = (): string =>
  existsSync(db) ? db : fail("No archive yet. Run `commonplace sync` first.");

const store = () => open(archive());

const lines = (hits: readonly Hit[]): string =>
  hits
    .map((hit) =>
      [
        `${(hit.at ?? "").slice(0, 10).padEnd(10)}  ${hit.what.padEnd(10)}  ${hit.id}${hit.title === null ? "" : `  (${hit.title})`}`,
        ...(hit.text === null ? [] : [`            ${hit.text.replaceAll(/\s+/gu, " ")}`]),
      ].join("\n"),
    )
    .join("\n");

const zone =
  new Intl.DateTimeFormat("en-US", { timeZoneName: "short" })
    .formatToParts()
    .find((part) => part.type === "timeZoneName")?.value ?? "";

const local = (at: string | null): string =>
  at === null
    ? ""
    : `${new Date(at).toLocaleString("sv-SE", { dateStyle: "short", timeStyle: "short" })} ${zone}`;

const pointers = (hits: readonly Pointer[]): string =>
  hits
    .map((hit) =>
      [
        `${local(hit.at)}  ${hit.agent}  ${hit.role}  ${hit.project ?? ""}`,
        `  ${hit.file}:${hit.line}`,
        `  ${hit.text}`,
      ].join("\n"),
    )
    .join("\n\n");

const print = (
  value: ReturnType<Store["search"] | Store["stats"]> | readonly Pointer[],
  text: () => string,
) => {
  console.log(values.json === true ? JSON.stringify(value, null, 1) : text());
};

switch (values.help === true ? "help" : (command ?? "help")) {
  case "search": {
    const hits = store().search(rest.join(" "), { ...values, limit });
    print(hits, () => lines(hits));
    break;
  }

  case "recall": {
    if (!existsSync(sessions)) {
      console.error(
        "Indexing every agent session for the first time; later searches read only what's new.",
      );
    }

    const hits = await recall(sessions, rest.join(" "), { ...values, limit });
    print(hits, () => pointers(hits));
    break;
  }

  case "timeline": {
    const hits = store().timeline({ ...values, limit });
    print(hits, () => lines(hits));
    break;
  }

  case "show": {
    const record = store().show(rest[0] ?? fail("Usage: commonplace show <id>"));
    console.log(JSON.stringify(record ?? fail(`No record with id ${rest[0]}`), null, 1));
    break;
  }

  case "stats": {
    const stats = store().stats();
    print(stats, () =>
      [
        ...stats.sources.map(
          (s) =>
            `${s.source.padEnd(14)} latest ${s.latest}  ${s.snapshots} snapshot(s)  ${s.things} things  ${s.events} events${s.failed > 0 ? `  ${s.failed} failed` : ""}`,
        ),
        `kinds  ${stats.kinds.map((k) => `${k.kind} ${k.n}`).join(" · ")}`,
        `verbs  ${stats.verbs.map((v) => `${v.verb} ${v.n}`).join(" · ")}`,
        ...(stats.collections.length > 0
          ? [
              `collections  ${stats.collections
                .slice(0, 20)
                .map((c) => `${c.collection} ${c.n}`)
                .join(" · ")}`,
            ]
          : []),
      ].join("\n"),
    );
    break;
  }

  case "sync": {
    const synced = await sync(config, data, (line) => {
      console.error(`${new Date().toISOString()} ${line}`);
    });

    if (synced === null) {
      console.error("Another sync is running.");
      break;
    }

    const failed = synced.failed.map((f) => f.source).join(", ");
    const broken = synced.built?.outcomes.some((o) => o.error !== null) ?? false;

    const quiet =
      failed === "" ? "Every source is up to date for today." : `Nothing new. Failed: ${failed}`;

    console.log(synced.built === null ? quiet : report(synced.built));
    process.exit(failed === "" && !broken ? 0 : 1);
  }

  case "build": {
    const built = await build(config, data);
    console.log(report(built));
    process.exitCode = built.outcomes.some((o) => o.error !== null) ? 1 : 0;
    break;
  }

  case "install": {
    console.log(await install(config, root, data));
    break;
  }

  case "mcp": {
    let current = { store: store(), at: statSync(db).mtimeMs };
    await serve(
      () => {
        const at = statSync(db).mtimeMs;

        if (at !== current.at) {
          current.store.close();
          current = { store: store(), at };
        }

        return current.store;
      },
      pkg.version,
      sessions,
    );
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
    console.log(usage);
    process.exitCode = command === undefined || values.help === true ? 0 : 1;
  }
}
