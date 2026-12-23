import assert from "node:assert/strict";
import test from "node:test";
import {
  hybrid,
  indexBatch,
  localModel,
} from "../scripts/native-embeddings.mjs";

const model = "omlx+org/Embed-4bit";
const items = [0, 1].map((ordinal) => ({
  source_id: "source",
  ordinal,
  title: "Title",
  body: "Body " + ordinal,
}));
const first = { index: 0, embedding: [1, 0] };
const second = { index: 1, embedding: [0, 1] };

test("only one lowercase omlx+ prefix is allowed within the local model limit", () => {
  assert.ok(localModel.safeParse("omlx+" + "x".repeat(251)).success);
  for (const name of [
    "omlx+",
    "omlx+" + model,
    "OMLX+model",
    "other+model",
    "omlx+model:cloud",
    "omlx+model-CLOUD:latest",
    "omlx+../model",
    "omlx+é",
    "omlx+" + "x".repeat(252),
  ])
    assert.equal(localModel.safeParse(name).success, false, name);
});

test("index and hybrid keep the oMLX prefix in the archive only", async (t) => {
  const requests = [];
  const api = async (path, body) => {
    requests.push([path, body]);
    return path === "/embeddings/pending" ? { items, more: false } : {};
  };
  const inputs = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "http://127.0.0.1:8000/v1/embeddings");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "manual");
    assert.deepEqual(init.headers, { "content-type": "application/json" });
    inputs.push(JSON.parse(init.body));
    return Response.json({
      data: inputs.length === 1 ? [first, second] : [first],
    });
  });
  assert.deepEqual(await indexBatch(api, model), { indexed: 2, more: false });
  await hybrid(api, model, "query");
  assert.deepEqual(inputs, [
    { model: "org/Embed-4bit", input: ["Title\nBody 0", "Title\nBody 1"] },
    { model: "org/Embed-4bit", input: ["query"] },
  ]);
  assert.deepEqual(requests, [
    ["/embeddings/pending", { model }],
    [
      "/embeddings",
      { source_id: "source", ordinal: 0, model, vector: first.embedding },
    ],
    [
      "/embeddings",
      { source_id: "source", ordinal: 1, model, vector: second.embedding },
    ],
    ["/search", { q: "query", embedding: { model, vector: first.embedding } }],
  ]);
});

test("Jina retrieval marks documents and queries even for a single pending passage", async (t) => {
  const input = [];
  t.mock.method(globalThis, "fetch", async (_, init) => {
    input.push(JSON.parse(init.body).input);
    return Response.json({ data: [first] });
  });
  const jina = "omlx+jina-embeddings-v5-omni-nano-retrieval-mlx";
  const api = async () => ({ items: [items[0]], more: false });
  await indexBatch(api, jina);
  await hybrid(api, jina, "Where?");
  assert.deepEqual(input, [["Document: Title\nBody 0"], ["Query: Where?"]]);
});

test("malformed oMLX and Ollama batches fail before the first write", async (t) => {
  const writes = [];
  const api = async (path) => {
    if (path !== "/embeddings/pending") writes.push(path);
    return { items, more: false };
  };
  let response;
  t.mock.method(globalThis, "fetch", async () => Response.json(response));
  for (const data of [
    [first],
    [first, first],
    [second, first],
    [first, { embedding: [1, 2] }],
  ]) {
    response = { data };
    await assert.rejects(indexBatch(api, model), /unavailable/);
  }
  for (const embedding of [[1], [null, 1], [0, 0], [1e-100, 0], [1e100, 1]]) {
    response = { data: [first, { index: 1, embedding }] };
    await assert.rejects(indexBatch(api, model), /unavailable/);
    response = { embeddings: [first.embedding, embedding] };
    await assert.rejects(indexBatch(api, "synthetic"), /unavailable/);
  }
  assert.deepEqual(writes, []);
});

test("oMLX failure preserves keyword search without trying another model", async (t) => {
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(null, { status: 503 }),
  );
  const api = async (path, body) => {
    assert.equal(path, "/search");
    assert.deepEqual(body, { q: "query", embedding: undefined });
    return { hits: [] };
  };
  assert.deepEqual(await hybrid(api, model, "query"), {
    hits: [],
    semantic: "unavailable",
  });
  assert.equal(fetch.mock.callCount(), 1);
});
