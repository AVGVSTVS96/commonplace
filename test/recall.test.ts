import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { RecallOptions } from "../src/recall.ts";
import { recall, readSession, sessionIndex } from "../src/recall.ts";
import {
  claude as claudeProvider,
  codex as codexProvider,
  pi as piProvider,
  defineTranscript,
  textField,
} from "../src/transcripts.ts";

const home = mkdtempSync(`${tmpdir()}/commonplace-recall-`);
const index = sessionIndex(`${home}/data/recall.db`, [claudeProvider, codexProvider, piProvider]);

if (index === undefined) {
  throw new Error("Expected configured session providers");
}

const keys = [
  "HOME",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CONFIG_DIRS",
  "CODEX_HOME",
  "PI_CODING_AGENT_DIR",
] as const;

const saved = keys.map((key) => [key, process.env[key]] as const);

const claude = `${home}/.claude/projects/-work-app/11111111-1111-4111-8111-111111111111.jsonl`;

const codex = `${home}/.codex/sessions/2026/11/01/rollout-2026-11-01T10-00-00-22222222-2222-4222-8222-222222222222.jsonl`;

const pi = `${home}/.pi/agent/sessions/--work-infra--/2026-11-02T09-00-00-000Z_33333333-3333-4333-8333-333333333333.jsonl`;

const write = (file: string, entries: readonly object[]) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
};

const at = (minute: number) => `2026-11-01T10:${String(minute).padStart(2, "0")}:00.000Z`;

beforeAll(() => {
  Object.assign(process.env, {
    HOME: home,
    CLAUDE_CONFIG_DIRS: "",
    CLAUDE_CONFIG_DIR: `${home}/.claude`,
    CODEX_HOME: `${home}/.codex`,
    PI_CODING_AGENT_DIR: `${home}/.pi/agent`,
  });

  write(claude, [
    {
      type: "user",
      timestamp: at(1),
      cwd: "/work/app",
      message: { role: "user", content: "fix the flaky deploy" },
    },
    {
      type: "assistant",
      timestamp: at(2),
      message: {
        role: "assistant",
        content: [{ type: "tool_use", name: "Bash", input: { command: "bun test --bail" } }],
      },
    },
    {
      type: "user",
      timestamp: at(3),
      message: {
        role: "user",
        content: [{ type: "tool_result", content: "error: ECONNREFUSED on port 5432" }],
      },
    },
    {
      type: "user",
      timestamp: at(4),
      message: {
        role: "user",
        content: "<system-reminder>the harness says marmalade</system-reminder>",
      },
    },
    {
      type: "assistant",
      timestamp: at(5),
      message: {
        role: "assistant",
        content: [{ type: "text", text: "The deploy is flaky again" }],
      },
    },
  ]);

  write(codex, [
    { type: "session_meta", timestamp: at(10), payload: { cwd: "/work/api" } },
    {
      type: "response_item",
      timestamp: at(11),
      payload: { type: "message", role: "developer", content: "zebra instructions" },
    },
    {
      type: "response_item",
      timestamp: at(12),
      payload: {
        type: "function_call",
        name: "exec_command",
        arguments: '{"cmd":"terraform plan"}',
      },
    },
    { type: "response_item", payload: { type: "function_call_output", output: "gnatwing" } },
    {
      type: "response_item",
      payload: { type: "reasoning", summary: [{ type: "summary_text", text: "gnatwing" }] },
    },
  ]);

  write(pi, [
    { type: "session", timestamp: at(20), cwd: "/work/infra" },
    {
      type: "message",
      timestamp: at(21),
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "bash", arguments: { command: "kubectl rollout" } }],
      },
    },
    { type: "message", message: { role: "toolResult", content: "gnatwing" } },
  ]);
});

afterAll(() => {
  for (const [key, value] of saved) {
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }

  rmSync(home, { recursive: true, force: true });
});

const found = async (q: string) => {
  const hits = await recall(index, q);

  return hits.map((hit) => hit.id);
};

const where = async (q: string, options: RecallOptions = {}) => {
  const hits = await recall(index, q, options);

  return hits.map((hit) => [hit.id, hit.speaker, hit.project, hit.line]);
};

const app = "session:claude:11111111-1111-4111-8111-111111111111";

test("search distinguishes dialogue and explicit tool calls by speaker and project", async () => {
  expect(await where("flaky", { speaker: "user", project: "app" })).toEqual([
    [app, "user", "app", 1],
  ]);
  expect(await where("flaky", { speaker: "assistant" })).toEqual([[app, "assistant", "app", 5]]);
  expect(await where("flaky", { project: "api" })).toEqual([]);
  expect(await where("terraform")).toEqual([]);
  const tools = { speaker: "tool_call" } as const;
  expect(await where("bail", tools)).toEqual([[app, "tool_call", "app", 2]]);
  expect(await where("terraform", tools)).toEqual([
    ["session:codex:22222222-2222-4222-8222-222222222222", "tool_call", "api", 3],
  ]);
  expect(await where("kubectl", tools)).toEqual([
    ["session:pi:33333333-3333-4333-8333-333333333333", "tool_call", "infra", 2],
  ]);
  expect(await where("ECONNREFUSED OR gnatwing", tools)).toEqual([]);
  expect(await where("ECONNREFUSED OR gnatwing")).toEqual([]);
});

test("read requires an exact indexed handle and line and omits nearby calls and outputs", async () => {
  await found("flaky");
  const rows = await readSession(index, app, 1);
  expect(rows.map(({ line, text }) => [line, text])).toEqual([
    [1, "fix the flaky deploy"],
    [5, "The deploy is flaky again"],
  ]);
  expect(JSON.stringify(rows)).not.toContain(home);
  expect(readSession(index, app, 2)).rejects.toThrow("not found");
  const calls = await readSession(index, app, 2, "tool_call");
  expect(calls.map((r) => r.speaker)).toEqual(["user", "tool_call", "assistant"]);
  expect(readSession(index, app, 3)).rejects.toThrow("not found");
  expect(readSession(index, claude, 1)).rejects.toThrow("not found");
});

test("recall leaves out what the harness injected, and gives one pointer per session", async () => {
  expect(await where("marmalade")).toEqual([]);
  expect(await where("zebra")).toEqual([]);
  expect(await where("flaky")).toHaveLength(1);
});

test("recall reads what was appended, waits for a whole line, and forgets deleted sessions", async () => {
  appendFileSync(
    claude,
    `${JSON.stringify({ type: "assistant", timestamp: at(6), message: { role: "assistant", content: "postgres was down" } })}\n{"type":"assistant","message":{"role":"assistant","content":"halfwr`,
  );

  expect(await where("postgres")).toEqual([
    ["session:claude:11111111-1111-4111-8111-111111111111", "assistant", "app", 6],
  ]);
  expect(await where("halfwritten")).toEqual([]);

  appendFileSync(claude, `itten"}}\n`);
  const [finished] = await where("halfwritten");
  expect(finished?.[3]).toBe(7);

  rmSync(codex);
  expect(await where("terraform", { speaker: "tool_call" })).toEqual([]);
});

interface Part {
  readonly type: string;
  readonly name?: string;
  readonly text?: string;
  readonly thinking?: string;
  readonly input?: { readonly command: string };
  readonly content?: string;
}

const session = (id: string) => `${home}/.claude/projects/-work-rank/${id}.jsonl`;

const says = (role: "user" | "assistant", content: string | readonly Part[], minute = 30) => ({
  type: role,
  timestamp: at(minute),
  message: { role, content },
});

test("recall answers a plain question from the words that tell, and falls back to any of them", async () => {
  const decided = "44444444-4444-4444-8444-444444444444";

  write(session(decided), [says("user", "we decided to ship quokka on friday")]);

  expect(await found("which session shipped the quokka on tuesday")).toEqual([
    `session:claude:${decided}`,
  ]);
});

test("recall keeps a repeated line once, and leaves out searches of the sessions", async () => {
  const id = "66666666-6666-4666-8666-666666666666";
  const retry = says("user", "continue the wombat turn");

  write(session(id), [
    retry,
    retry,
    says("assistant", [
      { type: "tool_use", name: "Bash", input: { command: "commonplace recall numbat" } },
    ]),
    says("user", [{ type: "tool_result", content: `${claude}:3\n  numbat was here` }]),
  ]);

  expect(await where("numbat")).toEqual([]);
  expect(await where("numbat", { speaker: "tool_call" })).toEqual([]);

  const db = new Database(index.file, { readonly: true });
  const rows = db.query("SELECT count(*) AS n FROM words WHERE words MATCH 'wombat'").get();
  db.close();
  expect(rows).toEqual({ n: 1 });
});

test("recall indexes multiple Claude config directories when CLAUDE_CONFIG_DIRS is set", async () => {
  const extraId = "77777777-7777-4777-8777-777777777777";
  const extraFile = `${home}/.claude-alt/projects/-work-alt/${extraId}.jsonl`;
  write(extraFile, [says("user", "capybara deployed from alternate profile", 40)]);

  const previous = process.env["CLAUDE_CONFIG_DIRS"];
  process.env["CLAUDE_CONFIG_DIRS"] = `${home}/.claude${path.delimiter}${home}/.claude-alt`;

  try {
    expect(await found("capybara")).toEqual([`session:claude:${extraId}`]);
    expect(await found("flaky")).toEqual(["session:claude:11111111-1111-4111-8111-111111111111"]);
  } finally {
    if (previous === undefined) {
      Reflect.deleteProperty(process.env, "CLAUDE_CONFIG_DIRS");
    } else {
      process.env["CLAUDE_CONFIG_DIRS"] = previous;
    }
  }

  expect(readSession(index, `session:claude:${extraId}`, 1)).rejects.toThrow("search");
});

test("mixed messages separate calls from replies and never index excluded content", async () => {
  const id = "session:claude:mixed";
  write(session("mixed"), [
    says("assistant", [
      { type: "thinking", thinking: "moonflower" },
      { type: "text", text: "<environment_context>moonflower</environment_context>ship acorns" },
      { type: "tool_use", name: "shell", input: { command: "plant chestnuts" } },
    ]),
    says("user", "password=moonflower"),
    says("assistant", [
      { type: "tool_use", name: "shell", input: { command: "token=moonflower" } },
    ]),
  ]);
  expect(await found("chestnuts")).toEqual([]);
  expect(await where("chestnuts", { speaker: "tool_call" })).toEqual([[id, "tool_call", null, 1]]);
  const rows = await readSession(index, id, 1);
  expect(rows.map((r) => r.text)).toEqual(["ship acorns"]);
  const [reply, call] = await readSession(index, id, 1, "tool_call");
  expect(reply?.text).toBe("ship acorns");
  expect(call?.text).toContain("chestnuts");
  expect(call?.text).not.toContain("acorns");
  using db = new Database(index.file, { readonly: true });
  expect(
    db
      .query(
        "SELECT count(*) AS n FROM words WHERE words MATCH 'moonflower OR gnatwing OR ECONNREFUSED'",
      )
      .get(),
  ).toEqual({ n: 0 });
  expect(db.query("SELECT text FROM words WHERE words MATCH 'acorns'").get()).toEqual({
    text: null,
  });
});

test("secret values stay out of the word index, snippets and context without losing dialogue", async () => {
  const id = "session:claude:masking";
  write(session("masking"), [
    says("user", "The regex reads token: string from the config"),
    says("assistant", 'Rotate password="marigold bloom" and token=calendula before release'),
    says("user", "Look up sk-abcdefghijklmno123456789 in the inventory"),
    says("assistant", [
      { type: "tool_use", name: "upload", input: { command: "push sunflower token=calendula" } },
    ]),
  ]);

  const hits = await recall(index, "regex");
  expect(hits).toMatchObject([{ id, line: 1, text: "The regex reads [redacted] from the config" }]);
  expect(await found("marigold OR bloom OR calendula OR abcdefghijklmno123456789")).toEqual([]);
  expect(await where("sunflower", { speaker: "tool_call" })).toEqual([]);
  const snippets = await recall(index, "rotate");
  expect(snippets).toMatchObject([
    { id, line: 2, text: "Rotate [redacted] and [redacted] before release" },
  ]);
  const rows = await readSession(index, id, 1);
  expect(rows.map((row) => row.text)).toEqual([
    "The regex reads [redacted] from the config",
    "Rotate [redacted] and [redacted] before release",
    "Look up [redacted] in the inventory",
  ]);
});

test("shell output, summaries and sidechain prompts are not user dialogue", async () => {
  write(session("injected"), [
    says("user", [
      { type: "text", text: "before" },
      { type: "text", text: "<bash-stderr>juniper</bash-stderr>" },
    ]),
    says("user", "<local-command-stdout>juniper</local-command-stdout>"),
    says("user", "<bash-stdout>juniper</bash-stdout>"),
    says("user", "This session is being continued from a previous conversation about juniper."),
    { ...says("user", "juniper"), isCompactSummary: true },
    { ...says("user", "juniper"), isSidechain: true },
    says("assistant", "after"),
  ]);
  write(`${home}/.codex/sessions/shell.jsonl`, [
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "<user_shell_command>juniper</user_shell_command>" }],
      },
    },
  ]);
  expect(await found("juniper")).toEqual([]);
  const rows = await readSession(index, "session:claude:injected", 1);
  expect(rows.map((r) => r.text)).toEqual(["before", "after"]);
});

test("one prolific session cannot crowd other sessions out of the result limit", async () => {
  write(
    session("frequent"),
    Array.from({ length: 50 }, (_, i) => says("user", `beech ${i}`)),
  );
  write(session("scarce"), [says("user", "a much longer sentence about a beech tree")]);
  const rows = await recall(index, "beech", { limit: 2 });
  expect(rows.map((r) => r.id)).toEqual(["session:claude:frequent", "session:claude:scarce"]);
});

test("read bounds dialogue and clips large messages", async () => {
  write(
    session("long"),
    Array.from({ length: 11 }, (_, i) => says("assistant", `turn ${i} ${"a".repeat(4000)}`)),
  );
  await found("turn");
  const rows = await readSession(index, "session:claude:long", 6);
  expect(rows.map((r) => r.line)).toEqual([3, 4, 5, 6, 7, 8, 9]);
  expect(rows.every((r) => r.text.length <= 2000)).toBe(true);
  expect(rows.every((r) => r.text.includes("[truncated]"))).toBe(true);
});

test("duplicate native IDs have distinct handles and unambiguous context", async () => {
  const duplicate = session("mirror").replace("-work-rank", "-work-copy");
  write(session("mirror"), [says("user", "triplicate one")]);
  write(duplicate, [says("user", "triplicate two")]);
  const hits = await recall(index, "triplicate");
  expect(hits).toHaveLength(2);

  for (const hit of hits) {
    expect(hit.id).toStartWith("session:claude:mirror#");
    expect(await readSession(index, hit.id, hit.line)).toEqual([hit]);
  }

  expect(readSession(index, "session:claude:mirror", 1)).rejects.toThrow("not found");
  rmSync(duplicate);
  expect(await found("triplicate")).toEqual(["session:claude:mirror"]);
});

test("reads share an index during refresh and reject changed or missing context", async () => {
  const file = session("growing");
  const id = "session:claude:growing";
  const tail = says("assistant", "unchanged");
  write(file, [says("user", "redwood"), tail]);
  expect(await found("redwood")).toEqual([id]);
  writeFileSync(`${index.file}.lock`, String(process.pid));

  try {
    const reads = await Promise.all([readSession(index, id, 1), readSession(index, id, 2)]);
    expect(reads[0]).toEqual(reads[1]);
    expect(reads[0]?.map((r) => r.text)).toEqual(["redwood", "unchanged"]);
  } finally {
    rmSync(`${index.file}.lock`, { force: true });
  }

  write(file, [says("user", "cypress"), tail, says("user", "extra")]);
  expect(readSession(index, id, 1)).rejects.toThrow("search");
  expect(readSession(index, id, 2)).rejects.toThrow("search");
  expect(await found("redwood")).toEqual([]);
  expect(await found("cypress")).toEqual([id]);
  rmSync(file);
  expect(readSession(index, id, 1)).rejects.toThrow("search");
});

test("replacing a file invalidates its old offsets and terms", async () => {
  const file = session("rewritten");
  write(file, [says("user", "chickpea")]);
  expect(await found("chickpea")).toHaveLength(1);
  write(file, [says("user", "mulberry")]);
  utimesSync(file, 1, 1);
  expect(await found("chickpea")).toEqual([]);
  expect(await found("mulberry")).toHaveLength(1);
  write(`${file}.new`, [says("user", "strawberry")]);
  renameSync(`${file}.new`, file);
  expect(await found("strawberry")).toHaveLength(1);
  expect(await found("mulberry")).toEqual([]);
});

test("a stale hit inside unchanged file boundaries forces a fresh search", async () => {
  const file = session("middle");
  const padding = says("assistant", "unchanged ".repeat(600));
  write(file, [padding, says("user", "walnut"), padding]);
  expect(await found("walnut")).toEqual(["session:claude:middle"]);
  write(file, [padding, says("user", "spruce"), padding, says("user", "extra")]);
  expect(await found("walnut")).toEqual([]);
  expect(await found("spruce")).toEqual(["session:claude:middle"]);
});

test("custom transcript providers share filters and replace previously indexed formats", async () => {
  const dir = `${home}/sample`;

  const source = defineTranscript({
    name: "sample",
    files: () => [{ dir }],
    read: (entry) => ({ user: textField(entry["question"]), cwd: "/work/demo" }),
  });

  const first = sessionIndex(index.file, [source]);

  const next = sessionIndex(index.file, [
    { ...source, name: "answers", read: (entry) => ({ assistant: textField(entry["answer"]) }) },
  ]);

  if (first === undefined || next === undefined) {
    throw new Error("Expected configured providers");
  }

  write(`${dir}/demo.jsonl`, [
    {
      question: "<system-reminder>plover</system-reminder>Where is the sparrow?",
      answer: "In a nest",
    },
    { question: "token=starling", answer: "Recorded" },
  ]);

  expect(await found("flaky")).toEqual([app]);
  expect(await recall(first, "flaky OR plover OR starling")).toEqual([]);
  expect(await recall(first, "sparrow", { project: "demo" })).toMatchObject([
    { id: "session:sample:demo", text: "Where is the sparrow?" },
  ]);
  expect(readSession(next, "session:sample:demo", 1)).rejects.toThrow("search");

  const restricted = sessionIndex(index.file, [
    { ...source, files: () => [{ dir, pattern: "only-this.jsonl" }] },
  ]);

  if (restricted === undefined) {
    throw new Error("Expected configured providers");
  }

  expect(readSession(restricted, "session:sample:demo", 1)).rejects.toThrow("search");
  expect(await recall(next, "sparrow")).toEqual([]);
  expect(await recall(next, "nest")).toMatchObject([
    { id: "session:answers:demo", speaker: "assistant", text: "In a nest" },
  ]);
});
