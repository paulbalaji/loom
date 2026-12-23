import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { fuse as workerFuse } from "../src/search-plan.ts";

const suffix = process.platform === "darwin" ? "dylib" : "so";
const db = new DatabaseSync(":memory:", { allowExtension: true });
after(() => db.close());
try {
  db.loadExtension(
    fileURLToPath(new URL(`../dist/loom_cosine.${suffix}`, import.meta.url)),
  );
} finally {
  db.enableLoadExtension(false);
}

const query = db.prepare(`
  SELECT loom_fuse(value ->> 0, value ->> 1, value ->> 2, value ->> 3) AS ids
  FROM json_each(?)
`);

function fuse(rows) {
  return JSON.parse(query.get(JSON.stringify(rows)).ids);
}

function reference(rows) {
  const lists = [[], []];
  for (const [id, channel, rank, discount] of rows)
    lists[channel][rank] = { id, kind: discount ? "chat" : "note" };
  return workerFuse(lists[0], lists[1]).map((hit) => hit.id);
}

test("lexical ties precede semantic-only ties, even when chat is downweighted", () => {
  assert.deepEqual(fuse([]), []);
  // A chat at lexical rank 0 ties a full-weight hit at semantic rank 30.
  const rows = [
    [8, 1, 30, 0],
    [9, 0, 0, 1],
    [2, 1, 0, 0],
    [7, 0, 1, 0],
    [7, 1, 1, 0],
  ];
  assert.deepEqual(fuse(rows), [7, 2, 9, 8]);
  assert.deepEqual(fuse(rows.reverse()), [7, 2, 9, 8]);
});

test("all overlap sizes match Worker ordering independently of SQLite row order", () => {
  for (let overlap = 0; overlap <= 50; overlap++) {
    const rows = [];
    for (let rank = 0; rank < 50; rank++) {
      const a = Number.MAX_SAFE_INTEGER - rank;
      const b = Number.MAX_SAFE_INTEGER - (99 - overlap - rank);
      rows.push(
        [a, 0, rank, Number(a % 5 === 0)],
        [b, 1, rank, Number(b % 5 === 0)],
      );
    }
    const expected = reference(rows);
    assert.equal(expected.length, 100 - overlap);
    assert.deepEqual(fuse(rows), expected);
    assert.deepEqual(fuse(rows.reverse()), expected);
  }
});

test("aggregate storage is independent across groups and repeated statements", () => {
  const grouped = db.prepare(`
    WITH candidates(g,id,channel,rank,discount) AS (
      VALUES (1,10,0,0,0), (2,11,0,0,1), (1,12,1,0,0), (2,12,1,0,0)
    )
    SELECT loom_fuse(id,channel,rank,discount) AS ids FROM candidates GROUP BY g ORDER BY g
  `);
  for (let i = 0; i < 2; i++)
    assert.deepEqual(
      grouped.all().map((row) => JSON.parse(row.ids)),
      [
        [10, 12],
        [12, 11],
      ],
    );
});

test("invalid SQLite inputs and duplicate candidates fail without affecting the next group", () => {
  const first = [1, 0, 0, 0];
  for (const invalid of [
    [0, 0, 1, 0],
    [-1, 0, 1, 0],
    [Number.MAX_SAFE_INTEGER + 1, 0, 1, 0],
    [2, 2, 1, 0],
    [2, -1, 1, 0],
    [2, 0, -1, 0],
    [2, 1, 50, 0],
    [2, 0, 1, -1],
    [2, 0, 1, 2],
    [null, 0, 1, 0],
    [2, "0", 1, 0],
    [2, 0, 1.1, 0],
    [2, 0, 1, null],
    [2, 0, 0, 0],
    [1, 0, 1, 0],
    [1, 1, 1, 1],
  ]) {
    assert.throws(() => fuse([first, invalid]), /loom_fuse/);
    assert.deepEqual(fuse([first]), [1]);
  }
});
