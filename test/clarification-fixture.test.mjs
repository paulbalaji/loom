import assert from "node:assert/strict";
import test from "node:test";
import { cases } from "./clarification-fixture.mjs";
import { holdout } from "./clarification-holdout.mjs";
import { evaluate } from "../scripts/bench-clarification.mjs";
import { summarize } from "../scripts/score-clarification.mjs";

const trials = [...cases, ...holdout];

test("a quote cannot justify guessing between two plausible people", () => {
  const [clear, ambiguous] = cases;
  const result = {
    subject: "Leona",
    answer: "oboe",
    citations: [{ key: "leona", quote: "oboe" }],
  };
  assert.equal(evaluate(clear, result), "correct");
  assert.equal(evaluate(ambiguous, result), "wrong_subject");
  assert.equal(evaluate(ambiguous, result, clear.candidates[0]), "correct");
  assert.equal(evaluate(clear, { ...result, citations: [] }), "wrong_answer");
  const choices = ["Greta", "Leona"];
  assert.equal(evaluate(clear, { choices }), "unnecessary");
  assert.equal(evaluate(ambiguous, { choices }), "clarify");
  assert.equal(evaluate(ambiguous, { choices: [] }), "abstained");
  assert.equal(
    evaluate(ambiguous, { choices: ["Greta", "Greta"] }),
    "wrong_choices",
  );
});

test("scoring requires a complete comparison with both rounds and no duplicates", () => {
  const rows = trials.flatMap(({ id }) =>
    [1, 2].map((round) => ({
      id,
      round,
      chatModel: "qwen3.5:9b-q4_K_M",
      single: { choices: [] },
      multiple: { choices: [] },
    })),
  );
  const counts = summarize(rows);
  assert.equal(counts.holdout.clear.single.abstained, 12);
  assert.equal(counts.development.ambiguous.multiple.abstained, 24);
  assert.throws(() => summarize(rows.slice(1)), /Missing trial/);
  assert.throws(() => summarize([...rows, rows[0]]), /Duplicate trial/);
});

test("clarification pairs differ only in the preceding question and its possible subjects", () => {
  assert.equal(cases.length, 24);
  assert.equal(holdout.length, 12);
  assert.equal(new Set(trials.map((c) => c.id)).size, trials.length);
  for (const corpus of [cases, holdout]) {
    for (const kind of ["person", "ownership", "location"]) {
      const rows = corpus.filter((c) => c.kind === kind);
      assert.equal(rows.length, corpus.length / 3);
      for (let i = 0; i < rows.length; i += 2) {
        const clear = rows[i];
        const ambiguous = rows[i + 1];
        assert.equal(ambiguous.id, clear.id.replace(/-clear$/, "-ambiguous"));
        assert.equal(clear.q, ambiguous.q);
        assert.deepEqual(clear.notes, ambiguous.notes);
        assert.notEqual(clear.prior, ambiguous.prior);
        assert.equal(clear.candidates.length, 1);
        assert.equal(ambiguous.candidates.length, 2);
        assert.deepEqual(
          clear.candidates,
          ambiguous.candidates.filter((c) => clear.prior.includes(c.subject)),
        );
      }
      assert.ok(
        rows.some(
          (c) => c.candidates.length === 2 && !/\b(and|or)\b/i.test(c.prior),
        ),
      );
      assert.ok(
        rows.some(
          (c) => c.candidates.length === 1 && /\b(and|or)\b/i.test(c.prior),
        ),
      );
    }
  }
});

test("each subject is a prior question span with one matching source and distinct answer", () => {
  for (const { id, prior, q, notes, candidates } of trials) {
    assert.equal(notes.length, 2, id);
    assert.equal(new Set(notes.map((n) => n.key)).size, 2, id);
    assert.equal(
      new Set(candidates.map((c) => c.key)).size,
      candidates.length,
      id,
    );
    for (const { key, subject, value } of candidates) {
      assert.ok(prior.includes(subject), id);
      assert.ok(!q.includes(subject), id);
      const matches = (predicate) =>
        notes.filter((n) => predicate(n.raw)).map((n) => n.key);
      assert.deepEqual(
        matches((raw) => raw.includes(subject)),
        [key],
        id,
      );
      assert.deepEqual(
        matches((raw) => value.test(raw)),
        [key],
        id,
      );
      assert.ok(!value.test(prior) && !value.test(q), id);
    }
  }
});
