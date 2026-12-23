import assert from "node:assert/strict";
import { test } from "node:test";
import { convertV4MiniflareOptions } from "miniflare";
import { createTestWorker, reader } from "./worker.mjs";

const key = "loom-sync:gmail:" + "a".repeat(64) + ":" + "b".repeat(64);
const email = { kind: "email", key };
const enqueue = (db) =>
  db
    .prepare(
      `
  INSERT INTO sync_deferred(source_key,remote_id,reason,attempts,updated_at)
  VALUES(?,'private-id','oversized',1,'now')
  ON CONFLICT(source_key) DO UPDATE SET attempts=attempts+1
  RETURNING slot
`,
    )
    .bind(key)
    .first("slot");

test("the deferred limit permits retries, and exclusions also block racing inserts", async (t) => {
  const { mf, db } = await createTestWorker();
  t.after(() => mf.dispose());
  const slot = await enqueue(db);
  await db
    .prepare(
      `
    WITH RECURSIVE entries(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM entries WHERE n<99)
    INSERT INTO sync_deferred(source_key,remote_id,reason,attempts,updated_at)
    SELECT 'item-'||n,'id-'||n,'transient',1,'now' FROM entries
  `,
    )
    .run();
  assert.equal(await enqueue(db), slot);
  await assert.rejects(
    db
      .prepare(
        "INSERT INTO sync_deferred(source_key,remote_id,reason,attempts,updated_at) VALUES('extra','id','malformed',1,'now')",
      )
      .run(),
    /Deferred queue full/,
  );
  await db.prepare("INSERT INTO sync_exclusions VALUES(?)").bind(key).run();
  await assert.rejects(enqueue(db), /Excluded source/);
  assert.equal(
    await db.prepare("SELECT count(*) n FROM sync_deferred").first("n"),
    99,
  );
});

test("forgetting a deferred-only email checks both slot and attempt without printing identifiers", async (t) => {
  const { mf, db, api } = await createTestWorker();
  t.after(() => mf.dispose());
  const slot = await enqueue(db);
  await api("/forget", { slot }, 401, reader);
  await api("/forget", { ...email, slot }, 400);
  await api("/forget", { slot: 0 }, 400);
  await api("/forget", { kind: "note", key }, 404);
  const preview = await api("/forget", { slot });
  assert.deepEqual(preview, {
    slot,
    versions: 0,
    claims: 0,
    turns: 0,
    replies: 0,
    confirm: preview.confirm,
  });
  assert.equal((await api("/forget", email)).confirm, preview.confirm);
  await enqueue(db);
  await api("/forget", { slot, confirm: preview.confirm }, 409);
  await db.prepare("DELETE FROM sync_deferred WHERE slot=?").bind(slot).run();
  const next = await enqueue(db);
  assert.notEqual(next, slot);
  await api("/forget", { ...email, confirm: preview.confirm }, 409);
  await api("/forget", { slot }, 404);
  const { confirm } = await api("/forget", { slot: next });
  assert.deepEqual(await api("/forget", { slot: next, confirm }), {
    deleted: true,
    versions: 0,
  });
  assert.equal(await db.prepare("SELECT * FROM sync_deferred").first(), null);
  await assert.rejects(enqueue(db), /Excluded source/);
  await assert.rejects(
    db
      .prepare(
        "INSERT INTO sources(id,kind,source_key,recorded_at) VALUES('later','email',?,'now')",
      )
      .bind(key)
      .run(),
    /Excluded source/,
  );
});

test("erasing a slot includes earlier versions and resumes original cleanup by slot", async (t) => {
  const { mf, db, api, options } = await createTestWorker();
  t.after(() => mf.dispose());
  const ids = ["1".repeat(64), "2".repeat(64)];
  const bucket = await mf.getR2Bucket("ORIGINALS");
  for (const id of ids) await bucket.put(id, "synthetic");
  await db
    .prepare(
      `
    INSERT INTO sources(id,kind,source_key,recorded_at,superseded_at)
    VALUES(?,'email',?,'first','second'),(?,'email',?,'second',NULL)
  `,
    )
    .bind(ids[0], key, ids[1], key)
    .run();
  const old = await api("/forget", email);
  const slot = await enqueue(db);
  await api("/forget", { ...email, confirm: old.confirm }, 409);
  const { confirm, versions } = await api("/forget", { slot });
  assert.equal(versions, 2);
  await mf.setOptions(convertV4MiniflareOptions({ ...options, r2Buckets: [] }));
  await api("/forget", { slot, confirm }, 503);
  assert.deepEqual(await api("/forget", { slot }), {
    slot,
    confirm,
    pending: true,
    versions: 2,
  });
  assert.equal((await api("/forget", email)).confirm, confirm);
  await mf.setOptions(convertV4MiniflareOptions(options));
  const restored = await mf.getD1Database("DB");
  assert.equal(await restored.prepare("SELECT * FROM sources").first(), null);
  assert.equal(
    await restored.prepare("SELECT * FROM sync_deferred").first(),
    null,
  );
  await assert.rejects(enqueue(restored), /Excluded source/);
  const originals = await mf.getR2Bucket("ORIGINALS");
  for (const id of ids) assert.ok(await originals.head(id));
  assert.deepEqual(await api("/forget", { slot, confirm }), {
    deleted: true,
    versions: 2,
  });
  for (const id of ids) assert.equal(await originals.head(id), null);
  await api("/forget", { slot }, 404);
});
