import assert from "node:assert/strict";
import test from "node:test";
import { searchPlan, visibleCandidates } from "../src/search-plan.ts";
import { searchInput } from "../src/types.ts";
import { createTestWorker } from "./worker.mjs";

const model = "synthetic";

async function fixture(t) {
  const { mf, db, api } = await createTestWorker();
  t.after(() => mf.dispose());
  const candidates = (ids, filters = {}) => {
    const { where, values } = searchPlan(searchInput.parse(filters));
    return visibleCandidates(db, model, ids, where, values);
  };
  async function index(source) {
    const { id } = await api("/sources", source);
    return db
      .prepare(
        "UPDATE passages SET model=?, embedding='[1,0]' WHERE source_id=? RETURNING id",
      )
      .bind(model, id)
      .first("id");
  }
  return { api, db, candidates, index };
}

test("candidate visibility follows revisions, aliases, time, kind, model and erasure", async (t) => {
  const { api, db, candidates, index } = await fixture(t);
  const target = { kind: "note", key: "trip" };
  const note = {
    ...target,
    entities: ["ada@example.test"],
    at: "2025-01-01T00:00:00Z",
    until: "2025-01-02T00:00:00Z",
    raw: "Train",
  };
  const first = await index(note);
  const [{ recorded_at: asOf }] = await candidates([first]);
  const edit = { ...note, raw: "Boat" };
  const latest = await index(edit);
  const chat = await index({ kind: "chat", key: "chat", raw: "Boat" });
  const ids = [first, latest, chat];
  const find = async (filters) =>
    (await candidates(ids, filters)).map((row) => row.id);
  assert.deepEqual(await find(), [latest, chat]);
  assert.deepEqual(await find({ asOf }), [first]);
  assert.deepEqual(await find({ kind: "note" }), [latest]);
  assert.deepEqual(await find({ q: "boat" }), [latest]);
  assert.deepEqual(await find({ q: "boat", kind: "chat" }), [chat]);
  assert.deepEqual(await find({ entity: "Ada" }), []);
  await api("/identity", { entity: note.entities[0], aliases: ["Ada"] });
  assert.deepEqual(
    await find({ entity: "ADA", from: "2025-01-01T12:00:00Z" }),
    [latest],
  );
  assert.deepEqual(await find({ entity: "Ada", from: note.until }), []);
  assert.deepEqual(await find({ entity: "Ada", until: note.at }), []);
  await db
    .prepare("UPDATE passages SET model='different' WHERE id=?")
    .bind(chat)
    .run();
  assert.deepEqual(await find(), [latest]);
  const { confirm } = await api("/forget", target);
  await api("/forget", { ...target, confirm });
  assert.deepEqual(await find({ asOf }), []);
  const reimported = await index(edit);
  assert.notEqual(reimported, latest);
  assert.deepEqual(await find(), []);
  assert.equal((await candidates([reimported]))[0].body, "Boat");
});

test("candidate rank is unique, bounded, and limited only after filtering", async (t) => {
  const { api, db, candidates } = await fixture(t);
  const raw = Array.from(
    { length: 60 },
    (_, i) => "1/1/25, 12:00 - Ada: " + i,
  ).join("\n");
  await api("/sources", {
    kind: "whatsapp",
    key: "export",
    dateOrder: "DMY",
    offset: "+00:00",
    raw,
  });
  await db
    .prepare("UPDATE passages SET model=?, embedding='[1,0]'")
    .bind(model)
    .run();
  const { results } = await db
    .prepare("SELECT id FROM passages ORDER BY ordinal%2, ordinal DESC")
    .all();
  const ranked = results.map((row) => row.id);
  const missing = Array.from({ length: 39 }, (_, i) => 1000 + i);
  const picks = [...missing, ranked[0], ...ranked];
  const hits = await candidates(picks);
  assert.deepEqual(
    hits.map((row) => row.id),
    ranked.slice(0, 50),
  );
  assert.ok(hits.every((row) => !("embedding" in row)));
  assert.deepEqual(await candidates([]), []);
  for (const bad of [
    null,
    [...picks, ranked[0]],
    ["1"],
    [false],
    [0],
    [-1],
    [1.5],
    [Infinity],
    [Number.MAX_SAFE_INTEGER + 1],
  ])
    await assert.rejects(candidates(bad), { status: 400 });
});
