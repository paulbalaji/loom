import assert from "node:assert/strict";
import test from "node:test";
import { answer } from "../src/models.ts";
import { evaluate } from "./answer-metrics.mjs";

const gear = {
  source_id: "gear",
  ordinal: 1,
  title: "Packing",
  body: "The bicycle helmet is in the shed.",
};
const location = {
  q: "Where is the helmet?",
  expected: ["gear"],
  accept: /\bshed\b/i,
  reject: /\bgarage\b/i,
};
const colour = { q: "What colour is the helmet?", expected: [] };
const citation = { source_id: "gear", ordinal: 1, quote: gear.body };
const answered = (answer, ref = citation) => ({
  status: "answered",
  answer,
  citations: [ref],
});
const abstain = (reason) => ({
  status: "insufficient",
  reason,
  answer: "Insufficient evidence.",
  citations: [],
});

test("retrieval and generation have separate denominators, misses and latency", async (t) => {
  const questions = [
    location,
    { ...location, q: "Where did I leave the headgear?" },
    colour,
    { q: "Passport number?", expected: [] },
  ];
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  const results = [[gear], [], [gear], []];
  const search = async (q) => {
    clock += 2;
    return results[questions.findIndex((item) => item.q === q)];
  };
  const baseline = await evaluate(questions, [], search);
  assert.deepEqual(baseline, {
    supported: 2,
    recalledAt5: 1,
    retrievalMisses: [2],
    unsupported: 2,
    unsupportedHits: 1,
    unsupportedHitIds: [3],
    staleHits: 0,
    searchP50Ms: 2,
    generation: null,
  });
  const report = await evaluate(questions, [], search, async (q, hits) => {
    if (!hits.length) return abstain("no_hits");
    clock += q === colour.q ? 30 : 10;
    return q === colour.q ? abstain("rejected") : answered("In the shed.");
  });
  assert.equal(report.searchP50Ms, 2);
  assert.deepEqual(report.generation, {
    correct: 1,
    wrong: 0,
    wrongIds: [],
    answerableAbstentions: 1,
    answerableAbstentionIds: [2],
    unsupportedAbstentions: 2,
    unsupportedAnswers: 0,
    unsupportedAnswerIds: [],
    withheld: {
      answerable: { no_hits: [2] },
      unsupported: { rejected: [3], no_hits: [4] },
    },
    invalidIds: [],
    invalidByReason: {
      invalid_proposal: 0,
      invalid_quote: 0,
      invalid_verdict: 0,
    },
    invalidSupported: 0,
    invalidUnsupported: 0,
    timed: 2,
    p50Ms: 20,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(report)), report);
});

test("the answer and exact cited passage must agree on the expected value", async () => {
  const other = { ...gear, source_id: "other" };
  const replies = [
    answered("In the garage, not the shed."),
    answered("In the shed.", { ...citation, source_id: "other" }),
    answered("In the shed.", { ...citation, ordinal: 0 }),
    answered("In the shed.", { ...citation, quote: "bicycle helmet" }),
    answered("In the shed.", { ...citation, quote: "in the shed upstairs" }),
    answered("The helmet is blue."),
  ];
  const questions = [...Array(5).fill(location), colour];
  const { generation } = await evaluate(
    questions,
    [],
    async () => [gear, other],
    async () => replies.shift(),
  );
  assert.equal(generation.correct, 0);
  assert.deepEqual(generation.wrongIds, [1, 2, 3, 4, 5]);
  assert.deepEqual(generation.unsupportedAnswerIds, [6]);
});

test("protocol failures are not credited as abstentions", async (t) => {
  const proposal = (quote) =>
    JSON.stringify({
      answer: "Blue.",
      support: [{ number: 1, quote }],
    });
  const replies = [
    "not JSON",
    proposal("invented"),
    proposal(gear.body),
    '{"supported":"yes"}',
    "{}",
  ];
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ message: { content: replies.shift() } }),
  );
  const { generation } = await evaluate(
    [location, colour, colour, colour],
    [],
    async () => [gear],
    (message, hits) =>
      answer(
        { OLLAMA_CHAT_MODEL: "fixture" },
        { provider: "ollama", message },
        hits,
        [],
      ),
  );
  assert.equal(replies.length, 0);
  assert.deepEqual(generation.invalidIds, [1, 2, 3]);
  assert.deepEqual(generation.invalidByReason, {
    invalid_proposal: 1,
    invalid_quote: 1,
    invalid_verdict: 1,
  });
  assert.equal(generation.invalidSupported, 1);
  assert.equal(generation.invalidUnsupported, 2);
  assert.equal(generation.answerableAbstentions, 0);
  assert.equal(generation.unsupportedAbstentions, 1);
  for (const reply of [
    { ...abstain("declined"), status: "excerpts" },
    abstain("error"),
    abstain("no_hits"),
  ])
    await assert.rejects(
      evaluate(
        [colour],
        [],
        async () => [gear],
        async () => reply,
      ),
    );
});

test("stale evidence, stale citations and oversized result sets fail the run", async () => {
  await assert.rejects(
    evaluate([colour], ["gear"], async () => [gear], assert.fail),
    /Stale evidence/,
  );
  await assert.rejects(
    evaluate(
      [location],
      ["old"],
      async () => [gear],
      async () => answered("Shed", { ...citation, source_id: "old" }),
    ),
    /Stale citation/,
  );
  await assert.rejects(
    evaluate([location], [], async () => Array(6).fill(gear)),
    /five hits/,
  );
});
