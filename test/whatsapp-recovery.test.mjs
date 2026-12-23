import assert from "node:assert/strict";
import test from "node:test";
import { accepted, deliver, modelWorker, wa } from "./whatsapp-fixture.mjs";
import { createTestWorker } from "./worker.mjs";

function pausedReview() {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  return {
    review() {
      started.resolve();
      return finish.promise;
    },
    async wait(request) {
      assert.equal(
        await Promise.race([started.promise, request]),
        undefined,
        "delivery returned before reaching review",
      );
    },
    resume: finish.resolve,
  };
}

test("a duplicate stays retryable during a review that fails", async (t) => {
  const first = pausedReview();
  let reviews = 0;
  const { mf, db, api } = await modelWorker(t, () =>
    ++reviews === 1 ? first.review() : accepted(),
  );
  const request = deliver(mf, "retry");
  try {
    await first.wait(request);
    assert.equal(await deliver(mf, "retry"), 503);
    assert.equal(reviews, 1);
  } finally {
    first.resume(new Response(null, { status: 503 }));
  }
  assert.equal(await request, 502);
  assert.equal(
    await db.prepare("SELECT 1 FROM whatsapp_inflight").first(),
    null,
  );
  assert.equal(await db.prepare("SELECT 1 FROM turns").first(), null);
  assert.deepEqual((await api("/inbox")).replies, []);

  assert.equal(await deliver(mf, "retry"), 200);
  assert.equal(reviews, 2);
  assert.deepEqual(
    (await api("/inbox")).replies.map((r) => r.body),
    ["Willow Wharf"],
  );
});

test("a late reviewer cannot publish or release its successor's claim", async (t) => {
  const first = pausedReview();
  const second = pausedReview();
  const queue = [first, second];
  const { mf, db, api } = await modelWorker(t, () => queue.shift().review());
  const claim = db.prepare("SELECT owner FROM whatsapp_inflight");
  const at = Math.floor(Date.now() / 1000) - 10;
  try {
    const old = deliver(mf, "slow", at);
    await first.wait(old);
    const original = await claim.first();
    assert.ok(original);

    await db
      .prepare("UPDATE whatsapp_inflight SET expires=unixepoch()-1")
      .run();
    const retry = deliver(mf, "slow", at + 1);
    await second.wait(retry);
    const next = await claim.first();
    assert.ok(next);
    assert.notEqual(next.owner, original.owner);

    first.resume(accepted());
    assert.equal(await old, 503);
    assert.deepEqual(await claim.first(), next);
    assert.equal(
      await db.prepare("SELECT 1 FROM sources WHERE kind='chat'").first(),
      null,
    );
    assert.equal(await db.prepare("SELECT 1 FROM turns").first(), null);
    assert.deepEqual((await api("/inbox")).replies, []);

    second.resume(accepted());
    assert.equal(await retry, 200);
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
});

test("tick removes abandoned WhatsApp claims and preserves live ones", async (t) => {
  const { mf, db, api } = await createTestWorker();
  t.after(() => mf.dispose());
  await db
    .prepare(
      `INSERT INTO whatsapp_inflight(message,owner,expires) VALUES
     ('old','first',unixepoch()-1), ('live','second',unixepoch()+120)`,
    )
    .run();
  await api("/tick", {});
  const { results } = await db
    .prepare("SELECT message,owner FROM whatsapp_inflight")
    .all();
  assert.deepEqual(results, [{ message: "live", owner: "second" }]);
});

test("a failed draft rolls back the source and turn and can retry", async (t) => {
  const { mf, db, api } = await createTestWorker({ bindings: wa });
  t.after(() => mf.dispose());
  const bucket = await mf.getR2Bucket("ORIGINALS");
  const at = Math.floor(Date.now() / 1000);
  await db
    .prepare(
      "CREATE TRIGGER stop_draft BEFORE INSERT ON replies BEGIN SELECT raise(ABORT,'test'); END",
    )
    .run();
  assert.equal(await deliver(mf, "draft", at), 500);
  for (const table of [
    "sources",
    "passages",
    "turns",
    "replies",
    "whatsapp_inflight",
  ])
    assert.equal(await db.prepare("SELECT 1 FROM " + table).first(), null);

  // R2 isn't transactional with D1. A retry with identical bytes can reuse it.
  const staged = (await bucket.list()).objects.map((o) => o.key);
  assert.equal(staged.length, 1);
  await db.prepare("DROP TRIGGER stop_draft").run();
  assert.equal(await deliver(mf, "draft", at), 200);
  assert.equal((await api("/inbox")).replies.length, 1);
  assert.deepEqual(
    (await bucket.list()).objects.map((o) => o.key),
    staged,
  );
});
