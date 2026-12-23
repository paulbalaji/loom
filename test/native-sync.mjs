import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { archive, reader } from "./service-fixture.mjs";

const gmail = { provider: "gmail", account: "synthetic@example.test" };
const calendar = { ...gmail, provider: "calendar" };
const item = {
  key: "item_OR7",
  raw: "Cedar pier.",
  title: "Trip",
  entities: ["Ada"],
  at: "2025-06-01T12:00:00Z",
};
const changed = { ...item, raw: "Willow wharf." };
const page = { ...gmail, items: [item] };
const hash = (value) => createHash("sha256").update(value).digest("hex");
const key = "loom-sync:gmail:" + hash(gmail.account) + ":" + hash(item.key);
const failed = { key: item.key, reason: "oversize" };
const queued = { ...gmail, items: [], deferred: [failed] };

test("owner page replay survives a crash and preserves A to B to A history", async (t) => {
  const db = archive(t);
  let api = await db.start();
  const sync = (expected, items) =>
    api("/sync/page", { ...gmail, expected, items });
  const find = async (query) => (await api("/search", query)).hits;
  await api("/sync/page", page, 401, reader);
  await api("/sync/state", gmail, 401, reader);
  assert.deepEqual(await api("/sync/state", gmail), { checkpoint: null });
  const first = await sync(null, [item]);
  assert.match(first.checkpoint, /^[a-f0-9]{64}$/);
  assert.equal(first.inserted, 1);
  await db.crash();
  api = await db.start();
  assert.deepEqual(await api("/sync/state", gmail), {
    checkpoint: first.checkpoint,
  });
  assert.deepEqual(await api("/sync/page", page), {
    ...first,
    inserted: 0,
    replayed: true,
  });
  const [a] = await find({ q: "Cedar", entity: "ada" });
  assert.equal(a.source_key, key);
  assert.equal(a.kind, "document");
  const saved = await api("/sources/" + a.source_id);
  assert.equal(saved.original.revision, first.checkpoint);
  for (const secret of [item.key, gmail.account])
    assert.ok(!JSON.stringify(saved).includes(secret));
  await api("/sources", { kind: "document", key, raw: "Override" }, 400);
  const unchanged = await sync(first.checkpoint, [item]);
  assert.equal(unchanged.inserted, 0);
  assert.equal(unchanged.replayed, false);
  const second = await sync(unchanged.checkpoint, [changed]);
  await api("/sync/page", page, 409);
  await api("/sync/page", { ...page, expected: unchanged.checkpoint }, 409);
  assert.deepEqual(await find({ q: "Cedar" }), []);
  const [b] = await find({ q: "Willow" });
  const third = await sync(second.checkpoint, [item]);
  assert.equal(third.inserted, 1);
  const [latest] = await find({});
  assert.equal(latest.body, item.raw);
  assert.notEqual(latest.source_id, a.source_id);
  assert.equal((await find({ asOf: a.recorded_at }))[0].source_id, a.source_id);
  assert.equal((await find({ asOf: b.recorded_at }))[0].source_id, b.source_id);
});

test("provider and account scopes isolate checkpoints and durable forget exclusions", async (t) => {
  const db = archive(t);
  let api = await db.start();
  const { checkpoint } = await api("/sync/page", page);
  const other = { ...gmail, account: "other@example.test" };
  for (const binding of [other, calendar]) {
    await api(
      "/sync/page",
      { ...binding, expected: checkpoint, items: [item] },
      409,
    );
    const result = await api("/sync/page", {
      ...binding,
      items: [{ ...item, until: "2025-06-01T13:00:00Z" }],
    });
    assert.equal(result.inserted, 1);
  }
  const target = { kind: "document", key };
  const { confirm } = await api("/forget", target);
  await api("/forget", { ...target, confirm });
  await db.crash();
  api = await db.start();
  const next = await api("/sync/page", {
    ...gmail,
    expected: checkpoint,
    items: [changed, { ...item, key: "new" }],
  });
  assert.equal(next.excluded, 1);
  assert.equal(next.inserted, 1);
  const { hits } = await api("/search", { q: "Cedar" });
  assert.deepEqual(
    hits.map((hit) => hit.source_key).sort(),
    [
      "loom-sync:gmail:" + hash(other.account) + ":" + hash(item.key),
      "loom-sync:calendar:" + hash(calendar.account) + ":" + hash(item.key),
      "loom-sync:gmail:" + hash(gmail.account) + ":" + hash("new"),
    ].sort(),
  );
  assert.deepEqual((await api("/search", { q: "Willow" })).hits, []);
});

test("strict page validation and late errors leave both index and checkpoint unchanged", async (t) => {
  const db = archive(t);
  let api = await db.start();
  for (const invalid of [
    { account: " " },
    { provider: "mail" },
    { expected: "bad" },
    { items: [item, item] },
    { deferred: [failed] },
    { deferred: [{ key: "other", reason: "invalid" }] },
    {
      deferred: Array.from({ length: 10 }, (_, i) => ({
        ...failed,
        key: String(i),
      })),
    },
    { items: [item, { ...item, key: "bad key" }] },
    { items: [item, { ...item, key: "b", raw: " " }] },
    { items: [{ ...item, account: "other" }] },
    { items: [{ ...item, raw: [65] }] },
    {
      items: Array.from({ length: 11 }, (_, i) => ({
        ...item,
        key: String(i),
      })),
    },
  ])
    await api("/sync/page", { ...page, ...invalid }, 400);
  assert.deepEqual((await api("/search", {})).hits, []);
  const first = await api("/sync/page", page);
  await db.crash();
  const disk = new DatabaseSync(db.file);
  try {
    disk.exec(
      "CREATE TRIGGER fail_checkpoint BEFORE UPDATE ON sync_state BEGIN SELECT RAISE(ABORT,'synthetic failure'); END",
    );
  } finally {
    disk.close();
  }
  api = await db.start();
  await api(
    "/sync/page",
    {
      ...gmail,
      expected: first.checkpoint,
      items: [changed, { ...item, key: "other" }],
      deferred: [{ ...failed, key: "third" }],
    },
    500,
  );
  assert.deepEqual(await api("/sync/state", gmail), {
    checkpoint: first.checkpoint,
  });
  assert.deepEqual((await api("/sync/deferred", gmail)).items, []);
  assert.deepEqual(
    (await api("/search", {})).hits.map((h) => h.body),
    [item.raw],
  );
});

test("deferred updates keep the last good version until a guarded retry succeeds", async (t) => {
  const db = archive(t);
  let api = await db.start();
  const first = await api("/sync/page", page);
  const again = { ...queued, expected: first.checkpoint };
  const second = await api("/sync/page", again);
  assert.equal((await api("/sync/page", again)).replayed, true);
  const { checkpoint } = await api("/sync/page", {
    ...queued,
    expected: second.checkpoint,
    deferred: [{ ...failed, reason: "unreadable" }],
  });
  await db.crash();
  api = await db.start();
  const retry = { ...gmail, expected: checkpoint, items: [changed] };
  await api("/sync/deferred", gmail, 401, reader);
  await api("/sync/retry", retry, 401, reader);
  await api("/sync/retry", page, 400);
  await api("/sync/retry", { ...retry, expected: second.checkpoint }, 409);
  await api("/sync/retry", { ...retry, items: [{ ...item, raw: " " }] }, 400);
  assert.deepEqual((await api("/sync/deferred", calendar)).items, []);
  assert.deepEqual((await api("/sync/deferred", gmail)).items, [
    { key: item.key, source_key: key, reason: "unreadable", attempts: 2 },
  ]);
  assert.equal((await api("/search", {})).hits[0].body, item.raw);
  assert.equal((await api("/sync/retry", retry)).inserted, 1);
  await api("/sync/retry", retry, 409);
  assert.deepEqual(await api("/sync/state", gmail), { checkpoint });
  assert.deepEqual((await api("/sync/deferred", gmail)).items, []);
  assert.equal((await api("/search", {})).hits[0].body, changed.raw);
});

test("forget a pending-only item without letting a later page requeue it", async (t) => {
  const api = await archive(t).start();
  const { checkpoint } = await api("/sync/page", queued);
  const [row] = (await api("/sync/deferred", gmail)).items;
  const target = { kind: "document", key: row.source_key };
  const preview = await api("/forget", target);
  assert.equal(preview.versions, 0);
  assert.equal(preview.deferred, true);
  assert.deepEqual(
    await api("/forget", { ...target, confirm: preview.confirm }),
    { deleted: true, versions: 0 },
  );
  assert.equal(
    (await api("/sync/page", { ...queued, expected: checkpoint })).excluded,
    1,
  );
  assert.deepEqual((await api("/sync/deferred", gmail)).items, []);
});

test("a full deferred queue rolls back the whole page until an item resolves", async (t) => {
  const api = await archive(t).start();
  let expected = null;
  for (let i = 0; i < 1000; i += 10) {
    const deferred = Array.from({ length: 10 }, (_, j) => ({
      ...failed,
      key: String(i + j),
    }));
    expected = (await api("/sync/page", { ...queued, expected, deferred }))
      .checkpoint;
  }
  const overflow = { ...queued, expected, items: [{ ...item, key: "late" }] };
  await api("/sync/page", overflow, 409);
  assert.deepEqual((await api("/search", {})).hits, []);
  assert.deepEqual(await api("/sync/state", gmail), { checkpoint: expected });
  await api("/sync/page", { ...overflow, items: [{ ...item, key: "0" }] });
  const { items } = await api("/sync/deferred", gmail);
  assert.equal(items.length, 1000);
  assert.ok(!items.some((row) => row.key === "0"));
  assert.ok(items.some((row) => row.key === item.key));
});
