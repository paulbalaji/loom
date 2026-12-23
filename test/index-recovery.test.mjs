import assert from "node:assert/strict";
import test from "node:test";
import { createTestWorker } from "./worker.mjs";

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
