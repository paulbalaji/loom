import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup } from "node:sqlite";
import test from "node:test";
import { openSearch } from "../scripts/sqlite-search.mjs";
import { writeSnapshot } from "./search-snapshot.mjs";
import { forget, openWriter, replace } from "./update-archive.mjs";
import { openIndex } from "./update-index.mjs";

const at = "2025-03-01T00:00:00.000Z";
const later = "2025-03-02T00:00:00.000Z";
// "airship" and "kitchen" never appear in the notes. Only vectors match.
const embed = (text) => (/zeppelin|airship/i.test(text) ? [1, 0] : [0, 1]);

function fixture(t, layout) {
  const dir = mkdtempSync(join(tmpdir(), "loom-update-recovery-"));
  const handles = [];
  t.after(() => {
    for (const handle of handles.reverse()) handle.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function paths(name) {
    const file = join(dir, name + ".sqlite");
    const options = { model: "flight", embed };
    if (layout === "sidecar") options.indexPath = file + ".index";
    if (layout === "table") options.table = true;
    return { file, options };
  }
  function open({ file, options }) {
    const db = openWriter(file);
    handles.push(db);
    const index = openIndex(db, options);
    handles.push(index);
    const reader = openSearch(file, options);
    handles.push(reader);
    return { db, index, reader };
  }
  const live = paths("live");
  writeSnapshot(
    live.file,
    { sources: [], passages: [], identities: [] },
    new Map(),
  );
  return { live, restored: paths("restored"), open };
}

function ids(reader, q, asOf) {
  return reader.search({ q, asOf }).hits.map((h) => h.source_id);
}

for (const layout of ["inline", "table", "sidecar"]) {
  test(
    layout + " resumes after process death between committed batches",
    (t) => {
      const { live, open } = fixture(t, layout);
      const writer = openWriter(live.file);
      const notes = ["east", "west", "south"];
      const sources = [];
      try {
        for (const key of notes)
          sources.push(replace(writer, { key, raw: "zeppelin " + key, at }).id);
      } finally {
        writer.close();
      }

      // Leave WAL recovery to the next process, with no clean SQLite shutdown.
      const child = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
        import assert from "node:assert/strict";
        import { openWriter } from "./test/update-archive.mjs";
        import { openIndex } from "./test/update-index.mjs";
        const { file, options } = JSON.parse(process.argv[1]);
        const index = openIndex(openWriter(file), { ...options, embed: () => [1, 0] });
        assert.equal(index.batch(1), 1);
        process.kill(process.pid, "SIGKILL");
      `,
          JSON.stringify(live),
        ],
        { encoding: "utf8", timeout: 10000 },
      );
      assert.ifError(child.error);
      assert.equal(child.signal, "SIGKILL", child.stderr);

      const { index, reader } = open(live);
      assert.equal(ids(reader, "airship").length, 1);
      assert.equal(ids(reader, "zeppelin").length, 3);
      assert.equal(index.batch(), 2);
      assert.equal(index.batch(), 0);
      assert.deepEqual(ids(reader, "airship"), sources.reverse());
    },
  );

  test(
    layout + " restores a main-only backup with citations, history and erasure",
    async (t) => {
      const { live, restored, open } = fixture(t, layout);
      const { db, index } = open(live);
      const old = replace(db, { key: "route", raw: "zeppelin Bristol", at });
      const gone = replace(db, { key: "draft", raw: "zeppelin Durham", at });
      assert.equal(index.batch(), 2);
      const next = replace(db, {
        key: "route",
        raw: "zeppelin Norwich",
        at: later,
      });
      assert.equal(index.batch(), 1);
      assert.equal(forget(db, "draft"), 1);
      await backup(db, restored.file);

      const copy = open(restored);
      assert.deepEqual(ids(copy.reader, "Bristol"), []);
      assert.deepEqual(ids(copy.reader, "Bristol", at), [old.id]);
      assert.deepEqual(ids(copy.reader, "Durham", at), []);
      assert.throws(() => copy.reader.original(gone.id), { status: 404 });
      assert.deepEqual(ids(copy.reader, "Norwich"), [next.id]);
      const rebuild = layout === "sidecar";
      assert.deepEqual(ids(copy.reader, "airship"), rebuild ? [] : [next.id]);
      assert.equal(copy.index.batch(), rebuild ? 1 : 0);
      assert.equal(copy.index.batch(), 0);
      // A sidecar rebuild indexes current notes only. Older versions remain
      // available by keyword, but their vectors were outside the backup.
      assert.deepEqual(
        ids(copy.reader, "airship", at),
        rebuild ? [] : [old.id],
      );
      const { hits } = copy.reader.search({ q: "airship" });
      assert.deepEqual(
        hits.map((h) => [h.source_id, h.ordinal]),
        [[next.id, 0]],
      );
      assert.equal(
        copy.reader.citation(hits[0]).original.raw,
        "zeppelin Norwich",
      );

      assert.equal(forget(copy.db, "route"), 2);
      assert.deepEqual(ids(copy.reader, "airship"), []);
      assert.deepEqual(ids(copy.reader, "Bristol", at), []);
      assert.deepEqual(ids(copy.reader, "Norwich"), []);
      for (const { id } of [old, next])
        assert.throws(() => copy.reader.original(id), { status: 404 });
      assert.equal(copy.index.prune(), layout === "sidecar" ? 1 : 0);
      assert.equal(copy.index.prune(), 0);
      assert.equal(copy.index.batch(), 0);
    },
  );
}

test("a sidecar from a later backup cannot lend a vector to a reused passage ID", async (t) => {
  const { live, restored, open } = fixture(t, "sidecar");
  const { db, index, reader } = open(live);
  await backup(db, restored.file);
  const old = replace(db, { key: "item", raw: "zeppelin", at });
  assert.equal(index.batch(), 1);
  assert.deepEqual(ids(reader, "airship"), [old.id]);
  await backup(db, restored.options.indexPath, { source: "side" });

  const copy = open(restored);
  const fresh = replace(copy.db, { key: "item", raw: "teapot", at: later });
  assert.equal(fresh.passageId, old.passageId);
  assert.notEqual(fresh.id, old.id);
  assert.equal(
    copy.db
      .prepare("SELECT source_id FROM side.embeddings WHERE passage_id=?")
      .get(fresh.passageId).source_id,
    old.id,
  );
  assert.deepEqual(ids(copy.reader, "teapot"), [fresh.id]);
  assert.deepEqual(copy.reader.search({ q: "airship" }), {
    hits: [],
    semantic: "unindexed",
  });
  assert.deepEqual(ids(copy.reader, "kitchen"), []);
  assert.throws(() => copy.reader.original(old.id), { status: 404 });
  assert.equal(copy.index.batch(), 1);
  assert.deepEqual(ids(copy.reader, "kitchen"), [fresh.id]);
  assert.deepEqual(ids(copy.reader, "airship"), []);
});
