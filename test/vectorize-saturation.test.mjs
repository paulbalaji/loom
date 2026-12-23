import assert from "node:assert/strict";
import test from "node:test";
import { candidateHits, exactIndex } from "../scripts/bench-vectorize.mjs";
import { unpack } from "../src/vectors.ts";
import { createTestWorker } from "./worker.mjs";

test("external candidates supply only rank, never text or visibility", async (t) => {
  const { api, db, mf } = await createTestWorker();
  t.after(() => mf.dispose());
  for (const raw of ["old", "current", "second", "weak"])
    await api("/sources", {
      kind: "note",
      key: raw === "old" ? "current" : raw,
      raw,
    });
  const { results } = await db
    .prepare(
      "UPDATE passages SET model='m',embedding='[1,0]' RETURNING id,body",
    )
    .all();
  const ids = new Map(results.map(({ id, body }) => [body, String(id)]));
  const find = (candidates) =>
    candidateHits(
      db,
      "m",
      { query: async () => candidates },
      [1, 0],
      { q: "question" },
      "semantic",
    );
  const hits = await find([
    { id: ids.get("current"), score: 0.5, body: "untrusted" },
    { id: ids.get("old"), score: 1 },
    { id: ids.get("weak"), score: 0.499 },
    { id: ids.get("second"), score: 0.5 },
    { id: ids.get("second"), score: 0.5 },
  ]);
  assert.deepEqual(
    hits.map((hit) => hit.body),
    ["second", "current"],
  );
  for (const id of ["01", "1e0", "-1", "9007199254740993", 1])
    await assert.rejects(find([{ id, score: 1 }]), /Invalid candidate ID/);
  await assert.rejects(
    find([{ id: "1", score: NaN }]),
    /Invalid candidate score/,
  );
});

test("filtering after the top 100 loses a semantic hit at global rank 101", async (t) => {
  const model = "synthetic";
  const vector = [1, 0];
  const filters = { q: "astronomy", entity: "Ada", limit: 5 };
  const { api, db, mf } = await createTestWorker({
    bindings: { OLLAMA_EMBED_MODEL: model },
    outboundService: async (request) => {
      const { input } = await request.json();
      return Response.json({
        embeddings: input.map((text) =>
          text.endsWith("Telescope") ? [0.8, 0.6] : vector,
        ),
      });
    },
  });
  t.after(() => mf.dispose());

  await api("/sources", {
    kind: "whatsapp",
    key: "distractors",
    dateOrder: "DMY",
    offset: "+00:00",
    raw: Array.from(
      { length: 99 },
      (_, i) => "1/1/25, 12:00 - Lee: Stars " + i,
    ).join("\n"),
  });
  const target = await api("/sources", {
    kind: "note",
    key: "equipment",
    entities: [filters.entity],
    raw: "Telescope",
  });
  // Before indexing, lexical search alone cannot rescue this hit.
  assert.deepEqual((await api("/search", filters)).hits, []);

  for (const count of [99, 100]) {
    if (count === 100)
      await api("/sources", {
        kind: "note",
        key: "extra",
        entities: ["Lee"],
        raw: "Moon",
      });
    for (let remaining = count === 99 ? count + 1 : 1; remaining > 0;) {
      const { indexed } = await api("/tick", {});
      assert.ok(indexed > 0 && indexed <= remaining);
      remaining -= indexed;
    }
    const { hits, semantic } = await api("/search", filters);
    assert.equal(semantic, "active");
    assert.deepEqual(
      hits.map((hit) => hit.source_id),
      [target.id],
    );

    // Rank the very same stored embeddings so only filter placement differs.
    const { results } = await db
      .prepare("SELECT id,embedding FROM passages WHERE model=?")
      .bind(model)
      .all();
    assert.equal(results.length, count + 1);
    const index = exactIndex();
    await index.upsert(
      results.map(({ id, embedding }) => ({
        id: String(id),
        values: Array.from(unpack(embedding, vector.length)),
      })),
    );
    for (const mode of ["semantic", "hybrid"]) {
      const postfiltered = await candidateHits(
        db,
        model,
        index,
        vector,
        filters,
        mode,
      );
      assert.deepEqual(
        postfiltered.map((hit) => hit.source_id),
        count === 99 ? [target.id] : [],
        mode,
      );
    }
  }
});
