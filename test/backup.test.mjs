import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createTestWorker } from "./worker.mjs";

test("offline encrypted restore preserves citations, originals and aliases", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "loom-restore-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const src = join(dir, "src"),
    dst = join(dir, "dst");
  const key = join(dir, "key"),
    archive = join(dir, "archive");
  for (const cwd of [src, dst]) {
    mkdirSync(cwd);
    cpSync("wrangler.jsonc", join(cwd, "wrangler.jsonc"));
    cpSync("migrations", join(cwd, "migrations"), { recursive: true });
  }
  const worker = (cwd, migrate) =>
    createTestWorker(
      {
        resourcePersistencePath: join(cwd, ".wrangler/state/v3"),
        d1Databases: { DB: "00000000-0000-0000-0000-000000000000" },
        r2Buckets: { ORIGINALS: "loom-originals-local" },
      },
      { migrate },
    );
  function command(action, file, expected = 0, secret = key) {
    const result = spawnSync(
      process.execPath,
      [resolve("scripts/backup.mjs"), action, file],
      {
        cwd: action === "restore" ? dst : src,
        env: {
          ...process.env,
          LOOM_BACKUP_KEY_FILE: secret,
          WRANGLER_SEND_METRICS: "false",
        },
        encoding: "utf8",
      },
    );
    assert.equal(result.status, expected, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /Lochside/);
    return result.stderr;
  }
  const store = await worker(src, true);
  const note = {
    kind: "note",
    key: "ferry",
    raw: "Lochside pier 4",
    entities: ["Kay"],
  };
  let first, second, chat, reminder, followUp, originalApproval, claim;
  try {
    first = await store.api("/sources", note);
    second = await store.api("/sources", { ...note, raw: "Lochside pier 5" });
    claim = await store.api("/claims", {
      source_id: second.id,
      ordinal: 0,
      model: "example",
      text: "Ferry at pier 5",
      from: "2025-01-01T00:00:00Z",
    });
    await store.api("/claims/review", {
      id: claim.id,
      revision: 1,
      action: "approve",
    });
    await store.api("/identity", {
      entity: "kay@example.test",
      aliases: ["Kay"],
    });
    chat = await store.api("/chat", { message: "Where is Lochside?" });
    followUp = await store.api("/chat", { message: "And then?" });
    await store.db
      .prepare("UPDATE turns SET history_ids=? WHERE source_id=?")
      .bind(JSON.stringify([chat.id]), followUp.id)
      .run();
    reminder = await store.api("/reminders", {
      body: "Book ferry",
      due: "2020-01-01T00:00:00Z",
    });
    await store.db
      .prepare(
        "INSERT INTO replies(id,recipient,body,expires,state) VALUES (?, '111', 'Draft', '2099-01-01', 'pending')",
      )
      .bind(chat.id)
      .run();
    originalApproval = (await store.api("/inbox")).replies[0].id;
  } finally {
    await store.mf.dispose();
  }
  command("key", key);
  command("key", key, 1);
  command("create", archive);
  command("create", archive, 1);
  const bytes = readFileSync(archive);
  assert.equal(bytes.includes("Lochside"), false);
  const wrong = join(dir, "wrong");
  command("key", wrong);
  command("restore", archive, 1, wrong);
  const corrupt = join(dir, "corrupt");
  bytes[bytes.length - 1] ^= 1;
  writeFileSync(corrupt, bytes);
  command("restore", corrupt, 1);
  assert.equal(existsSync(join(dst, ".wrangler/state")), false);
  command("restore", archive);
  command("restore", archive, 1);
  const restored = await worker(dst, false);
  try {
    assert.equal(
      (await restored.api("/sources/" + first.id)).original.raw,
      note.raw,
    );
    const hits = (
      await restored.api("/search", {
        q: "Lochside",
        entity: "kay@example.test",
      })
    ).hits;
    assert.equal(hits.length, 1);
    assert.equal(hits[0].source_id, second.id);
    const { claims } = await restored.api("/claims/search", { id: claim.id });
    assert.equal(claims[0].revision, 2);
    assert.equal(claims[0].evidence, hits[0].body);
    assert.equal(
      (await restored.db.prepare("SELECT count(*) AS n FROM claims").first()).n,
      2,
    );
    const turn = await restored.db
      .prepare("SELECT citations FROM turns WHERE source_id=?")
      .bind(chat.id)
      .first();
    assert.deepEqual(JSON.parse(turn.citations), [
      { source_id: hits[0].source_id, ordinal: hits[0].ordinal },
    ]);
    assert.equal(
      (await restored.api("/sources/" + second.id)).original.raw,
      hits[0].body,
    );
    const inbox = await restored.api("/inbox");
    assert.equal(inbox.reminders[0].id, reminder.id);
    assert.equal(inbox.replies[0].state, "unknown");
    assert.notEqual(inbox.replies[0].id, originalApproval);
    const linked = await restored.db
      .prepare("SELECT history_ids FROM turns WHERE source_id=?")
      .bind(followUp.id)
      .first();
    assert.deepEqual(JSON.parse(linked.history_ids), [chat.id]);
  } finally {
    await restored.mf.dispose();
  }
  const failed = join(dir, "failed");
  const erase = await worker(src, false);
  try {
    await erase.db
      .prepare(
        "INSERT INTO pending_erases(target,confirmation,ids) VALUES ('x','x','[]')",
      )
      .run();
  } finally {
    await erase.mf.dispose();
  }
  assert.match(command("create", failed, 1), /pending erasures/);
  const broken = await worker(src, false);
  try {
    await broken.db.prepare("DELETE FROM pending_erases").run();
    await broken.db
      .prepare("UPDATE turns SET history_ids=? WHERE source_id=?")
      .bind(JSON.stringify([followUp.id]), chat.id)
      .run();
  } finally {
    await broken.mf.dispose();
  }
  assert.match(command("create", failed, 1), /Broken conversation history/);
  assert.equal(existsSync(failed), false);
  const damaged = await worker(src, false);
  try {
    await damaged.db
      .prepare("UPDATE turns SET history_ids='[]' WHERE source_id=?")
      .bind(chat.id)
      .run();
    const bucket = await damaged.mf.getR2Bucket("ORIGINALS");
    await bucket.delete(first.id);
  } finally {
    await damaged.mf.dispose();
  }
  assert.match(command("create", failed, 1), /damaged original/);
  assert.equal(existsSync(failed), false);
});
