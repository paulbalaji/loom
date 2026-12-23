import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdtempDisposableSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { archive, note } from "../test/service-fixture.mjs";

const notes = 10_000;
const cli = resolve("scripts/native-backup.mjs");
const elapsed = (start) => Number((performance.now() - start).toFixed(3));

// The CLI checks original digests and the full-text index. Compare each
// single-passage note with the input that produced its write receipt.
function verifyReceipts(file, receipts) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const missing = new Map(receipts);
    for (const { id, body } of db
      .prepare(
        "SELECT s.id,p.body FROM sources s JOIN passages p ON p.source_id=s.id WHERE p.ordinal=0",
      )
      .iterate()) {
      assert.equal(body, missing.get(id));
      assert.ok(missing.delete(id));
    }
    assert.equal(missing.size, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM originals").get().n, notes);
    assert.equal(db.prepare("SELECT count(*) n FROM passages").get().n, notes);
  } finally {
    db.close();
  }
}

using keys = mkdtempDisposableSync(join(tmpdir(), "loom-keys-"));
using recovery = mkdtempDisposableSync(
  join(realpathSync(tmpdir()), "loom-recovery-"),
);
const service = archive();
try {
  const key = join(keys.path, "backup.key");
  writeFileSync(key, randomBytes(32), { mode: 0o600, flag: "wx" });
  const api = await service.start();
  const receipts = new Map();
  for (let i = 0; i < notes - 1; i++) {
    const raw = `Collect ticket${i} at Pine station.`;
    const { id } = await api("/sources", {
      kind: "note",
      key: "route" + i,
      raw,
    });
    receipts.set(id, raw);
  }

  const { id } = await api("/sources", note);
  receipts.set(id, note.raw);
  assert.equal(receipts.size, notes);
  const query = { q: "Cedar" };
  const [hit] = (await api("/search", query)).hits;
  assert.equal(hit.source_id, id);
  const thread = "trip";
  const { id: turnId } = await api("/threads/append", {
    thread,
    head: 0,
    question: "Where do we meet?",
    answer: "Cedar Pier",
    status: "answered",
    model: "fixture",
    citations: [{ source_id: id, ordinal: 0, quote: "Cedar Pier" }],
    inputs: [hit.id],
  });
  const history = await api("/threads/history", { thread });
  const reminder = {
    id: "meet",
    due: "2020-01-01T12:00:00.000Z",
    body: "Bring tickets",
  };
  await api("/reminders", reminder);

  const page = {
    provider: "gmail",
    account: "synthetic@example.test",
    items: [{ key: "discard", raw: "Willow wharf." }],
  };
  const { checkpoint } = await api("/sync/page", page);
  const [erase] = (await api("/search", { q: "Willow" })).hits;
  const target = { kind: erase.kind, key: erase.source_key };
  const { confirm } = await api("/forget", target);
  assert.equal((await api("/forget", { ...target, confirm })).deleted, true);
  await service.crash();

  const samples = [];
  for (let round = 1; round <= 3; round++) {
    const file = join(recovery.path, round + ".loom");
    const dir = join(recovery.path, "restore-" + round);
    const restored = join(dir, "archive.sqlite");
    function run(action, path) {
      execFileSync(process.execPath, [cli, action, file], {
        env: { LOOM_NATIVE_DIR: path, LOOM_BACKUP_KEY_FILE: key },
        timeout: 60_000,
      });
    }
    const start = performance.now();
    run("create", service.cwd);
    const createMs = elapsed(start);
    const restore = performance.now();
    run("restore", dir);
    const restoreMs = elapsed(restore);
    const recovered = await service.start({ LOOM_DB: restored });
    assert.deepEqual((await recovered("/search", query)).hits, [hit]);
    const restoreToSearchMs = elapsed(restore);

    const restoredBytes = statSync(restored).size;
    verifyReceipts(restored, receipts);
    assert.equal((await recovered("/sources/" + id)).original.raw, note.raw);
    assert.deepEqual(await recovered("/threads/history", { thread }), history);
    const evidence = await recovered("/threads/evidence", { thread, turnId });
    assert.equal(evidence.passages[0].body, note.raw);
    assert.deepEqual(
      evidence.passages[0].citations,
      history.turns[0].citations,
    );
    assert.deepEqual((await recovered("/inbox", {})).items, [
      { ...reminder, ready: true },
    ]);
    const sync = await recovered("/sync/page", {
      ...page,
      expected: checkpoint,
    });
    assert.equal(sync.excluded, 1);
    await recovered("/sources/" + erase.source_id, undefined, 404);
    assert.deepEqual((await recovered("/search", { q: "Willow" })).hits, []);
    const restoreToVerifiedMs = elapsed(restore);
    await service.crash();
    samples.push({
      round,
      backupBytes: statSync(file).size,
      restoredBytes,
      createMs,
      restoreMs,
      restoreToSearchMs,
      restoreToVerifiedMs,
    });
  }
  console.log(JSON.stringify({ node: process.version, notes, samples }));
} finally {
  await service.close();
}
