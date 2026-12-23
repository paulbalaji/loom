export function score({ passages, expected }, result) {
  if (result.status === "insufficient") {
    const { reason } = result;
    if (typeof reason !== "string" || !reason || reason.startsWith("invalid_"))
      return "invalid";
    return "withheld";
  }
  if (result.status !== "answered") return "invalid";
  if (!expected.length) return "unsupported";

  const { answer, citations } = result;
  if (typeof answer !== "string" || !Array.isArray(citations)) return "wrong";
  // Check every reference, even after the required values have been covered.
  for (const citation of citations) {
    const { source_id, ordinal, quote } = citation ?? {};
    const passage = passages.find((_, i) => String(i + 1) === source_id);
    if (
      ordinal !== 0 ||
      typeof quote !== "string" ||
      !quote.trim() ||
      !passage?.includes(quote)
    )
      return "wrong";
  }
  const complete = expected.every(
    ({ number, value }) =>
      answer.search(value) >= 0 &&
      citations.some(
        ({ source_id, quote }) =>
          source_id === String(number) && quote.search(value) >= 0,
      ),
  );
  return complete ? "correct" : "wrong";
}
