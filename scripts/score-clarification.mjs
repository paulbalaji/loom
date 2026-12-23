import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cases } from "../test/clarification-fixture.mjs";
import { holdout } from "../test/clarification-holdout.mjs";
import { evaluate } from "./bench-clarification.mjs";
import { needsConfirmation } from "./native-reference.mjs";

function validate(item, result) {
  if (result.choices) {
    assert.deepEqual(Object.keys(result), ["choices"]);
    assert.ok(Array.isArray(result.choices));
    for (const span of result.choices)
      assert.ok(span && item.prior.includes(span));
    return;
  }
  assert.ok(result.subject && item.prior.includes(result.subject));
  if (result.reason) {
    assert.ok(!result.answer);
    assert.deepEqual(result.citations, []);
    return;
  }
  assert.ok(result.answer && result.citations.length);
  for (const { key, quote } of result.citations) {
    const note = item.notes.find((n) => n.key === key);
    assert.ok(
      note && quote && (note.raw.includes(quote) || "Note".includes(quote)),
    );
  }
}

export function summarize(rows) {
  const pending = new Map();
  for (const row of rows) {
    assert.equal(row.chatModel, "qwen3.5:9b-q4_K_M");
    pending.set(row.round + ":" + row.id, row);
  }
  assert.equal(pending.size, rows.length, "Duplicate trial");
  const summary = {};
  for (const [name, items] of Object.entries({ development: cases, holdout })) {
    const counts = {
      clear: { single: {}, multiple: {}, guarded: {} },
      ambiguous: { single: {}, multiple: {}, guarded: {} },
      selected: {},
    };
    const add = (group, outcome) => {
      group[outcome] = (group[outcome] ?? 0) + 1;
    };
    for (const item of items) {
      const group =
        item.candidates.length === 1 ? counts.clear : counts.ambiguous;
      for (const round of [1, 2]) {
        const key = round + ":" + item.id;
        const row = pending.get(key);
        assert.ok(row, "Missing trial " + key);
        pending.delete(key);
        // Replay the conservative confirmation rule on the recorded list
        // experiment. Never credit a paused answer as a completed reply.
        const { subject } = row.multiple;
        const guarded =
          subject && needsConfirmation(item.prior, subject)
            ? { choices: [subject] }
            : row.multiple;
        for (const [variant, result] of Object.entries({
          single: row.single,
          multiple: row.multiple,
          guarded,
        })) {
          validate(item, result);
          const outcome = evaluate(item, result);
          add(group[variant], outcome);
          if (outcome === "wrong_subject" && result.answer)
            add(group[variant], "answeredDespiteWrongSubject");
        }
        assert.equal(
          Boolean(row.selected),
          evaluate(item, row.multiple) === "clarify",
        );
        if (row.selected) {
          validate(item, row.selected);
          assert.ok(row.multiple.choices.includes(row.selected.subject));
          add(
            counts.selected,
            evaluate(item, row.selected, item.candidates[round - 1]),
          );
        }
      }
    }
    summary[name] = counts;
  }
  assert.equal(pending.size, 0, "Unexpected trial");
  return summary;
}

if (import.meta.main) {
  const file = process.argv[2] ?? "docs/benchmarks/clarification.jsonl";
  const rows = readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  console.log(JSON.stringify(summarize(rows), null, 2));
}
