import { homedir } from "node:os";
import path from "node:path";

import {
  claudeProjects,
  codexSessions,
  piSessions,
  stripInjected,
  userText,
} from "./agent-logs.ts";
import { maskDialogue, matchesSecretPattern } from "./config.ts";
import type { Extra, Json } from "./schema.ts";

export const speakers = ["user", "assistant", "tool_call"] as const;

export type Speaker = (typeof speakers)[number];

interface Turn {
  readonly timestamp?: string;
  readonly cwd?: string;
  readonly user?: string;
  readonly assistant?: string;
  readonly tool_call?: string;
}

export interface TranscriptProvider {
  readonly name: string;
  readonly files: () => readonly { dir: string; pattern?: string }[];
  readonly id?: (file: string) => string;
  readonly read: (entry: Extra) => Turn;
}

export const defineTranscript = (provider: TranscriptProvider): TranscriptProvider => provider;

interface Message {
  readonly speaker: Speaker;
  readonly text: string;
}

const record = (value: Json | undefined): Extra =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- records and blocks are untrusted JSON
  value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};

// oxlint-disable-next-line anti-slop/no-runtime-typeof -- session fields are untrusted JSON
export const textField = (value: Json | undefined) => (typeof value === "string" ? value : "");

const searching = /commonplace(?: |__)(?:recall|sessions?(?:_| )(?:search|read)|sessions)\b/u;

export const clip = (text: string, length: number, marker = " … ") => {
  if (text.length <= length) {
    return text;
  }

  const tail = Math.floor(length / 4);

  return `${text.slice(0, length - tail - marker.length)}${marker}${text.slice(-tail)}`;
};

const omitCall = (text: string) =>
  searching.test(text) || matchesSecretPattern(text.replaceAll('"', ""));

const message = (speaker: Speaker, raw: string): Message[] => {
  const cleaned = (speaker === "user" ? userText(raw) : stripInjected(raw))
    .replaceAll(/data:[\w.+/-]+;base64,[\d+/=A-Za-z]+/gu, "[attachment]")
    .trim();

  const text = speaker === "tool_call" ? cleaned : maskDialogue(cleaned);

  if (text === "") {
    return [];
  }

  if (
    speaker === "user" &&
    text.startsWith("This session is being continued from a previous conversation")
  ) {
    return [];
  }

  if (speaker === "tool_call" && (matchesSecretPattern(text) || omitCall(text))) {
    return [];
  }

  return [{ speaker, text: speaker === "tool_call" ? clip(text, 1500) : text }];
};

const call = (block: Extra) => {
  const input = block["arguments"] ?? block["input"];
  const text = `${textField(block["name"])} ${textField(input) || JSON.stringify(input ?? {})}`;

  return omitCall(text) ? "" : text;
};

const dialogue = (entry: Extra): Turn => {
  const { role, content } = entry;

  if (role !== "user" && role !== "assistant") {
    return {};
  }

  if (!Array.isArray(content)) {
    return { [role]: textField(content) };
  }

  const words: string[] = [];
  const calls: string[] = [];

  for (const item of content) {
    const block = record(item);
    const { type } = block;

    if (type === "text" || type === "input_text" || type === "output_text") {
      words.push(textField(block["text"]));
    } else if (role === "assistant" && (type === "tool_use" || type === "toolCall")) {
      calls.push(call(block));
    }
  }

  return { [role]: words.join("\n"), tool_call: calls.join("\n") };
};

const codexTurn = (entry: Extra): Turn => {
  const payload = record(entry["payload"]);

  if (entry["type"] !== "response_item") {
    return {};
  }

  switch (textField(payload["type"])) {
    case "message": {
      return dialogue(payload);
    }

    case "function_call":
    case "custom_tool_call": {
      return { tool_call: call(payload) };
    }

    default: {
      return {};
    }
  }
};

const chat = (entry: Extra) =>
  entry["isMeta"] === true || entry["isCompactSummary"] === true || entry["isSidechain"] === true
    ? {}
    : dialogue(record(entry["message"]));

const standard = (read: (entry: Extra) => Turn) => (entry: Extra) => ({
  cwd: textField(entry["cwd"]) || textField(record(entry["payload"])["cwd"]),
  timestamp: textField(entry["timestamp"]),
  ...read(entry),
});

export const claude = defineTranscript({
  name: "claude",
  files: () => claudeProjects().map((dir) => ({ dir })),
  read: standard(chat),
});

export const codex = defineTranscript({
  name: "codex",
  files: () => codexSessions().map((dir) => ({ dir })),
  read: standard(codexTurn),
});

export const pi = defineTranscript({
  name: "pi",
  files: () => [{ dir: piSessions() }],
  read: standard(chat),
});

export const antigravity = defineTranscript({
  name: "antigravity",
  files: () =>
    [".antigravity*/antigravity-cli", ".t3/userdata/providers/antigravity/*/antigravity-acp"].map(
      (root) => ({
        dir: homedir(),
        pattern: `${root}/brain/*/.system_generated/logs/transcript.jsonl`,
      }),
    ),
  id: (file) => path.basename(path.resolve(file, "../../..")),
  read: (entry) => {
    const timestamp = textField(entry["created_at"]);
    const content = textField(entry["content"]);

    if (entry["type"] === "USER_INPUT") {
      const user =
        /<USER_REQUEST>(?<request>[\s\S]*?)<\/USER_REQUEST>/u.exec(content)?.groups?.["request"] ??
        content;

      return { timestamp, user };
    }

    if (entry["type"] !== "PLANNER_RESPONSE") {
      return {};
    }

    const tools = entry["tool_calls"];

    const calls = Array.isArray(tools)
      ? tools.map((tool) => {
          const block = record(tool);

          return call({ name: textField(block["name"]), input: block["args"] ?? {} });
        })
      : [];

    return { timestamp, assistant: content, tool_call: calls.join("\n") };
  },
});

export const transcriptLine = (provider: TranscriptProvider, raw: string) => {
  let entry: Extra;

  try {
    // SAFETY: JSON.parse without a reviver produces only JSON values. record() narrows the root.
    entry = record(JSON.parse(raw) as Json);
  } catch {
    return null;
  }

  const turn = provider.read(entry);
  const at = Date.parse(turn.timestamp ?? "");

  return {
    project: turn.cwd === homedir() ? "~" : path.basename(turn.cwd ?? "") || null,
    at: Number.isFinite(at) ? new Date(at).toISOString() : null,
    messages: speakers.flatMap((speaker) =>
      turn[speaker] === undefined ? [] : message(speaker, turn[speaker]),
    ),
  };
};
