import assert from "node:assert/strict";
import { cpus, endianness } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { cosine } from "../src/cosine.ts";

assert.equal(endianness(), "LE");
const dimensions = 768;
const model = "current";
const suffix = process.platform === "darwin" ? "dylib" : "so";
const library = fileURLToPath(
  new URL(`../dist/loom_cosine.${suffix}`, import.meta.url),
);
const warmup = 8;
const runs = 32;

function fixture(count) {
  let state = 42;
  const random = () =>
    (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32 - 0.5;
  const queries = Array.from({ length: 4 }, () =>
    Array.from({ length: dimensions }, random),
  );
  const json = new DatabaseSync(":memory:");
  const packed = new DatabaseSync(":memory:", { allowExtension: true });
  try {
    packed.loadExtension(library);
  } finally {
    packed.enableLoadExtension(false);
  }
  const create = (db, type) => {
    db.exec(`
      CREATE TABLE sources(id INTEGER PRIMARY KEY, superseded_at TEXT);
      CREATE TABLE passages(id INTEGER PRIMARY KEY, source_id INTEGER, model TEXT, embedding ${type});
      BEGIN;
    `);
    const source = db.prepare("INSERT INTO sources VALUES (?,?)");
    const passage = db.prepare("INSERT INTO passages VALUES (?,?,?,?)");
    return (id, data) => {
      source.run(id, id % 7 === 0 ? "2026-02-01" : null);
      passage.run(id, id, id % 11 === 0 ? "old" : model, data);
    };
  };
  const textRow = create(json, "TEXT"),
    blobRow = create(packed, "BLOB");
  for (let id = 1; id <= count; id++) {
    const noise = 0.2 + (random() + 0.5) * 2;
    const row = queries[id % queries.length].map((x) => x + noise * random());
    textRow(id, JSON.stringify(row));
    blobRow(id, Float64Array.from(row));
  }
  for (const db of [json, packed]) db.exec("COMMIT");
  return { json, packed, queries };
}

const eligible = `FROM passages p JOIN sources s ON s.id=p.source_id
    WHERE s.superseded_at IS NULL AND p.model=?`;

function view(bytes) {
  return new Float64Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 8);
}

function paged(db, decode) {
  const page = db.prepare(
    `SELECT p.id,p.embedding ${eligible} AND p.id<? ORDER BY p.id DESC LIMIT 128`,
  );
  return (q) => {
    let before = Number.MAX_SAFE_INTEGER;
    const best = [];
    for (;;) {
      const rows = page.all(model, before);
      for (const { id, embedding } of rows) {
        const score = cosine(q, decode(embedding));
        if (score >= 0.5) best.push({ id, score });
      }
      best.sort((a, b) => b.score - a.score);
      if (best.length > 50) best.length = 50;
      if (rows.length < 128) return best;
      before = rows.at(-1).id;
    }
  };
}

function compare(count) {
  const { json, packed, queries } = fixture(count);
  try {
    packed.function(
      "ts_cosine",
      { deterministic: true, directOnly: true },
      (a, b) => cosine(view(a), view(b)),
    );
    // Apply the threshold after LIMIT to avoid computing each passing score twice.
    const sql = (name) =>
      `SELECT p.id,${name}(p.embedding,?) AS score ${eligible} ORDER BY score DESC,p.id DESC LIMIT 50`;
    const plan = (name) =>
      packed
        .prepare("EXPLAIN QUERY PLAN " + sql(name))
        .all(Float64Array.from(queries[0]), model);
    assert.deepEqual(plan("ts_cosine"), plan("loom_cosine"));
    const ranked = (name) => {
      const stmt = packed.prepare(sql(name));
      return (q) =>
        stmt.all(Float64Array.from(q), model).filter((row) => row.score >= 0.5);
    };
    const arms = {
      json: paged(json, JSON.parse),
      packed: paged(packed, view),
      tsSQL: ranked("ts_cosine"),
      zigSQL: ranked("loom_cosine"),
    };
    const expected = queries.map((q) => arms.json(q));
    assert.ok(expected.every((rows) => rows.length === 50));
    const names = Object.keys(arms);
    const timings = Object.fromEntries(names.map((name) => [name, []]));
    for (let i = 0; i < warmup + runs; i++) {
      const query = (i + Math.floor(i / 4)) % 4;
      for (let j = 0; j < names.length; j++) {
        const name = names[(i + j) % names.length];
        const start = performance.now();
        const hits = arms[name](queries[query]);
        const elapsed = performance.now() - start;
        assert.equal(hits.length, expected[query].length);
        hits.forEach(({ id, score }, k) => {
          const target = expected[query][k];
          assert.equal(id, target.id);
          assert.ok(Math.abs(score - target.score) < 1e-12);
        });
        if (i >= warmup) timings[name].push(elapsed);
      }
    }
    const candidates = packed
      .prepare("SELECT count(*) n " + eligible)
      .get(model).n;
    const bytes = (db) =>
      db.prepare("SELECT sum(length(embedding)) n FROM passages").get().n;
    console.log(
      JSON.stringify({
        count,
        candidates,
        jsonBytes: bytes(json),
        packedBytes: bytes(packed),
      }),
    );
    for (const name of names) {
      const times = timings[name].sort((a, b) => a - b);
      const percentile = (p) =>
        Number(times[Math.ceil(runs * p) - 1].toFixed(3));
      console.log(
        JSON.stringify({
          name,
          p50ms: percentile(0.5),
          p95ms: percentile(0.95),
        }),
      );
    }
  } finally {
    json.close();
    packed.close();
  }
}
console.log(
  JSON.stringify({
    node: process.version,
    sqlite: process.versions.sqlite,
    cpu: cpus()[0].model,
    dimensions,
    warmup,
    runs,
  }),
);
for (const count of [640, 4096]) compare(count);
