import assert from "node:assert/strict";
import { cases } from "../test/followup-fixture.mjs";
import { archive } from "../test/service-fixture.mjs";
import { questionCommand } from "./native-ask.mjs";
import { resolveSubject } from "./native-reference.mjs";

const model = process.env.LOOM_EVAL_CHAT_MODEL || "qwen2.5:7b";
const earlier = "qwen2.5:3b";

export function score(expected, answer, citations) {
  if (!expected) return "unsupported";
  return !expected.distractor.test(answer) &&
    expected.value.test(answer) &&
    citations.some(
      (c) => c.key === expected.key && expected.value.test(c.quote),
    )
    ? "correct"
    : "wrong";
}

// Use one archive per case. Copy the exact prior turn into both threads,
// including its citations, so a model switch cannot change the comparison.
export async function compare(item, reverse) {
  const service = archive();
  try {
    const api = await service.start();
    const sources = new Map();
    async function put(note) {
      const { id } = await api("/sources", {
        kind: "note",
        title: "Note",
        at: "2026-01-01T00:00:00Z",
        ...note,
      });
      sources.set(id, note.key);
    }
    for (const note of item.notes) await put(note);
    const history = (thread) => api("/threads/history", { thread });
    for (const q of item.prior) {
      const priorModel = item.switchModel ? earlier : undefined;
      const result = await questionCommand(api, [
        "chat",
        "baseline",
        q,
        JSON.stringify({ chatModel: priorModel }),
      ]);
      const turn = (await history("baseline")).turns.at(-1);
      assert.equal(turn.id, result.id);
      const { question, answer, status, model, citations, inputs } = turn;
      await api("/threads/append", {
        thread: "candidate",
        head: (await history("candidate")).head,
        question,
        answer,
        status,
        model,
        citations,
        inputs,
      });
    }
    if (item.edit) await put(item.edit);
    const context = async (thread) =>
      (await history(thread)).turns.map(
        ({ question, answer, status, model }) => ({
          question,
          answer,
          status,
          model,
        }),
      );
    const prior = await context("baseline");
    assert.deepEqual(await context("candidate"), prior);
    assert.equal(prior.length, item.edit ? 0 : item.prior.length);
    const start = performance.now();
    const subject = await resolveSubject(model, prior.at(-1)?.question, item.q);
    const resolveMs = Math.round(performance.now() - start);
    const run = async (thread) => {
      const span = thread === "candidate" ? subject : undefined;
      const q = span ? span + ": " + item.q : item.q;
      let keys;
      // Exercise the regular proposal and review with the same query as search.
      // Store the original text. Zig must reconstruct q under the write lock.
      const client = async (path, data) => {
        if (path === "/threads/append")
          return api(path, { ...data, question: item.q, subject: span });
        const result = await api(path, data);
        if (path === "/search") keys = result.hits.map((h) => h.source_key);
        return result;
      };
      const began = performance.now();
      const result = await questionCommand(client, [
        "chat",
        thread,
        q,
        JSON.stringify({ chatModel: model }),
      ]);
      const ms = Math.round(performance.now() - began);
      assert.equal((await history(thread)).turns.at(-1).question, item.q);
      if (result.status === "insufficient")
        return { keys, ms, outcome: "withheld", reason: result.reason };
      assert.equal(result.status, "answered");
      const citations = result.citations.map(({ source_id, quote }) => ({
        key: sources.get(source_id),
        quote,
      }));
      return {
        keys,
        ms,
        outcome: score(item.expected, result.answer, citations),
        answer: result.answer,
        citations,
      };
    };
    // Reuse unchanged requests. Alternating the others keeps one variant
    // from always running first.
    const first = subject && reverse ? "candidate" : "baseline";
    const row = { prior, subject, first, resolveMs };
    row[first] = await run(first);
    if (!subject) row.candidate = row.baseline;
    else {
      const second = reverse ? "baseline" : "candidate";
      row[second] = await run(second);
    }
    return row;
  } finally {
    await service.close();
  }
}

if (import.meta.main) {
  for (let round = 1; round <= 2; round++) {
    for (const [i, item] of cases.entries()) {
      const trial = await compare(item, (Math.floor(i / 2) + round) % 2 === 0);
      console.log(JSON.stringify({ round, id: item.id, model, ...trial }));
    }
  }
}
