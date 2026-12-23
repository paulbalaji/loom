import assert from "node:assert/strict";
import test from "node:test";
import { convertV4MiniflareOptions } from "miniflare";
import { createTestWorker } from "./worker.mjs";

import { note, corpus, measure } from "./retrieval-fixture.mjs";

const model = process.env.LOOM_EVAL_MODEL;
test("retrieval recall@5 on synthetic sources", async (t) => {
  for (const selected of model ? [undefined, model] : [undefined]) {
    const { api, mf, db } = await createTestWorker(
      selected
        ? {
            bindings: { OLLAMA_EMBED_MODEL: selected },
            outboundService: async (req) => {
              assert.equal(req.url, "http://127.0.0.1:11434/api/embed");
              return fetch(req.url, {
                method: "POST",
                body: await req.text(),
                headers: { "content-type": "application/json" },
                redirect: "error",
                signal: AbortSignal.timeout(20000),
              });
            },
          }
        : {},
    );
    try {
      const fixture = await corpus(
        api,
        selected ? () => api("/tick", {}) : undefined,
      );
      if (selected)
        t.diagnostic(
          `embedding model=${selected} initial index=${fixture.initialMs.toFixed(2)}ms for 12 passages`,
        );
      for (const mode of selected ? ["hybrid", "semantic"] : ["lexical"]) {
        // Remove lexical candidates only in the disposable Miniflare instance.
        if (mode === "semantic") await db.prepare("DELETE FROM fulltext").run();
        for (const structured of [false, true])
          await measure(t, api, fixture, mode, structured);
      }
    } finally {
      await mf.dispose();
    }
  }
});

test("cosine ranking handles scale, signs, zeros and dimension mismatches", async (t) => {
  const vectors = [
    [1, 2, -3],
    [20, 40, -40],
    [1, 2, 0],
    [-1, -2, 3],
    [0, 0, 0],
    [1, 2],
  ];
  const { api, mf } = await createTestWorker({
    bindings: { OLLAMA_EMBED_MODEL: "test" },
    outboundService: async (req) => {
      const { input } = await req.json();
      return Response.json({
        embeddings: input.length === 1 ? [[1, 2, -3]] : vectors,
      });
    },
  });
  t.after(() => mf.dispose());
  for (const i of vectors.keys())
    await api("/sources", note("v" + i, "sample"));
  assert.equal((await api("/tick", {})).indexed, vectors.length);
  const { hits, semantic } = await api("/search", { q: "unmatched" });
  assert.equal(semantic, "active");
  assert.deepEqual(
    hits.map((h) => h.source_key),
    ["v0", "v1", "v2"],
  );
});

test("a rolling reindex preserves keyword results and never mixes model IDs", async (t) => {
  const { api, mf, options } = await createTestWorker({
    bindings: { OLLAMA_EMBED_MODEL: "old" },
    outboundService: async (req) => {
      const { input, model } = await req.json();
      // The same vector has a different meaning in each model.
      const match = model === "old" ? "tail" : "head";
      return Response.json({
        embeddings: input.map((text) => {
          if (text === "tail") return [0, 0, 1];
          return text === "concept" || text.endsWith(match)
            ? [1, 0, 0]
            : [0, 1, 0];
        }),
      });
    },
  });
  t.after(() => mf.dispose());
  const keys = async (q) =>
    (await api("/search", { q })).hits.map((h) => h.source_key);
  // Span two 16-passage index batches. The old match is in the second batch.
  await api("/sources", note("first", "head"));
  for (let i = 0; i < 15; i++)
    await api("/sources", note("other" + i, "sample"));
  await api("/sources", note("last", "tail"));
  await api("/tick", {});
  await api("/tick", {});
  assert.deepEqual(await keys("concept"), ["last"]);

  await mf.setOptions(
    convertV4MiniflareOptions({
      ...options,
      bindings: { ...options.bindings, OLLAMA_EMBED_MODEL: "new" },
    }),
  );
  assert.deepEqual(await keys("concept"), []);
  assert.deepEqual(await keys("tail"), ["last"]);
  assert.equal((await api("/tick", {})).indexed, 16);
  assert.deepEqual(await keys("concept"), ["first"]);
  assert.deepEqual(await keys("tail"), ["last"]);
  assert.equal((await api("/tick", {})).indexed, 1);
  assert.deepEqual(await keys("concept"), ["first"]);
  assert.deepEqual(await keys("tail"), ["last"]);
});
