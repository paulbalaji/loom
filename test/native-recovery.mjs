import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { archive } from "./service-fixture.mjs";

function indexed(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db
      .prepare("SELECT passage_id FROM embeddings ORDER BY passage_id")
      .all()
      .map((row) => row.passage_id);
  } finally {
    db.close();
  }
}

test("native recovery keeps synced vectors, checkpoints and erasure exclusions together", async (t) => {
  const service = archive(t);
  const { cwd } = service;
  const binding = { provider: "gmail", account: "synthetic@example.test" };
  const page = {
    ...binding,
    deferred: [{ key: "retry", reason: "unreadable" }],
    items: [
      { key: "one", raw: "Cedar pier." },
      { key: "two", raw: "Willow wharf." },
    ],
  };
  let api = await service.start();
  const { checkpoint, inserted } = await api("/sync/page", page);
  assert.equal(inserted, 2);
  const [keep] = (await api("/search", { q: "Cedar" })).hits;
  const [erase] = (await api("/search", { q: "Willow" })).hits;
  const saved = await api("/sources/" + keep.source_id);
  const embedding = { model: "synthetic", vector: [1, 0] };
  for (const { source_id, ordinal } of [keep, erase])
    await api("/embeddings", { source_id, ordinal, ...embedding });
  assert.deepEqual(
    indexed(service.file),
    [keep.id, erase.id].sort((a, b) => a - b),
  );
  const target = { kind: erase.kind, key: erase.source_key };
  const { confirm } = await api("/forget", target);
  await api("/forget", { ...target, confirm });
  assert.deepEqual(indexed(service.file), [keep.id]);

  const key = join(cwd, "backup.key");
  const file = join(cwd, "recovery.loom");
  const recovered = join(cwd, "restored");
  writeFileSync(key, randomBytes(32), { mode: 0o600 });
  for (const [action, dir] of [
    ["create", cwd],
    ["restore", recovered],
  ])
    execFileSync(
      process.execPath,
      [resolve("scripts/native-backup.mjs"), action, file],
      {
        cwd,
        timeout: 10000,
        env: { LOOM_NATIVE_DIR: dir, LOOM_BACKUP_KEY_FILE: key },
      },
    );
  // Advance the live archive so reopening it by mistake cannot pass this test.
  await api("/sync/page", { ...binding, expected: checkpoint, items: [] });
  await service.crash();
  const restored = join(recovered, "archive.sqlite");
  api = await service.start({ LOOM_DB: restored });
  assert.deepEqual(indexed(restored), [keep.id]);
  assert.deepEqual(await api("/sync/state", binding), { checkpoint });
  const replay = await api("/sync/page", page);
  assert.equal(replay.replayed, true);
  assert.equal(replay.checkpoint, checkpoint);
  const { items: pending } = await api("/sync/deferred", binding);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].key, "retry");
  await api("/sync/retry", {
    ...binding,
    expected: checkpoint,
    items: [{ key: "retry", raw: "A recovered message." }],
  });
  assert.deepEqual((await api("/sync/deferred", binding)).items, []);
  // An unindexed third document distinguishes vector retrieval from browsing.
  const next = await api("/sync/page", {
    ...binding,
    expected: checkpoint,
    items: [...page.items, { key: "three", raw: "Oak quay." }],
  });
  assert.equal(next.excluded, 1);
  assert.equal(next.inserted, 1);
  assert.notEqual(next.checkpoint, checkpoint);
  assert.deepEqual(await api("/sync/state", binding), {
    checkpoint: next.checkpoint,
  });
  await api("/sources/" + erase.source_id, undefined, 404);
  assert.deepEqual((await api("/search", { q: "Willow" })).hits, []);
  assert.deepEqual(await api("/search", { embedding }), {
    semantic: "active",
    hits: [keep],
  });
  assert.deepEqual(await api("/sources/" + keep.source_id), saved);
});
