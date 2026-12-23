import assert from "node:assert/strict";
import test from "node:test";
import { passages } from "../src/connectors.ts";
import { archive, identity } from "./service-fixture.mjs";

const target = { kind: "whatsapp", key: "expedition" };
const chat = {
  ...target,
  dateOrder: "DMY",
  offset: "+01:00",
  title: "Trip plans",
  entities: ["Hikers"],
  raw: "\u200e[14/02/2025, 1:30:12\u202fPM] Ada: Bring gloves\r\nand a hat\n14/02/2025, 14:00 - Pat: OK",
};

test("WhatsApp originals preserve export text and passages match the Worker", async (t) => {
  const api = await archive(t).start();
  for (const source of [
    chat,
    {
      ...target,
      dateOrder: "MDY",
      offset: "-03:30",
      entities: [],
      raw: "2.29.24 12:00 am - Group created\r\n2.29.24 12:00 pm - Lee: Lunch\r\n2.29.24 23:59 - Lee: 🌙",
    },
  ]) {
    const { id } = await api("/sources", source);
    const { original, recorded_at } = await api("/sources/" + id);
    assert.deepEqual(original, source);
    const expected = await passages(source, recorded_at);
    const { hits } = await api("/search", { kind: "whatsapp" });
    assert.equal(hits.length, expected.length);
    for (const [ordinal, hit] of hits
      .toSorted((a, b) => a.ordinal - b.ordinal)
      .entries()) {
      assert.equal(hit.source_id, id);
      assert.equal(hit.ordinal, ordinal);
      const { title, body, starts, entities } = hit;
      const row = expected[ordinal];
      assert.deepEqual(
        { title, body, starts, entities: entities.toSorted() },
        { ...row, entities: row.entities.toSorted() },
      );
    }
  }
});

test("sender aliases and half-open UTC windows select individual messages", async (t) => {
  const api = await archive(t).start();
  await api("/sources", chat);
  const find = async (filters) =>
    (await api("/search", filters)).hits.map((hit) => hit.ordinal);
  assert.deepEqual(await find({ entity: "ADA" }), [0]);
  assert.deepEqual(await find({ entity: "Hikers" }), [1, 0]);
  assert.deepEqual(await find({ entity: identity.entity }), []);
  await api("/identity", identity);
  const from = "2025-02-14T12:30:12Z";
  assert.deepEqual(
    await find({ entity: identity.entity, q: "hat", from }),
    [0],
  );
  assert.deepEqual(await find({ until: from }), []);
  assert.deepEqual(await find({ from: "2025-02-14T13:00:00Z" }), [1]);
});

test("replacement preserves historical citations until all versions are forgotten", async (t) => {
  const api = await archive(t).start();
  const first = await api("/sources", chat);
  const { recorded_at: asOf } = await api("/sources/" + first.id);
  const next = await api("/sources", {
    ...chat,
    raw: chat.raw.replace("gloves", "boots"),
  });
  assert.equal((await api("/sources", chat)).inserted, false);
  const ids = async (filters) =>
    (await api("/search", filters)).hits.map((hit) => hit.source_id);
  assert.deepEqual(await ids({ q: "gloves" }), []);
  assert.deepEqual(await ids({ q: "boots" }), [next.id]);
  assert.deepEqual(await ids({ asOf, q: "gloves" }), [first.id]);
  const { confirm, versions } = await api("/forget", target);
  assert.equal(versions, 2);
  await api("/forget", { ...target, confirm });
  for (const { id } of [first, next])
    await api("/sources/" + id, undefined, 404);
  assert.deepEqual(await ids({ asOf }), []);
  assert.deepEqual(await ids({}), []);
});

test("a multi-day export contributes just its first matching message to the briefing", async (t) => {
  const api = await archive(t).start();
  const { id } = await api("/sources", {
    ...chat,
    raw:
      chat.raw +
      "\n15/02/2025, 12:00 - Ada: " +
      "🌙".repeat(1200) +
      " lantern\n15/02/2025, 13:00 - Pat: Ready",
  });
  const window = {
    from: "2025-02-15T00:00:00Z",
    until: "2025-02-16T00:00:00Z",
  };
  const { items } = await api("/briefing", window);
  assert.equal(items.length, 1);
  assert.equal(items[0].ordinal, 2);
  assert.equal(items[0].source_id, id);
  assert.equal(items[0].starts, "2025-02-15T11:00:00.000Z");
  const { hits } = await api("/search", {
    ...window,
    entity: "Ada",
    q: "lantern",
  });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].ordinal, 3);
  assert.equal(hits[0].starts, items[0].starts);
  assert.ok(!hits[0].body.includes("Pat"));
});

test("invalid and oversized exports leave no partial writes", async (t) => {
  const api = await archive(t).start();
  for (const fields of [
    { dateOrder: undefined },
    { offset: undefined },
    { dateOrder: "YMD" },
    { offset: "+00:60" },
    { raw: "Unsupported format" },
    { raw: chat.raw + "\n29/02/2025, 14:00 - Pat: Invalid" },
    { raw: "14/02/25, 13:00 pm - Ada: Invalid" },
    { at: "2025-02-14T12:00:00Z" },
    { until: "2025-02-14T13:00:00Z" },
    { kind: "note", offset: undefined },
    { kind: "document", dateOrder: undefined },
  ])
    await api("/sources", { ...chat, ...fields }, 400);
  const messages = Array(2001).fill("14/02/25, 14:00 - Pat: OK");
  await api("/sources", { ...chat, raw: messages.join("\n") }, 413);
  assert.deepEqual(await api("/activity", {}), { items: [] });
  messages.pop();
  await api(
    "/sources",
    {
      ...chat,
      raw: messages.join("\n"),
      entities: Array.from({ length: 4 }, (_, i) => i + "x".repeat(200)),
    },
    413,
  );
  assert.equal(
    (await api("/sources", { ...chat, raw: messages.join("\n") })).passages,
    2000,
  );
});
