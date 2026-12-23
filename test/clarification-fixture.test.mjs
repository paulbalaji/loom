import assert from "node:assert/strict";
import test from "node:test";
import { cases } from "./clarification-fixture.mjs";
import { holdout } from "./clarification-holdout.mjs";

const trials = [...cases, ...holdout];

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
