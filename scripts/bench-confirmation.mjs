import assert from "node:assert/strict";
import { cases } from "../test/confirmation-fixture.mjs";
import { archive } from "../test/service-fixture.mjs";
import { questionCommand } from "./native-ask.mjs";
import { previousConfirmation } from "./bench-clarification.mjs";
import { resolveCandidates, needsConfirmation } from "./native-reference.mjs";

const chatModel = "qwen3.5:9b-q4_K_M";

// Test the policy on identical resolver outputs. A capitalized weekday
// after "on" and a location after "in" need not be competing people.
export function proposed(previous, subject, question) {
  const marked = previous.replace(subject, "#");
  if (
    /\b(?:beside|alongside|between|next to)\b|# and\b|\band (?:the |a |an |my )?#/i.test(
      marked,
    )
  )
    return true;
  let text = previous
    .replace(
      /\b(?:on|last|next|this) (?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)days?\b/g,
      "",
    )
    .replace(
      /\b(?:on \d{1,2}|in|last|next|this) (?:January|February|March|April|May|June|July|August|September|October|November|December)\b/g,
      "",
    );
  if (
    /\b(?:he|she|his|her|hers|him)\b/i.test(question) &&
    /^\p{Lu}/u.test(subject)
  ) {
    text = text.replace(
      /\bin \p{Lu}[\p{L}\p{M}-]*(?: \p{Lu}[\p{L}\p{M}-]*)*/gu,
      "",
    );
  }
  return !text.includes(subject) || previousConfirmation(text, subject);
}

export function decision(item, choices, check) {
  return choices.length === 1 && !check(item.prior, choices[0], item.q)
    ? choices[0]
    : null;
}

async function trial(item, round) {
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
    const start = performance.now();
    const choices = await resolveCandidates(chatModel, item.prior, item.q);
    const resolveMs = Math.round(performance.now() - start);
    const expected = item.candidates[(round - 1) % item.candidates.length];
    // The simulated owner supplies the intended full span on every pause.
    // Run the same search, draft, review and append once per distinct span.
    const subjects = new Set(
      [previousConfirmation, proposed, needsConfirmation].map(
        (check) => decision(item, choices, check) ?? expected.subject,
      ),
    );
    const results = [];
    for (const subject of subjects) {
      const thread = "trial" + results.length;
      const { id: head } = await questionCommand(api, [
        "chat",
        thread,
        item.prior,
      ]);
      const begin = performance.now();
      const reply = await questionCommand(api, [
        "chat",
        thread,
        item.q,
        JSON.stringify({ chatModel, followUp: { head, subject } }),
      ]);
      const answerMs = Math.round(performance.now() - begin);
      assert.equal(reply.subject, subject);
      assert.equal(reply.subject_confirmed, true);
      results.push({
        subject,
        answerMs,
        reason: reply.reason,
        answer: reply.status === "answered" ? reply.answer : undefined,
        citations: reply.citations.map((c) => ({
          key: keys.get(c.source_id),
          quote: c.quote,
        })),
      });
    }
    return { id: item.id, round, chatModel, choices, resolveMs, results };
  } finally {
    await service.close();
  }
}

if (import.meta.main) {
  for (const round of [1, 2])
    for (const item of cases)
      console.log(JSON.stringify(await trial(item, round)));
}
