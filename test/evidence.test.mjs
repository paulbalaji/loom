import assert from "node:assert/strict";
import test from "node:test";
import { createTestWorker } from "./worker.mjs";

const helmet = "The bicycle helmet is in the shed.";
const colour = "What colour is the bicycle?";
const where = "Where is the bicycle helmet?";
const candidate = (answer, quote = helmet, number = 1) => ({
  answer,
  support: [{ number, quote }],
});

async function fixture(t) {
  const calls = [],
    queue = [];
  const { mf, api, db } = await createTestWorker({
    bindings: { OLLAMA_CHAT_MODEL: "fixture" },
    outboundService: async (req) => {
      calls.push(JSON.parse((await req.json()).messages.at(-1).content));
      const response = queue.shift();
      return Response.json({
        message: {
          content:
            typeof response === "string" ? response : JSON.stringify(response),
        },
      });
    },
  });
  t.after(() => mf.dispose());
  const { id } = await api("/sources", {
    kind: "note",
    key: "gear",
    raw: helmet,
  });
  return {
    api,
    db,
    id,
    calls,
    queue,
    ask: (message) => api("/chat", { message, provider: "ollama" }),
  };
}

test("extract mode separates related excerpts from answers and preserves search provenance", async (t) => {
  const { api, id, calls } = await fixture(t);
  const getGear = async () =>
    (await api("/search", { q: colour, kind: "note" })).hits.map(
      ({ source_id, ordinal }) => ({ source_id, ordinal }),
    );
  const refs = await getGear();
  assert.deepEqual(refs, [{ source_id: id, ordinal: 0 }]);
  for (const message of [colour, where]) {
    const response = await api("/chat", { message });
    assert.equal(response.status, "excerpts");
    assert.match(response.answer, /^Related passages/);
    assert.match(response.answer, /helmet is in the shed/);
    assert.deepEqual(response.citations[0], refs[0]);
  }
  const empty = await api("/chat", { message: "What is my passport number?" });
  assert.equal(empty.status, "insufficient");
  assert.deepEqual(empty.citations, []);
  assert.deepEqual(await getGear(), refs);
  assert.equal(calls.length, 0);
});

test("no unsupported model answers and no missed answerable cases on controlled responses", async (t) => {
  const { api, id, calls, queue, ask } = await fixture(t);
  const empty = await ask("What is my passport number?");
  assert.equal(empty.status, "insufficient");
  assert.equal(calls.length, 0);
  queue.push(candidate("It is blue."), { supported: false });
  const related = await ask(colour);
  assert.equal(related.status, "insufficient");
  assert.deepEqual(related.citations, []);
  assert.doesNotMatch(related.answer, /blue/);
  assert.equal(calls[1].history, undefined);
  queue.push(candidate("In the shed."), { supported: true });
  const match = await ask(where);
  assert.equal(match.status, "answered");
  assert.equal(match.answer, "In the shed.");
  assert.deepEqual(match.citations, [
    { source_id: id, ordinal: 0, quote: helmet },
  ]);
  const green = "The bicycle is green.";
  const { id: paint } = await api("/sources", {
    kind: "note",
    key: "paint",
    raw: green,
  });
  const hits = (await api("/search", { q: colour, limit: 5 })).hits;
  assert.ok(hits.some((h) => h.source_id === id));
  queue.push(
    candidate(
      "Green.",
      green,
      hits.findIndex((h) => h.source_id === paint) + 1,
    ),
    { supported: true },
  );
  const answered = await ask(colour);
  assert.equal(answered.status, "answered");
  assert.deepEqual(answered.citations, [
    { source_id: paint, ordinal: 0, quote: green },
  ]);
  assert.equal(queue.length, 0);
  t.diagnostic(
    "Stubbed model response policy: unsupported answers 0/2, missed answerable cases 0/2.",
  );
});

test("invalid provider output and fabricated references fail closed", async (t) => {
  const { ask, calls, queue } = await fixture(t);
  for (const bad of [
    "plain text",
    {},
    { answer: "Blue" },
    candidate("Blue", ""),
    candidate("Blue", "invented"),
    candidate("Blue", helmet, 99),
  ]) {
    queue.push(bad);
    const before = calls.length;
    assert.equal((await ask(colour)).status, "insufficient");
    assert.equal(calls.length, before + 1);
  }
  queue.push(candidate("Blue"), { supported: "true" });
  assert.equal((await ask(colour)).status, "insufficient");
});

test("deletion tracks uncited model context as well as selected evidence", async (t) => {
  const { api, queue, ask, db } = await fixture(t);
  await api("/sources", {
    kind: "document",
    key: "manual",
    raw: "Store the bicycle helmet indoors.",
  });
  const hits = (await api("/search", { q: where, limit: 5 })).hits;
  queue.push(
    candidate(
      "In the shed.",
      helmet,
      hits.findIndex((h) => h.kind === "note") + 1,
    ),
    { supported: true },
  );
  const { id, citations } = await ask(where);
  assert.equal(citations.length, 1);
  const target = { kind: "document", key: "manual" };
  const preview = await api("/forget", target);
  assert.equal(preview.turns, 1);
  await api("/forget", { ...target, confirm: preview.confirm });
  assert.equal(
    await db.prepare("SELECT 1 FROM turns WHERE source_id=?").bind(id).first(),
    null,
  );
});
