import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { writeSnapshot } from "./search-snapshot.mjs";
import { forget, openWriter, replace, transaction } from "./update-archive.mjs";

function archive(t) {
  const dir = mkdtempSync(join(tmpdir(), "loom-writer-"));
  const path = join(dir, "archive.sqlite");
  let db;
  t.after(() => {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  writeSnapshot(path, { sources: [], passages: [], identities: [] }, new Map());
  db = openWriter(path);
  return db;
}

const first = { key: "venue", raw: "Saffron", at: "2025-03-10T08:00:00.000Z" };
const edit = { key: "venue", raw: "Copper", at: "2025-03-11T08:00:00.000Z" };

test("note edits preserve originals and forgetting removes every version and its index", (t) => {
  const db = archive(t);
  assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
  assert.equal(db.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
  assert.ok(db.prepare("PRAGMA busy_timeout").get().timeout > 0);
  const old = replace(db, first);
  const current = replace(db, edit);
  assert.deepEqual(replace(db, first), old);
  const versions = db
    .prepare("SELECT id,superseded_at FROM sources ORDER BY recorded_at")
    .all();
  assert.deepEqual(
    versions.map((v) => [v.id, v.superseded_at]),
    [
      [old.id, edit.at],
      [current.id, null],
    ],
  );
  const blob = JSON.stringify({ kind: "note", ...edit, entities: [] });
  assert.equal(
    db.prepare("SELECT blob FROM originals WHERE id=?").get(current.id).blob,
    blob,
  );
  assert.equal(createHash("sha256").update(blob).digest("hex"), current.id);
  assert.deepEqual(
    {
      ...db.prepare("SELECT * FROM passages WHERE id=?").get(current.passageId),
    },
    {
      id: current.passageId,
      source_id: current.id,
      ordinal: 0,
      title: edit.key,
      body: edit.raw,
      entities: "[]",
      starts: edit.at,
      ends: null,
      embedding: null,
      model: null,
    },
  );
  const indexed = () =>
    db
      .prepare(
        "SELECT rowid FROM fulltext WHERE fulltext MATCH 'Copper OR Saffron' ORDER BY rowid",
      )
      .all()
      .map((row) => row.rowid);
  assert.deepEqual(indexed(), [old.passageId, current.passageId]);
  const kept = replace(db, { ...edit, key: "other", raw: "Silver" });
  assert.equal(forget(db, edit.key), 2);
  assert.deepEqual(indexed(), []);
  for (const sql of [
    "SELECT id FROM sources",
    "SELECT id FROM originals",
    "SELECT source_id AS id FROM passages",
  ])
    assert.deepEqual(
      db
        .prepare(sql)
        .all()
        .map((row) => row.id),
      [kept.id],
    );
});

test("a failed passage insert rolls back supersession, original and index changes", (t) => {
  const db = archive(t);
  const old = replace(db, first);
  db.exec(`CREATE TEMP TRIGGER fail_edit AFTER INSERT ON passages
    BEGIN SELECT raise(FAIL,'injected failure'); END;`);
  assert.throws(() => replace(db, edit), /injected failure/);
  assert.equal(db.isTransaction, false);
  const versions = db.prepare("SELECT id,superseded_at FROM sources").all();
  assert.deepEqual(
    versions.map((v) => [v.id, v.superseded_at]),
    [[old.id, null]],
  );
  assert.equal(db.prepare("SELECT count(*) AS n FROM originals").get().n, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM passages").get().n, 1);
  assert.equal(db.prepare("SELECT body FROM fulltext").get().body, first.raw);
  db.exec("DROP TRIGGER fail_edit");
  assert.equal(replace(db, edit).passageId, old.passageId + 1);
  assert.throws(() => transaction(db, async () => {}), /synchronous/);
  assert.equal(db.isTransaction, false);
});
