import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openSearch } from "../scripts/sqlite-search.mjs";
import { fixture, snapshotRows } from "./search-fixture.mjs";
import { writeSnapshot } from "./search-snapshot.mjs";
import { serve } from "./search-service.mjs";

async function archive(t) {
  const dir = mkdtempSync(join(tmpdir(), "loom-parity-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = await fixture({ count: 128, dimensions: 32 });
  t.after(() => f.mf.dispose());
  const file = join(dir, "search.sqlite");
  const rows = await snapshotRows(f.db);
  writeSnapshot(file, rows, f.originals);
  return { dir, file, rows, ...f };
}

test("SQLite and Zig return the same ordered hits, statuses and original citations as D1", async (t) => {
  const f = await archive(t);
  const hash = () =>
    createHash("sha256").update(readFileSync(f.file)).digest("hex");
  const before = hash();
  const expected = [];
  for (const query of f.queries) expected.push(await f.api("/search", query));
  const keys = (i) => expected[i].hits.map((h) => h.source_key);
  const bodies = (i) => expected[i].hits.map((h) => h.body);
  assert.equal(keys(0)[0], "gear");
  assert.deepEqual(
    bodies(0).slice(1),
    [127, 126, 125, 124].map((i) => "Lee: Parcel " + i),
  );
  assert.deepEqual(keys(1).slice(0, 2), ["gear", "shop"]);
  assert.deepEqual(keys(2), ["gear"]);
  assert.equal(expected[3].semantic, "unindexed");
  assert.deepEqual(keys(4), ["legacy"]);
  assert.deepEqual(bodies(5), ["Recital at Copper Hall."]);
  assert.deepEqual(bodies(6), ["Recital at Saffron Hall."]);
  assert.equal(expected[8].hits[0].ordinal, 1);
  assert.deepEqual(
    expected[9].hits.map((h) => h.ordinal),
    [1],
  );
  assert.deepEqual(
    expected[10].hits.map((h) => h.ordinal),
    [2, 1, 0],
  );
  assert.deepEqual(keys(12), ["question"]);
  for (const i of [3, 7, 11, 14, 15]) assert.deepEqual(keys(i), []);
  for (const control of [false, true]) {
    const reader = openSearch(f.file, {
      model: f.model,
      embed: f.embed,
      control,
    });
    try {
      const cited = new Set();
      for (const [i, query] of f.queries.entries()) {
        const result = reader.search(query);
        assert.deepEqual(result, expected[i]);
        for (const hit of result.hits) {
          if (cited.has(hit.source_id)) continue;
          cited.add(hit.source_id);
          assert.deepEqual(
            reader.original(hit.source_id),
            await f.api("/sources/" + hit.source_id),
          );
        }
      }
      assert.throws(() => reader.search({ q: "!!!" }), { status: 400 });
      assert.throws(() => reader.search({ limit: 21 }));
      assert.throws(() => reader.original("0".repeat(64)), { status: 404 });
    } finally {
      reader.close();
    }
  }
  assert.equal(hash(), before);
});

test("unavailable embedding and model switches preserve lexical matches", async (t) => {
  const f = await archive(t);
  for (const [model, embed, status] of [
    [null, f.embed, "off"],
    ["other", f.embed, "unindexed"],
    [
      f.model,
      () => {
        throw Error("offline");
      },
      "unavailable",
    ],
  ]) {
    const reader = openSearch(f.file, { model, embed });
    try {
      const result = reader.search({ q: "helmet", kind: "note" });
      assert.equal(result.semantic, status);
      assert.deepEqual(result.hits.map((h) => h.source_key).sort(), [
        "gear",
        "shop",
      ]);
    } finally {
      reader.close();
    }
  }
});

test("a subsequent SQLite read observes a committed deletion and detects a damaged original", async (t) => {
  const f = await archive(t);
  const reader = openSearch(f.file, f);
  const writer = new DatabaseSync(f.file);
  try {
    const first = reader.search(f.queries[2]).hits[0];
    writer
      .prepare("UPDATE originals SET blob='{}' WHERE id=?")
      .run(first.source_id);
    assert.throws(() => reader.original(first.source_id), { status: 503 });
    writer.prepare("DELETE FROM originals WHERE id=?").run(first.source_id);
    assert.throws(() => reader.original(first.source_id), { status: 503 });
    writer.prepare("DELETE FROM sources WHERE id=?").run(first.source_id);
    assert.deepEqual(reader.search(f.queries[2]).hits, []);
    assert.ok(
      !reader
        .search({ q: "helmet" })
        .hits.some((h) => h.source_id === first.source_id),
    );
    assert.deepEqual(
      reader.search({ ...f.queries[2], asOf: first.recorded_at }).hits,
      [],
    );
    assert.throws(() => reader.original(first.source_id), { status: 404 });
  } finally {
    writer.close();
    reader.close();
  }
});

test("loopback search harness serves the same payload for both SQLite implementations", async (t) => {
  const f = await archive(t);
  for (const mode of ["typescript", "zig"]) {
    const service = await serve(mode, f.dir, 32);
    try {
      assert.deepEqual(
        await service.search(f.queries[1]),
        await f.api("/search", f.queries[1]),
      );
    } finally {
      await service.close();
    }
  }
});
