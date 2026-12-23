import assert from "node:assert/strict";
import test from "node:test";
import { convertV4MiniflareOptions } from "miniflare";
import {
  accepted,
  deliver,
  modelWorker,
  waitFor,
} from "./whatsapp-fixture.mjs";
import { reader } from "./worker.mjs";

test("forget cancels only the previewed WhatsApp job before a chat source exists", async (t) => {
  const { api, db, mf } = await modelWorker(
    t,
    () => new Response(null, { status: 503 }),
  );
  const target = { kind: "chat", key: "waiting" };
  const at = Math.floor(Date.now() / 1000);
  const waiting = db.prepare(
    "SELECT 1 FROM whatsapp_jobs WHERE owner IS NULL AND attempts=1",
  );
  async function enqueue() {
    assert.equal(await deliver(mf, target.key, at), 200);
    await waitFor(() => waiting.first());
    return api("/forget", target);
  }

  const first = await enqueue();
  assert.equal(first.queued, true);
  assert.equal(first.versions, 0);
  const confirm = { ...target, confirm: first.confirm };
  await api("/forget", confirm, 401, reader);
  assert.deepEqual(await api("/forget", confirm), {
    deleted: true,
    versions: 0,
  });
  assert.equal(await waiting.first(), null);
  await api("/forget", target, 404);

  // Even an identical redelivery is a new job requiring fresh consent.
  const next = await enqueue();
  assert.notEqual(next.confirm, first.confirm);
  await api("/forget", confirm, 409);
  assert.ok(await waiting.first());

  // An attempt starts after preview and may already be staging data in R2.
  await db
    .prepare(
      "UPDATE whatsapp_jobs SET owner='active', available=unixepoch()+120",
    )
    .run();
  const retry = { ...target, confirm: next.confirm };
  assert.deepEqual(await api("/forget", target), next);
  await api("/forget", retry, 409);
  assert.ok(await db.prepare("SELECT 1 FROM whatsapp_jobs").first());
  await db.prepare("UPDATE whatsapp_jobs SET available=0").run();
  await api("/forget", retry);
  await api("/tick", {});
  assert.equal(await db.prepare("SELECT 1 FROM whatsapp_jobs").first(), null);
  assert.deepEqual((await api("/inbox")).replies, []);
});

test("forget rechecks and deletes a staged original after a failed draft", async (t) => {
  let reviews = 0;
  const { api, db, mf, options } = await modelWorker(t, () =>
    ++reviews === 1 ? new Response(null, { status: 503 }) : accepted(),
  );
  const target = { kind: "chat", key: "staged" };
  assert.equal(await deliver(mf, target.key), 200);
  await waitFor(() =>
    db
      .prepare("SELECT 1 FROM whatsapp_jobs WHERE owner IS NULL AND attempts=1")
      .first(),
  );
  const first = await api("/forget", target);
  assert.equal(first.versions, 0);

  await db
    .prepare(
      "CREATE TRIGGER stop_draft BEFORE INSERT ON replies BEGIN SELECT raise(ABORT,'test'); END",
    )
    .run();
  await db.prepare("UPDATE whatsapp_jobs SET available=0").run();
  await api("/tick", {});
  const staged = await db
    .prepare("SELECT staged FROM whatsapp_jobs")
    .first("staged");
  const bucket = await mf.getR2Bucket("ORIGINALS");
  assert.ok(staged);
  assert.ok(await bucket.head(staged));
  assert.equal(
    await db.prepare("SELECT 1 FROM sources WHERE kind='chat'").first(),
    null,
  );
  await api("/forget", { ...target, confirm: first.confirm }, 409);

  const next = await api("/forget", target);
  assert.equal(next.queued, true);
  assert.equal(next.versions, 1);
  const confirm = { ...target, confirm: next.confirm };
  await mf.setOptions(convertV4MiniflareOptions({ ...options, r2Buckets: [] }));
  await api("/forget", confirm, 503);
  assert.deepEqual((await api("/inbox")).queued, []);
  assert.deepEqual(await api("/forget", target), {
    ...confirm,
    pending: true,
    versions: 1,
  });
  assert.ok((await deliver(mf, target.key)) >= 500);

  await mf.setOptions(convertV4MiniflareOptions(options));
  assert.deepEqual(await api("/forget", confirm), {
    deleted: true,
    versions: 1,
  });
  assert.equal(await (await mf.getR2Bucket("ORIGINALS")).head(staged), null);
  assert.deepEqual((await api("/inbox")).queued, []);
});
