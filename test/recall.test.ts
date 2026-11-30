import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { recall } from "../src/recall.ts";

const home = mkdtempSync(`${tmpdir()}/commonplace-recall-`);
const index = `${home}/recall.db`;

const keys = [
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

const where = async (q: string) => {
  const hits = await recall(index, q);

  return hits.map((hit) => [hit.id, hit.role, hit.project, hit.file, hit.line]);
};

test("recall points at the line of each agent's session that matches", async () => {
  expect(await where("ECONNREFUSED")).toEqual([
    ["session:claude:11111111-1111-4111-8111-111111111111", "tool", "app", claude, 3],
  ]);
  expect(await where("terraform")).toEqual([
    ["session:codex:22222222-2222-4222-8222-222222222222", "agent", "api", codex, 3],
  ]);
  expect(await where("kubectl")).toEqual([
    ["session:pi:33333333-3333-4333-8333-333333333333", "agent", "infra", pi, 2],
  ]);
  const [hit] = await recall(index, "ECONNREFUSED");
  expect(hit?.text).toBe("error: ECONNREFUSED on port 5432");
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
    ["session:claude:11111111-1111-4111-8111-111111111111", "agent", "app", claude, 6],
  ]);
  expect(await where("halfwritten")).toEqual([]);

  appendFileSync(claude, `itten"}}\n`);
  const [finished] = await where("halfwritten");
  expect(finished?.[4]).toBe(7);

  rmSync(codex);
  expect(await where("terraform")).toEqual([]);
});

interface Part {
  readonly type: string;
  readonly name?: string;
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

  const db = new Database(index, { readonly: true });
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
    expect(await found("ECONNREFUSED")).toEqual([
      "session:claude:11111111-1111-4111-8111-111111111111",
    ]);
  } finally {
    if (previous === undefined) {
      Reflect.deleteProperty(process.env, "CLAUDE_CONFIG_DIRS");
    } else {
      process.env["CLAUDE_CONFIG_DIRS"] = previous;
    }
  }
});
