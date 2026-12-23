import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  needsConfirmation,
  validSubject,
} from "../scripts/native-reference.mjs";
import { previousConfirmation } from "../scripts/bench-clarification.mjs";
import { summarize } from "../scripts/score-confirmation.mjs";
import { cases as development } from "./clarification-fixture.mjs";
import { holdout } from "./clarification-holdout.mjs";
import { cases } from "./confirmation-fixture.mjs";

test("a missing second option cannot turn any ambiguous fixture into an automatic choice", () => {
  for (const item of cases.filter((c) => c.candidates.length === 2))
    for (const { subject } of item.candidates)
      assert.ok(
        needsConfirmation(item.prior, subject),
        item.id + " / " + subject,
      );
});

test("replay uses both rounds and distinguishes an owner choice from a correct immediate answer", () => {
  const rows = readFileSync(
    new URL("../docs/benchmarks/confirmation.jsonl", import.meta.url),
    "utf8",
  )
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const before = summarize(rows, previousConfirmation);
  const after = summarize(rows, needsConfirmation);
  assert.equal(before.clear.paused, 13);
  assert.equal(after.clear.paused, 11);
  assert.equal(after.clear.immediate, 13);
  assert.equal(after.clear.afterChoice, 11);
  assert.equal(after.ambiguous.wrongBinding, 0);
  assert.equal(after.ambiguous.afterChoice, 24);
  assert.throws(
    () => summarize(rows.slice(1), needsConfirmation),
    /Incomplete/,
  );
  assert.throws(
    () => summarize([...rows, rows[0]], needsConfirmation),
    /duplicate/,
  );
});

test("confirmation trials are fresh and balanced across kinds and conjunctions", () => {
  const previous = [...development, ...holdout];
  assert.equal(cases.length, 24);
  assert.equal(new Set(cases.map((c) => c.id)).size, cases.length);
  for (const item of cases)
    assert.ok(
      !previous.some((c) => c.id === item.id || c.prior === item.prior),
    );
  for (const kind of ["person", "ownership", "location"]) {
    for (const count of [1, 2]) {
      const group = cases.filter(
        (c) => c.kind === kind && c.candidates.length === count,
      );
      assert.equal(group.length, 4);
      const joined = group.filter((c) => /\b(and|or)\b/i.test(c.prior));
      assert.ok(joined.length > 0 && joined.length < group.length);
    }
  }
});

test("each confirmation pair changes the prior while keeping two distinct sources", () => {
  for (let i = 0; i < cases.length; i += 2) {
    const clear = cases[i];
    const { id, kind, prior, q, candidates, notes } = cases[i + 1];
    assert.equal(id, clear.id.replace(/-clear$/, "-ambiguous"));
    assert.equal(kind, clear.kind);
    assert.equal(clear.q, q);
    assert.match(q, /\b(he|she|it|its|there)\b/i);
    assert.deepEqual(clear.notes, notes);
    assert.equal(new Set(notes.map((n) => n.key)).size, 2);
    assert.equal(candidates.length, 2);
    assert.equal(clear.candidates.length, 1);
    assert.deepEqual(
      clear.candidates,
      candidates.filter((c) => validSubject(clear.prior, q, c.subject)),
    );
    for (const { key, subject, value } of candidates) {
      assert.ok(validSubject(prior, q, subject), id);
      assert.ok(!q.includes(subject));
      assert.ok(
        !value.test(prior) && !value.test(clear.prior) && !value.test(q),
      );
      for (const note of notes) {
        assert.equal(note.raw.includes(subject), note.key === key, id);
        assert.equal(value.test(note.raw), note.key === key, id);
      }
    }
  }
});
