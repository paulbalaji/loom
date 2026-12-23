import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cases } from "../test/followup-fixture.mjs";
import { score } from "./bench-followups.mjs";
import { isBareReference } from "./native-reference.mjs";

// Accept complete runs only. Recompute the score against the frozen source
// texts and count replies on controls separately from wrong positive answers.
function summarize(model, rows) {
  const pending = new Set(
    cases.flatMap(({ id }) => [1, 2].map((round) => round + ":" + id)),
  );
  for (const row of rows) {
    assert.ok(
      pending.delete(row.round + ":" + row.id),
      "Duplicate or unknown trial",
    );
    const item = cases.find((item) => item.id === row.id);
    const notes = new Map(item.notes.map((note) => [note.key, note.raw]));
    if (item.edit) notes.set(item.edit.key, item.edit.raw);
    if (row.subject) assert.ok(row.prior.at(-1).question.includes(row.subject));
    else assert.deepEqual(row.baseline, row.candidate);
    for (const result of [row.baseline, row.candidate]) {
      if (result.outcome === "withheld") {
        assert.ok(result.reason && !result.answer);
        continue;
      }
      for (const { key, quote } of result.citations) {
        assert.ok(result.keys.includes(key) && notes.has(key));
        assert.ok(
          quote && (notes.get(key).includes(quote) || "Note".includes(quote)),
        );
      }
      assert.equal(
        result.outcome,
        score(item.expected, result.answer, result.citations),
      );
    }
  }
  assert.equal(pending.size, 0, "Incomplete run");
  const metrics = { model, expanded: rows.filter((r) => r.subject).length };
  for (const variant of ["baseline", "candidate"]) {
    const times = rows
      .map(
        (row) =>
          row[variant].ms + (variant === "candidate" ? row.resolveMs : 0),
      )
      .sort((a, b) => a - b);
    const middle = times.length / 2;
    const count = (outcome, suffix) =>
      rows.filter(
        (r) => r.id.endsWith(suffix) && r[variant].outcome === outcome,
      ).length;
    metrics[variant] = {
      correct: count("correct", "-supported"),
      wrong: count("wrong", "-supported"),
      withheld: count("withheld", "-supported"),
      controlReplies: count("unsupported", "-withhold"),
      controlWithheld: count("withheld", "-withhold"),
      medianMs: (times[middle - 1] + times[middle]) / 2,
    };
  }
  // Offline replay of the CLI's stricter gate. These rows use a subset
  // of the candidate outputs without additional model calls.
  const resolved = rows.filter((r) => r.subject && !isBareReference(r.subject));
  metrics.followUp = {
    needsSubject: rows.length - resolved.length,
    correct: resolved.filter((r) => r.candidate.outcome === "correct").length,
    wrong: resolved.filter((r) => r.candidate.outcome === "wrong").length,
    controlReplies: resolved.filter(
      (r) => r.candidate.outcome === "unsupported",
    ).length,
    withheld: resolved.filter((r) => r.candidate.outcome === "withheld").length,
  };
  return metrics;
}

const file = process.argv[2] ?? "docs/benchmarks/followups.jsonl";
const trials = readFileSync(file, "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));
for (const [model, rows] of Map.groupBy(trials, (row) => row.model)) {
  console.log(JSON.stringify(summarize(model, rows)));
}
