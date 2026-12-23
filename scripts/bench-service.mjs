import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { archive } from "../test/service-fixture.mjs";

const round = (n) => Number(n.toFixed(3));
const at = (i) => new Date(Date.UTC(2025, 0, 1, 0, i)).toISOString();
const edits = 64;
const notes = Array.from({ length: 1000 }, (_, i) => ({
  kind: "note",
  key: "route" + i,
  at: at(i),
  entities: ["team" + (i % 8)],
  raw: `Collect ticket${i} at ${i < edits ? "Cedar" : "Pine"} station.`,
}));

const db = archive();
try {
  let api = await db.start();
  async function insert(note) {
    const result = await api("/sources", note);
    assert.equal(result.inserted, true);
    assert.equal(result.passages, 1);
    return result.id;
  }
  const original = [];
  const start = performance.now();
  for (const note of notes) original.push(await insert(note));
  const initialMsPerNote = round((performance.now() - start) / notes.length);
  const { recorded_at: asOf } = await api("/sources/" + original[edits - 1]);
  const current = original.slice();
  for (let i = 0; i < edits; i++) {
    const note = notes[i];
    current[i] = await insert({
      ...note,
      raw: note.raw.replace("Cedar", "Birch"),
    });
  }
  assert.equal(new Set([...original, ...current]).size, notes.length + edits);
  const fileBytes = Object.fromEntries(
    readdirSync(db.cwd).map((file) => [
      file,
      statSync(join(db.cwd, file)).size,
    ]),
  );
  const archiveBytes = Object.values(fileBytes).reduce((a, b) => a + b, 0);

  // Expected IDs come from write receipts, independent of search results.
  const team = (i) => i % 8 === 3;
  const samples = [
    [{ q: "ticket42" }, [current[42]]],
    [{ q: "ticket985" }, [current[985]]],
    [{ q: "Cedar" }, []],
    [{ q: "ticket42", asOf }, [original[42]]],
    [
      { q: "Cedar", entity: "team3", asOf },
      original.slice(0, edits).filter((_, i) => team(i)),
    ],
    [
      { q: "Birch", entity: "team3" },
      current.slice(0, edits).filter((_, i) => team(i)),
    ],
    [{ kind: "note", from: at(55), until: at(71) }, current.slice(55, 71)],
    [
      { q: "Pine", entity: "team3", from: at(50), until: at(175) },
      current.slice(0, 175).filter((_, i) => i >= edits && team(i)),
    ],
    [{ q: "Birch", from: at(20), until: at(36) }, current.slice(20, 36)],
    [{ kind: "note" }, current.slice(-20)],
  ];
  async function search([query, expected]) {
    const begin = performance.now();
    const result = await api("/search", { limit: 20, ...query });
    const ms = performance.now() - begin;
    assert.equal(result.semantic, "off");
    assert.deepEqual(
      result.hits.map((hit) => hit.source_id).sort(),
      expected.slice().sort(),
    );
    return ms;
  }

  const recovery = performance.now();
  await db.crash();
  api = await db.start();
  await search(samples[0]);
  const crashToFirstSearchMs = round(performance.now() - recovery);
  for (const sample of samples) await search(sample);
  const latency = [];
  for (let i = 0; i < 200; i++)
    latency.push(await search(samples[i % samples.length]));
  latency.sort((a, b) => a - b);
  const percentile = (p) => round(latency[Math.ceil(latency.length * p) - 1]);
  console.log(
    JSON.stringify(
      {
        node: process.version,
        notes: notes.length,
        supersessions: edits,
        initialMsPerNote,
        archiveBytes,
        fileBytes,
        crashToFirstSearchMs,
        warmups: samples.length,
        searches: latency.length,
        p50ms: percentile(0.5),
        p95ms: percentile(0.95),
        samples: samples.map(([query, ids]) => ({
          query: { limit: 20, ...query },
          expectedHits: ids.length,
        })),
      },
      null,
      2,
    ),
  );
} finally {
  await db.close();
}
