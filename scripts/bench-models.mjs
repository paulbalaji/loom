import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openModels } from "../test/model-index.mjs";
import { writeSnapshot } from "../test/search-snapshot.mjs";
import { openWriter, replace } from "../test/update-archive.mjs";

const count = 8192;
const dimensions = 768;
const batchSize = 128;

function verify(db, ids) {
  const rows = db
    .prepare(
      `
    SELECT generation, count(*) AS n, count(DISTINCT passage_id) AS passages,
      sum(length(embedding)) AS bytes
    FROM model_vectors GROUP BY generation ORDER BY generation`,
    )
    .all();
  assert.deepEqual(
    rows.map((r) => r.generation),
    ids,
  );
  for (const row of rows) {
    assert.equal(row.n, count);
    assert.equal(row.passages, count);
    assert.equal(
      row.bytes,
      count * dimensions * Float64Array.BYTES_PER_ELEMENT,
    );
  }
}

// Post-commit samples miss in-statement peaks and temporary VACUUM files.
// Live page bytes include indexes and slack within each non-freelist page.
function sample(db, path, phase) {
  const files = ["", "-wal", "-shm"].map((s) =>
    statSync(path + s, { throwIfNoEntry: false }),
  );
  const [main, wal, shm] = files.map((file) => file?.size ?? 0);
  const allocated = files.reduce(
    (total, f) => total + (f?.blocks ?? 0) * 512,
    0,
  );
  const { live } = db
    .prepare(
      `
    SELECT (page_count-freelist_count)*page_size AS live
    FROM pragma_page_count, pragma_freelist_count, pragma_page_size`,
    )
    .get();
  return { phase, main, wal, shm, total: main + wal + shm, allocated, live };
}

function checkpoint(db) {
  assert.equal(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get().busy, 0);
}

function build(models, name, onBatch) {
  const id = models.stage(name, dimensions);
  // Storage only. Use two distinct deterministic Float64 vectors.
  const v = Array.from({ length: dimensions }, (_, i) => Math.sin(i + id));
  let n = 0;
  for (let batch; (batch = models.batch(id, () => v, batchSize));) {
    n += batch;
    assert.ok(n <= count);
    onBatch(n);
  }
  assert.equal(n, count);
  models.activate(id);
  assert.equal(models.status().active, id);
  return id;
}

function seed(path) {
  writeSnapshot(path, { sources: [], passages: [], identities: [] }, new Map());
  const db = openWriter(path);
  try {
    for (let i = 0; i < count; i++) {
      replace(db, {
        key: "note-" + i,
        raw: "Synthetic note " + i,
        at: "2025-01-01T00:00:00.000Z",
      });
    }
    const id = build(openModels(db), "first", () => {});
    verify(db, [id]);
    checkpoint(db);
  } finally {
    db.close();
  }
}

function measure(path, pinned) {
  const db = openWriter(path);
  let reader;
  try {
    const models = openModels(db);
    const first = models.status().active;
    const snapshots = [];
    function record(phase) {
      snapshots.push(sample(db, path, phase));
    }
    function flush(phase) {
      // Capture the rewritten main file while its WAL still occupies space.
      assert.equal(db.prepare("PRAGMA wal_checkpoint(FULL)").get().busy, 0);
      record(phase + "-before-truncate");
      checkpoint(db);
      record(phase);
    }
    checkpoint(db);
    record("before");
    if (pinned) {
      reader = new DatabaseSync(path, { readOnly: true });
      reader.exec("BEGIN");
      verify(reader, [first]);
    }
    let peak;
    const second = build(models, "second", (n) => {
      const row = sample(db, path, "stage-" + n);
      if (!peak || row.total > peak.total) peak = row;
    });
    snapshots.push(peak);
    record("activated");
    verify(db, [first, second]);
    assert.equal(models.status().previous, first);
    if (reader) {
      verify(reader, [first]);
      reader.exec("ROLLBACK");
    }
    flush("both");
    models.discard(first);
    record("discard");
    verify(db, [second]);
    flush("released");
    db.exec("VACUUM");
    record("vacuum");
    flush("compacted");
    verify(db, [second]);
    console.log(
      JSON.stringify({
        pinned,
        count,
        dimensions,
        batchSize,
        sqlite: process.versions.sqlite,
        pageSize: db.prepare("PRAGMA page_size").get().page_size,
        walAutoCheckpoint: db.prepare("PRAGMA wal_autocheckpoint").get()
          .wal_autocheckpoint,
        unit: "bytes",
        snapshots,
      }),
    );
  } finally {
    reader?.close();
    db.close();
  }
}

const dir = mkdtempSync(join(tmpdir(), "loom-models-"));
try {
  const base = join(dir, "base.sqlite");
  seed(base);
  for (const pinned of [false, true]) {
    const path = join(dir, pinned ? "pinned.sqlite" : "normal.sqlite");
    copyFileSync(base, path);
    measure(path, pinned);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
