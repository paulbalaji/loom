import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { reconcile } from "../scripts/reconcile.mjs";
import { createTestWorker } from "./worker.mjs";

// Simulate a storage write followed by a process exit before D1 commits.
async function stage(bucket, key) {
  const blob = JSON.stringify({
    kind: "note",
    key,
    raw: "Private sample",
    entities: [],
  });
  const id = createHash("sha256").update(blob).digest("hex");
  await bucket.put(id, blob);
  return id;
}

test("offline CLI locks local writers, redacts identifiers and preserves every indexed revision", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "loom-reconcile-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  cpSync("wrangler.jsonc", join(cwd, "wrangler.jsonc"));
  const options = {
    resourcePersistencePath: join(cwd, ".wrangler/state/v3"),
    d1Databases: { DB: "00000000-0000-0000-0000-000000000000" },
    r2Buckets: { ORIGINALS: "loom-originals-local" },
  };
  const { mf, api } = await createTestWorker(options);
  const ids = [];
  try {
    const bucket = await mf.getR2Bucket("ORIGINALS");
    for (const raw of ["Private sample 1", "Private sample 2"])
      ids.push(
        (await api("/sources", { kind: "note", key: "original", raw })).id,
      );
    ids.push(await stage(bucket, "interrupted"));
    await bucket.put("unknown-key", "Private sample");
  } finally {
    await mf.dispose();
  }
  function command(script, args, code = 0) {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [resolve("scripts/" + script + ".mjs"), ...args],
      {
        cwd,
        encoding: "utf8",
        env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
        timeout: 10000,
      },
    );
    assert.equal(status, code, stderr);
    assert.doesNotMatch(stdout + stderr, /Private sample|unknown-key/);
    for (const id of ids) assert.ok(!(stdout + stderr).includes(id));
    return code ? stderr : stdout;
  }
  assert.match(command("reconcile", [], 1), /--offline/);
  const preview = JSON.parse(command("reconcile", ["--offline"]));
  assert.equal(preview.referenced, 2);
  assert.equal(preview.unreferenced, 1);
  assert.equal(preview.skipped, 1);
  const args = ["--offline", "--confirm", preview.confirm];
  const lock = new DatabaseSync(join(cwd, ".wrangler/local-lock.sqlite"));
  try {
    lock.exec("BEGIN EXCLUSIVE");
    assert.match(command("dev", ["--help"], 1), /busy/);
    assert.match(command("reconcile", args, 1), /busy/);
  } finally {
    lock.close();
  }
  assert.match(command("dev", ["--help"]), /wrangler dev/);
  assert.deepEqual(JSON.parse(command("reconcile", args)), {
    deleted: 1,
    referenced: 2,
    skipped: 1,
  });
  assert.match(command("reconcile", args, 1), /Preview again/);
  const restored = await createTestWorker(options, { migrate: false });
  try {
    const bucket = await restored.mf.getR2Bucket("ORIGINALS");
    assert.ok(await bucket.head(ids[0]));
    assert.ok(await bucket.head(ids[1]));
    assert.equal(await bucket.head(ids[2]), null);
    assert.ok(await bucket.head("unknown-key"));
  } finally {
    await restored.mf.dispose();
  }
});

test("an import between inventory and delete blocks removal of its staged original", async (t) => {
  const { mf, db, api } = await createTestWorker();
  t.after(() => mf.dispose());
  const bucket = await mf.getR2Bucket("ORIGINALS");
  const id = await stage(bucket, "concurrent");
  const env = { DB: db, ORIGINALS: bucket };
  const { confirm } = await reconcile(env, "store");
  let reads = 0;
  const race = {
    ...env,
    DB: {
      prepare: (sql) => db.prepare(sql),
      async batch(statements) {
        if (++reads === 2) {
          const stored = await api("/sources", {
            kind: "note",
            key: "concurrent",
            raw: "Private sample",
          });
          assert.equal(stored.id, id);
        }
        return db.batch(statements);
      },
    },
  };
  await assert.rejects(reconcile(race, "store", confirm), /New references/);
  await assert.rejects(reconcile(env, "store", confirm), /Preview again/);
  assert.ok(await bucket.head(id));
  await bucket.delete(id);
  await assert.rejects(reconcile(env, "store"), /originals missing/);
});

test("reconciliation scans every page, refuses partial erasures and resumes an interrupted cleanup", async (t) => {
  const { mf, db } = await createTestWorker();
  t.after(() => mf.dispose());
  const bucket = await mf.getR2Bucket("ORIGINALS");
  const env = {
    DB: db,
    ORIGINALS: {
      list: (options) => bucket.list({ ...options, limit: 1 }),
      delete: (keys) => bucket.delete(keys),
    },
  };
  const first = await stage(bucket, "one");
  const stale = await reconcile(env, "store");
  assert.equal(stale.unreferenced, 1);
  const second = await stage(bucket, "two");
  await assert.rejects(reconcile(env, "store", stale.confirm), /Preview again/);
  const { unreferenced, confirm } = await reconcile(env, "store");
  assert.equal(unreferenced, 2);
  await assert.rejects(reconcile(env, "other store", confirm), /Preview again/);
  await db
    .prepare(
      "INSERT INTO pending_erases(target,confirmation,ids) VALUES('x','y',?)",
    )
    .bind(JSON.stringify([first]))
    .run();
  await assert.rejects(reconcile(env, "store", confirm), /pending erasures/);
  assert.ok(await bucket.head(first));
  await db.prepare("DELETE FROM pending_erases").run();
  await db
    .prepare(
      "INSERT INTO whatsapp_jobs(message,account,id,body,expires,staged) VALUES('job','test','id','sample',unixepoch()+3600,?)",
    )
    .bind(first)
    .run();
  await assert.rejects(reconcile(env, "store", confirm), /staged WhatsApp/);
  assert.ok(await bucket.head(first));
  await db.prepare("DELETE FROM whatsapp_jobs").run();
  const remove = env.ORIGINALS.delete;
  env.ORIGINALS.delete = async () => {};
  await assert.rejects(reconcile(env, "store", confirm), /incomplete/);
  env.ORIGINALS.delete = async () => {
    await bucket.delete(first);
    throw new Error("interrupted");
  };
  await assert.rejects(reconcile(env, "store", confirm), /interrupted/);
  env.ORIGINALS.delete = remove;
  await assert.rejects(reconcile(env, "store", confirm), /Preview again/);
  assert.ok(await bucket.head(second));
  const remaining = await reconcile(env, "store");
  assert.equal(remaining.unreferenced, 1);
  assert.equal((await reconcile(env, "store", remaining.confirm)).deleted, 1);
});
