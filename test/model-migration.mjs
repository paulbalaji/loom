import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openSearch } from "../scripts/sqlite-search.mjs";
import { openModels } from "./model-index.mjs";
import { writeSnapshot } from "./search-snapshot.mjs";
import { forget, openWriter, replace } from "./update-archive.mjs";

// Same width, opposite results for a query with no lexical hits.
const alpha = (text) => (/journey|train/.test(text) ? [1, 0] : [0, 1]);
const beta = (text) => (/journey|boat/.test(text) ? [1, 0] : [0, 1]);
const at = "2025-01-01T00:00:00.000Z";

function archive(t) {
  const dir = mkdtempSync(join(tmpdir(), "loom-models-"));
  const file = join(dir, "archive.sqlite");
  const handles = [];
  t.after(() => {
    for (const handle of handles.reverse()) handle.close();
    rmSync(dir, { recursive: true, force: true });
  });
  writeSnapshot(file, { sources: [], passages: [], identities: [] }, new Map());
  const db = openWriter(file);
  handles.push(db);
  const index = openModels(db);
  const train = replace(db, { key: "rail", raw: "train Bristol", at });
  const boat = replace(db, { key: "ferry", raw: "boat Durham", at });
  const peer = openWriter(file);
  handles.push(peer);
  const calls = [];
  const models = new Map();
  for (const [name, embed] of [
    ["alpha", alpha],
    ["beta", beta],
  ]) {
    models.set(name, (q) => {
      calls.push(name);
      return embed(q);
    });
  }
  const reader = openSearch(file, { models });
  handles.push(reader);
  function check(provider, expected, asOf) {
    const { hits, semantic } = reader.search({ q: "journey", asOf });
    assert.equal(semantic, "active");
    assert.deepEqual(calls.splice(0), [provider]);
    assert.deepEqual(
      hits.map((h) => h.source_id),
      expected.map((s) => s.id),
    );
    return hits[0];
  }
  const count = (id) =>
    db
      .prepare("SELECT count(*) AS n FROM model_vectors WHERE generation=?")
      .get(id).n;
  return {
    file,
    db,
    index,
    train,
    boat,
    peer,
    reader,
    models,
    calls,
    check,
    count,
  };
}

test("resume a partial generation after process exit and switch equal-width models atomically", (t) => {
  const { file, index, train, boat, reader, check, calls } = archive(t);
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
      import assert from "node:assert/strict";
      import { openModels } from "./test/model-index.mjs";
      import { openWriter } from "./test/update-archive.mjs";
      const db = openWriter(process.argv[1]);
      const index = openModels(db);
      const id = index.stage("alpha", 2);
      assert.equal(index.batch(id, ${alpha}, 1), 1);
      db.close();
    `,
      file,
    ],
    { timeout: 10000 },
  );
  const { staging: a } = index.status();
  assert.ok(a > 0);
  assert.equal(index.stage("alpha", 2), a);
  assert.throws(() => index.stage("alpha", 3));
  assert.deepEqual(index.status(), {
    active: null,
    staging: a,
    previous: null,
  });
  assert.throws(() => index.activate(a));
  const lexical = reader.search({ q: "Durham" });
  assert.equal(lexical.semantic, "unindexed");
  assert.deepEqual(
    lexical.hits.map((h) => h.source_id),
    [boat.id],
  );
  assert.deepEqual(calls, []);
  assert.equal(index.batch(a, alpha), 1);
  index.activate(a);
  check("alpha", [train]);

  const b = index.stage("beta", 2);
  assert.equal(index.batch(b, beta, 1), 1);
  assert.throws(() => index.activate(b));
  check("alpha", [train]);
  assert.equal(index.batch(b, beta), 1);
  check("alpha", [train]);
  index.activate(b);
  assert.deepEqual(index.status(), { active: b, staging: null, previous: a });
  check("beta", [boat]);
  assert.equal(reader.search({}).semantic, "off");
  assert.deepEqual(calls, []);
});

test("activation and rollback require complete history and respect erasure", (t) => {
  const { db, index, train, boat, reader, check, count } = archive(t);
  const a = index.stage("alpha", 2);
  assert.equal(index.batch(a, alpha), 2);
  index.activate(a);
  const b = index.stage("beta", 2);
  assert.equal(index.batch(b, beta), 2);
  const current = replace(db, {
    key: "ferry",
    raw: "boat York",
    at: "2025-02-01T00:00:00.000Z",
  });
  assert.throws(() => index.activate(b));
  assert.equal(index.batch(b, beta), 1);
  assert.equal(index.batch(b, beta), 0);
  // Simulate a hole affecting only a superseded passage.
  db.prepare(
    "DELETE FROM model_vectors WHERE generation=? AND passage_id=?",
  ).run(b, boat.passageId);
  assert.throws(() => index.activate(b));
  assert.equal(index.batch(b, beta), 1);
  index.activate(b);
  check("beta", [current]);
  const prior = check("beta", [boat], at);
  assert.equal(
    reader.citation(prior, { asOf: at }).original.raw,
    "boat Durham",
  );
  assert.throws(() => reader.citation(prior), { status: 404 });

  assert.throws(() => index.activate(a));
  check("beta", [current]);
  assert.equal(index.batch(a, alpha), 1);
  index.activate(a);
  assert.deepEqual(index.status(), { active: a, staging: null, previous: b });
  check("alpha", [train]);
  assert.equal(forget(db, "ferry"), 2);
  assert.equal(count(a), 1);
  assert.equal(count(b), 1);
  index.activate(b);
  check("beta", []);
  check("beta", [], at);
  assert.throws(() => reader.citation(prior, { asOf: at }), { status: 404 });
  assert.throws(() => reader.original(current.id), { status: 404 });
});

test("cancelling and restaging the same model invalidates an in-flight job", (t) => {
  const { index, peer, count, train, check } = archive(t);
  const other = openModels(peer);
  const stale = index.stage("alpha", 2);
  assert.equal(index.batch(stale, alpha, 1), 1);
  let next;
  assert.throws(() =>
    index.batch(stale, (text) => {
      other.discard(stale);
      next = other.stage("alpha", 2);
      return alpha(text);
    }),
  );
  assert.ok(next > stale);
  assert.equal(count(stale), 0);
  assert.equal(count(next), 0);
  assert.throws(() => index.batch(stale, alpha));
  assert.equal(index.batch(next, alpha), 2);
  index.activate(next);
  check("alpha", [train]);
});

test("a late batch cannot overwrite a concurrent result or republish an erased note", (t) => {
  const { index, peer, count, train, check } = archive(t);
  const other = openModels(peer);
  const id = index.stage("alpha", 2);
  let attempts = 0;
  const delayed = () => {
    if (++attempts === 1) {
      assert.equal(other.batch(id, alpha), 2);
      assert.equal(forget(peer, "ferry"), 1);
    }
    // A stale response for the surviving train would remove its match.
    return [0, 1];
  };
  assert.equal(index.batch(id, delayed), 2);
  assert.equal(count(id), 1);
  assert.equal(index.batch(id, alpha), 0);
  index.activate(id);
  check("alpha", [train]);
});

test("invalid training vectors roll back a batch and unavailable providers leave lexical hits", (t) => {
  const { index, train, boat, reader, check, models, calls, count } =
    archive(t);
  const a = index.stage("alpha", 2);
  index.batch(a, alpha);
  index.activate(a);
  const b = index.stage("wide", 3);
  for (const invalid of [
    [1, 0],
    [1, NaN, 0],
  ]) {
    let attempts = 0;
    assert.throws(() =>
      index.batch(b, () => (++attempts === 1 ? [1, 0, 0] : invalid)),
    );
    assert.equal(attempts, 2);
    assert.equal(count(b), 0);
    check("alpha", [train]);
  }
  assert.equal(
    index.batch(b, () => [1, 0, 0]),
    2,
  );
  index.activate(b);
  models.set("wide", () => {
    calls.push("wide");
    throw new Error("offline");
  });
  const result = reader.search({ q: "Durham" });
  assert.equal(result.semantic, "unavailable");
  assert.deepEqual(
    result.hits.map((h) => h.source_id),
    [boat.id],
  );
  assert.deepEqual(calls, ["wide"]);
  assert.throws(() => index.discard(b));
  assert.throws(() => index.stage("beta", 2));
  index.discard(a);
  assert.equal(count(a), 0);
  const c = index.stage("beta", 2);
  assert.deepEqual(index.status(), { active: b, staging: c, previous: null });
});
