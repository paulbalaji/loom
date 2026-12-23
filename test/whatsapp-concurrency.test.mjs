import assert from "node:assert/strict";
import test from "node:test";
import { convertV4MiniflareOptions } from "miniflare";
import { accepted, deliver, modelWorker, wa } from "./whatsapp-fixture.mjs";

test(
  "concurrent WhatsApp copies share model work without blocking other messages",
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
    const peer = await mf.getWorker("two");
    const other = { dispatchFetch: (url, init) => peer.fetch(url, init) };
    const at = Math.floor(Date.now() / 1000) - 10;
    const first = deliver(mf, "first", at);
    await Promise.race([started.promise, first]);
    assert.equal(proposals, 1);
    const copies = [0, 1, 2].map((offset) =>
      deliver(other, "first", at + offset),
    );

    // Same owner and text, but a different message ID can finish independently.
    assert.equal(await deliver(other, "second", at), 200);
    assert.equal(proposals, 2);
    assert.equal(reviews, 1);
    assert.equal((await api("/inbox")).replies.length, 1);
    release.resolve();
    assert.deepEqual(
      await Promise.all([first, ...copies]),
      [200, 200, 200, 200],
    );

    assert.equal(await deliver(mf, "first", at + 3), 200);
    assert.equal(proposals, 2);
    assert.equal(reviews, 2);
    assert.equal((await api("/inbox")).replies.length, 2);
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
