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

test("only the owner can schedule, inspect or dismiss private reminders", async (t) => {
  const manager = "manage".repeat(7);
  const api = await archive(t).start({
    LOOM_WORKSPACE: "1",
    LOOM_MANAGE_TOKEN: manager,
  });
  await api("/reminders", reminder);
  for (const [path, body] of [
    ["/reminders", reminder],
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
