import assert from "node:assert/strict";

export const model = "synthetic-archive";
const distractors = 1024;
const date = (time) => "2025-04-01T" + time + ":00Z";

// All distractors outrank the five eligible passages globally. Only three
// eligible passages have a lexical match for the hybrid query.
export function vector(text) {
  if (text === "passport") return [-1, 0];
  if (text === "astronomy" || text === "telescope" || text.includes("Parcel"))
    return [1, 0];
  return [0.8, 0.6];
}

export async function corpus(api, index) {
  const add = async (key, raw, name = "Ada", at = "10:00", until) => {
    const { id, passages } = await api("/sources", {
      kind: "note",
      key,
      raw,
      entities: [name],
      at: date(at),
      until: until && date(until),
    });
    assert.equal(passages, 1);
    return id;
  };
  const drain = async (count) => {
    while (count > 0) {
      const { indexed } = await index();
      assert.ok(indexed > 0 && indexed <= count);
      count -= indexed;
    }
  };

  await api("/identity", { entity: "ada@example.test", aliases: ["Ada"] });
  const common = [
    await add("kit", "Telescope case", "Ada", "09:45", "10:15"),
    await add("glass", "Telescope lens"),
    await add("guide", "Star chart"),
  ];
  const past = await add("session", "Telescope at Pine Ridge");
  const historyOnly = await add("notes", "Lunar map", "Lee", "09:00", "10:00");
  const { recorded_at: asOf } = await api("/sources/" + historyOnly);
  await drain(5);

  const current = await add("session", "Telescope at Oak Hill");
  const entityOnly = await add("equipment", "Mirror mount", "Ada", "11:00");
  const timeOnly = await add("log", "Planetary observations", "Lee", "10:30");
  const { passages } = await api("/sources", {
    kind: "whatsapp",
    key: "deliveries",
    dateOrder: "DMY",
    offset: "+00:00",
    raw: Array.from(
      { length: distractors },
      (_, i) => "2/4/25 12:00 - Lee: Parcel " + i,
    ).join("\n"),
  });
  assert.equal(passages, distractors);
  await drain(distractors + 3);
  return {
    count: distractors + 8,
    groups: [
      [
        "entity",
        { entity: "ada@example.test" },
        [...common, current, entityOnly],
        past,
      ],
      [
        "time",
        { from: date("10:00"), until: date("11:00") },
        [...common, current, timeOnly],
        past,
      ],
      ["asOf", { asOf }, [...common, past, historyOnly], current],
    ],
  };
}

export async function measure(t, fixture, label, search, postfilter = false) {
  for (const [name, filters, expected, stale] of fixture.groups) {
    const elapsed = [];
    let staleHits = 0;
    const recalls = [];
    let unsupported = 0;
    for (const q of ["astronomy", "telescope", "passport"]) {
      const started = performance.now();
      const hits = await search({ ...filters, q, limit: 5 });
      elapsed.push(performance.now() - started);
      assert.ok(hits.length <= 5);
      const ids = hits.map((hit) => hit.source_id);
      staleHits += ids.filter((id) => id === stale).length;
      if (q === "passport") unsupported = hits.length;
      else {
        assert.ok(
          ids.every((id) => expected.includes(id)),
          name + " returned out-of-scope evidence",
        );
        recalls.push(new Set(ids).size / expected.length);
      }
    }
    const median = elapsed.sort((a, b) => a - b)[1];
    t.diagnostic(
      [
        label,
        "passages=" + fixture.count,
        "filter=" + name,
        "semantic recall@5=" + recalls[0].toFixed(2),
        "hybrid recall@5=" + recalls[1].toFixed(2),
        "unsupported hits=" + unsupported + " (1 query)",
        "stale hits=" + staleHits + " (3 queries)",
        "p50=" + median.toFixed(2) + "ms (3 queries)",
      ].join(" "),
    );
    assert.equal(staleHits, 0);
    assert.equal(unsupported, 0);
    assert.deepEqual(recalls, postfilter ? [0, 3 / 5] : [1, 1]);
  }
}
