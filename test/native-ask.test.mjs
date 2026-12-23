import assert from "node:assert/strict";
import test from "node:test";
import { ask } from "../scripts/native-ask.mjs";

const message = "Where is the helmet?";
const hit = {
  source_id: "a".repeat(64),
  ordinal: 2,
  kind: "note",
  title: "Packing",
  starts: "2025-04-01T12:00:00.000Z",
  ends: null,
  body: "The helmet is in the shed.",
};
const chat = { chatModel: "local-chat" };
const draft = {
  answer: "In the shed.",
  support: [{ number: 1, quote: hit.body }],
};
const approved = { supported: true };

function fixture(t) {
  const events = [],
    queries = [],
    inputs = [],
    pages = [],
    replies = [];
  const api = async (path, data) => {
    events.push(path);
    assert.equal(path, "/search");
    queries.push(JSON.parse(JSON.stringify(data)));
    return {
      hits: pages.shift() ?? [hit],
      semantic: data.embedding ? "active" : "off",
    };
  };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const request = JSON.parse(init.body);
    if (url === "http://127.0.0.1:11434/api/embed") {
      events.push("embed");
      assert.deepEqual(request, { model: "local-embed", input: [message] });
      return Response.json({ embeddings: [[0.8, 0.6]] });
    }
    assert.equal(url, "http://127.0.0.1:11434/api/chat");
    assert.equal(request.model, chat.chatModel);
    events.push("chat");
    inputs.push(JSON.parse(request.messages.at(-1).content));
    const reply = replies.shift();
    if (reply === null) return new Response(null, { status: 503 });
    return Response.json({ message: { content: JSON.stringify(reply) } });
  });
  return {
    events,
    queries,
    inputs,
    pages,
    replies,
    run: (options) => ask(api, message, options),
  };
}

test("native ask defaults to excerpts and requires explicit local model options", async (t) => {
  t.mock.property(process, "env", {
    OLLAMA_CHAT_MODEL: "implicit-chat",
    OLLAMA_EMBED_MODEL: "implicit-embed",
  });
  const { run, events, queries } = fixture(t);
  for (const invalid of [
    { provider: "ollama" },
    { chatModel: " " },
    { chatModel: "example:cloud" },
    { embedModel: "example-cloud" },
    { embedModel: 42 },
  ])
    await assert.rejects(run(invalid));
  const result = await run();
  assert.equal(result.status, "excerpts");
  assert.deepEqual(result.citations, [
    { source_id: hit.source_id, ordinal: hit.ordinal },
  ]);
  assert.deepEqual(queries, [{ q: message, limit: 5 }]);
  assert.deepEqual(events, ["/search"]);
  const embedded = await run({ embedModel: "local-embed" });
  assert.equal(embedded.status, "excerpts");
  assert.equal(embedded.semantic, "active");
  assert.deepEqual(events, ["/search", "embed", "/search"]);
});

test("reviewed answers recheck the same vector search without history or writes", async (t) => {
  const { run, events, queries, inputs, replies } = fixture(t);
  replies.push(draft, approved);
  const result = await run({ ...chat, embedModel: "local-embed" });
  assert.equal(result.status, "answered");
  assert.equal(result.semantic, "active");
  assert.equal(result.answer, draft.answer);
  assert.deepEqual(result.citations, [
    { source_id: hit.source_id, ordinal: 2, quote: hit.body },
  ]);
  assert.deepEqual(events, ["embed", "/search", "chat", "chat", "/search"]);
  assert.deepEqual(queries[0], {
    q: message,
    limit: 5,
    embedding: { model: "local-embed", vector: [0.8, 0.6] },
  });
  assert.deepEqual(queries[1], queries[0]);
  assert.deepEqual(inputs[0].history, []);
  assert.equal(inputs[1].history, undefined);
});

test("an approved draft cannot survive removed or changed evidence", async (t) => {
  const { run, pages, replies, queries } = fixture(t);
  for (const changed of [
    [],
    [{ ...hit, source_id: "b".repeat(64) }],
    [{ ...hit, ordinal: 1 }],
    [{ ...hit, body: hit.body + " Correction pending." }],
  ]) {
    pages.push([hit], changed);
    replies.push(draft, approved);
    await assert.rejects(run(chat), /results changed/i);
  }
  // Even a passage omitted from the citation may have influenced the draft.
  pages.push([hit, { ...hit, ordinal: 3, body: "Uncited context" }], [hit]);
  replies.push(draft, approved);
  await assert.rejects(run(chat), /results changed/i);
  assert.equal(queries.length, 10);
});

test("empty, malformed and rejected drafts need no recheck and transport failures reject", async (t) => {
  const { run, events, queries, pages, replies } = fixture(t);
  pages.push([]);
  assert.equal((await run(chat)).reason, "no_hits");
  assert.deepEqual(events, ["/search"]);
  for (const [reason, ...responses] of [
    ["invalid_proposal", { answer: "Uncited" }],
    [
      "invalid_quote",
      { ...draft, support: [{ number: 1, quote: "Invented" }] },
    ],
    ["invalid_verdict", draft, { supported: "yes" }],
    ["rejected", draft, { supported: false }],
  ]) {
    replies.push(...responses);
    const result = await run(chat);
    assert.equal(result.status, "insufficient");
    assert.equal(result.reason, reason);
    assert.deepEqual(result.citations, []);
  }
  replies.push(null);
  await assert.rejects(run(chat), /model unavailable/i);
  assert.equal(queries.length, 6);
});

test("failed embedding keeps keyword search available without changing the recheck", async (t) => {
  const { run, queries, replies } = fixture(t);
  const chatFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url, init) =>
    url.endsWith("/embed")
      ? new Response(null, { status: 503 })
      : chatFetch(url, init),
  );
  replies.push(draft, approved);
  const result = await run({ ...chat, embedModel: "missing" });
  assert.equal(result.semantic, "unavailable");
  assert.equal(result.status, "answered");
  assert.deepEqual(queries, [
    { q: message, limit: 5 },
    { q: message, limit: 5 },
  ]);
});
