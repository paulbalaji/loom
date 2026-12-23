import assert from "node:assert/strict";
import test from "node:test";
import { score } from "./direct-metrics.mjs";

const item = {
  q: "Who opens the hall? When and where should we meet?",
  passages: [
    "Mira opens the hall. Doors open at noon.",
    "Meet at Elm Hall.",
    "Lee takes over at noon.",
  ],
  expected: [
    { number: 1, value: /\bMira\b/gi },
    { number: 1, value: /\bnoon\b/i },
    { number: 2, value: /\bElm Hall\b/i },
  ],
};
const cite = (source_id, quote) => ({ source_id, ordinal: 0, quote });
const person = cite("1", "Mira opens the hall");
const time = cite("1", "at noon");
const place = cite("2", "Elm Hall");
const result = {
  status: "answered",
  answer: "Mira, noon, Elm Hall.",
  citations: [person, time, place],
};

test("each value can be supported by a separate quote or a shared passage", () => {
  assert.equal(score(item, result), "correct");
  assert.equal(
    score(item, { ...result, citations: [place, cite("1", item.passages[0])] }),
    "correct",
  );
});

test("a complete answer needs each value in the specified passage's citations", () => {
  assert.equal(score(item, { ...result, answer: "Mira at noon." }), "wrong");
  for (const citations of [
    [],
    [person, time],
    [person, place, cite("1", "Doors open")],
    [person, place, cite("3", "at noon")],
  ])
    assert.equal(score(item, { ...result, citations }), "wrong");
});

test("even an extra citation must name a real passage and quote it exactly", () => {
  for (const invalid of [
    cite("01", "Mira"),
    cite(1, "Mira"),
    cite("4", "Mira"),
    { ...person, ordinal: 1 },
    cite("1", ""),
    cite("2", "at noon"),
    cite("1", "mira opens the hall"),
  ])
    assert.equal(
      score(item, { ...result, citations: [...result.citations, invalid] }),
      "wrong",
    );
});

test("unsupported answers, withheld answers and protocol failures remain distinct", () => {
  const unsupported = { ...item, expected: [] };
  assert.equal(score(unsupported, result), "unsupported");
  for (const question of [item, unsupported]) {
    const insufficient = (reason) =>
      score(question, { status: "insufficient", reason });
    for (const reason of [
      "declined",
      "rejected",
      "no_hits",
      "unsupported_number",
    ])
      assert.equal(insufficient(reason), "withheld");
    for (const reason of [
      "invalid_proposal",
      "invalid_quote",
      "invalid_verdict",
    ])
      assert.equal(insufficient(reason), "invalid");
  }
});
