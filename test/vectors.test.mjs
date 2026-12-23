import assert from "node:assert/strict";
import test from "node:test";
import { createTestWorker } from "./worker.mjs";

test("D1 ranks packed and existing JSON vectors together without reindexing", async (t) => {
  const query = [0.125, -1.0000000000000002, 2];
  const { api, db, mf } = await createTestWorker({
    bindings: { OLLAMA_EMBED_MODEL: "fixture" },
    outboundService: async (req) => {
      const { input } = await req.json();
      return Response.json({ embeddings: input.map(() => query) });
    },
  });
  t.after(() => mf.dispose());

  const add = (key) => api("/sources", { kind: "note", key, raw: "Sample" });
  const set = (id, text) =>
    db
      .prepare(
        "UPDATE passages SET embedding=?, model='fixture' WHERE source_id=?",
      )
      .bind(text, id)
      .run();
  const get = (id) =>
    db
      .prepare("SELECT embedding FROM passages WHERE source_id=?")
      .bind(id)
      .first("embedding");

  const legacy = await add("legacy");
  await set(legacy.id, JSON.stringify(query));
  const current = await add("packed");
  assert.equal((await api("/tick", {})).indexed, 1);
  assert.equal((await api("/tick", {})).indexed, 0);
  assert.equal(await get(legacy.id), JSON.stringify(query));
  const bytes = Buffer.alloc(24);
  query.forEach((number, i) => bytes.writeDoubleLE(number, i * 8));
  assert.equal(await get(current.id), "f64:" + bytes.toString("base64"));

  bytes.writeDoubleLE(NaN, 0);
  const malformed = [
    "f64:!",
    "f64:AQ==",
    "f64:" + bytes.toString("base64"),
    "[",
    "[null,-1,2]",
  ];
  for (const [i, text] of malformed.entries()) {
    const { id } = await add("invalid" + i);
    await set(id, text);
  }
  const { hits, semantic } = await api("/search", { q: "concept" });
  assert.equal(semantic, "active");
  assert.deepEqual(
    hits.map((hit) => hit.source_key),
    ["packed", "legacy"],
  );
});
