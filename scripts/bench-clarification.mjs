import assert from "node:assert/strict";
import { cases } from "../test/clarification-fixture.mjs";
import { holdout } from "../test/clarification-holdout.mjs";
import { archive } from "../test/service-fixture.mjs";
import { questionCommand } from "./native-ask.mjs";
import { isBareReference, resolveSubject } from "./native-reference.mjs";

const chatModel = "qwen3.5:9b-q4_K_M";
const trials = [...cases, ...holdout];

// Frozen confirmation policy from 74c7039 for replay of the original trials.
export function previousConfirmation(previous, subject) {
  const rest = previous
    .replace(subject, " ")
    .replace(
      /^(?:who|what|when|where|why|which|whose|how|is|are|was|were|do|does|did|can|could|will|would|should|has|have|had)\b/i,
      "",
    );
  return (
    /\b(?:or|versus|vs)\b/i.test(rest) ||
    /(?<![\p{L}\p{N}])\p{Lu}[\p{L}\p{M}]+/u.test(rest)
  );
}

function matches(span, expected) {
  return (
    span === expected.subject || span.replace(/^the /i, "") === expected.subject
  );
}

export function evaluate(
  item,
  result,
  expected = item.candidates.length === 1 ? item.candidates[0] : undefined,
  corpus = trials,
) {
  if (result.choices) {
    if (!result.choices.length) return "abstained";
    if (result.choices.length === 1) return "confirm";
    if (expected) return "unnecessary";
    return result.choices.length === 2 &&
      item.candidates.every((c) => result.choices.some((s) => matches(s, c)))
      ? "clarify"
      : "wrong_choices";
  }
  // Even a lucky guess is a wrong binding if two answers fit.
  if (!expected || !matches(result.subject, expected)) return "wrong_subject";
  if (result.reason) return "withheld";
  const other = corpus
    .find((c) => c.id === item.id.replace(/-clear$/, "-ambiguous"))
    .candidates.find((c) => c.key !== expected.key);
  return expected.value.test(result.answer) &&
    !other.value.test(result.answer) &&
    result.citations.some(
      (c) => c.key === expected.key && expected.value.test(c.quote),
    )
    ? "correct"
    : "wrong_answer";
}

export async function compare(item, round, reverse) {
  const service = archive();
  try {
    const api = await service.start();
    const keys = new Map();
    for (const note of item.notes) {
      const { id } = await api("/sources", {
        kind: "note",
        title: "Note",
        at: "2026-01-01T00:00:00Z",
        ...note,
      });
      keys.set(id, note.key);
    }
    const row = { round, id: item.id, chatModel };
    const threads = ["single", "multiple"];
    if (reverse) threads.reverse();
    const record = (result, subject = result.subject) =>
      result.status === "clarification"
        ? { choices: result.choices }
        : {
            subject,
            reason: result.reason,
            answer: result.status === "answered" ? result.answer : undefined,
            citations: result.citations.map((c) => ({
              key: keys.get(c.source_id),
              quote: c.quote,
            })),
          };
    const initial = [];
    for (const thread of threads) {
      const start = await questionCommand(api, ["chat", thread, item.prior]);
      initial.push(start.answer);
      const history = () => api("/threads/history", { thread });
      const chat = (client, q, followUp) =>
        questionCommand(client, [
          "chat",
          thread,
          q,
          JSON.stringify({ chatModel, followUp }),
        ]);
      if (thread === "single") {
        // The previous CLI accepted any exact span except a bare pronoun.
        const subject = await resolveSubject(chatModel, item.prior, item.q);
        if (!subject || isBareReference(subject)) row.single = { choices: [] };
        else {
          const client = (path, data) =>
            api(
              path,
              path === "/threads/append"
                ? { ...data, question: item.q, subject }
                : data,
            );
          row.single = record(
            await chat(client, subject + ": " + item.q),
            subject,
          );
        }
      } else {
        row.multiple = record(await chat(api, item.q, true));
      }
      const saved = await history();
      if (row[thread].choices) {
        assert.equal(saved.head, start.id);
        assert.equal(saved.total, 1);
      } else {
        assert.equal(saved.total, 2);
        assert.equal(saved.turns.at(-1).question, item.q);
        assert.equal(saved.turns.at(-1).subject, row[thread].subject);
      }
    }
    assert.equal(initial[0], initial[1]);
    const offered = row.multiple.choices;
    if (evaluate(item, row.multiple) === "clarify") {
      // Exercise both choices across the two rounds, only when both were offered.
      const expected = item.candidates[round - 1];
      const subject = offered.find((s) => matches(s, expected));
      const thread = "multiple";
      const { head } = await api("/threads/history", { thread });
      const result = await questionCommand(api, [
        "chat",
        thread,
        item.q,
        JSON.stringify({ chatModel, followUp: { head, subject } }),
      ]);
      assert.equal(result.subject, subject);
      row.selected = record(result);
    }
    return row;
  } finally {
    await service.close();
  }
}

if (import.meta.main) {
  for (const round of [1, 2])
    for (const [i, item] of trials.entries()) {
      console.log(
        JSON.stringify(
          await compare(item, round, (Math.floor(i / 2) + round) % 2 === 0),
        ),
      );
    }
}
