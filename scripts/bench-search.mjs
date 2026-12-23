import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fixture, snapshotRows } from "../test/search-fixture.mjs";
import { serve } from "../test/search-service.mjs";
import { measureStartup } from "./measure-search.mjs";

const dimensions = 768;
const modes = ["worker", "typescript", "zig"];
const entry = fileURLToPath(import.meta.url);

async function sampleProcess(mode, dir) {
  const server = await serve(mode, dir, dimensions);
  try {
    process.send({ ready: true });
    await once(process, "message");
    const cases = JSON.parse(readFileSync(join(dir, "cases.json"), "utf8"));
    for (const { query, result } of cases)
      assert.deepEqual(await server.search(query), result);
    process.send({ done: true });
    await once(process, "message");
  } finally {
    await server.close();
  }
}

async function prepare(dir, count) {
  const { writeSnapshot } = await import("../test/search-snapshot.mjs");
  const f = await fixture({ count, dimensions, persist: join(dir, "worker") });
  try {
    const rows = await snapshotRows(f.db);
    assert.equal(rows.passages.length, count);
    assert.equal(
      rows.passages.filter((p) => p.model === f.model).length,
      count - 1,
    );
    assert.equal(
      rows.passages.filter((p) => p.model === "fixture-old").length,
      1,
    );
    for (const { embedding } of rows.passages) {
      assert.ok(embedding.startsWith("f64:"));
      assert.equal(
        Buffer.from(embedding.slice(4), "base64").length,
        dimensions * 8,
      );
    }
    writeSnapshot(join(dir, "search.sqlite"), rows, f.originals);
    const cases = [];
    for (const query of f.queries) {
      const result = await f.api("/search", query);
      assert.notEqual(result.semantic, "unavailable");
      cases.push({ query, result });
    }
    writeFileSync(join(dir, "cases.json"), JSON.stringify(cases));
    return cases;
  } finally {
    await f.mf.dispose();
  }
}
const percentile = (values, p) =>
  values.toSorted((a, b) => a - b)[Math.ceil(p * values.length) - 1];
const round = (value) => Number(value.toFixed(3));

async function compare(dir, count) {
  const cases = await prepare(dir, count);
  const trials = Object.fromEntries(modes.map((m) => [m, []]));
  const timings = Object.fromEntries(
    modes.map((m) => [m, cases.map(() => [])]),
  );
  const servers = {};
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      const mode = modes[(i + j) % 3];
      trials[mode].push(await measureStartup(entry, [mode, dir]));
    }
  }
  try {
    for (const m of modes) servers[m] = await serve(m, dir, dimensions);
    // Two warmup passes and twelve timed passes. Rotate the first engine
    // and query so all three see identical traffic at each position.
    for (let cycle = 0; cycle < 14; cycle++) {
      for (let n = 0; n < cases.length; n++) {
        const index = (n + cycle) % cases.length;
        const { query, result } = cases[index];
        for (let i = 0; i < 3; i++) {
          const mode = modes[(i + cycle) % 3];
          const start = performance.now();
          const actual = await servers[mode].search(query);
          const ms = performance.now() - start;
          assert.deepEqual(actual, result);
          if (cycle >= 2) timings[mode][index].push(ms);
        }
      }
    }
    for (const mode of modes) {
      const samples = timings[mode].flat();
      console.log(
        JSON.stringify({
          count,
          dimensions,
          mode,
          queries: samples.length,
          byQueryP50ms: timings[mode].map((series) =>
            round(percentile(series, 0.5)),
          ),
          p50ms: round(percentile(samples, 0.5)),
          p95ms: round(percentile(samples, 0.95)),
          startupMs: round(
            percentile(
              trials[mode].map((row) => row.startupMs),
              0.5,
            ),
          ),
          peakTreeMiB: round(
            Math.max(...trials[mode].map((row) => row.peakKiB)) / 1024,
          ),
        }),
      );
    }
  } finally {
    await Promise.all(Object.values(servers).map((s) => s.close()));
  }
}

if (process.send) {
  await sampleProcess(process.argv[2], process.argv[3]);
} else {
  for (const count of [640, 4096]) {
    const dir = mkdtempSync(join(tmpdir(), "loom-search-bench-"));
    try {
      await compare(dir, count);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
