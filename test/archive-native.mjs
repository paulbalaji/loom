import assert from "node:assert/strict";
import test from "node:test";
import { indexBatch } from "../scripts/native-embeddings.mjs";
import { corpus, measure, model, vector } from "./archive-quality.mjs";
import { archive } from "./service-fixture.mjs";

test("Zig filter-first retrieval on the shared synthetic archive", async (t) => {
  const api = await archive(t).start();
  const local = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url, init) => {
    if (url.startsWith(api.url + "/")) return local(url, init);
    assert.equal(url, "http://127.0.0.1:11434/api/embed");
    const request = JSON.parse(init.body);
    assert.equal(request.model, model);
    return Response.json({ embeddings: request.input.map(vector) });
  });
  const fixture = await corpus(api, () => indexBatch(api, model));
  await measure(t, fixture, "Zig", async (filters) => {
    const { hits, semantic } = await api("/search", {
      ...filters,
      embedding: { model, vector: vector(filters.q) },
    });
    assert.equal(semantic, "active");
    return hits;
  });
});
