import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { cosine } from "../src/cosine.ts";

const suffix = process.platform === "darwin" ? "dylib" : "so";
const library = new URL(`../dist/loom_cosine.${suffix}`, import.meta.url);
const db = new DatabaseSync(":memory:", { allowExtension: true });
after(() => db.close());
try {
  db.loadExtension(fileURLToPath(library));
} finally {
  db.enableLoadExtension(false);
}

function blob(values) {
  const bytes = Buffer.alloc(values.length * 8);
  values.forEach((value, i) => bytes.writeDoubleLE(value, i * 8));
  return bytes;
}

const score = db.prepare("SELECT loom_cosine(?, ?) AS score");
const native = (a, b) => score.get(blob(a), blob(b)).score;

test("invalid storage types, byte counts and dimensions return SQL NULL", () => {
  const unit = blob([1]);
  for (const invalid of [
    null,
    2,
    1.5,
    "12345678",
    blob([]),
    Buffer.alloc(9),
    Buffer.alloc(8193 * 8),
  ]) {
    assert.equal(score.get(invalid, invalid).score, null);
    assert.equal(score.get(invalid, unit).score, null);
    assert.equal(score.get(unit, invalid).score, null);
  }
  assert.equal(native([1, 2], [1]), null);
  assert.equal(native([1], [1, 2]), null);
});

test("undefined scores return zero and valid negative scores retain their sign", () => {
  for (const value of [0, NaN, Infinity, -Infinity]) {
    assert.equal(native([value], [1]), 0);
    assert.equal(native([1], [value]), 0);
  }
  assert.equal(native([Number.MAX_VALUE], [Number.MAX_VALUE]), 0);
  // Both norms are nonzero, but multiplying them underflows before sqrt.
  for (const evaluate of [native, cosine])
    assert.equal(evaluate([1e-100], [1e-100]), 0);
  assert.equal(native([1, 0], [0, 1]), 0);
  assert.equal(native([-2], [4]), -1);
});

test("native scores agree with TypeScript through 8192 dimensions", () => {
  for (const n of [1, 3, 8, 31, 384, 1536, 8192]) {
    const a = Array.from({ length: n }, (_, i) => Math.cos(i + 1));
    const b = a.map((x, i) => Math.sin(i) - x / 3);
    const result = native(a, b);
    assert.equal(typeof result, "number");
    assert.ok(Math.abs(result - cosine(a, b)) < 1e-12, `${n} dimensions`);
  }
});

test("rank only visible same-model passages, include 0.5, break ties newest first", () => {
  db.exec(
    "CREATE TABLE passages(id INTEGER PRIMARY KEY, embedding BLOB, model TEXT, superseded_at TEXT)",
  );
  const insert = db.prepare("INSERT INTO passages VALUES(?,?,?,?)");
  const query = [1, 0, 0, 0];
  const rows = [
    [1, [1, 1, 1, 1], "current", null],
    [2, [1, 1, 0, 0], "current", null],
    [3, [1, 1, 1, 1.01], "current", null],
    [4, [2, 2, 0, 0], "current", null],
    [5, query, "previous", null],
    [6, query, "current", "2025-01-01"],
    // The oldest qualifying score ties for the final place in the top 50.
    ...Array.from({ length: 48 }, (_, i) => [
      7 + i,
      [1, 1, 1, 1],
      "current",
      null,
    ]),
  ];
  for (const [id, vector, model, until] of rows)
    insert.run(id, blob(vector), model, until);
  const expected = rows
    .filter(([, , model, until]) => model === "current" && until === null)
    .map(([id, vector]) => ({ id, score: cosine(query, vector) }))
    .filter((r) => r.score >= 0.5)
    .sort((a, b) => b.score - a.score || b.id - a.id)
    .map((r) => r.id);
  assert.equal(expected.length, 51);
  assert.deepEqual(expected.slice(0, 2), [4, 2]);
  assert.deepEqual(expected.slice(49), [7, 1]);
  const rank = db.prepare(`
    SELECT id, loom_cosine(embedding, ?) AS score FROM passages
    WHERE model=? AND superseded_at IS NULL AND score >= 0.5
    ORDER BY score DESC, id DESC LIMIT ?
  `);
  for (const limit of [2, 50, 51]) {
    const hits = rank.all(blob(query), "current", limit);
    assert.deepEqual(
      hits.map((r) => r.id),
      expected.slice(0, limit),
    );
  }
});
