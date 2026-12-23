import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cases } from "../test/confirmation-fixture.mjs";
import { needsConfirmation, validSubject } from "./native-reference.mjs";
import { evaluate, previousConfirmation } from "./bench-clarification.mjs";
import { decision, proposed } from "./bench-confirmation.mjs";

function median(times) {
  times.sort((a, b) => a - b);
  const middle = times.length / 2;
  return (times[middle - 1] + times[middle]) / 2;
}

export function summarize(rows, check) {
  const pending = new Set(
    cases.flatMap(({ id }) => [1, 2].map((round) => round + ":" + id)),
  );
  const result = {};
  for (const kind of ["clear", "ambiguous"]) {
    const first = [],
      total = [];
    const counts = {
      paused: 0,
      wrongBinding: 0,
      immediate: 0,
      afterChoice: 0,
      correct: 0,
    };
    for (const row of rows.filter((r) => r.id.endsWith("-" + kind))) {
      assert.ok(
        pending.delete(row.round + ":" + row.id),
        "Unknown or duplicate trial",
      );
      assert.equal(row.chatModel, "qwen3.5:9b-q4_K_M");
      const item = cases.find((c) => c.id === row.id);
      for (const span of row.choices)
        assert.ok(validSubject(item.prior, item.q, span));
      const bound = decision(item, row.choices, check);
      const expected =
        item.candidates[(row.round - 1) % item.candidates.length];
      const selected = row.results.filter(
        (r) => r.subject === (bound ?? expected.subject),
      );
      assert.equal(selected.length, 1, "Missing or duplicate measured answer");
      const reply = selected[0];
      for (const { key, quote } of reply.citations) {
        const note = item.notes.find((n) => n.key === key);
        assert.ok(
          note && quote && (note.raw.includes(quote) || "Note".includes(quote)),
        );
      }
      for (const ms of [row.resolveMs, reply.answerMs])
        assert.ok(Number.isSafeInteger(ms) && ms >= 0);
      first.push(row.resolveMs + (bound ? reply.answerMs : 0));
      total.push(row.resolveMs + reply.answerMs);
      // Never reward an automatic guess, even if it matches the intended choice.
      const outcome = evaluate(
        item,
        reply,
        bound ? undefined : expected,
        cases,
      );
      if (!bound) counts.paused++;
      if (outcome === "wrong_subject") counts.wrongBinding++;
      if (outcome === "correct") {
        counts[bound ? "immediate" : "afterChoice"]++;
        counts.correct++;
      }
    }
    result[kind] = {
      ...counts,
      firstMs: median(first),
      totalMs: median(total),
    };
  }
  assert.ok(
    pending.size === 0 && rows.length === cases.length * 2,
    "Incomplete comparison",
  );
  return result;
}

if (import.meta.main) {
  const file = process.argv[2] ?? "docs/benchmarks/confirmation.jsonl";
  const rows = readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  for (const check of [previousConfirmation, proposed, needsConfirmation])
    console.log(check.name, summarize(rows, check));
}
