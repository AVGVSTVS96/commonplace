import { expect, onTestFinished, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

import { mail } from "../sources/mail.ts";
import { prompts } from "../sources/prompts.ts";
import raindrop from "../sources/raindrop.ts";
import takeout from "../sources/takeout.ts";
import { build, paths } from "../src/build.ts";
import { sampleRedaction } from "../src/config.ts";
import { open } from "../src/store.ts";

const scratch = () => {
  const data = mkdtempSync(`${tmpdir()}/commonplace-example-`);
  onTestFinished(() => {
    rmSync(data, { recursive: true, force: true });
  });

  return data;
};

test("the example joins a Takeout visit and a Raindrop bookmark on one page", async () => {
  const data = scratch();
  const { raw, db } = paths(data);
  cpSync(`${import.meta.dir}/../examples/raw`, raw, { recursive: true });

  const built = await build({ sources: [raindrop, takeout] }, data);
  expect(built).toMatchObject({ things: 1, events: 2 });

  const store = open(db);

  try {
    const id = "url:example.org/waffles";
    expect(store.search("cardamom").map((hit) => hit.id)).toEqual([id]);

    for (const options of [{}, { verb: "saved" }, { collection: "Sunday brunch" }]) {
      const hits = store.search("cardamom birthday", options);
      expect(hits).toMatchObject([{ thing_id: id, what: "saved", text_from: "event" }]);
      expect(hits[0]?.text).toContain("«birthday»");
    }

    expect(store.search("cardamom birthday", { verb: "visited" })).toEqual([]);
    expect(store.show(id)).toMatchObject({
      thing: { title: "Cardamom waffles", sources: ["raindrop", "takeout"] },
      events: [
        {
          verb: "saved",
          ts: "2026-08-10T09:15:00.000Z",
          text: "For Dad's birthday. Double the orange zest.",
        },
        { verb: "visited", ts: "2026-08-05T16:30:00.000Z" },
      ],
    });
  } finally {
    store.close();
  }
});

test("the sample rule checks both email bodies and prompts for secret patterns", async () => {
  const data = scratch();
  const { raw, db } = paths(data);
  const inbox = `${raw}/mail/2026-08-15/INBOX`;
  await Bun.write(`${inbox}/1.eml`, "Subject: Access\r\n\r\npassword=sampleCanary");
  await Bun.write(`${inbox}/2.eml`, "Subject: Reminder\r\n\r\nChange your password tomorrow");
  await Bun.write(
    `${raw}/prompts/2026-08-15/prompts.jsonl`,
    JSON.stringify({
      session: "demo",
      ts: "2026-08-15T09:00:00Z",
      cwd: null,
      text: "token=sampleCanary",
    }),
  );

  const sources = [mail({ host: "imap.example.org", user: "me@example.org" }), prompts()];
  const built = await build({ sources, redact: sampleRedaction }, data);
  expect(built.outcomes.find((o) => o.source === "mail")?.redacted).toBe(2);
  expect(built.outcomes.find((o) => o.source === "prompts")?.redacted).toBe(1);

  const store = open(db);

  try {
    expect(store.search("sampleCanary")).toEqual([]);
    expect(store.search("password").map((hit) => hit.title)).toEqual(["Reminder"]);
  } finally {
    store.close();
  }
});
