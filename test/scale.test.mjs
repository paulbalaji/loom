import assert from "node:assert/strict";
import test from "node:test";
import { createTestWorker } from "./worker.mjs";

test("semantic search ranks older passages against every newer page", async (t) => {
  const { api, mf } = await createTestWorker({
    bindings: { OLLAMA_EMBED_MODEL: "fixture" },
    outboundService: async (req) => {
      const { input } = await req.json();
      return Response.json({
        embeddings: input.map((text) =>
          text === "cycling" || text.endsWith("helmet") ? [1, 0] : [1, 1],
        ),
      });
    },
  });
  t.after(() => mf.dispose());

  const { id } = await api("/sources", {
    kind: "note",
    key: "locker",
    raw: "Bicycle helmet",
    entities: ["Ada"],
  });
  const asOf = (await api("/sources/" + id)).recorded_at;
  // All 639 more recent passages qualify for semantic ranking, with equal scores.
  const messages = Array.from(
    { length: 639 },
    (_, i) => `14/02/2025, 14:00 - Lee: Parcel ${i}`,
  );
  const { passages } = await api("/sources", {
    kind: "whatsapp",
    key: "deliveries",
    dateOrder: "DMY",
    offset: "+00:00",
    raw: messages.join("\n"),
  });
  assert.equal(passages, 639);
  for (let i = 0; i < 40; i++)
    assert.equal((await api("/tick", {})).indexed, 16);
  assert.equal((await api("/tick", {})).indexed, 0);

  const search = async (filters = {}) => {
    const { hits, semantic } = await api("/search", {
      q: "cycling",
      limit: 3,
      ...filters,
    });
    assert.equal(semantic, "active");
    assert.ok(hits.every((hit) => !("embedding" in hit)));
    return hits.map((hit) => hit.body);
  };
  assert.deepEqual(await search(), [
    "Bicycle helmet",
    "Lee: Parcel 638",
    "Lee: Parcel 637",
  ]);
  assert.deepEqual(await search({ entity: "Lee" }), [
    "Lee: Parcel 638",
    "Lee: Parcel 637",
    "Lee: Parcel 636",
  ]);

  assert.deepEqual(await search({ kind: "note" }), ["Bicycle helmet"]);
  assert.deepEqual(await search({ kind: "whatsapp" }), [
    "Lee: Parcel 638",
    "Lee: Parcel 637",
    "Lee: Parcel 636",
  ]);
  await api("/sources", { kind: "note", key: "locker", raw: "Shoes" });
  assert.deepEqual(await search({ limit: 1 }), ["Lee: Parcel 638"]);
  assert.deepEqual(await search({ asOf, limit: 1 }), ["Bicycle helmet"]);
});
