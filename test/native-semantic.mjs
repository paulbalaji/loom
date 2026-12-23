import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { archive, identity, note, reader, target } from "./service-fixture.mjs";

const embedding = { model: "air", vector: [1, 0] };
const calendar = { provider: "calendar", account: "example@example.test" };
const item = { key: "trip", raw: "Cedar trip", at: "2025-04-01T12:00:00Z" };
const pause = (api, expected, binding = calendar) =>
  api("/sync/page", {
    ...binding,
    expected,
    items: [],
    deferred: [{ key: item.key, reason: "unreadable" }],
  });
const keys = ({ hits }) => hits.map((hit) => hit.source_key);
function index(api, source_id, vector = embedding.vector, ordinal = 0) {
  return api("/embeddings", {
    source_id,
    ordinal,
    model: embedding.model,
    vector,
  });
}

test("only owners can index a real passage with a usable, model-consistent vector", async (t) => {
  const api = await archive(t).start();
  const { id } = await api("/sources", note);
  const request = { source_id: id, ordinal: 0, ...embedding };
  await api("/embeddings", request, 401, reader);
  await api("/embeddings", { ...request, ordinal: 1 }, 404);
  await api("/embeddings", { ...request, source_id: "0".repeat(64) }, 404);
  for (const changes of [
    { source_id: "x" },
    { ordinal: "0" },
    { ordinal: -1 },
    { extra: 1 },
  ])
    await api("/embeddings", { ...request, ...changes }, 400);
  for (const invalid of [
    { model: "" },
    { model: [65] },
    { vector: [] },
    { vector: [0, 0] },
    { vector: ["1", 0] },
    { vector: [null] },
    { vector: [1e300] },
    { vector: Array(8193).fill(1) },
  ]) {
    await api("/embeddings", { ...request, ...invalid }, 400);
    await api("/search", { embedding: { ...embedding, ...invalid } }, 400);
  }
  await api("/search", '{"embedding":{"model":"air","vector":[1e999]}}', 400);
  const full = { model: "wide", vector: Array(8192).fill(0.25) };
  await api("/embeddings", { ...request, ...full });
  assert.deepEqual(keys(await api("/search", { embedding: full })), [
    target.key,
  ]);
  assert.deepEqual(await index(api, id), { indexed: true });
  await api("/embeddings", { ...request, vector: [1, 0, 0] }, 409);
  await api("/embeddings", { ...request, model: "sea", vector: [0, 0, 1] });
  assert.deepEqual(keys(await api("/search", { embedding })), [target.key]);
  await index(api, id, [0, 1]);
  assert.deepEqual(await api("/search", { embedding }), {
    semantic: "active",
    hits: [],
  });
  assert.deepEqual(
    keys(
      await api("/search", { embedding: { model: "sea", vector: [0, 0, 1] } }),
    ),
    [target.key],
  );
});

test("hybrid rank combines both channels before applying limit and isolates models", async (t) => {
  const api = await archive(t).start();
  const add = (key, raw) => api("/sources", { kind: "note", key, raw });
  const both = await add(
    "manual",
    "Airship flight operations and weather reference",
  );
  await add("keyword", "Airship");
  const vector = await add("flight", "Zeppelin launch");
  await index(api, both.id, [3, 4]);
  await index(api, vector.id);
  const q = "airship";
  const words = await api("/search", { q });
  assert.equal(words.semantic, "off");
  assert.deepEqual(keys(words), ["keyword", "manual"]);
  assert.deepEqual(keys(await api("/search", { embedding })), [
    "flight",
    "manual",
  ]);
  const combined = await api("/search", { q, embedding }, 200, reader);
  assert.equal(combined.semantic, "active");
  assert.deepEqual(keys(combined), ["manual", "keyword", "flight"]);
  assert.deepEqual(combined.hits[0], words.hits[1]);
  assert.deepEqual(keys(await api("/search", { q, embedding, limit: 1 })), [
    "manual",
  ]);
  for (const other of [
    { ...embedding, model: "other" },
    { ...embedding, vector: [1, 0, 0] },
  ])
    assert.deepEqual(await api("/search", { q, embedding: other }), {
      ...words,
      semantic: "unindexed",
    });
});

test("entity, kind and time filters apply before both top-50 cutoffs", async (t) => {
  const api = await archive(t).start();
  await api("/identity", identity);
  const { id } = await api("/sources", note);
  await index(api, id, [3, 4]);
  // Every newer passage outranks the desired vector before filtering.
  const other = await api("/sources", {
    kind: "document",
    key: "other",
    raw: "Cedar ".repeat(9600),
    at: "2026-01-01T00:00:00Z",
  });
  assert.ok(other.passages > 50);
  for (let i = 0; i < other.passages; i++)
    await index(api, other.id, [1, 0], i);
  const top = await api("/search", { embedding, limit: 1 });
  assert.equal(top.hits[0].ordinal, other.passages - 1);
  // Point away from all vectors to exercise the lexical cutoff independently.
  const lexical = { q: "Cedar", embedding: { ...embedding, vector: [-1, 0] } };
  assert.equal((await api("/search", lexical)).hits[0].source_id, other.id);
  for (const filter of [
    { entity: "Ada" },
    { kind: "note" },
    { from: "2025-04-01T12:30:00Z", until: "2025-04-01T13:30:00Z" },
  ]) {
    const result = await api("/search", { ...filter, embedding, limit: 1 });
    assert.equal(result.semantic, "active");
    assert.equal(result.hits[0].source_id, id);
    assert.deepEqual(keys(await api("/search", { ...filter, ...lexical })), [
      target.key,
    ]);
  }
  assert.deepEqual(await api("/search", { embedding, until: note.at }), {
    semantic: "unindexed",
    hits: [],
  });
});

test("vectors survive restart, respect historical versions and cascade on confirmed erasure", async (t) => {
  const service = archive(t);
  let api = await service.start();
  const { id } = await api("/sources", note);
  const { recorded_at: asOf } = await api("/sources/" + id);
  await index(api, id);
  await api("/sources", { ...note, raw: "Meet at Oak Quay." });
  await service.crash();
  api = await service.start();
  assert.deepEqual(await api("/search", { embedding }), {
    semantic: "unindexed",
    hits: [],
  });
  const history = await api("/search", { embedding, asOf });
  assert.equal(history.hits[0].source_id, id);
  assert.equal(history.hits[0].ordinal, 0);
  assert.equal(history.hits[0].body, note.raw);
  const { confirm } = await api("/forget", target);
  await api("/forget", { ...target, confirm });
  await api("/embeddings", { source_id: id, ordinal: 0, ...embedding }, 404);
  assert.deepEqual(await api("/search", { embedding, asOf }), {
    semantic: "unindexed",
    hits: [],
  });
  await service.crash();
  const db = new DatabaseSync(service.file, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT count(*) AS n FROM embeddings").get().n, 0);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    db.close();
  }
});

test("deferred calendar revisions remain historical while current search follows retry and retirement", async (t) => {
  const api = await archive(t).start();
  const search = (query) => api("/search", query, 200, reader);
  const q = "Cedar";
  const modes = [{}, { q }, { embedding }, { q, embedding }];
  const { checkpoint } = await api("/sync/page", {
    ...calendar,
    items: [item],
  });
  const [original] = (await search({ q })).hits;
  await index(api, original.source_id);
  const first = await pause(api, checkpoint);
  for (const query of modes) {
    assert.deepEqual(await search(query), {
      semantic: query.embedding ? "unindexed" : "off",
      hits: [],
    });
    assert.deepEqual(
      (await search({ ...query, asOf: original.recorded_at })).hits,
      [original],
    );
  }
  const retry = (expected, items) =>
    api("/sync/retry", { ...calendar, expected, items });
  await retry(first.checkpoint, [item]);
  for (const query of modes)
    assert.deepEqual((await search(query)).hits, [original]);

  const second = await pause(api, first.checkpoint);
  await retry(second.checkpoint, [{ ...item, raw: "Willow trip" }]);
  const [latest] = (await search({ q: "Willow" })).hits;
  assert.notEqual(latest.source_id, original.source_id);
  assert.deepEqual((await search({ q })).hits, []);
  assert.deepEqual(await search({ embedding }), {
    semantic: "unindexed",
    hits: [],
  });
  await index(api, latest.source_id);
  assert.deepEqual((await search({ embedding })).hits, [latest]);
  const third = await pause(api, second.checkpoint);
  await api("/sync/retry", {
    ...calendar,
    expected: third.checkpoint,
    items: [],
    removed: [item.key],
  });
  assert.deepEqual((await search({})).hits, []);
  assert.deepEqual(await search({ q: "Willow", embedding }), {
    semantic: "unindexed",
    hits: [],
  });
  assert.deepEqual(
    (await search({ embedding, asOf: latest.recorded_at })).hits,
    [latest],
  );
});

test("deferred calendar passages cannot crowd deferred Gmail out of either candidate ranking", async (t) => {
  const api = await archive(t).start();
  const gmail = { ...calendar, provider: "gmail" };
  const mail = await api("/sync/page", { ...gmail, items: [item] });
  const [message] = (await api("/search", {})).hits;
  await index(api, message.source_id, [3, 4]);
  await pause(api, mail.checkpoint, gmail);
  const event = await api("/sync/page", {
    ...calendar,
    items: [{ ...item, raw: "Cedar ".repeat(9600) }],
  });
  const [top] = (await api("/search", {})).hits;
  assert.ok(top.ordinal >= 50);
  for (let i = 0; i <= 50; i++)
    await index(api, top.source_id, embedding.vector, i);
  const q = "Cedar";
  // A reversed vector isolates the keyword arm of hybrid retrieval.
  const lexical = { q, embedding: { ...embedding, vector: [-1, 0] } };
  const queries = [{}, { q }, { embedding }, lexical, { q, embedding }];
  for (const query of queries) {
    const result = await api("/search", { ...query, limit: 1 });
    assert.equal(result.hits[0].source_id, top.source_id);
  }
  await pause(api, event.checkpoint);
  for (const query of queries)
    assert.deepEqual((await api("/search", query)).hits, [message]);
});
