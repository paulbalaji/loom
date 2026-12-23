import assert from "node:assert/strict";

const date = (time) => `2025-03-10T${time}:00Z`;
export const note = (key, raw) => ({
  kind: "note",
  key,
  raw,
  at: date("08:00"),
});

export async function corpus(api, index) {
  async function add(source) {
    const { id, passages } = await api("/sources", source);
    assert.equal(passages, 1);
    return id;
  }
  const gear = await add(note("gear", "The bicycle helmet is in the shed."));
  const health = await add(
    note("health", "The veterinarian will vaccinate our puppy on Friday."),
  );
  const travel = await add(
    note("travel", "The train departs from platform nine."),
  );
  const original = note("venue", "The recital will be at Saffron Hall.");
  const stale = await add(original);

  // The two boundaries and later distractors make the scope of a briefing matter.
  await api("/identity", {
    entity: "ada@example.test",
    aliases: ["Ada", "A. Green"],
  });
  const meetings = [
    ["08:45", "09:15", "Ada"],
    ["09:00", "09:30", "ada@example.test"],
    ["09:10", "09:40", "Lee"],
    ["09:30", "09:45", "Ray"],
    ["10:00", "10:15", "Moe"],
    ["11:00", "11:15", "Eli"],
    ["12:00", "12:15", "Sam"],
    ["13:00", "13:15", "Joe"],
  ];
  const rooms = [];
  for (const [i, [start, end, person]] of meetings.entries()) {
    rooms.push(
      await add({
        ...note("room" + i, "Team briefing"),
        at: date(start),
        until: date(end),
        entities: [person],
      }),
    );
  }
  const started = performance.now();
  if (index) assert.equal((await index()).indexed, 12);
  const initialMs = performance.now() - started;
  const venue = await add(note("venue", "The recital will be at Copper Hall."));
  assert.equal((await api("/sources", original)).inserted, false);
  if (index) assert.equal((await index()).indexed, 1);

  const questions = [
    ["Where is the bicycle helmet?", [gear]],
    ["When will the veterinarian visit?", [health]],
    ["Which platform for the train?", [travel]],
    ["Where is the recital?", [venue]],
    ["Where did I store protective headgear for cycling?", [gear]],
    ["When does my dog get its shots?", [health]],
    ["Which track should I board the railway service on?", [travel]],
    [
      "Who attended the team briefing?",
      [rooms[0], rooms[1]],
      { entity: "A. Green" },
    ],
    [
      "When was the briefing?",
      [rooms[1], rooms[2]],
      { from: date("09:15"), until: date("09:30") },
    ],
    ["What is my passport number?", []],
    ["What colour is the bicycle?", []],
  ];
  return { stale, initialMs, questions };
}

export async function measure(t, api, { stale, questions }, mode, structured) {
  const elapsed = [];
  const recalls = [];
  const misses = [];
  let empty = 0;
  for (const [i, [q, expected, filters]] of questions.entries()) {
    const started = performance.now();
    const { hits, semantic } = await api("/search", {
      q,
      limit: 5,
      ...(structured ? filters : {}),
    });
    elapsed.push(performance.now() - started);
    assert.equal(semantic, mode === "lexical" ? "off" : "active");
    assert.ok(hits.length <= 5);
    const found = new Set(hits.map((hit) => hit.source_id));
    assert.ok(!found.has(stale), "superseded version retrieved");
    if (structured && filters) {
      for (const id of found)
        assert.ok(expected.includes(id), "out-of-scope meeting");
    }
    if (!expected.length) {
      if (!found.size) empty++;
      continue;
    }
    const recall =
      expected.filter((id) => found.has(id)).length / expected.length;
    if (i < 4 && mode === "lexical") assert.equal(recall, 1, q);
    if (filters && structured && mode !== "semantic")
      assert.equal(recall, 1, q);
    if (recall < 1) misses.push(i + 1);
    recalls.push(recall);
  }
  const mean = recalls.reduce((a, b) => a + b) / recalls.length;
  const median = elapsed.sort((a, b) => a - b)[Math.floor(elapsed.length / 2)];
  t.diagnostic(
    `${mode} structured=${structured} recall@5=${mean.toFixed(3)} (n=${recalls.length}) empty=${empty}/${elapsed.length - recalls.length} p50=${median.toFixed(2)}ms (n=${elapsed.length}) incomplete=[${misses}]`,
  );
}
