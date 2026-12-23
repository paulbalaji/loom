import assert from "node:assert/strict";
import test from "node:test";
import { archive, reader } from "./service-fixture.mjs";

const from = "2025-04-01T12:00:00Z";
const until = "2025-04-01T13:00:00Z";
const window = { from, until };
const calendar = { provider: "calendar", account: "briefing@example.test" };

async function defer(api, items, binding = calendar) {
  const { checkpoint } = await api("/sync/page", { ...binding, items });
  const deferred = items.map(({ key }) => ({ key, reason: "unreadable" }));
  return api("/sync/page", {
    ...binding,
    expected: checkpoint,
    items: [],
    deferred,
  });
}

test("briefing requires owner access and an ordered UTC window", async (t) => {
  const api = await archive(t).start();
  await api("/briefing", window, 401, reader);
  for (const invalid of [
    { from },
    { from: until, until: from },
    { from, until: "2025-04-01T12:00:00.000Z" },
    { from: "2025-04-01T11:00:00+00:00", until },
    { ...window, limit: 40 },
  ])
    await api("/briefing", invalid, 400);
  assert.deepEqual(await api("/briefing", window), { items: [], more: false });
});

test("briefing cites one current passage per overlapping source and drops erased versions", async (t) => {
  const api = await archive(t).start();
  const before = "2025-04-01T11:30:00Z";
  const add = (key, at, end) =>
    api("/sources", { kind: "note", key, raw: key, at, until: end });
  await add("starts too late", until);
  await add("ended", before, from);
  await add("earlier point", before);
  await add("route", from);
  const current = await api("/sources", {
    kind: "note",
    key: "route",
    title: "New route",
    raw: "Pier 4",
    at: from,
  });
  const first = "é".repeat(1200);
  const doc = await api("/sources", {
    kind: "document",
    key: "itinerary",
    raw: first + "tail",
    at: before,
    until: "2025-04-01T12:00:00.001Z",
  });
  assert.equal(doc.passages, 2);
  const result = await api("/briefing", window);
  assert.deepEqual(result, {
    items: [
      {
        source_id: doc.id,
        ordinal: 0,
        kind: "document",
        source_key: "itinerary",
        title: "itinerary",
        body: first,
        starts: "2025-04-01T11:30:00.000Z",
        ends: "2025-04-01T12:00:00.001Z",
      },
      {
        source_id: current.id,
        ordinal: 0,
        kind: "note",
        source_key: "route",
        title: "New route",
        body: "Pier 4",
        starts: "2025-04-01T12:00:00.000Z",
        ends: null,
      },
    ],
    more: false,
  });
  const citation = await api("/sources/" + result.items[0].source_id);
  assert.equal(citation.original.raw, first + "tail");
  const target = { kind: "note", key: "route" };
  const { confirm } = await api("/forget", target);
  await api("/forget", { ...target, confirm });
  assert.deepEqual((await api("/briefing", window)).items, [result.items[0]]);
});

test("briefing caps tied sources at 20 and signals overflow only for an extra source", async (t) => {
  const api = await archive(t).start();
  const add = (key) =>
    api("/sources", { kind: "note", key, raw: "event", at: from });
  const ids = [];
  for (let i = 0; i < 20; i++) ids.push((await add("event-" + i)).id);
  const full = await api("/briefing", window);
  assert.equal(full.more, false);
  assert.deepEqual(
    full.items.map((item) => item.source_id),
    ids,
  );
  await add("overflow");
  assert.deepEqual(await api("/briefing", window), {
    items: full.items,
    more: true,
  });
});

test("briefing counts only overlapping deferred calendar sources and restores them after retry", async (t) => {
  const api = await archive(t).start();
  const before = "2025-04-01T11:30:00Z";
  const overlap = {
    key: "overlap",
    at: before,
    until: "2025-04-01T12:00:00.001Z",
    raw: "Private event",
  };
  const point = { key: "point", at: from, raw: "Calendar entry" };
  await defer(api, [{ ...point, raw: "Mail" }], {
    ...calendar,
    provider: "gmail",
  });
  const mail = await api("/briefing", window);
  assert.deepEqual(
    mail.items.map((item) => item.body),
    ["Mail"],
  );
  const { checkpoint } = await defer(api, [
    overlap,
    point,
    { ...point, key: "ended", at: before, until: from },
    { ...point, key: "late", at: until },
    { ...point, key: "early", at: before },
  ]);
  assert.deepEqual(await api("/briefing", window), { ...mail, deferred: 2 });
  const retry = (item) =>
    api("/sync/retry", { ...calendar, expected: checkpoint, items: [item] });
  await retry(overlap);
  const partial = await api("/briefing", window);
  assert.equal(partial.deferred, 1);
  assert.deepEqual(
    partial.items.map((item) => item.body),
    [overlap.raw, "Mail"],
  );
  await retry({ ...point, at: until });
  assert.deepEqual(await api("/briefing", window), {
    items: partial.items,
    more: false,
  });
});

test("scheduled briefing withholds the same deferred events without redelivery", async (t) => {
  const api = await archive(t).start();
  const now = Date.now();
  const active = {
    from: new Date(now - 3_600_000).toISOString(),
    until: new Date(now + 3_600_000).toISOString(),
  };
  const due = { ...active, at: active.from };
  const item = { key: "trip", at: active.from, raw: "Private itinerary" };
  await api("/sources", { kind: "note", ...item, raw: "Note" });
  const note = await api("/briefing", active);
  assert.equal(note.items.length, 1);
  const { checkpoint } = await defer(api, [item]);
  assert.deepEqual(await api("/briefing/due", due), {
    ready: true,
    briefing: { ...note, deferred: 1 },
  });
  await api("/sync/retry", {
    ...calendar,
    expected: checkpoint,
    items: [item],
  });
  assert.deepEqual(await api("/briefing/due", due), { ready: false });
  const restored = await api("/briefing", active);
  assert.deepEqual(
    restored.items.map((entry) => entry.body),
    ["Note", item.raw],
  );
  assert.equal(restored.deferred, undefined);
});

test("a deferred event does not take a briefing slot or signal overflow", async (t) => {
  const api = await archive(t).start();
  await defer(api, [{ key: "trip", at: from, raw: "Private itinerary" }]);
  assert.deepEqual(await api("/briefing", window), {
    items: [],
    more: false,
    deferred: 1,
  });
  const ids = [];
  for (let i = 0; i < 20; i++) {
    const { id } = await api("/sources", {
      kind: "note",
      key: "event-" + i,
      at: from,
      raw: "Note",
    });
    ids.push(id);
  }
  const page = await api("/briefing", window);
  assert.equal(page.deferred, 1);
  assert.equal(page.more, false);
  assert.deepEqual(
    page.items.map((item) => item.source_id),
    ids,
  );
});
