import { expect, onTestFinished, test } from "bun:test";
import { rejects } from "node:assert/strict";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";

import { build, paths } from "../src/build.ts";
import { thing } from "../src/schema.ts";
import { open } from "../src/store.ts";
import { sync } from "../src/sync.ts";

const scratch = () => {
  const root = mkdtempSync(`${tmpdir()}/commonplace-refresh-`);
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });

  return root;
};

test("sync leaves a legacy index alone and skips fetches until an explicit build", async () => {
  const data = scratch();
  const { db } = paths(data);
  writeFileSync(db, "");
  expect(() => open(db)).toThrow("commonplace build");

  const source = {
    name: "notes",
    rows: () => [],
    fetch: async () => {
      await Bun.write(`${data}/fetched`, "");
    },
  };

  await rejects(
    sync({ sources: [source] }, data, () => {}),
    /commonplace build/u,
  );
  expect(await Bun.file(`${data}/fetched`).exists()).toBe(false);
  expect(statSync(db).size).toBe(0);
  await build({ sources: [] }, data);
  const synced = await sync({ sources: [] }, data, () => {});
  expect(synced?.built).toBeNull();
  open(db).close();
});

test("sync replays changed rules and source code even when no snapshot is due", () => {
  const root = scratch();
  const data = `${root}/data`;
  const { raw, db } = paths(data);
  cpSync(`${import.meta.dir}/../src`, `${root}/src`, { recursive: true });
  cpSync(`${import.meta.dir}/../package.json`, `${root}/package.json`);
  mkdirSync(`${root}/sources/notes`, { recursive: true });
  mkdirSync(`${raw}/notes/2026-01-01`, { recursive: true });

  const configure = (word: string) => {
    const file = `${root}/commonplace.config.ts`;
    writeFileSync(
      file,
      `
      import notes from "./sources/notes.ts";
      const blocked = "${word}";
      export default { sources: [notes], redact: row => row.text === blocked };
    `,
    );
    utimesSync(file, 0, 0);
  };

  writeFileSync(
    `${root}/sources/notes.ts`,
    `
      import { thing } from "../src/schema.ts";
      import { text } from "./notes/helper.ts";
      export default {
        name: "notes",
        rows: () => [thing({ id: "note:1", kind: "note", text })],
      };
    `,
  );

  const source = (text: string) => {
    writeFileSync(`${root}/sources/notes/helper.ts`, `export const text = "${text}";`);
  };

  const run = (command: string) => {
    const result = Bun.spawnSync([process.execPath, "src/cli.ts", command], {
      cwd: root,
      env: { ...process.env, COMMONPLACE_DATA: data },
    });

    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const store = open(db);

    try {
      return store.show("note:1");
    } finally {
      store.close();
    }
  };

  source("private");
  configure("nothing");
  expect(run("build")).toMatchObject({ thing: { text: "private" } });
  const original = statSync(db).ino;
  expect(run("sync")).toMatchObject({ thing: { text: "private" } });
  expect(statSync(db).ino).toBe(original);

  configure("private");
  expect(run("sync")).toBeNull();
  source("public");
  expect(run("sync")).toMatchObject({ thing: { text: "public" } });
});

test("sync notices source order, disabled sources and backdated exports", async () => {
  const data = scratch();
  const { raw, db } = paths(data);

  const snapshot = (name: string, date: string) => {
    const dir = `${raw}/${name}/${date}`;
    mkdirSync(dir, { recursive: true });
    utimesSync(dir, 0, 0);
  };

  const run = async (...names: string[]) => {
    const sources = names.map((name) => ({
      name,
      rows: () => [thing({ id: "note:1", kind: "note", title: name })],
    }));

    const synced = await sync({ sources }, data, () => {});
    const store = open(db);

    try {
      expect(store.show("note:1")).toMatchObject({ thing: { title: names[0], sources: names } });
    } finally {
      store.close();
    }

    return synced?.built?.outcomes.length;
  };

  snapshot("notes", "2026-01-01");
  snapshot("export", "2026-01-01");
  expect(await run("notes", "export")).toBe(2);
  expect(await run("export", "notes")).toBe(2);
  expect(await run("export")).toBe(1);
  snapshot("export", "2026-01-02");
  expect(await run("export")).toBe(2);
});
