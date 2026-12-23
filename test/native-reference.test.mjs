import assert from "node:assert/strict";
import test from "node:test";
import { resolveSubject } from "../scripts/native-reference.mjs";

const model = "local";
const previous = "Where is Willow Hall?";
const latest = "When does it open?";

function fixture(t) {
  const requests = [];
  const replies = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "http://127.0.0.1:11434/api/chat");
    const request = JSON.parse(init.body);
    assert.equal(request.model, model);
    assert.equal(request.format, "json");
    requests.push(JSON.parse(request.messages.at(-1).content));
    const raw = replies.shift();
    if (raw instanceof Response) return raw;
    return Response.json({ message: { content: raw } });
  });
  return { requests, replies };
}

test("only sends a plausible reference and its previous question to the selected model", async (t) => {
  const { requests, replies } = fixture(t);
  for (const args of [
    [undefined, previous, latest],
    [model, undefined, latest],
    [model, previous, "Where is Elm Park?"],
    [model, "Which is nearer, Willow Hall or Elm Park?", latest],
  ])
    assert.equal(await resolveSubject(...args), undefined);
  assert.deepEqual(requests, []);
  replies.push('{"subject":"Willow Hall"}');
  assert.equal(await resolveSubject(model, previous, latest), "Willow Hall");
  assert.deepEqual(requests, [{ previous, latest }]);
});

test("skips ambiguous, malformed and invented subjects without rewriting the question", async (t) => {
  const { replies } = fixture(t);
  for (const reply of [
    "{}",
    "not JSON",
    '{"subject":"Willow Hall","extra":true}',
    '{"subject":["Willow Hall"]}',
    '{"subject":""}',
    '{"subject":"Elm Park"}',
    '{"subject":"willow hall"}',
    '{"subject":" Willow Hall"}',
    Response.json({}),
  ]) {
    replies.push(reply);
    assert.equal(await resolveSubject(model, previous, latest), undefined);
  }
});

test("bounds the literal subject and combined query in UTF-8 bytes", async (t) => {
  const { replies } = fixture(t);
  const subject = "é".repeat(64);
  const exact = latest.padEnd(
    4000 - Buffer.byteLength(" (referring to " + subject + ")"),
    "?",
  );
  const resolve = (name, question) => {
    replies.push(JSON.stringify({ subject: name }));
    return resolveSubject(model, "Where is " + name + "?", question);
  };
  assert.equal(await resolve(subject, exact), subject);
  assert.equal(await resolve(subject, exact + "?"), undefined);
  for (const invalid of [
    subject + "a",
    "A\u0000B",
    "A\u0085B",
    "A\nB",
    "A\u00a0",
    "A\ud800",
  ])
    assert.equal(await resolve(invalid, latest), undefined);
});

test("model transport failures surface to the caller", async (t) => {
  const { replies } = fixture(t);
  replies.push(new Response(null, { status: 503 }));
  await assert.rejects(
    resolveSubject(model, previous, latest),
    /Model unavailable/,
  );
});
