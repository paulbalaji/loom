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
  assert.equal(empty.reason, "no_hits");
  assert.deepEqual(empty.citations, []);
  assert.deepEqual(await getGear(), refs);
  assert.equal(calls.length, 0);
});

test("no unsupported model answers and no missed answerable cases on controlled responses", async (t) => {
  const { api, id, calls, queue, ask } = await fixture(t);
  const empty = await ask("What is my passport number?");
  assert.equal(empty.status, "insufficient");
  assert.equal(empty.reason, "no_hits");
  assert.equal(calls.length, 0);
  queue.push(candidate("It is blue."), { supported: false });
  const related = await ask(colour);
  assert.equal(related.status, "insufficient");
  assert.equal(related.reason, "rejected");
  assert.deepEqual(related.citations, []);
  assert.doesNotMatch(related.answer, /blue/);
  assert.equal(calls[1].history, undefined);
  queue.push(candidate("In the shed."), { supported: true });
  const match = await ask(where);
  assert.equal(match.status, "answered");
  assert.ok(!("reason" in match));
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
  for (const [bad, reason] of [
    ["plain text", "invalid_proposal"],
    [null, "invalid_proposal"],
    [{}, "declined"],
    [{ answer: "Blue" }, "invalid_proposal"],
    [candidate("Blue", ""), "invalid_proposal"],
    [candidate("Blue", "invented"), "invalid_quote"],
    [candidate("Blue", helmet, 99), "invalid_quote"],
  ]) {
    queue.push(bad);
    const before = calls.length;
    const response = await ask(colour);
    assert.equal(response.status, "insufficient");
    assert.equal(response.reason, reason);
    assert.deepEqual(response.citations, []);
    assert.doesNotMatch(response.answer, /Blue|invented/);
    assert.equal(calls.length, before + 1);
  }
  queue.push(candidate("Blue"), { supported: "true" });
  const response = await ask(colour);
  assert.equal(response.status, "insufficient");
  assert.equal(response.reason, "invalid_verdict");
  assert.deepEqual(response.citations, []);
});

test("invented or truncated numbers are withheld before model review", async (t) => {
  const { api, ask, queue, calls } = await fixture(t);
  const torch = "My emergency torch uses AAA cells.";
  const kit = "Kit 3 contains 13 cells rated at 1.5 volts.";
  for (const [key, raw] of [
    ["torch", torch],
    ["kit", kit],
    ["ribbon", "The ribbon is .5 metres wide."],
    ["thread", "Thread length is ,8 metres."],
    ["code", "The locker code is 0072."],
  ])
    await api("/sources", { kind: "note", key, raw });
  for (const [message, answer, quote] of [
    [
      "How many batteries does my emergency torch require?",
      "3 AAA cells.",
      torch,
    ],
    ["How many cells in the kit?", "3 cells", "3 cells"],
    ["How many cells in the kit?", "3 cells", "13 cells"],
    ["How many cells in the kit?", "13 cells", "Kit 3"],
    ["What voltage is the kit rated at?", "5 volts", kit],
    ["What voltage is the kit rated at?", "-1.5 volts", kit],
    ["What voltage is the kit rated at?", "５ volts", kit],
    ["How wide is the ribbon?", "5 metres", "5 metres"],
    ["What is the thread length?", "8 metres", ",8 metres"],
    ["What is the locker code?", "72", "72"],
  ]) {
    const { hits } = await api("/search", { q: message, limit: 5 });
    const number = hits.findIndex((h) => h.body.includes(quote)) + 1;
    assert.ok(number);
    queue.push(candidate(answer, quote, number));
    const before = calls.length;
    const result = await ask(message);
    assert.equal(result.status, "insufficient");
    assert.equal(result.reason, "unsupported_number");
    assert.deepEqual(result.citations, []);
    assert.equal(calls.length, before + 1);
  }
});

test("a leading decimal point is part of the quoted number", async (t) => {
  const { api, ask, queue } = await fixture(t);
  const raw = "The ribbon is .5 metres wide.";
  await api("/sources", { kind: "note", key: "ribbon", raw });
  queue.push(candidate(".5 metres", raw), { supported: true });
  assert.equal((await ask("How wide is the ribbon?")).status, "answered");
});

test("numbers from separate exact quotes still require a positive review", async (t) => {
  const { api, ask, queue, calls } = await fixture(t);
  const facts = [
    "The torch takes 3 cells.",
    "Each torch cell supplies 1.5 volts.",
  ];
  for (const [i, raw] of facts.entries())
    await api("/sources", { kind: "note", key: "equipment-" + i, raw });
  const q = "How many cells power the torch and at what voltage?";
  const { hits } = await api("/search", { q, limit: 5 });
  const support = facts.map((quote) => ({
    quote,
    number: hits.findIndex((h) => h.body === quote) + 1,
  }));
  queue.push(
    { answer: "3 cells at 1.5 volts each.", support },
    { supported: true },
  );
  const result = await ask(q);
  assert.equal(result.status, "answered");
  assert.equal(result.citations.length, 2);
  assert.equal(calls.length, 2);
});

test("model transport errors remain errors", async (t) => {
  const { mf, api } = await createTestWorker({
    bindings: { OLLAMA_CHAT_MODEL: "fixture" },
  });
  t.after(() => mf.dispose());
  await api("/sources", { kind: "note", key: "gear", raw: helmet });
  const response = await api(
    "/chat",
    { message: where, provider: "ollama" },
    502,
  );
  assert.ok(!("reason" in response));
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
