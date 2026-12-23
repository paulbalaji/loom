import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StatementSync } from "node:sqlite";
import test from "node:test";
import { openSearch } from "../scripts/sqlite-search.mjs";
import { writeSnapshot } from "./search-snapshot.mjs";
import { forget, openWriter, replace } from "./update-archive.mjs";
import { openIndex } from "./update-index.mjs";

const first = {
  key: "flight",
  raw: "zeppelin",
  at: "2025-03-01T00:00:00.000Z",
};
const next = { ...first, raw: "balloon", at: "2025-03-02T00:00:00.000Z" };
const historical = { asOf: first.at };
const query = { q: "airship" };

function setup(t, layout) {
  const dir = mkdtempSync(join(tmpdir(), "loom-visibility-"));
  const path = join(dir, "archive.sqlite");
  const options = {
    model: "alpha",
    embed: () => [1, 0],
    table: layout === "table",
    indexPath: layout === "sidecar" ? path + ".index" : undefined,
  };
  const handles = [];
  t.after(() => {
    for (const handle of handles.reverse()) handle.close();
    rmSync(dir, { recursive: true, force: true });
  });
  writeSnapshot(path, { sources: [], passages: [], identities: [] }, new Map());
  const db = openWriter(path);
  handles.push(db);
  const old = replace(db, first);
  function start(opts) {
    const index = openIndex(db, opts);
    const reader = openSearch(path, opts);
    handles.push(reader);
    return { index, reader };
  }
  return { db, old, options, start };
}

// Commit through the other WAL connection after SQLite has materialized
// the rows, before the synchronous reader can hand them to its caller.
function onRead(t, method, sql, commit) {
  const original = StatementSync.prototype[method];
  let calls = 0;
  t.mock.method(StatementSync.prototype, method, function (...args) {
    const rows = Reflect.apply(original, this, args);
    if (this.sourceSQL.includes(sql)) commit(++calls, rows);
    return rows;
  });
  return () => calls;
}

for (const layout of ["inline", "table", "sidecar"]) {
  test(
    layout +
      " discards a ranking superseded before handoff and revokes its citation",
    (t) => {
      const { db, start, options, old } = setup(t, layout);
      const { reader, index } = start(options);
      assert.equal(index.batch(), 1);
      const [hit] = reader.search(query).hits;
      assert.equal(reader.citation(hit).original.raw, first.raw);
      assert.throws(() => reader.citation({ ...hit, ordinal: 1 }), {
        status: 404,
      });
      const calls = onRead(t, "all", "loom_fuse", (n, rows) => {
        if (n !== 1) return;
        assert.equal(rows[0].source_id, old.id);
        replace(db, next);
        assert.equal(index.batch(), 1);
      });
      const { hits } = reader.search(query);
      assert.equal(calls(), 2);
      assert.deepEqual(
        hits.map((h) => h.body),
        [next.raw],
      );
      assert.throws(() => reader.citation(hit), { status: 404 });
      assert.equal(reader.citation(hit, historical).original.raw, first.raw);
      assert.throws(() => reader.citation(hit, { asOf: next.at }), {
        status: 404,
      });
      assert.equal(
        reader.search({ ...query, ...historical }).hits[0].source_id,
        old.id,
      );
      const reads = onRead(t, "get", "o.blob", (n, row) => {
        if (n === 1) {
          assert.equal(row.id, old.id);
          assert.equal(forget(db, first.key), 2);
        }
      });
      assert.throws(() => reader.citation(hit, historical), { status: 404 });
      assert.equal(reads(), 1);
      assert.throws(() => reader.original(old.id), { status: 404 });
      assert.deepEqual(reader.search({ ...query, ...historical }).hits, []);
      assert.equal(index.prune(), layout === "sidecar" ? 2 : 0);
    },
  );

  test(
    layout + " discards an erased lexical and semantic hit before handoff",
    (t) => {
      const { db, start, options } = setup(t, layout);
      const { reader, index } = start(options);
      assert.equal(index.batch(), 1);
      const calls = onRead(t, "all", "loom_fuse", (n, rows) => {
        if (n === 1) {
          assert.equal(rows[0].body, first.raw);
          assert.equal(forget(db, first.key), 1);
        }
      });
      assert.deepEqual(reader.search({ q: first.raw }), {
        hits: [],
        semantic: "unindexed",
      });
      assert.equal(calls(), 2);
    },
  );

  test(
    layout + " skips a late vector and keeps model changes isolated",
    (t) => {
      const { db, start, options } = setup(t, layout);
      const { reader, index } = start({
        ...options,
        embed: (text) => {
          if (text.includes(first.raw)) replace(db, next);
          return [1, 0];
        },
      });
      assert.equal(index.batch(), 1);
      assert.equal(
        reader.search({ ...query, ...historical }).semantic,
        "unindexed",
      );
      assert.equal(index.batch(), 1);
      assert.equal(reader.search(query).hits[0].body, next.raw);
      index.close();
      const beta = start({ ...options, model: "beta", embed: () => [0, 1, 0] });
      assert.equal(beta.reader.search(query).semantic, "unindexed");
      assert.equal(beta.reader.search({ q: next.raw }).hits[0].body, next.raw);
      assert.equal(beta.index.batch(), 1);
      assert.equal(beta.reader.search(query).hits[0].body, next.raw);
      assert.deepEqual(reader.search(query), {
        hits: [],
        semantic: "unindexed",
      });
      assert.equal(beta.index.batch(), 0);
    },
  );
}

test("continuous commits fail closed with bounded retries and one query embedding", (t) => {
  const { db, start, options } = setup(t, "table");
  let embeds = 0;
  const { reader } = start({
    ...options,
    embed: () => {
      embeds++;
      return [1, 0];
    },
  });
  const calls = onRead(t, "all", "loom_fuse", (n) =>
    replace(db, { ...next, key: "new-" + n }),
  );
  assert.throws(() => reader.search({ q: first.raw }), { status: 409 });
  assert.equal(calls(), 3);
  assert.equal(embeds, 1);
});
