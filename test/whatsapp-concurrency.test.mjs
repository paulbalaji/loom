import assert from "node:assert/strict";
import test from "node:test";
import { convertV4MiniflareOptions } from "miniflare";
import {
  accepted,
  deliver,
  modelWorker,
  wa,
  waitForReplies,
} from "./whatsapp-fixture.mjs";

test(
  "WhatsApp acknowledges duplicate deliveries across Workers before the model finishes",
  { timeout: 10000 },
  async (t) => {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    let proposals = 0;
    let reviews = 0;
    t.after(release.resolve);
    const { mf, api, options } = await modelWorker(
      t,
      () => {
        reviews++;
        return accepted();
      },
      async () => {
        if (++proposals === 1) {
          started.resolve();
          await release.promise;
        }
      },
    );
    await mf.setOptions(
      convertV4MiniflareOptions({
        workers: ["one", "two"].map((name) => ({ ...options, name })),
      }),
    );
    const db = await mf.getD1Database("DB", "one");
    const jobs = db.prepare("SELECT id,body FROM whatsapp_jobs");
    const peer = await mf.getWorker("two");
    const other = { dispatchFetch: (url, init) => peer.fetch(url, init) };
    const at = Math.floor(Date.now() / 1000) - 10;
    assert.equal(await deliver(mf, "first", at), 200);
    const pending = [{ id: "first", body: "Willow" }];
    assert.deepEqual((await jobs.all()).results, pending);
    await started.promise;
    const copies = [0, 1, 2].map((offset) =>
      deliver(other, "first", at + offset),
    );
    assert.deepEqual(await Promise.all(copies), [200, 200, 200]);
    assert.deepEqual((await jobs.all()).results, pending);
    assert.equal(proposals, 1);
    assert.equal(reviews, 0);
    assert.deepEqual((await api("/inbox")).replies, []);

    // Same owner and text, but a different message ID can finish independently.
    assert.equal(await deliver(other, "second", at), 200);
    await waitForReplies(api);
    assert.deepEqual((await jobs.all()).results, pending);
    assert.equal(proposals, 2);
    assert.equal(reviews, 1);
    release.resolve();
    await waitForReplies(api, 2);

    assert.equal(await deliver(mf, "first", at + 3), 200);
    assert.deepEqual((await jobs.all()).results, []);
    assert.equal(proposals, 2);
    assert.equal(reviews, 2);
    // Both original messages arrived at the same time. Later copies must
    // not extend the window for approving the first draft.
    const expires = new Date((at + 23 * 3600) * 1000).toISOString();
    const { replies } = await api("/inbox");
    assert.deepEqual(
      replies.map((reply) => reply.expires),
      [expires, expires],
    );
    const turns = await db
      .prepare(
        `SELECT s.source_key,t.thread FROM sources s
         LEFT JOIN turns t ON t.source_id=s.id
         WHERE s.kind='chat' ORDER BY s.source_key`,
      )
      .all();
    assert.deepEqual(turns.results, [
      { source_key: "first", thread: "wa:" + wa.WA_OWNER },
      { source_key: "second", thread: "wa:" + wa.WA_OWNER },
    ]);
  },
);
