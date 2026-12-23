import assert from "node:assert/strict";
import test from "node:test";
import { candidateHits, exactIndex } from "../scripts/bench-vectorize.mjs";
import { unpack } from "../src/vectors.ts";
import { corpus, measure, model, vector } from "./archive-quality.mjs";
import { createTestWorker } from "./worker.mjs";

test("Worker filter-first retrieval versus global top 100 on the shared synthetic archive", async (t) => {
  const { api, db, mf } = await createTestWorker({
    bindings: { OLLAMA_EMBED_MODEL: model },
    outboundService: async (request) => {
      assert.equal(request.url, "http://127.0.0.1:11434/api/embed");
      const { input } = await request.json();
      return Response.json({ embeddings: input.map(vector) });
    },
  });
  t.after(() => mf.dispose());
  const fixture = await corpus(api, () => api("/tick", {}));
  assert.equal(
    await db
      .prepare(
        "SELECT count(*) AS n FROM fulltext WHERE fulltext MATCH 'astronomy OR passport'",
      )
      .first("n"),
    0,
  );
  await measure(t, fixture, "Worker HTTP", async (filters) => {
    const { hits, semantic } = await api("/search", filters);
    assert.equal(semantic, "active");
    return hits;
  });

  // Use the same in-process query path for both candidate strategies. Keep
  // all historical vectors in the global pool, including the superseded note.
  const { results } = await db
    .prepare("SELECT id,embedding FROM passages WHERE model=?")
    .bind(model)
    .all();
  assert.equal(results.length, fixture.count);
  const global = exactIndex();
  await global.upsert(
    results.map(({ id, embedding }) => ({
      id: String(id),
      values: Array.from(unpack(embedding, 2)),
    })),
  );
  for (const index of [null, global])
    await measure(
      t,
      fixture,
      index ? "Global top 100" : "D1 filter-first",
      (filters) =>
        candidateHits(db, model, index, vector(filters.q), filters, "hybrid"),
      index !== null,
    );
});
