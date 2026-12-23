import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import {
  accepted,
  deliver,
  modelWorker,
  waitFor,
  waitForReplies,
} from "../test/whatsapp-fixture.mjs";

const ids = Array.from({ length: 12 }, (_, i) => "burst-" + i);
const round = (ms) => Number(ms.toFixed(2));
const realtime = process.argv[2] === "--realtime";
if (process.argv.length !== (realtime ? 3 : 2))
  throw new Error("Usage: node scripts/bench-whatsapp.mjs [--realtime]");

async function burst(failedReviews) {
  let proposals = 0;
  let reviews = 0;
  await using resources = new AsyncDisposableStack();
  const { mf, api, db } = await modelWorker(
    { after: (close) => resources.defer(close) },
    () =>
      ++reviews <= failedReviews
        ? new Response(null, { status: 503 })
        : accepted(),
    () => proposals++,
  );
  const worker = await mf.getWorker();
  const at = Math.floor(Date.now() / 1000);
  const start = performance.now();
  const acknowledgements = await Promise.all(
    [...ids, ...ids].map(async (id) => {
      const sent = performance.now();
      assert.equal(await deliver(mf, id, at), 200);
      const ack = performance.now();
      return { id, ack, ms: ack - sent };
    }),
  );
  await waitForReplies(api, ids.length - failedReviews);
  assert.equal(proposals, ids.length);
  assert.equal(reviews, ids.length);

  const callbacks = [];
  if (failedReviews) {
    const waiting = db.prepare(
      "SELECT count(*) AS n FROM whatsapp_jobs WHERE attempts=1 AND owner IS NULL AND available>unixepoch()",
    );
    await waitFor(async () => (await waiting.first("n")) === failedReviews);

    // Only the accelerated run moves retry deadlines on disposable D1.
    if (!realtime)
      await db.prepare("UPDATE whatsapp_jobs SET available=unixepoch()").run();
    for (let remaining = failedReviews; remaining > 0; remaining -= 4) {
      if (realtime) await sleep(60_000);
      const { queued, oldestDueSeconds } = await api("/ops");
      assert.equal(queued, remaining);
      const pending = (
        await db.prepare("SELECT id FROM whatsapp_jobs").raw()
      ).flat();
      const pendingAcks = acknowledgements.filter(({ id }) =>
        pending.includes(id),
      );
      assert.equal(pendingAcks.length, 2 * queued);
      const oldest = Math.min(...pendingAcks.map(({ ack }) => ack));
      const begin = performance.now();
      assert.equal((await worker.scheduled()).outcome, "ok");
      const durationMs = round(performance.now() - begin);
      const after = (await api("/ops")).queued;
      assert.equal(after, Math.max(0, remaining - 4));
      callbacks.push({
        queued,
        oldestDueSeconds,
        oldestPendingSinceAckMs: round(begin - oldest),
        drained: queued - after,
        durationMs,
      });
    }
  }
  const inbox = await api("/inbox");
  const allDraftsMs = performance.now() - start;
  assert.equal(inbox.queue.total, 0);
  assert.equal(inbox.replies.length, ids.length);
  const drafts = await db
    .prepare(
      `SELECT s.source_key FROM sources s JOIN turns t ON s.id=t.source_id
     JOIN replies r ON t.source_id=r.id WHERE r.state='pending' AND r.body='Willow Wharf'`,
    )
    .all();
  assert.deepEqual(
    drafts.results.map((r) => r.source_key).sort(),
    ids.toSorted(),
  );
  assert.equal(proposals, ids.length + failedReviews);
  assert.equal(reviews, proposals);

  return {
    deliveries: acknowledgements.length,
    messages: ids.length,
    failedReviews,
    maxAckMs: round(Math.max(...acknowledgements.map(({ ms }) => ms))),
    initialDrafts: ids.length - failedReviews,
    callbacks,
    allDraftsMs: round(allDraftsMs),
    modelCalls: proposals + reviews,
    callsPerMessage: (proposals + reviews) / ids.length,
  };
}

console.log(
  JSON.stringify(
    {
      clean: await burst(0),
      [realtime ? "realtime" : "accelerated"]: await burst(5),
    },
    null,
    2,
  ),
);
