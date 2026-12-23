import assert from "node:assert/strict";
import test from "node:test";
import { archive, note, reader } from "./service-fixture.mjs";
import { indexBatch, hybrid } from "../scripts/native-embeddings.mjs";

test("local indexing resumes across crashes and model changes without mixing embeddings", async (t) => {
  const db = archive(t);
  let api = await db.start();
  const model = "synthetic-v1";
  await api("/embeddings/pending", { model }, 401, reader);
  for (let i = 0; i < 18; i++)
    await api("/sources", { ...note, key: "k" + i, raw: "Train " + i });
  const old = await api("/sources", note);
  const current = await api("/sources", { ...note, raw: "The Willow ferry" });
  const remote = globalThis.fetch;
  let offline = true;
  const inputs = [];
  t.mock.method(globalThis, "fetch", (url, init) => {
    if (url.startsWith(api.url + "/")) return remote(url, init);
    assert.equal(url, "http://127.0.0.1:11434/api/embed");
    assert.equal(init.redirect, "manual");
    assert.equal(init.headers.authorization, undefined);
    const body = JSON.parse(init.body);
    if (offline) throw new Error("offline");
    inputs.push(body.input);
    return Response.json({
      embeddings: body.input.map((s) =>
        /Willow|sailing|Cedar/.test(s) ? [1, 0] : [0, 1],
      ),
    });
  });
  await assert.rejects(indexBatch(api, model), /unavailable/);
  offline = false;
  let writes = 0;
  const interrupted = async (path, data) => {
    if (path === "/embeddings" && ++writes === 4) throw new Error("interrupt");
    return api(path, data);
  };
  await assert.rejects(indexBatch(interrupted, model), /interrupt/);
  await db.crash();
  api = await db.start();
  assert.deepEqual(await indexBatch(api, model), { indexed: 16, more: true });
  assert.match(inputs[1][0], /Train 3$/);
  assert.deepEqual(await indexBatch(api, model), { indexed: 1, more: false });
  assert.deepEqual(await indexBatch(api, model), { indexed: 0, more: false });
  assert.equal(inputs.length, 3);
  const hits = await hybrid(api, model, "sailing");
  assert.deepEqual(
    hits.hits.map((h) => h.source_id),
    [current.id],
  );
  const { recorded_at: asOf } = await api("/sources/" + old.id);
  const past = await hybrid(api, model, "sailing", { asOf });
  assert.deepEqual(
    past.hits.map((h) => h.source_id),
    [old.id],
  );
  const next = await hybrid(api, "synthetic-v2", "Willow");
  assert.equal(next.semantic, "unindexed");
  assert.equal(next.hits[0].source_id, current.id);
  assert.deepEqual(await indexBatch(api, "synthetic-v2"), {
    indexed: 16,
    more: true,
  });
  assert.deepEqual(await hybrid(api, model, "sailing"), hits);
  offline = true;
  const fallback = await hybrid(api, model, "Willow");
  assert.equal(fallback.semantic, "unavailable");
  assert.equal(fallback.hits[0].source_id, current.id);
});
