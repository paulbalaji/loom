import assert from "node:assert/strict";
import test from "node:test";
import { convertV4MiniflareOptions } from "miniflare";
import { createTestWorker } from "./worker.mjs";

const date = (time) => `2025-03-10T${time}:00Z`;
const note = (key, raw) => ({ kind: "note", key, raw, at: date("08:00") });

async function corpus(api, model) {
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
  if (model) assert.equal((await api("/tick", {})).indexed, 12);
  const initialMs = performance.now() - started;
  const venue = await add(note("venue", "The recital will be at Copper Hall."));
  assert.equal((await api("/sources", original)).inserted, false);
  if (model) assert.equal((await api("/tick", {})).indexed, 1);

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

async function measure(t, api, { stale, questions }, mode, structured) {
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

const model = process.env.LOOM_EVAL_MODEL;
test("retrieval recall@5 on synthetic sources", async (t) => {
  for (const selected of model ? [undefined, model] : [undefined]) {
    const { api, mf, db } = await createTestWorker(
      selected
        ? {
            bindings: { OLLAMA_EMBED_MODEL: selected },
            outboundService: async (req) => {
              assert.equal(req.url, "http://127.0.0.1:11434/api/embed");
              return fetch(req.url, {
                method: "POST",
                body: await req.text(),
                headers: { "content-type": "application/json" },
                redirect: "error",
                signal: AbortSignal.timeout(20000),
              });
            },
          }
        : {},
    );
    try {
      const fixture = await corpus(api, selected);
      if (selected)
        t.diagnostic(
          `embedding model=${selected} initial index=${fixture.initialMs.toFixed(2)}ms for 12 passages`,
        );
      for (const mode of selected ? ["hybrid", "semantic"] : ["lexical"]) {
        // Remove lexical candidates only in the disposable Miniflare instance.
        if (mode === "semantic") await db.prepare("DELETE FROM fulltext").run();
        for (const structured of [false, true])
          await measure(t, api, fixture, mode, structured);
      }
    } finally {
      await mf.dispose();
    }
  }
});

test("cosine ranking handles scale, signs, zeros and dimension mismatches", async (t) => {
  const vectors = [
    [1, 2, -3],
    [20, 40, -40],
    [1, 2, 0],
    [-1, -2, 3],
    [0, 0, 0],
    [1, 2],
  ];
  const { api, mf } = await createTestWorker({
    bindings: { OLLAMA_EMBED_MODEL: "test" },
    outboundService: async (req) => {
      const { input } = await req.json();
      return Response.json({
        embeddings: input.length === 1 ? [[1, 2, -3]] : vectors,
      });
    },
  });
  t.after(() => mf.dispose());
  for (const i of vectors.keys())
    await api("/sources", note("v" + i, "sample"));
  assert.equal((await api("/tick", {})).indexed, vectors.length);
  const { hits, semantic } = await api("/search", { q: "unmatched" });
  assert.equal(semantic, "active");
  assert.deepEqual(
    hits.map((h) => h.source_key),
    ["v0", "v1", "v2"],
  );
});

test("a rolling reindex preserves keyword results and never mixes model IDs", async (t) => {
  const { api, mf, options } = await createTestWorker({
    bindings: { OLLAMA_EMBED_MODEL: "old" },
    outboundService: async (req) => {
      const { input, model } = await req.json();
      // The same vector has a different meaning in each model.
      const match = model === "old" ? "tail" : "head";
      return Response.json({
        embeddings: input.map((text) => {
          if (text === "tail") return [0, 0, 1];
          return text === "concept" || text.endsWith(match)
            ? [1, 0, 0]
            : [0, 1, 0];
        }),
      });
    },
  });
  t.after(() => mf.dispose());
  const keys = async (q) =>
    (await api("/search", { q })).hits.map((h) => h.source_key);
  // Span two 16-passage index batches. The old match is in the second batch.
  await api("/sources", note("first", "head"));
  for (let i = 0; i < 15; i++)
    await api("/sources", note("other" + i, "sample"));
  await api("/sources", note("last", "tail"));
  await api("/tick", {});
  await api("/tick", {});
  assert.deepEqual(await keys("concept"), ["last"]);

  await mf.setOptions(
    convertV4MiniflareOptions({
      ...options,
      bindings: { ...options.bindings, OLLAMA_EMBED_MODEL: "new" },
    }),
  );
  assert.deepEqual(await keys("concept"), []);
  assert.deepEqual(await keys("tail"), ["last"]);
  assert.equal((await api("/tick", {})).indexed, 16);
  assert.deepEqual(await keys("concept"), ["first"]);
  assert.deepEqual(await keys("tail"), ["last"]);
  assert.equal((await api("/tick", {})).indexed, 1);
  assert.deepEqual(await keys("concept"), ["first"]);
  assert.deepEqual(await keys("tail"), ["last"]);
});
