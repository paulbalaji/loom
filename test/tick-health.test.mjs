import assert from "node:assert/strict";
import test from "node:test";
import { createTestWorker, reader } from "./worker.mjs";

function recent(age, since) {
  assert.ok(Number.isInteger(age) && age >= 0);
  assert.ok(age <= Math.ceil((Date.now() - since) / 1000));
}

test("manual ticks record idle completions without refreshing cron", async (t) => {
  const { mf, api, db } = await createTestWorker();
  t.after(() => mf.dispose());
  await api("/tick", {}, 401, reader);
  assert.equal((await api("/ops")).tickAgeSeconds, null);

  const start = Date.now();
  assert.deepEqual(await api("/tick", {}), { indexed: 0 });
  const manual = await api("/ops");
  recent(manual.tickAgeSeconds, start);
  assert.equal(manual.cronAgeSeconds, null);
  assert.equal(manual.tickFailure, null);

  const worker = await mf.getWorker();
  await worker.scheduled();
  recent((await api("/ops")).cronAgeSeconds, start);
  await db
    .prepare(
      "UPDATE tick_health SET cron_at=unixepoch()-600, finished_at=unixepoch()-300",
    )
    .run();
  assert.ok((await api("/ops")).tickAgeSeconds >= 300);
  await api("/tick", {});
  const refreshed = await api("/ops");
  recent(refreshed.tickAgeSeconds, start);
  assert.ok(refreshed.cronAgeSeconds >= 600);
});

async function indexWorker(t, outboundService) {
  const worker = await createTestWorker({
    bindings: { OLLAMA_EMBED_MODEL: "private-model" },
    outboundService,
  });
  t.after(() => worker.mf.dispose());
  await worker.api("/sources", {
    kind: "note",
    key: "private-key",
    raw: "private-content",
  });
  return worker;
}

const offline = () => new Response("private-error", { status: 503 });
const online = () => Response.json({ embeddings: [[1, 2]] });

test(
  "a failed or unfinished cron does not look healthy after manual recovery",
  { timeout: 10000 },
  async (t) => {
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    let calls = 0;
    const { mf, api } = await indexWorker(t, () => {
      if (++calls === 1) return offline();
      if (calls === 2) {
        started.resolve();
        return finish.promise;
      }
      return online();
    });
    const worker = await mf.getWorker();
    assert.equal((await worker.scheduled()).outcome, "exception");
    const failed = await api("/ops");
    assert.equal(failed.tickFailure, "indexing");
    assert.equal(failed.indexingFailures, 1);
    assert.equal(failed.cronAgeSeconds, null);
    const retry = worker.scheduled();
    try {
      await started.promise;
      assert.deepEqual(await api("/tick", {}), { indexed: 1 });
      const manual = await api("/ops");
      assert.equal(manual.tickFailure, null);
      assert.equal(manual.indexingFailures, 1);
      assert.equal(manual.cronAgeSeconds, null);
    } finally {
      finish.resolve(online());
      await retry;
    }
    assert.notEqual((await api("/ops")).cronAgeSeconds, null);
  },
);

test("maintenance failures preserve a fixed phase until the next completed run", async (t) => {
  const { mf, api, db } = await createTestWorker();
  t.after(() => mf.dispose());
  await api("/reminders", {
    due: "2000-01-01T00:00:00Z",
    body: "private reminder",
  });
  await db
    .prepare(
      "INSERT INTO whatsapp_jobs(message,account,id,body,expires) VALUES('m','a','i','private',0)",
    )
    .run();
  for (const [phase, operation] of [
    ["reminders", "UPDATE ON reminders"],
    ["whatsapp", "DELETE ON whatsapp_jobs"],
  ]) {
    await db
      .prepare(
        `CREATE TRIGGER stop BEFORE ${operation} BEGIN SELECT raise(ABORT,'private-error'); END`,
      )
      .run();
    assert.deepEqual(await api("/tick", {}, 500), {
      error: "Operation failed",
    });
    const status = await api("/ops");
    assert.equal(status.tickFailure, phase);
    assert.equal(status.reminderFailures, 1);
    assert.equal(status.whatsappFailures, phase === "whatsapp" ? 1 : 0);
    assert.equal(status.indexingFailures, 0);
    assert.doesNotMatch(JSON.stringify(status), /private/);
    await db.prepare("DROP TRIGGER stop").run();
  }
  await api("/tick", {});
  const recovered = await api("/ops");
  assert.equal(recovered.tickFailure, null);
  assert.equal(recovered.reminderFailures, 1);
  assert.equal(recovered.whatsappFailures, 1);
  assert.equal(recovered.indexingFailures, 0);
});

test("a failed embedding reports only its stage until a searchable retry", async (t) => {
  let failing = true;
  const { api } = await indexWorker(t, () => (failing ? offline() : online()));
  const start = Date.now();
  assert.deepEqual(await api("/tick", {}, 502), { error: "Model unavailable" });
  const failed = await api("/ops");
  recent(failed.tickAgeSeconds, start);
  assert.equal(failed.tickFailure, "indexing");
  assert.equal(failed.indexingFailures, 1);
  assert.equal(failed.cronAgeSeconds, null);
  assert.doesNotMatch(JSON.stringify(failed), /private-|Model unavailable/);

  await api("/tick", {}, 502);
  failing = false;
  assert.deepEqual(await api("/tick", {}), { indexed: 1 });
  const recovered = await api("/ops");
  assert.equal(recovered.tickFailure, null);
  assert.equal(recovered.indexingFailures, 2);
  const { hits, semantic } = await api("/search", { q: "unmatched" });
  assert.equal(semantic, "active");
  assert.equal(hits[0].source_key, "private-key");
});

for (const stale of ["success", "failure"]) {
  test(
    `a late ${stale} cannot replace a newer tick result`,
    { timeout: 10000 },
    async (t) => {
      const started = Promise.withResolvers();
      const finish = Promise.withResolvers();
      const success = stale === "success";
      let first = true;
      const { mf, api, db } = await indexWorker(t, () => {
        if (!first) return success ? offline() : online();
        first = false;
        started.resolve();
        return finish.promise;
      });
      const worker = await mf.getWorker();
      const start = Date.now();
      const older = success ? worker.scheduled() : api("/tick", {}, 502);
      try {
        await started.promise;
        const pending = await api("/ops");
        assert.equal(pending.tickAgeSeconds, null);
        assert.equal(pending.cronAgeSeconds, null);
        if (success) {
          await api("/tick", {}, 502);
        } else {
          await worker.scheduled();
        }
        const latest = await api("/ops");
        recent(latest.tickAgeSeconds, start);
        assert.equal(latest.tickFailure, success ? "indexing" : null);
        assert.equal(latest.indexingFailures, success ? 1 : 0);
        // Make an accidental timestamp refresh visible within the same second.
        await db
          .prepare("UPDATE tick_health SET finished_at=unixepoch()-600")
          .run();
      } finally {
        finish.resolve(success ? online() : offline());
        await older;
      }
      const status = await api("/ops");
      assert.equal(status.tickFailure, success ? "indexing" : null);
      assert.equal(status.indexingFailures, 1);
      assert.ok(status.tickAgeSeconds >= 600);
      recent(status.cronAgeSeconds, start);
    },
  );
}
