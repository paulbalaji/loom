import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StatementSync } from "node:sqlite";
import test from "node:test";
import { openSearch } from "../scripts/sqlite-search.mjs";
import { openModels } from "./model-index.mjs";
import { writeSnapshot } from "./search-snapshot.mjs";
import { forget, openWriter, replace } from "./update-archive.mjs";

function archive(t, notes) {
  const dir = mkdtempSync(join(tmpdir(), "loom-cutover-"));
  const path = join(dir, "archive.sqlite");
  let reader, db;
  t.after(() => {
    reader?.close();
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  writeSnapshot(path, { sources: [], passages: [], identities: [] }, new Map());
  db = openWriter(path);
  for (const raw of notes)
    replace(db, { key: raw, raw, at: "2025-04-01T00:00:00Z" });
  const versions = openModels(db);
  const alpha = versions.stage("alpha", 2);
  const embed = (text) => (text.includes("zeppelin") ? [1, 0] : [0, 1]);
  versions.batch(alpha, embed);
  versions.activate(alpha);
  const beta = versions.stage("beta", 2);
  const models = new Map([["alpha", embed]]);
  reader = openSearch(path, { models });
  return { db, versions, beta, embed, models, reader };
}

test("a switch during embedding retries with the active model, even at equal dimensions", (t) => {
  const { versions, beta, embed, models, reader } = archive(t, [
    "zeppelin",
    "balloon",
  ]);
  versions.batch(beta, embed);
  const calls = [];
  models.set("alpha", () => {
    calls.push("alpha");
    versions.activate(beta);
    return [1, 0];
  });
  models.set("beta", () => {
    calls.push("beta");
    return [0, 1];
  });
  const result = reader.search({ q: "airship" });
  assert.deepEqual(calls, ["alpha", "beta"]);
  assert.equal(result.semantic, "active");
  assert.deepEqual(
    result.hits.map((h) => h.body),
    ["balloon"],
  );
  for (const invalid of [() => [1, 0, 0], () => [NaN, 1], undefined]) {
    models.set("beta", invalid);
    const fallback = reader.search({ q: "zeppelin" });
    assert.equal(fallback.semantic, "unavailable");
    assert.deepEqual(
      fallback.hits.map((h) => h.body),
      ["zeppelin"],
    );
  }
  assert.deepEqual(calls, ["alpha", "beta"]);
});

test("staging after every rank leaves reads stable while deletion forces a retry", (t) => {
  const { db, versions, beta, embed, reader } = archive(t, [
    "zeppelin",
    "balloon",
    "glider",
  ]);
  const all = StatementSync.prototype.all;
  let ranks = 0;
  t.mock.method(StatementSync.prototype, "all", function (...args) {
    const rows = Reflect.apply(all, this, args);
    // Commit on the writer between materialization and the reader's final check.
    if (this.sourceSQL.includes("loom_fuse")) {
      ranks++;
      if (ranks <= 3) assert.equal(versions.batch(beta, embed, 1), 1);
      if (ranks === 4) {
        assert.equal(rows[0].body, "zeppelin");
        assert.equal(forget(db, "zeppelin"), 1);
      }
    }
    return rows;
  });
  const query = { q: "zeppelin" };
  for (let i = 1; i <= 3; i++) {
    assert.equal(reader.search(query).hits[0].body, "zeppelin");
    assert.equal(ranks, i);
  }
  assert.deepEqual(reader.search(query).hits, []);
  assert.equal(ranks, 5);
});
