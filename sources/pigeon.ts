import { existsSync } from "node:fs";
import { homedir } from "node:os";

import { event, iso, thing } from "../src/schema.ts";
import type { Extra } from "../src/schema.ts";
import { defineSource, jsonl, lines } from "../src/source.ts";
import type { Source } from "../src/source.ts";

export interface PigeonPerson {
  readonly id: string;
  readonly name: string;
}

export interface PigeonAttachment {
  readonly name: string;
  readonly path?: string;
  readonly mime?: string;
}

export interface PigeonChat {
  readonly id: string;
  readonly source: string;
  readonly name: string;
  readonly people: readonly PigeonPerson[];
  readonly group: boolean;
  readonly date?: string;
}

export interface PigeonMessage {
  readonly id: string;
  readonly source: string;
  readonly chat: PigeonPerson;
  readonly from: PigeonPerson;
  readonly text: string;
  readonly date: string;
  readonly attachments: readonly PigeonAttachment[];
  readonly replyTo?: string;
  readonly service?: string;
  readonly redacted?: true;
}

export interface PigeonOptions {
  readonly bin?: string;
  readonly ssh?: string;
  readonly name?: string;
  readonly every?: number;
}

type Loose<T> = { readonly [K in keyof T]?: T[K] | null };

const given = (...values: readonly (string | boolean | null | undefined)[]): boolean =>
  values.every((value) => value !== undefined && value !== null);

const isChat = (chat: Loose<PigeonChat> | null): boolean =>
  given(chat?.id, chat?.source, chat?.name, chat?.group) &&
  (chat?.people?.every((person) => given(person.id, person.name)) ?? false);

const isMessage = (message: Loose<PigeonMessage> | null): boolean =>
  given(
    message?.id,
    message?.source,
    message?.text,
    message?.chat?.id,
    message?.chat?.name,
    message?.from?.id,
    message?.from?.name,
  ) &&
  iso(message?.date) !== null &&
  (message?.attachments?.every((attachment) => given(attachment.name)) ?? false);

const validate = async <T>(
  file: string,
  what: string,
  valid: (value: Loose<T> | null) => boolean,
): Promise<void> => {
  const parse = (line: string): Loose<T> | null => {
    try {
      // SAFETY: every field of Loose is optional and nullable, and valid() checks each one rows() reads.
      return JSON.parse(line) as Loose<T> | null;
    } catch {
      return null;
    }
  };

  let number = 0;

  for await (const line of lines(file)) {
    number += 1;

    if (!valid(parse(line))) {
      throw new Error(`pigeon: ${file}:${number} is not a pigeon ${what}`);
    }
  }
};

const attachmentExtra = ({ name, mime, path }: PigeonAttachment): Extra => {
  const extra: Extra = { name };

  if (mime !== undefined) {
    extra["mime"] = mime;
  }

  if (path !== undefined) {
    extra["path"] = path;
  }

  return extra;
};

const quote = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;

const day = 86_400_000;

export const pigeon = ({
  bin = "pigeon",
  ssh,
  name = "pigeon",
  every = 1,
}: PigeonOptions = {}): Source => {
  const argv = (args: readonly string[]): string[] => {
    if (ssh === undefined) {
      return [bin.startsWith("~/") ? `${homedir()}/${bin.slice(2)}` : bin, ...args];
    }

    const program = bin.startsWith("~/") ? `"$HOME/"${quote(bin.slice(2))}` : quote(bin);
    const remote = [program, ...args.map(quote)].join(" ");

    return [
      "ssh",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "-o",
      "ServerAliveInterval=30",
      "-o",
      "ServerAliveCountMax=3",
      ssh,
      remote,
    ];
  };

  const run = async (args: readonly string[], file: string): Promise<void> => {
    const command = argv(args);
    const child = Bun.spawn(command, { stdout: Bun.file(file), stderr: "pipe" });
    const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    const warning = stderr.trim();

    if (code !== 0) {
      throw new Error(`pigeon: ${command.join(" ")} exited ${code}: ${warning}`);
    }

    if (warning !== "") {
      console.error(warning);
    }
  };

  return defineSource({
    name,
    every,

    fetch: async ({ dir, since }) => {
      const after =
        since === null ? null : new Date(Date.parse(since) - day).toISOString().slice(0, 10);

      await run(
        ["read", "--all", ...(after === null ? [] : ["--since", after]), "--json"],
        `${dir}/messages.jsonl`,
      );
      await run(["chats", "--all", "--json"], `${dir}/chats.jsonl`);

      await validate(`${dir}/messages.jsonl`, "message", isMessage);
      await validate(`${dir}/chats.jsonl`, "chat", isChat);
    },

    async *rows({ dir }) {
      if (!existsSync(`${dir}/messages.jsonl`)) {
        return;
      }

      const chats = new Map<string, PigeonChat>();

      if (existsSync(`${dir}/chats.jsonl`)) {
        for await (const chat of jsonl<PigeonChat>(`${dir}/chats.jsonl`)) {
          chats.set(`chat:${chat.source}:${chat.id}`, chat);
        }
      }

      const seenChats = new Set<string>();

      for await (const message of jsonl<PigeonMessage>(`${dir}/messages.jsonl`)) {
        const chatId = `chat:${message.source}:${message.chat.id}`;
        const fromMe = message.from.id === "me";

        if (!seenChats.has(chatId)) {
          seenChats.add(chatId);
          const chat = chats.get(chatId);

          yield chat === undefined
            ? thing({
                id: chatId,
                kind: "chat",
                title: message.chat.name === "" ? message.chat.id : message.chat.name,
                extra: { source: message.source },
              })
            : thing({
                id: chatId,
                kind: "chat",
                title: chat.name === "" ? chat.id : chat.name,
                extra: {
                  source: chat.source,
                  group: chat.group,
                  people: chat.people.map((person) => ({ id: person.id, name: person.name })),
                },
              });
        }

        const extra: Extra = {
          source: message.source,
          from: fromMe ? null : message.from.id,
          from_name: fromMe ? null : message.from.name,
        };

        if (message.service !== undefined) {
          extra["service"] = message.service;
        }

        if (message.replyTo !== undefined) {
          extra["reply_to"] = message.replyTo;
        }

        if (message.redacted === true) {
          extra["redacted"] = true;
        }

        if (message.attachments.length > 0) {
          extra["attachments"] = message.attachments.map(attachmentExtra);
        }

        yield event({
          verb: fromMe ? "sent" : "received",
          thing: chatId,
          ts: iso(message.date),
          text: message.text === "" ? null : message.text,
          key: `${message.source}:${message.id}`,
          extra,
        });
      }
    },
  });
};
