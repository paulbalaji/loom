import assert from "node:assert/strict";
import test from "node:test";
import { compare, decide } from "../scripts/bench-direct.mjs";
import { propose } from "../src/models.ts";
import { cases as completeness } from "./answer-completeness.mjs";
import { cases } from "./direct-fixture.mjs";

test("complete and incomplete replies pass the same proposal checks", async (t) => {
  assert.equal(completeness.length, 24);
  assert.equal(new Set(completeness.map(({ id }) => id)).size, 24);
  let reply;
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ message: { content: JSON.stringify(reply) } }),
  );
  for (let i = 0; i < completeness.length; i += 2) {
    const pair = completeness.slice(i, i + 2);
    assert.deepEqual(
      pair.map(({ good }) => good),
      [true, false],
    );
    const { question, ...fixed } = pair[0].input;
    assert.notEqual(question, pair[1].input.question);
    assert.deepEqual(pair[1].input, {
      question: pair[1].input.question,
      ...fixed,
    });
    reply = { answer: fixed.answer, support: fixed.support };
    for (const { input } of pair) {
      const draft = await propose(
        { OLLAMA_CHAT_MODEL: "mock" },
        { provider: "ollama", message: input.question },
        fixed.evidence,
        [],
      );
      assert.equal(draft.status, "proposed");
      assert.deepEqual(draft.input, input);
    }
  }
});

test("each near miss changes just one passage for the same question", () => {
  assert.equal(cases.length, 16);
  for (let i = 0; i < cases.length; i += 2) {
    const yes = cases[i],
      no = cases[i + 1];
    assert.equal(yes.q, no.q);
    assert.equal(yes.passages.length, no.passages.length);
    assert.equal(yes.passages.filter((p, j) => p !== no.passages[j]).length, 1);
    assert.ok(yes.expected.length);
    for (const { number, value } of yes.expected)
      assert.match(yes.passages[number - 1], value);
    assert.deepEqual(no.expected, []);
  }
});

test("a positive review needs exact values inside the quoted spans", () => {
  const support = [
    { quote: "Entry via Gate B." },
    { quote: "Doors open at noon." },
  ];
  const check = (values) =>
    decide(JSON.stringify({ supported: true, values }), support);
  assert.equal(check(["Gate B", "noon"]), "answered");
  for (const values of [
    null,
    [],
    [null],
    ["null"],
    [" "],
    ["Gate B", "midnight"],
    ["B. Doors"],
  ])
    assert.equal(check(values), "invalid_verdict");
  assert.equal(decide('{"supported":false,"values":[]}', support), "rejected");
  for (const raw of [
    "yes",
    "{}",
    '{"supported":true}',
    '{"supported":false,"values":["noon"]}',
    '{"supported":"true","values":["noon"]}',
  ])
    assert.equal(decide(raw, support), "invalid_verdict");
});

test("both review orders receive the same checked proposal and no labels or history", async (t) => {
  const item = cases[0];
  const proposal = {
    answer: "hallway closet",
    support: [{ number: 1, quote: item.passages[0] }],
  };
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "http://127.0.0.1:11434/api/chat");
    const { messages } = JSON.parse(init.body);
    const input = JSON.parse(messages[1].content);
    const kind =
      "history" in input
        ? "draft"
        : messages[0].content.includes('"values"')
          ? "direct"
          : "baseline";
    calls.push({ kind, input });
    const result =
      kind === "draft"
        ? proposal
        : kind === "direct"
          ? { supported: true, values: ["pantry"] }
          : { supported: true };
    return Response.json({ message: { content: JSON.stringify(result) } });
  });
  for (const reverse of [false, true]) {
    calls.length = 0;
    const row = await compare("mock", item, reverse);
    assert.equal(row.baseline, "correct");
    assert.equal(row.direct, "invalid");
    assert.deepEqual(
      calls.map((c) => c.kind),
      reverse
        ? ["draft", "direct", "baseline"]
        : ["draft", "baseline", "direct"],
    );
    assert.deepEqual(calls[1].input, calls[2].input);
    assert.deepEqual(calls[1].input, {
      question: item.q,
      ...proposal,
      evidence: calls[0].input.evidence,
    });
    assert.deepEqual(calls[0].input.history, []);
  }
});

test("a declined or malformed proposal never reaches either reviewer", async (t) => {
  const replies = ["{}", "non-JSON"];
  t.mock.method(globalThis, "fetch", async () => {
    assert.ok(replies.length);
    return Response.json({ message: { content: replies.shift() } });
  });
  for (const outcome of ["withheld", "invalid"]) {
    const row = await compare("mock", cases[1], false);
    assert.equal(row.baseline, outcome);
    assert.equal(row.direct, outcome);
    assert.ok(!row.support);
  }
});
