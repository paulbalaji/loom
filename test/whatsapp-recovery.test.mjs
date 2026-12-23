import assert from "node:assert/strict";
import test from "node:test";
import { convertV4MiniflareOptions } from "miniflare";
import {
  accepted,
  deliver,
  modelWorker,
  wa,
  waitFor,
  waitForReplies,
} from "./whatsapp-fixture.mjs";
import { createTestWorker } from "./worker.mjs";

function pausedReview() {
  const finish = Promise.withResolvers();
  let started = false;
  return {
    review() {
      started = true;
      return finish.promise;
    },
    wait: () => waitFor(() => started),
    resume: finish.resolve,
  };
}

function waitForRetry(db) {
  const retry = db.prepare(
    `SELECT id,attempts,available,expires FROM whatsapp_jobs
     WHERE attempts=1 AND owner IS NULL AND available>unixepoch()`,
  );
  return waitFor(() => retry.first());
}

test("a failed enqueue rolls back the whole batch without acknowledgement", async (t) => {
  const { mf, db, api } = await createTestWorker({ bindings: wa });
  t.after(() => mf.dispose());
  await db
    .prepare(
      "CREATE TRIGGER stop_job BEFORE INSERT ON whatsapp_jobs WHEN new.id='blocked' BEGIN SELECT raise(ABORT,'test'); END",
    )
    .run();
  const ids = ["enqueue", "blocked"];
  assert.ok((await deliver(mf, ids)) >= 500);
  assert.equal(await db.prepare("SELECT 1 FROM whatsapp_jobs").first(), null);
  await db.prepare("DROP TRIGGER stop_job").run();
  assert.equal(await deliver(mf, ids), 200);
  await waitForReplies(api, 2);
});

test("tick takes four jobs in availability order including overdue retries", async (t) => {
  const { mf, db, api } = await createTestWorker({ bindings: wa });
  t.after(() => mf.dispose());
  await db
    .prepare(
      "CREATE TRIGGER stop_draft BEFORE INSERT ON replies BEGIN SELECT raise(ABORT,'test'); END",
    )
    .run();
  assert.equal(await deliver(mf, "overdue"), 200);
  await waitForRetry(db);
  await db.prepare("DROP TRIGGER stop_draft").run();
  await db.prepare("UPDATE whatsapp_jobs SET available=unixepoch()-60").run();
  const ids = Array.from({ length: 8 }, (_, i) => "batch-" + i);
  assert.equal(await deliver(mf, ids), 200);
  await waitForReplies(api, 4);
  assert.equal((await api("/inbox")).queued.length, 5);
  await api("/tick", {});
  const inbox = await api("/inbox");
  assert.equal(inbox.replies.length, 8);
  assert.deepEqual(
    inbox.queued.map((job) => job.id),
    [ids.at(-1)],
  );
  await api("/tick", {});
  assert.equal((await api("/inbox")).replies.length, 9);
  assert.deepEqual((await api("/inbox")).queued, []);
});

test("only the original enabled account and models can retry a job", async (t) => {
  let reviews = 0;
  const { mf, db, api, options } = await modelWorker(t, () =>
    ++reviews === 1 ? new Response(null, { status: 503 }) : accepted(),
  );
  assert.equal(await deliver(mf, "bound"), 200);
  await waitForRetry(db);
  // Keep tick's unrelated indexing work out of the embedding model case.
  await db.prepare("UPDATE passages SET model='other'").run();
  await db.prepare("UPDATE whatsapp_jobs SET available=0").run();
  for (const patch of [
    { WA_OWNER: "222222" },
    { WA_PHONE_ID: "5678" },
    { WA_APP_SECRET: "" },
    { OLLAMA_CHAT_MODEL: "other" },
    { OLLAMA_EMBED_MODEL: "other" },
  ]) {
    await mf.setOptions(
      convertV4MiniflareOptions({
        ...options,
        bindings: { ...options.bindings, ...patch },
      }),
    );
    await api("/tick", {});
    assert.equal((await api("/inbox")).queued[0].attempts, 1);
  }
  await mf.setOptions(convertV4MiniflareOptions(options));
  await api("/tick", {});
  assert.equal(reviews, 2);
  assert.equal((await api("/inbox")).replies.length, 1);
});

test(
  "a failed review retries on tick without a webhook redelivery",
  { timeout: 10000 },
  async (t) => {
    const first = pausedReview();
    let reviews = 0;
    const { mf, db, api } = await modelWorker(t, () =>
      ++reviews === 1 ? first.review() : accepted(),
    );
    try {
      assert.equal(await deliver(mf, "retry"), 200);
      await first.wait();
      assert.equal(await deliver(mf, "retry"), 200);
      assert.equal(reviews, 1);
      assert.ok(
        await db
          .prepare("SELECT 1 FROM whatsapp_jobs WHERE owner IS NOT NULL")
          .first(),
      );
    } finally {
      first.resume(new Response(null, { status: 503 }));
    }
    const job = await waitForRetry(db);
    await api("/tick", {});
    assert.equal(reviews, 1);
    assert.equal(await db.prepare("SELECT 1 FROM turns").first(), null);
    const waiting = await api("/inbox");
    assert.deepEqual(waiting.replies, []);
    assert.deepEqual(waiting.queued, [job]);

    await db.prepare("UPDATE whatsapp_jobs SET available=0").run();
    await api("/tick", {});
    assert.equal(reviews, 2);
    assert.equal(await db.prepare("SELECT 1 FROM whatsapp_jobs").first(), null);
    const inbox = await api("/inbox");
    assert.deepEqual(inbox.queued, []);
    assert.deepEqual(
      inbox.replies.map((r) => r.body),
      ["Willow Wharf"],
    );
  },
);

test(
  "a late reviewer cannot publish or release its successor's claim",
  { timeout: 10000 },
  async (t) => {
    const first = pausedReview();
    const second = pausedReview();
    const queue = [
      () => new Response(null, { status: 503 }),
      first.review,
      second.review,
    ];
    const { mf, db, api } = await modelWorker(t, () => queue.shift()());
    const claim = db.prepare(
      "SELECT owner,available,attempts FROM whatsapp_jobs",
    );
    // Both competing requests use tick so we can observe the stale attempt
    // finishing before allowing the new owner to publish.
    assert.equal(await deliver(mf, "slow"), 200);
    await waitForRetry(db);
    const due = db.prepare("UPDATE whatsapp_jobs SET available=0");
    try {
      await due.run();
      const old = api("/tick", {});
      await first.wait();
      const original = await claim.first();
      assert.ok(original.owner);

      await due.run();
      const retry = api("/tick", {});
      await second.wait();
      const next = await claim.first();
      assert.ok(next.owner);
      assert.notEqual(next.owner, original.owner);

      first.resume(accepted());
      await old;
      assert.deepEqual(await claim.first(), next);
      assert.equal(
        await db.prepare("SELECT 1 FROM sources WHERE kind='chat'").first(),
        null,
      );
      assert.equal(await db.prepare("SELECT 1 FROM turns").first(), null);
      assert.deepEqual((await api("/inbox")).replies, []);

      second.resume(accepted());
      await retry;
      assert.equal(await claim.first(), null);
      assert.equal(
        await db.prepare("SELECT count(*) n FROM turns").first("n"),
        1,
      );
      assert.deepEqual(
        (await api("/inbox")).replies.map((r) => r.body),
        ["Willow Wharf"],
      );
    } finally {
      first.resume();
      second.resume();
    }
  },
);

test("five failed attempts leave the job visible without further model calls", async (t) => {
  let reviews = 0;
  const { mf, db, api } = await modelWorker(t, () => {
    reviews++;
    return new Response(null, { status: 503 });
  });
  assert.equal(await deliver(mf, "stuck"), 200);
  await waitForRetry(db);
  for (let retry = 1; retry <= 5; retry++) {
    await db.prepare("UPDATE whatsapp_jobs SET available=0").run();
    await api("/tick", {});
  }
  assert.equal(reviews, 5);
  const inbox = await api("/inbox");
  assert.deepEqual(inbox.replies, []);
  assert.equal(inbox.queued[0].id, "stuck");
  assert.equal(inbox.queued[0].attempts, 5);
});

test("tick expires stale WhatsApp jobs before retrying", async (t) => {
  let reviews = 0;
  const { mf, db, api } = await modelWorker(t, () => {
    reviews++;
    return new Response(null, { status: 503 });
  });
  assert.equal(await deliver(mf, "old"), 200);
  await waitForRetry(db);
  await db
    .prepare("UPDATE whatsapp_jobs SET expires=unixepoch()-1,available=0")
    .run();
  await api("/tick", {});
  assert.equal(reviews, 1);
  assert.equal(await db.prepare("SELECT 1 FROM whatsapp_jobs").first(), null);
  assert.deepEqual((await api("/inbox")).replies, []);
});

test("the final batch rechecks ownership after staging the original", async (t) => {
  let reviews = 0;
  const { mf, db, api } = await modelWorker(t, () =>
    ++reviews === 1 ? new Response(null, { status: 503 }) : accepted(),
  );
  assert.equal(await deliver(mf, "takeover"), 200);
  await waitForRetry(db);
  // Change ownership after the conditional staging update has matched.
  await db
    .prepare(`CREATE TRIGGER take_over AFTER UPDATE OF staged ON whatsapp_jobs
      BEGIN UPDATE whatsapp_jobs SET owner='next' WHERE message=new.message; END`)
    .run();
  await db.prepare("UPDATE whatsapp_jobs SET available=0").run();
  await api("/tick", {});
  const job = await db
    .prepare("SELECT owner,staged FROM whatsapp_jobs")
    .first();
  assert.equal(job.owner, "next");
  assert.ok(await (await mf.getR2Bucket("ORIGINALS")).head(job.staged));
  assert.equal(
    await db.prepare("SELECT 1 FROM sources WHERE kind='chat'").first(),
    null,
  );
  assert.equal(await db.prepare("SELECT 1 FROM turns").first(), null);
  assert.deepEqual((await api("/inbox")).replies, []);
});

test("a failed draft rolls back the source and turn and can retry", async (t) => {
  const { mf, db, api } = await createTestWorker({ bindings: wa });
  t.after(() => mf.dispose());
  const bucket = await mf.getR2Bucket("ORIGINALS");
  await db
    .prepare(
      "CREATE TRIGGER stop_draft BEFORE INSERT ON replies BEGIN SELECT raise(ABORT,'test'); END",
    )
    .run();
  assert.equal(await deliver(mf, "draft"), 200);
  await waitForRetry(db);
  for (const table of ["sources", "passages", "turns", "replies"])
    assert.equal(await db.prepare("SELECT 1 FROM " + table).first(), null);

  // R2 isn't transactional with D1. The retry reuses the staged original.
  const staged = (await bucket.list()).objects.map((o) => o.key);
  assert.equal(staged.length, 1);
  await db.prepare("DROP TRIGGER stop_draft").run();
  await db.prepare("UPDATE whatsapp_jobs SET available=0").run();
  await api("/tick", {});
  assert.equal((await api("/inbox")).replies.length, 1);
  assert.deepEqual(
    (await bucket.list()).objects.map((o) => o.key),
    staged,
  );
});

test("expiry cleans up an uncommitted original even with WhatsApp disabled", async (t) => {
  const { mf, db, api, options } = await createTestWorker({ bindings: wa });
  t.after(() => mf.dispose());
  await db
    .prepare(
      "CREATE TRIGGER stop_draft BEFORE INSERT ON replies BEGIN SELECT raise(ABORT,'test'); END",
    )
    .run();
  assert.equal(await deliver(mf, "expire-staged"), 200);
  await waitForRetry(db);
  const key = await db
    .prepare("SELECT staged FROM whatsapp_jobs")
    .first("staged");
  assert.ok(await (await mf.getR2Bucket("ORIGINALS")).head(key));
  await db.prepare("UPDATE whatsapp_jobs SET expires=unixepoch()-1").run();
  await mf.setOptions(
    convertV4MiniflareOptions({
      ...options,
      bindings: { ...options.bindings, WA_APP_SECRET: "" },
    }),
  );
  await api("/tick", {});
  assert.equal(await (await mf.getR2Bucket("ORIGINALS")).head(key), null);
  assert.equal(
    await (
      await mf.getD1Database("DB")
    )
      .prepare("SELECT 1 FROM whatsapp_jobs")
      .first(),
    null,
  );
});
