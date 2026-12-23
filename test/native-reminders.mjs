import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { archive, owner, reader } from "./service-fixture.mjs";

const due = "2024-02-29T12:00:00.000Z";
const future = "2099-01-01T00:00:00.123Z";
const reminder = { id: "Trip_3.tickets-1", due, body: "Collect Cedar tickets" };
const target = { id: reminder.id };
const empty = { items: [], next: null };
const list = "/reminders/list";
const status = "/reminders/status";
const cancel = "/reminders/cancel";
const event = "/reminders/event";
const calendar = { provider: "calendar", account: "example@example.test" };
const meeting = {
  key: "meeting",
  title: "Cedar trip",
  raw: "Private itinerary",
  at: "2024-03-01T00:05:00.123Z",
};

test("only the owner can schedule, inspect or dismiss private reminders", async (t) => {
  const manager = "manage".repeat(7);
  const api = await archive(t).start({
    LOOM_WORKSPACE: "1",
    LOOM_MANAGE_TOKEN: manager,
  });
  await api("/reminders", reminder);
  for (const [path, body] of [
    ["/reminders", reminder],
    [event, { ...target, source_id: "0".repeat(64), minutes: 0 }],
    [status, target],
    [list, {}],
    ["/inbox", {}],
    ["/ack", target],
    [cancel, target],
  ]) {
    for (const token of [null, reader]) await api(path, body, 401, token);
    const response = await fetch(api.url + path, {
      method: "POST",
      headers: {
        origin: api.url,
        "x-loom-workspace": "1",
        authorization: "Bearer " + manager,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 401, path);
    await response.json();
  }
  assert.deepEqual(
    (await api("/search", { q: "Cedar" }, 200, reader)).hits,
    [],
  );
  assert.deepEqual((await api("/threads/list", {})).threads, []);
  assert.deepEqual((await api("/activity", {})).items, []);
  assert.deepEqual((await api("/inbox", {})).items, [
    { ...reminder, ready: true },
  ]);
});

test("invalid requests and client clocks cannot create reminders or advance delivery", async (t) => {
  const api = await archive(t).start();
  for (const id of [
    undefined,
    "",
    "-start",
    "a/b",
    "a b",
    "é",
    "a".repeat(65),
    42,
  ]) {
    await api("/reminders", { ...reminder, id }, 400);
    await api("/ack", { id }, 400);
    await api(cancel, { id }, 400);
    await api(status, { id }, 400);
    if (id !== undefined) await api(list, { after: id }, 400);
  }
  for (const body of [undefined, "", " \r\n\t", "a\0b", "é".repeat(2001), [65]])
    await api("/reminders", { ...reminder, body }, 400);
  for (const due of [
    undefined,
    "2025-02-29T12:00:00Z",
    "2026-01-01T00:00:00+00:00",
    "2026-01-01T00:00:00.12Z",
    123,
  ])
    await api("/reminders", { ...reminder, due }, 400);
  assert.deepEqual(await api(list, {}), empty);
  for (const path of ["/ack", cancel, status]) await api(path, target, 404);
  const pending = { id: "a".repeat(64), due: future, body: "é".repeat(2000) };
  await api("/reminders", pending);
  await api(status, { id: pending.id, now: future }, 400);
  assert.deepEqual(await api(status, { id: pending.id }), {
    id: pending.id,
    due: future,
    state: "pending",
    ready: false,
  });
  await api("/inbox", { now: future }, 400);
  await api("/ack", { id: pending.id, now: future }, 400);
  await api("/ack", { id: pending.id }, 409);
  assert.deepEqual(await api("/inbox", {}), empty);
  assert.deepEqual((await api(list, {})).items, [{ ...pending, ready: false }]);
  assert.deepEqual(await api(cancel, { id: pending.id }), {
    id: pending.id,
    state: "cancelled",
  });
  assert.deepEqual(await api(list, {}), empty);
});

test("overdue reminders survive downtime and concurrent reads until explicitly acknowledged", async (t) => {
  const service = archive(t);
  const api = await service.start();
  const at = Date.now() + 100;
  const pending = { ...reminder, due: new Date(at).toISOString() };
  await api("/reminders", pending);
  await service.crash();
  if (Date.now() <= at) await delay(at - Date.now() + 10);
  const restarted = await service.start();
  const results = await Promise.all(
    Array.from({ length: 4 }, () => restarted("/inbox", {})),
  );
  for (const result of results)
    assert.deepEqual(result, {
      items: [{ ...pending, ready: true }],
      next: null,
    });
  await restarted("/ack", target);
  assert.deepEqual(await restarted(status, target), {
    ...target,
    due: pending.due,
    state: "acknowledged",
    ready: false,
  });
  assert.deepEqual(await restarted("/inbox", {}), empty);
});

test("create retries and competing dismissals preserve one outcome and clear the body", async (t) => {
  const service = archive(t);
  const api = await service.start();
  const receipt = { ...target, due };
  const created = await Promise.all([
    api("/reminders", reminder),
    api("/reminders", { ...reminder, due: due.replace(".000Z", "Z") }),
  ]);
  assert.deepEqual(created, [receipt, receipt]);
  assert.equal((await api(list, {})).items.length, 1);
  await api("/reminders", { ...reminder, due: future }, 409);
  await api("/reminders", { ...reminder, body: "different" }, 409);
  const paths = ["/ack", cancel];
  const responses = await Promise.all(
    paths.map((path) =>
      fetch(api.url + path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + owner,
        },
        body: JSON.stringify(target),
      }),
    ),
  );
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 409]);
  const winner = responses.findIndex((r) => r.ok);
  const state = winner === 0 ? "acknowledged" : "cancelled";
  assert.deepEqual(await responses[winner].json(), { ...target, state });
  await responses[1 - winner].json();
  await service.crash();
  const db = new DatabaseSync(service.file, { readOnly: true });
  try {
    assert.equal(
      db.prepare("SELECT body FROM reminders WHERE id=?").get(target.id).body,
      null,
    );
  } finally {
    db.close();
  }
  const restarted = await service.start();
  assert.deepEqual(await restarted(paths[winner], target), {
    ...target,
    state,
  });
  await restarted(paths[1 - winner], target, 409);
  assert.deepEqual(await restarted("/reminders", reminder), receipt);
  assert.deepEqual(await restarted(status, target), {
    ...receipt,
    state,
    ready: false,
  });
  await restarted("/reminders", { ...reminder, body: "different" }, 409);
  assert.deepEqual(await restarted(list, {}), empty);
});

test("both lists page by due then ID even after dismissing the cursor", async (t) => {
  const api = await archive(t).start();
  const pending = Array.from({ length: 11 }, (_, n) => ({
    ...reminder,
    id: "r" + String(n).padStart(2, "0"),
  }));
  pending.unshift({ ...reminder, id: "z", due: "2023-10-08T14:00:00.000Z" });
  pending.push({ ...reminder, id: "a", due: future });
  for (const row of pending.toReversed()) await api("/reminders", row);
  const items = pending.map((row) => ({ ...row, ready: row.due !== future }));
  const after = items[9].id;
  for (const path of [list, "/inbox"])
    assert.deepEqual(await api(path, {}), {
      items: items.slice(0, 10),
      next: after,
    });
  await api("/ack", { id: after });
  assert.deepEqual(await api(list, { after }), {
    items: items.slice(10),
    next: null,
  });
  assert.deepEqual(await api("/inbox", { after }), {
    items: items.slice(10, -1),
    next: null,
  });
  await api(cancel, { id: items[0].id });
  // Exactly ten due reminders remain. A future item must not produce another inbox page.
  const page = await api("/inbox", {});
  assert.equal(page.items.length, 10);
  assert.equal(page.next, null);
  assert.ok((await api(list, {})).next);
});

test("event reminders require a calendar start and an integer lead of at most a week", async (t) => {
  const api = await archive(t).start();
  const missing = { ...target, source_id: "0".repeat(64), minutes: 0 };
  await api(event, missing, 404);
  const { id } = await api("/sources", {
    kind: "document",
    ...meeting,
    raw: "Local",
  });
  await api(event, { ...missing, source_id: id }, 404);
  await api("/sync/page", {
    ...calendar,
    items: [meeting, { key: "undated", raw: "Undated", title: "No start" }],
  });
  const lookup = async (q) => (await api("/search", { q })).hits[0].source_id;
  await api(event, { ...missing, source_id: await lookup("Undated") }, 404);
  const source_id = await lookup("itinerary");
  const request = { ...target, source_id, minutes: 0 };
  for (const minutes of [undefined, null, "1", -1, 1.5, 10081])
    await api(event, { ...request, minutes }, 400);
  for (const change of [
    { id: "bad id" },
    { source_id: undefined },
    { source_id: "x".repeat(64) },
    { body: "override" },
    { due },
  ])
    await api(event, { ...request, ...change }, 400);
  assert.deepEqual(await api(list, {}), empty);
  assert.deepEqual(await api(event, request), { ...target, due: meeting.at });
  assert.deepEqual(
    await api(event, { ...request, id: "week", minutes: 10080 }),
    {
      id: "week",
      due: "2024-02-23T00:05:00.123Z",
    },
  );
});

test("calendar retries preserve exact provenance across restart, edits and removal", async (t) => {
  const service = archive(t);
  let api = await service.start();
  const page = { ...calendar, items: [meeting] };
  const first = await api("/sync/page", page);
  const current = async () => (await api("/search", {})).hits[0].source_id;
  const source_id = await current();
  const request = { ...target, source_id, minutes: 15 };
  const receipt = { ...target, due: "2024-02-29T23:50:00.123Z" };
  const plain = { ...receipt, body: "Calendar: Cedar trip" };
  assert.deepEqual(await api(event, request), receipt);
  await api(event, { ...request, minutes: 14 }, 409);
  await api("/reminders", plain, 409);
  const ordinary = { ...plain, id: "ordinary" };
  await api("/reminders", ordinary);
  await api(event, { ...request, id: ordinary.id }, 409);
  const unchanged = await api("/sync/page", {
    ...page,
    expected: first.checkpoint,
  });
  assert.equal(unchanged.inserted, 0);
  await service.crash();
  api = await service.start();
  assert.deepEqual(await api(event, request), receipt);
  assert.deepEqual(await api(status, target), {
    ...receipt,
    source_id,
    state: "pending",
    ready: true,
  });
  for (const path of [list, "/inbox"])
    assert.deepEqual((await api(path, {})).items, [
      { ...plain, source_id, ready: true },
      { ...ordinary, ready: true },
    ]);

  const changed = await api("/sync/page", {
    ...calendar,
    expected: unchanged.checkpoint,
    items: [{ ...meeting, raw: "Changed itinerary" }],
  });
  await api(event, { ...request, id: "stale" }, 409);
  assert.deepEqual(await api(event, request), receipt);
  await api(event, { ...request, minutes: 14 }, 409);
  assert.deepEqual(await api(status, target), {
    ...receipt,
    source_id,
    state: "cancelled",
    ready: false,
  });
  const replacement = { ...request, source_id: await current() };
  assert.notEqual(replacement.source_id, source_id);
  await api(event, replacement, 409);
  await api(event, { ...replacement, id: "updated" });
  const removed = await api("/sync/page", {
    ...calendar,
    expected: changed.checkpoint,
    items: [],
    removed: [meeting.key],
  });
  assert.deepEqual(await api(event, { ...replacement, id: "updated" }), {
    ...receipt,
    id: "updated",
  });
  assert.deepEqual(await api(status, { id: "updated" }), {
    id: "updated",
    due: receipt.due,
    source_id: replacement.source_id,
    state: "cancelled",
    ready: false,
  });
  assert.deepEqual((await api("/inbox", {})).items, [
    { ...ordinary, ready: true },
  ]);
  await api("/sync/page", { ...page, expected: removed.checkpoint });
  const reinstated = await current();
  assert.notEqual(reinstated, source_id);
  assert.equal((await api(status, target)).state, "cancelled");
  await api(event, { ...request, id: "again", source_id: reinstated });
  const selector = {
    kind: "document",
    key: (await api("/search", {})).hits[0].source_key,
  };
  const preview = await api("/forget", selector);
  assert.equal(preview.versions, 3);
  assert.equal(preview.reminders, 3);
  await api("/forget", { ...selector, confirm: preview.confirm });
  for (const id of [target.id, "updated", "again"])
    await api(status, { id }, 404);
});

test("an unreadable update pauses delivery until sync confirms the same event", async (t) => {
  const api = await archive(t).start();
  const page = { ...calendar, items: [{ ...meeting, title: undefined }] };
  const first = await api("/sync/page", page);
  const { source_id } = (await api("/activity", {})).items[0];
  const request = { ...target, source_id, minutes: 5 };
  const receipt = await api(event, request);
  assert.equal(
    (await api("/inbox", {})).items[0].body,
    "Calendar: Untitled event",
  );
  const deferred = await api("/sync/page", {
    ...calendar,
    expected: first.checkpoint,
    items: [],
    deferred: [{ key: meeting.key, reason: "unreadable" }],
  });
  assert.deepEqual(await api("/inbox", {}), empty);
  assert.equal((await api(list, {})).items[0].ready, false);
  assert.equal((await api(status, target)).ready, false);
  await api("/ack", target, 409);
  await api(event, { ...request, id: "new" }, 409);
  assert.deepEqual(await api(event, request), receipt);
  await api("/sync/retry", { ...page, expected: deferred.checkpoint });
  assert.equal((await api("/inbox", {})).items[0].ready, true);
  await api("/ack", target);
  await api("/sync/page", {
    ...calendar,
    expected: deferred.checkpoint,
    items: [],
    removed: [meeting.key],
  });
  assert.equal((await api(status, target)).state, "acknowledged");
  assert.deepEqual(await api(event, request), receipt);
});

test("forget invalidates a stale preview and erases pending and dismissed calendar reminders", async (t) => {
  const api = await archive(t).start();
  await api("/sync/page", { ...calendar, items: [meeting] });
  const [hit] = (await api("/search", {})).hits;
  const selector = { kind: hit.kind, key: hit.source_key };
  const request = { ...target, source_id: hit.source_id, minutes: 5 };
  const receipt = await api(event, request);
  await api("/ack", target);
  assert.deepEqual(await api(event, request), receipt);
  assert.deepEqual(await api("/inbox", {}), empty);
  const preview = await api("/forget", selector);
  assert.equal(preview.reminders, 1);
  await api(event, { ...request, id: "second" });
  await api("/reminders", { ...reminder, id: "keep" });
  await api("/forget", { ...selector, confirm: preview.confirm }, 409);
  const next = await api("/forget", selector);
  await api(cancel, { id: "second" });
  await api("/forget", { ...selector, confirm: next.confirm }, 409);
  const { confirm, reminders } = await api("/forget", selector);
  assert.equal(reminders, 2);
  await api("/forget", { ...selector, confirm });
  for (const id of [target.id, "second"]) await api(status, { id }, 404);
  assert.deepEqual((await api(list, {})).items, [
    { ...reminder, id: "keep", ready: true },
  ]);
});
