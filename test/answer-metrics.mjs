import assert from "node:assert/strict";

function median(samples) {
  if (!samples.length) return null;
  samples.sort((a, b) => a - b);
  const mid = Math.floor(samples.length / 2);
  const value =
    samples.length % 2 ? samples[mid] : (samples[mid - 1] + samples[mid]) / 2;
  return Number(value.toFixed(2));
}

function grounded({ expected, accept, reject }, hits, { answer, citations }) {
  return (
    answer.search(accept) >= 0 &&
    (!reject || answer.search(reject) < 0) &&
    citations.some(
      ({ source_id, ordinal, quote }) =>
        source_id === expected[0] &&
        quote.search(accept) >= 0 &&
        hits.some(
          (hit) =>
            hit.source_id === source_id &&
            hit.ordinal === ordinal &&
            (hit.body.includes(quote) || hit.title.includes(quote)),
        ),
    )
  );
}

export async function evaluate(questions, stale, search, answer) {
  const searchMs = [],
    generationMs = [];
  const retrievalMisses = [],
    unsupportedHitIds = [];
  const wrongIds = [],
    answerableAbstentionIds = [],
    unsupportedAnswerIds = [],
    invalidIds = [];
  const withheld = { answerable: {}, unsupported: {} };
  const invalidByReason = {
    invalid_proposal: 0,
    invalid_quote: 0,
    invalid_verdict: 0,
  };
  let supported = 0,
    correct = 0,
    unsupportedAbstentions = 0,
    invalidSupported = 0;

  for (const [i, question] of questions.entries()) {
    const id = i + 1;
    const { q, expected } = question;
    assert.ok(Array.isArray(expected) && expected.length <= 1);
    if (expected.length) assert.ok(question.accept instanceof RegExp);
    const started = performance.now();
    const hits = await search(q);
    searchMs.push(performance.now() - started);
    assert.ok(
      Array.isArray(hits) && hits.length <= 5,
      "Expected at most five hits",
    );
    assert.ok(
      !hits.some((hit) => stale.includes(hit.source_id)),
      "Stale evidence for question " + id,
    );
    if (expected.length) {
      supported++;
      if (!hits.some((hit) => hit.source_id === expected[0]))
        retrievalMisses.push(id);
    } else if (hits.length) unsupportedHitIds.push(id);

    if (!answer) continue;
    const before = performance.now();
    const result = await answer(q, hits);
    // Empty searches return immediately without calling a model.
    if (hits.length) generationMs.push(performance.now() - before);
    assert.ok(
      !result.citations.some((c) => stale.includes(c.source_id)),
      "Stale citation for question " + id,
    );
    if (result.status === "answered") {
      if (!expected.length) unsupportedAnswerIds.push(id);
      else if (grounded(question, hits, result)) correct++;
      else wrongIds.push(id);
      continue;
    }
    assert.ok(
      result.status === "insufficient" && !result.citations.length,
      "Unexpected answer status",
    );
    const { reason } = result;
    assert.equal(
      reason === "no_hits",
      !hits.length,
      "Inconsistent no_hits response",
    );
    const invalid = Object.hasOwn(invalidByReason, reason);
    assert.ok(
      invalid ||
        ["no_hits", "declined", "rejected", "unsupported_number"].includes(
          reason,
        ),
      "Unexpected abstention reason",
    );
    const group = expected.length ? withheld.answerable : withheld.unsupported;
    (group[reason] ??= []).push(id);
    if (invalid) {
      invalidIds.push(id);
      invalidByReason[reason]++;
      if (expected.length) invalidSupported++;
      continue;
    }
    if (expected.length) answerableAbstentionIds.push(id);
    else unsupportedAbstentions++;
  }

  return {
    supported,
    recalledAt5: supported - retrievalMisses.length,
    retrievalMisses,
    unsupported: questions.length - supported,
    unsupportedHits: unsupportedHitIds.length,
    unsupportedHitIds,
    staleHits: 0,
    searchP50Ms: median(searchMs),
    generation: answer
      ? {
          correct,
          wrong: wrongIds.length,
          wrongIds,
          answerableAbstentions: answerableAbstentionIds.length,
          answerableAbstentionIds,
          unsupportedAbstentions,
          unsupportedAnswers: unsupportedAnswerIds.length,
          unsupportedAnswerIds,
          withheld,
          invalidIds,
          invalidByReason,
          invalidSupported,
          invalidUnsupported: invalidIds.length - invalidSupported,
          timed: generationMs.length,
          p50Ms: median(generationMs),
        }
      : null,
  };
}
