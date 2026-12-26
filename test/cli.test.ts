import { expect, onTestFinished, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";

import { build, paths } from "../src/build.ts";
import type { Args } from "../src/commands.ts";
import { event, link, thing } from "../src/schema.ts";
import { defineSource } from "../src/source.ts";
import { withArchiveLock } from "../src/sync.ts";

const root = `${import.meta.dir}/..`;

const fixture = () => {
  const home = mkdtempSync(`${tmpdir()}/commonplace-cli-`);
  onTestFinished(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const data = `${home}/data`;
  cpSync(`${root}/src`, `${home}/src`, { recursive: true });
  cpSync(`${root}/package.json`, `${home}/package.json`);
  mkdirSync(`${home}/sources`);
  writeFileSync(
    `${home}/commonplace.config.ts`,
    'import { claude } from "./src/transcripts.ts"; export default { sources: [], sessions: [claude] };',
  );

  const env = {
    ...process.env,
    HOME: home,
    TZ: "America/Los_Angeles",
    COMMONPLACE_DATA: data,
    CLAUDE_CONFIG_DIR: `${home}/claude`,
    CLAUDE_CONFIG_DIRS: `${home}/claude`,
    CODEX_HOME: `${home}/codex`,
    PI_CODING_AGENT_DIR: `${home}/pi`,
  };

  const run = (...args: string[]) => {
    const result = Bun.spawnSync([process.execPath, "src/cli.ts", ...args], { env, cwd: home });

    return {
      code: result.exitCode,
      output: result.stdout.toString().trim(),
      error: result.stderr.toString().trim(),
    };
  };

  const server = (...flags: string[]) => {
    const child = spawn(process.execPath, ["src/cli.ts", "mcp", ...flags], { env, cwd: home });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();

    onTestFinished(() => {
      child.stdin.end();
      child.kill();
    });

    let id = 0;

    const send = async (method: string, params?: { name: string; arguments: Args }) => {
      id += 1;
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      const reply = await lines.next();

      if (reply.done === true) {
        throw new Error("MCP stopped before responding");
      }

      expect(JSON.parse(reply.value)).toMatchObject({ id, jsonrpc: "2.0" });

      return reply.value;
    };

    const call = async (name: string, args: Args = {}) =>
      await send("tools/call", { name, arguments: args });

    return { send, call };
  };

  const index = async (title: string) => {
    const { raw, db } = paths(data);
    mkdirSync(`${raw}/bookmarks/2026-02-01`, { recursive: true });
    const item = "url:example.org/recipe";

    const source = {
      name: "bookmarks",
      rows: () => [
        thing({
          id: item,
          kind: "url",
          title,
          text: "An easy breakfast recipe",
          url: "https://example.org/recipe",
          created_at: "2020-01-01T00:00:00.000Z",
        }),
        event({ verb: "saved", thing: item, collections: ["brunch"] }),
      ],
    };

    await build({ sources: [source] }, data);
    utimesSync(db, 1, 1);
  };

  return { home, data, env, index, run, server };
};

test("an MCP server can start before the first archive and sees replacements with the same mtime", async () => {
  const { server, run, index } = fixture();
  const { send, call } = server();
  expect(await send("initialize")).toContain("commonplace");
  const tools = await send("tools/list");
  expect(tools).toContain('"name":"search"');
  expect(tools).not.toContain("sessions_search");
  expect(await call("stats")).toContain("No archive yet");
  expect(run("stats").code).toBe(1);

  for (const title of ["Cardamom waffles", "Lemon bread"]) {
    await index(title);
    const output = run("search", title, "--json");
    expect(output.code).toBe(0);
    expect(output.output).toContain(title);
    expect(await call("search", { query: title })).toContain(JSON.stringify(output.output));
  }
});

test("CLI and MCP report an undated save separately from its item and do not duplicate a title", async () => {
  const { run, index, server } = fixture();
  await index("Cardamom waffles");
  const text = run("search", "cardamom", "--verb", "saved").output;
  expect(text).toContain("undated  saved  [bookmarks]");
  expect(text).toContain("Item  «Cardamom» waffles");
  expect(text.match(/waffles/gu)).toHaveLength(1);
  expect(text).not.toContain("2020-01-01");

  const browse = run("timeline", "--collection", "brunch", "--json");
  expect(JSON.parse(browse.output)).toMatchObject([
    {
      what: "saved",
      at: null,
      created_at: "2020-01-01T00:00:00.000Z",
      sources: ["bookmarks"],
      text_from: "thing",
    },
  ]);

  const { call } = server();
  expect(await call("search", { collection: "brunch" })).toContain(JSON.stringify(browse.output));
  expect(await call("timeline", { collection: "brunch" })).toContain(JSON.stringify(browse.output));
  expect(run("timeline", "--since", "2020-01-01", "--json").output).toBe("[]");
});

test("a reader can introduce verbs and links for CLI and MCP without registration", async () => {
  const { data, run, server } = fixture();
  const id = "calendar:meeting:2";

  const calendar = defineSource({
    name: "calendar",
    rows: () => [
      thing({ id, kind: "meeting", title: "Planning" }),
      event({ verb: "attended", thing: id, text: "Morning" }),
      event({ verb: "attended", thing: id, text: "Evening" }),
      link(id, "rescheduled_from", "calendar:meeting:1"),
    ],
  });

  for (const day of ["2026-02-01", "2026-02-02"]) {
    mkdirSync(`${paths(data).raw}/calendar/${day}`, { recursive: true });
  }

  await build({ sources: [calendar] }, data);
  const { call } = server();
  const hits = run("search", "Planning", "--verb", "attended", "--json").output;
  expect(JSON.parse(hits)).toMatchObject([{ what: "attended" }, { what: "attended" }]);
  expect(await call("search", { query: "Planning", verb: "attended" })).toContain(
    JSON.stringify(hits),
  );
  expect(await call("timeline", { verb: "attended" })).toContain("Planning");
  expect(run("stats").output).toContain("attended 2");
  const detail = run("show", id, "--json").output;
  expect(JSON.parse(detail)).toMatchObject({
    links: [{ rel: "rescheduled_from", id: "calendar:meeting:1" }],
  });
  expect(await call("show", { id })).toContain(JSON.stringify(detail));
  expect(run("timeline", "--verb", "visited", "--json").output).toBe("[]");
  expect(await call("timeline", { verb: "attendd" })).toContain("Unknown verb attendd");
});

test("bad inputs fail instead of silently expanding a search", async () => {
  const { server, run, index } = fixture();
  await index("Cardamom waffles");
  const { call } = server();

  for (const args of [
    {},
    { limit: 1 },
    { query: 5 },
    { verb: "bookmarked" },
    { soucre: "x" },
    { source: null },
    { since: "2025-02-30" },
    { query: "cake", limit: -1 },
  ]) {
    expect(await call("search", args)).toContain('"isError":true');
  }

  expect(await call("show", { id: "missing" })).toContain('"isError":true');
  expect(run("show", "missing").error).toContain("No record");
  expect(run("search", "--limit", "0").code).toBe(1);
  expect(run("timeline", "--since", "2026-03-01", "--until", "2026-02-01").code).toBe(1);
  expect(run("search", "--verb", "bookmarked").error).toContain("saved");
  expect(run("mcp", "--source", "bookmarks").code).toBe(1);
  expect(run("sync", "--source", "bookmarks").code).toBe(1);
});

test("parallel session searches share a cold and warm index without mixing profiles", async () => {
  const { home, env } = fixture();
  const profiles = ["north", "south", "east", "west"];

  for (const profile of profiles) {
    const dir = `${home}/${profile}/projects/notes`;
    mkdirSync(dir, { recursive: true });
    const entry = { message: { role: "user", content: `atlas ${profile}` } };
    writeFileSync(`${dir}/example.jsonl`, `${JSON.stringify(entry)}\n`);
  }

  const search = async (profile: string) => {
    const child = Bun.spawn(
      [process.execPath, "src/cli.ts", "sessions", "search", "atlas", "--json"],
      {
        cwd: home,
        env: { ...env, CLAUDE_CONFIG_DIRS: `${home}/${profile}` },
        stderr: "pipe",
      },
    );

    expect(await child.exited, await child.stderr.text()).toBe(0);
    expect(JSON.parse(await child.stdout.text())).toMatchObject([{ text: `atlas ${profile}` }]);
  };

  await Promise.all(profiles.map(search));
  await Promise.all(profiles.map(search));
});

test("session search is opt-in over MCP and a verified hit can be read without an archive", async () => {
  const { home, data, run, server } = fixture();
  const dir = `${home}/claude/projects/notes`;
  mkdirSync(dir, { recursive: true });

  const messages = [
    { role: "user", content: "where is nutmeg" },
    { role: "assistant", content: "on the shelf" },
    {
      role: "assistant",
      content: [{ type: "tool_use", name: "find", input: { term: "mustard" } }],
    },
    { role: "user", content: [{ type: "tool_result", content: "hidden" }] },
  ];

  writeFileSync(
    `${dir}/example.jsonl`,
    messages.map((message) => `${JSON.stringify({ cwd: "/notes", message })}\n`).join(""),
  );
  const blocked = server();
  const id = "session:claude:example";
  expect(await blocked.call("sessions_search", { query: "nutmeg" })).toContain('"isError":true');
  expect(await blocked.call("sessions_read", { id, line: 1 })).toContain('"isError":true');
  expect(await blocked.call("recall", { query: "nutmeg" })).toContain('"isError":true');
  expect(existsSync(`${data}/recall.db`)).toBe(false);

  const { call, send } = server("--sessions");
  const tools = await send("tools/list");
  expect(tools).toContain("sessions_search");
  expect(tools).toContain("claude");
  expect(tools).not.toContain("codex");

  const hit = run(
    "sessions",
    "search",
    "nutmeg",
    "--speaker",
    "user",
    "--project",
    "notes",
    "--json",
  );

  expect(hit.code).toBe(0);
  expect(hit.output).toContain(id);
  expect(hit.output).not.toContain(home);
  expect(run("recall", "nutmeg", "--json").output).toBe(hit.output);
  expect(
    await call("sessions_search", { query: "nutmeg", speaker: "user", project: "notes" }),
  ).toContain(JSON.stringify(hit.output));

  const nearby = run("sessions", "read", id, "--line", "1", "--json");
  expect(nearby.output).toContain("on the shelf");
  expect(nearby.output).not.toContain("mustard");
  expect(nearby.output).not.toContain("hidden");
  expect(await call("sessions_read", { id, line: 1 })).toContain(JSON.stringify(nearby.output));
  expect(await call("sessions_read", { id, line: 3 })).toContain('"isError":true');
  const toolHit = run("sessions", "search", "mustard", "--speaker", "tool_call", "--json");
  expect(toolHit.output).toContain("mustard");
  expect(await call("sessions_search", { query: "mustard", speaker: "tool_call" })).toContain(
    JSON.stringify(toolHit.output),
  );
  const tool = run("sessions", "read", id, "--line", "3", "--speaker", "tool_call", "--json");
  expect(tool.output).toContain("mustard");
  expect(await call("sessions_read", { id, line: 3, speaker: "tool_call" })).toContain(
    JSON.stringify(tool.output),
  );
  expect(await call("sessions_read", { id: `${dir}/example.jsonl`, line: 1 })).toContain(
    '"isError":true',
  );
});

test.each(["", "sessions: []"])(
  "session access requires explicit providers, even with --sessions (%s)",
  async (selection) => {
    const { home, data, run, server } = fixture();
    writeFileSync(`${home}/commonplace.config.ts`, `export default { sources: [], ${selection} };`);
    const { call, send } = server("--sessions");
    const tools = await send("tools/list");
    expect(tools).not.toContain("sessions_search");
    expect(tools).not.toContain("sessions_read");
    expect(await call("sessions_search", { query: "nutmeg" })).toContain('"isError":true');
    expect(await call("sessions_read", { id: "session:claude:example", line: 1 })).toContain(
      '"isError":true',
    );
    const denied = run("sessions", "search", "nutmeg");
    expect(denied.error).toContain("disabled");
    expect(denied.error).toContain("sessions: [codex]");
    expect(run("recall", "nutmeg").code).toBe(1);
    expect(existsSync(`${data}/recall.db`)).toBe(false);
  },
);

test("manual build and sync respect the same archive writer lock", async () => {
  const { data, run } = fixture();

  const results = await withArchiveLock(
    data,
    async () => await Promise.resolve({ build: run("build"), sync: run("sync") }),
  );

  expect(results?.build.code).toBe(1);
  expect(results?.build.error).toContain("running");
  expect(results?.sync.code).toBe(0);
  expect(results?.sync.error).toContain("running");
  expect(existsSync(paths(data).db)).toBe(false);
});

test("sync reports a failed fetch alongside indexed and skipped snapshots", () => {
  const { home, data, run } = fixture();
  mkdirSync(`${data}/raw/notes/2026-01-01`, { recursive: true });
  mkdirSync(`${data}/raw/notes/2026-01-02`, { recursive: true });

  writeFileSync(
    `${home}/commonplace.config.ts`,
    `
    import { thing } from "./src/schema.ts";
    export default { sources: [
      { name: "offline", fetch: async () => { throw new Error("offline"); }, rows: () => [] },
      { name: "notes", rows: ({date}) => {
        if (date === "2026-01-02") throw new Error("invalid input");
        return [thing({id:"note:1", kind:"note"})];
      } },
    ] };
  `,
  );

  const sync = run("sync");
  expect(sync.code).toBe(1);
  expect(sync.output).toContain("Fetch failed for offline");
  expect(sync.output).toContain("invalid input");
  expect(sync.output).toContain("commonplace.db");
  const stats = run("stats");
  expect(stats.output).toContain("indexed 2026-01-01");
  expect(stats.output).toContain("1 skipped snapshot");
  expect(stats.output).toContain("last fetch failed");
  expect(run("sync").output).toContain("Fetch failed for offline");
});

test("Antigravity is opt-in and reads native and T3 sessions by conversation ID", async () => {
  const { home, run, server } = fixture();

  const logs = [
    ".antigravity-personal/antigravity-cli/brain/local",
    ".t3/userdata/providers/antigravity/abc/antigravity-acp/brain/remote",
  ];

  for (const rootDir of logs) {
    const dir = `${home}/${rootDir}/.system_generated/logs`;
    mkdirSync(dir, { recursive: true });

    const entries = [
      {
        type: "USER_INPUT",
        created_at: "2026-12-04T00:15:00Z",
        content:
          "<USER_REQUEST>Launch cormorant</USER_REQUEST><ADDITIONAL_METADATA>pelican</ADDITIONAL_METADATA>",
      },
      {
        type: "PLANNER_RESPONSE",
        content: "Preparing for launch",
        thinking: "puffin",
        tool_calls: [
          { name: "run", args: { cmd: "canary" } },
          { name: "read", args: { file: "parrot" } },
        ],
      },
      { type: "GENERIC", content: "toucan" },
    ];

    writeFileSync(`${dir}/transcript.jsonl`, entries.map((e) => `${JSON.stringify(e)}\n`).join(""));
    writeFileSync(`${dir}/other.jsonl`, '{"type":"USER_INPUT","content":"macaw"}\n');
  }

  expect(run("sessions", "search", "cormorant", "--json").output).toBe("[]");
  writeFileSync(
    `${home}/commonplace.config.ts`,
    'import { antigravity } from "./src/transcripts.ts"; export default { sources: [], sessions: [antigravity] };',
  );

  const hit = run("sessions", "search", "cormorant", "--since", "2026-12-04", "--json");
  expect(JSON.parse(hit.output)).toHaveLength(2);
  expect(hit.output).toContain("session:antigravity:local");
  expect(hit.output).toContain("session:antigravity:remote");
  expect(hit.output).toContain("2026-12-04T00:15:00.000Z");
  expect(run("sessions", "search", "cormorant", "--until", "2026-12-04", "--json").output).toBe(
    "[]",
  );
  expect(
    run("sessions", "search", "pelican OR puffin OR toucan OR macaw OR parrot", "--json").output,
  ).toBe("[]");

  const { call } = server("--sessions");
  expect(await call("sessions_search", { query: "parrot", speaker: "tool_call" })).toContain(
    "parrot",
  );

  const reply = await call("sessions_read", {
    id: "session:antigravity:local",
    line: 2,
    speaker: "tool_call",
  });

  expect(reply).toContain("Launch cormorant");
  expect(reply).toContain("parrot");
});
