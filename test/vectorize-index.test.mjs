import assert from "node:assert/strict";
import test from "node:test";
import timers from "node:timers/promises";
import { withVectorizeIndex } from "../scripts/vectorize-index.mjs";

const account = "a".repeat(32);
const token = "synthetic-token";
const base = `https://api.cloudflare.com/client/v4/accounts/${account}/vectorize/v2/indexes`;
const ok = (result) => Response.json({ success: true, result });
const gone = () => new Response(null, { status: 404 });
const vector = { id: "1", values: [1, 0] };

function offline(t, respond) {
  t.mock.property(process, "env", {
    CLOUDFLARE_ACCOUNT_ID: account,
    CLOUDFLARE_API_TOKEN: token,
  });
  t.mock.method(timers, "setTimeout", async () => {});
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, ...options });
    return respond(url, options);
  });
  return calls;
}

test("uses one disposable cosine index and waits for each upsert, including overwrites", async (t) => {
  const processed = [null, "1", "1", "2"];
  let writes = 0,
    deleted = false;
  const calls = offline(t, (url, { method, body }) => {
    if (url === base) return ok(JSON.parse(body));
    if (url.endsWith("/upsert")) return ok({ mutationId: String(++writes) });
    if (url.endsWith("/info"))
      return ok({ processedUpToMutation: processed.shift(), vectorCount: 1 });
    if (url.endsWith("/query"))
      return ok({
        matches: [{ ...vector, score: 0.75, metadata: { unused: true } }],
      });
    if (method === "DELETE") return ok(null);
    if (deleted) return new Response(null, { status: 410 });
    deleted = true;
    return ok({ name: "still present" });
  });
  const result = await withVectorizeIndex(2, async (index) => {
    assert.equal(
      await index.upsert([{ ...vector, metadata: { ignored: true } }]),
      1,
    );
    await index.upsert([{ id: "1", values: [0, 1] }]);
    return index.query(vector.values, 100);
  });
  assert.deepEqual(result, [{ id: "1", score: 0.75 }]);
  const { name, config } = JSON.parse(calls[0].body);
  assert.match(name, /^loom-eval-[a-f0-9-]+$/);
  assert.deepEqual(config, { dimensions: 2, metric: "cosine" });
  const path = base + "/" + name;
  assert.deepEqual(
    calls.map((c) => c.method + " " + c.url),
    [
      "POST " + base,
      "POST " + path + "/upsert",
      "GET " + path + "/info",
      "GET " + path + "/info",
      "POST " + path + "/upsert",
      "GET " + path + "/info",
      "GET " + path + "/info",
      "POST " + path + "/query",
      "DELETE " + path,
      "GET " + path,
      "GET " + path,
    ],
  );
  for (const c of calls) {
    assert.equal(c.headers.Authorization, "Bearer " + token);
    assert.equal(c.redirect, "error");
    assert.ok(c.signal instanceof AbortSignal);
  }
  assert.equal(calls[1].headers["Content-Type"], "application/x-ndjson");
  assert.equal(calls[1].body, JSON.stringify(vector) + "\n");
  assert.deepEqual(JSON.parse(calls[7].body), {
    vector: vector.values,
    topK: 100,
    returnMetadata: "none",
    returnValues: false,
  });
});

test("requires credentials and never deletes after unconfirmed creation", async (t) => {
  const calls = offline(t, () => ok({ name: "other" }));
  await assert.rejects(withVectorizeIndex(2, assert.fail), /confirm creation/);
  delete process.env.CLOUDFLARE_API_TOKEN;
  await assert.rejects(
    withVectorizeIndex(2, assert.fail),
    /CLOUDFLARE_API_TOKEN/,
  );
  assert.deepEqual(
    calls.map((c) => c.method),
    ["POST"],
  );
});

test("a stuck mutation times out, deletes and verifies the temporary index", async (t) => {
  const calls = offline(t, (url, { body, method }) => {
    if (url === base) return ok(JSON.parse(body));
    if (url.endsWith("/upsert")) return ok({ mutationId: "pending" });
    if (url.endsWith("/info")) return ok({ processedUpToMutation: null });
    return method === "DELETE" ? ok({}) : gone();
  });
  await assert.rejects(
    withVectorizeIndex(2, (index) => index.upsert([vector])),
    /Timed out/,
  );
  assert.deepEqual(
    calls.slice(-2).map((c) => c.method),
    ["DELETE", "GET"],
  );
});

test("redacts transport errors and cleans up when a query fails", async (t) => {
  const calls = offline(t, (url, { method, body }) => {
    if (url === base) return ok(JSON.parse(body));
    if (url.endsWith("/query")) throw new Error(token);
    return method === "DELETE" ? ok({}) : gone();
  });
  await assert.rejects(
    withVectorizeIndex(2, (index) => index.query(vector.values, 1)),
    (error) => {
      assert.match(error.message, /network/);
      assert.ok(!error.message.includes(token));
      return true;
    },
  );
  assert.deepEqual(
    calls.map((c) => c.method),
    ["POST", "POST", "DELETE", "GET"],
  );
});

test("reports unverified cleanup without exposing the response body", async (t) => {
  offline(t, (url, { method, body }) => {
    if (url === base) return ok(JSON.parse(body));
    if (method === "DELETE") return ok({});
    return Response.json(
      { success: false, errors: [{ message: token }] },
      { status: 403 },
    );
  });
  await assert.rejects(
    withVectorizeIndex(2, () => "done"),
    (error) => {
      assert.match(error.message, /GET failed for loom-eval-.*403/);
      assert.ok(!error.message.includes(token));
      return true;
    },
  );
});
