import assert from "node:assert/strict";
import test from "node:test";
import { createTestWorker, reader } from "./worker.mjs";

test("manual indexing requires an owner and a configured embedding model", async (t) => {
  const { mf, api } = await createTestWorker();
  t.after(() => mf.dispose());
  await api("/index", {}, 401, reader);
  await api("/index", {}, 409);
});

test("manual indexing retries one batch without running scheduled maintenance", async (t) => {
  const sizes = [];
  const { mf, api, db } = await createTestWorker({
    bindings: { OLLAMA_EMBED_MODEL: "fixture" },
    outboundService: async (request) => {
      const { input } = await request.json();
      sizes.push(input.length);
      if (sizes.length === 1) return new Response(null, { status: 503 });
      return Response.json({ embeddings: input.map(() => [1, 0]) });
    },
  });
  t.after(() => mf.dispose());
  await api("/reminders", { due: "2000-01-01T00:00:00Z", body: "due" });
  await db
    .prepare(
      "INSERT INTO whatsapp_jobs(message,account,id,body,expires) VALUES('m','a','i','expired',0)",
    )
    .run();
  const snapshot = () =>
    Promise.all(
      ["reminders", "whatsapp_jobs", "tick_health"].map((table) =>
        db.prepare("SELECT * FROM " + table).raw(),
      ),
    );
  const before = await snapshot();
  for (let i = 0; i < 32; i++)
    await api("/sources", { kind: "note", key: "box-" + i, raw: "parcel" });

  await api("/index", { model: "other" }, 400);
  await api("/index", {}, 502);
  assert.deepEqual(await api("/ops/indexing"), { pending: 32, batches: 2 });
  assert.deepEqual(await api("/index", {}), { indexed: 16, more: true });
  assert.deepEqual(await api("/ops/indexing"), { pending: 16, batches: 1 });
  assert.deepEqual(await api("/index", {}), { indexed: 16, more: false });
  assert.deepEqual(await api("/index", {}), { indexed: 0, more: false });
  assert.deepEqual(sizes, [16, 16, 16]);
  assert.deepEqual(await snapshot(), before);
});

test(
  "a late batch counts neither erased nor concurrently indexed passages",
  { timeout: 10000 },
  async (t) => {
    const started = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const { mf, api } = await createTestWorker({
      bindings: { OLLAMA_EMBED_MODEL: "fixture" },
      outboundService: async (request) => {
        const { input } = await request.json();
        if (input.length === 2) {
          started.resolve();
          await resume.promise;
        }
        return Response.json({ embeddings: input.map(() => [1, 0]) });
      },
    });
    t.after(() => mf.dispose());
    const source = { kind: "note", key: "erase" };
    await api("/sources", { ...source, raw: "first" });
    await api("/sources", { kind: "note", key: "keep", raw: "second" });
    const late = api("/index", {});
    try {
      await started.promise;
      const { confirm } = await api("/forget", source);
      await api("/forget", { ...source, confirm });
      assert.deepEqual(await api("/tick", {}), { indexed: 1 });
    } finally {
      resume.resolve();
    }
    assert.deepEqual(await late, { indexed: 0, more: false });
  },
);

test("scheduled indexing retries a failed batch and drains the current model backlog", async (t) => {
  const batches = [];
  const { mf, api, db } = await createTestWorker({
    bindings: { OLLAMA_EMBED_MODEL: "fixture" },
    outboundService: async (request) => {
      const { input } = await request.json();
      batches.push(input);
      if (batches.length === 2) return new Response(null, { status: 503 });
      return Response.json({
        embeddings: input.map((text) =>
          text === "cycling" || text.endsWith("helmet") ? [1, 0] : [0, 1],
        ),
      });
    },
  });
  t.after(() => mf.dispose());
  const note = (key, raw) => api("/sources", { kind: "note", key, raw });
  await note("cached", "already indexed");
  const previous = await note("old", "stale vector");
  assert.equal((await api("/tick", {})).indexed, 2);
  await db
    .prepare("UPDATE passages SET model='previous' WHERE source_id=?")
    .bind(previous.id)
    .run();

  await note("locker", "superseded");
  const expected = ["old\nstale vector"];
  for (let i = 0; i < 31; i++) {
    await note(`box-${i}`, "parcel");
    expected.push(`box-${i}\nparcel`);
  }
  await note("locker", "helmet");
  expected.push("locker\nhelmet");

  const backlog = async (pending, batches) =>
    assert.deepEqual(await api("/ops/indexing"), { pending, batches });
  await backlog(33, 3);
  const worker = await mf.getWorker();
  assert.equal((await worker.scheduled()).outcome, "exception");
  await backlog(33, 3);
  const failed = await api("/ops");
  assert.equal(failed.tickFailure, "indexing");
  assert.equal(failed.indexingFailures, 1);
  assert.equal(failed.cronAgeSeconds, null);

  assert.deepEqual(batches[1], expected.slice(0, 16));
  for (const [pending, remaining] of [
    [17, 2],
    [1, 1],
    [0, 0],
  ]) {
    assert.equal((await worker.scheduled()).outcome, "ok");
    assert.deepEqual(batches.at(-1), expected.splice(0, 16));
    await backlog(pending, remaining);
  }
  assert.equal(batches.length, 5);
  assert.equal((await worker.scheduled()).outcome, "ok");
  assert.equal(batches.length, 5);
  const recovered = await api("/ops");
  assert.equal(recovered.tickFailure, null);
  assert.equal(recovered.indexingFailures, 1);
  assert.notEqual(recovered.cronAgeSeconds, null);

  const { semantic, hits } = await api("/search", { q: "cycling", limit: 1 });
  assert.equal(semantic, "active");
  assert.equal(hits[0].body, "helmet");
});
