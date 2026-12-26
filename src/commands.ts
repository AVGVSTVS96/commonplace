import { recall, readSession, speakers } from "./recall.ts";
import type { SessionIndex } from "./recall.ts";
import type { Json } from "./schema.ts";
import type { Store } from "./store.ts";

const range = ["since", "until", "limit"] as const;
const filters = [...range, "kind", "verb", "source", "collection"] as const;

export const commands = [
  { name: "search", fields: ["query", ...filters], required: [] },
  { name: "timeline", fields: filters, required: [] },
  { name: "show", fields: ["id"], required: ["id"] },
  { name: "stats", fields: [], required: [] },
  {
    name: "sessions_search",
    fields: ["query", "project", "speaker", ...range],
    required: ["query"],
  },
  { name: "sessions_read", fields: ["id", "line", "speaker"], required: ["id", "line"] },
] as const;

export type Args = Readonly<Record<string, Json>>;

const date = (value: string) => {
  const day = value.slice(0, 10);
  const ms = Date.parse(value);

  if (
    !/^\d{4}-\d{2}-\d{2}(?:T.+)?$/u.test(value) ||
    Number.isNaN(ms) ||
    new Date(day).toISOString().slice(0, 10) !== day
  ) {
    throw new Error(`Expected an ISO date or time, got ${value}`);
  }

  return ms;
};

const inputs = (command: string, args: Args) => {
  const spec = commands.find((c) => c.name === command);

  if (spec === undefined) {
    throw new Error(`Unknown command ${command}`);
  }

  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- external inputs must be named arguments
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    throw new Error("Expected named arguments");
  }

  for (const key of Object.keys(args)) {
    if (!spec.fields.some((field) => field === key)) {
      throw new Error(`Unknown ${command} argument: ${key}`);
    }
  }

  for (const key of spec.required) {
    if (args[key] === undefined) {
      throw new Error(`Missing ${command} argument: ${key}`);
    }
  }

  const string = (key: string) => {
    const value = args[key];

    if (value === undefined) {
      return value;
    }

    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- external input must be a string
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error(`Expected a nonempty string for ${key}`);
    }

    return value;
  };

  const integer = (key: string) => {
    const value = args[key];

    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- external input must be a positive integer
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
      throw new Error(`Expected a positive integer for ${key}`);
    }

    return value;
  };

  const since = string("since");
  const until = string("until");
  const limit = args["limit"] === undefined ? undefined : integer("limit");
  const start = since === undefined ? -Infinity : date(since);
  const end = until === undefined ? Infinity : date(until);

  if (start >= end) {
    throw new Error("since must be earlier than until");
  }

  const query = command === "search" && args["query"] === "" ? "" : (string("query") ?? "");

  if (
    command === "search" &&
    query === "" &&
    !filters.some((key) => key !== "limit" && args[key] !== undefined)
  ) {
    throw new Error("Search needs a query or a filter. Use timeline to browse all actions.");
  }

  return { name: spec.name, string, integer, query, bounds: { since, until, limit } };
};

export const read = async (
  open: () => Store,
  sessions: SessionIndex | undefined,
  command: string,
  args: Args,
) => {
  const { name, string, integer, query, bounds } = inputs(command, args);

  if (name === "sessions_search" || name === "sessions_read") {
    if (sessions === undefined) {
      throw new Error(
        "Session access is disabled. Configure session providers and start the server with --sessions.",
      );
    }

    const requested = string("speaker");
    const speaker = speakers.find((s) => s === requested);

    if (requested !== undefined && speaker === undefined) {
      throw new Error(`Expected speaker to be one of ${speakers.join(", ")}`);
    }

    if (name === "sessions_read") {
      const value = await readSession(sessions, string("id") ?? "", integer("line"), speaker);

      return { name, value } as const;
    }

    const value = await recall(sessions, query, {
      ...bounds,
      speaker,
      project: string("project"),
    });

    return { name, value } as const;
  }

  const options = {
    ...bounds,
    verb: string("verb"),
    source: string("source"),
    kind: string("kind"),
    collection: string("collection"),
  };

  const store = open();

  try {
    if (name === "search") {
      return { name, value: store.search(query, options) } as const;
    }

    if (name === "timeline") {
      return { name, value: store.timeline(options) } as const;
    }

    if (name === "stats") {
      return { name, value: store.stats() } as const;
    }

    const id = string("id") ?? "";
    const record = store.show(id);

    if (record === null) {
      throw new Error(`No record with id ${id}`);
    }

    return { name, value: record } as const;
  } finally {
    store.close();
  }
};
