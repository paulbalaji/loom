import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { embedder, model } from "../test/search-fixture.mjs";
import { writeSnapshot } from "../test/search-snapshot.mjs";
import { openWriter, transaction } from "../test/update-archive.mjs";
import { openIndex } from "../test/update-index.mjs";
import { openSearch } from "./sqlite-search.mjs";

const dimensions = 768;
const modes = ["inline", "table", "sidecar"];
const at = (i) => new Date(Date.UTC(2025, 0, 1, 0, i)).toISOString();
const round = (ms) => Number(ms.toFixed(3));

// One unindexed archive per size. Keep seeding outside every measured process.
function seed(path, count) {
  writeSnapshot(path, { sources: [], passages: [], identities: [] }, new Map());
  const db = openWriter(path);
  try {
    const source = db.prepare(
      "INSERT INTO sources(id,kind,source_key,recorded_at) VALUES(?,'note',?,?)",
    );
    const original = db.prepare("INSERT INTO originals(id,blob) VALUES(?,?)");
    const passage = db.prepare(
      "INSERT INTO passages(source_id,ordinal,title,body,entities,starts) VALUES(?,0,?,?,?,?)",
    );
    transaction(db, () => {
      db.exec(
        "INSERT INTO identities VALUES('ada','ada@example.test'),('a. green','ada@example.test')",
      );
      for (let i = 0; i < count; i++) {
        const key = "note-" + i;
        const raw =
          i % 16 === 0
            ? "Spare bicycle helmet"
            : i % 8 === 1
              ? "Lee: Parcel " + i
              : "Field notebook " + i;
        const entities = [i % 7 === 0 ? "ada" : "pat"];
        const time = at(i);
        const blob = JSON.stringify({
          kind: "note",
          key,
          raw,
          at: time,
          entities,
        });
        const id = createHash("sha256").update(blob).digest("hex");
        source.run(id, key, time);
        original.run(id, blob);
        passage.run(id, key, raw, JSON.stringify(entities), time);
      }
    });
  } finally {
    db.close();
  }
}

function sample(seedPath, mode, count) {
  const dir = mkdtempSync(join(tmpdir(), "loom-index-"));
  const path = join(dir, "archive.sqlite");
  const options = {
    model,
    embed: embedder(dimensions),
    table: mode === "table",
    indexPath: mode === "sidecar" ? join(dir, "index.sqlite") : undefined,
  };
  try {
    copyFileSync(seedPath, path);
    const start = performance.now();
    const db = openWriter(path);
    let indexed = 0;
    try {
      const index = openIndex(db, options);
      try {
        for (let n; (n = index.batch(128));) {
          indexed += n;
          assert.ok(indexed <= count);
        }
      } finally {
        index.close();
      }
    } finally {
      db.close();
    }
    const indexMs = round(performance.now() - start);
    assert.equal(indexed, count);

    const service = openSearch(path, options);
    const digest = createHash("sha256");
    const queries = [
      { q: "cycling" },
      { q: "helmet" },
      { q: "parcel" },
      { q: "cycling", entity: "A. Green" },
      { q: "helmet", from: at(count / 2), until: at((count * 5) / 8) },
      { q: "parcel", from: at(count / 4), until: at((count * 3) / 8) },
    ];
    const times = { full: [], selective: [] };
    try {
      // One warmup rotation and eight measured rotations.
      for (let pass = 0; pass <= 8; pass++) {
        for (let j = 0; j < queries.length; j++) {
          const i = (pass + j) % queries.length;
          const begin = performance.now();
          const result = service.search(queries[i]);
          const elapsed = performance.now() - begin;
          assert.equal(result.semantic, "active");
          assert.ok(result.hits.length);
          digest.update(JSON.stringify(result));
          if (pass) times[i < 3 ? "full" : "selective"].push(elapsed);
        }
      }
    } finally {
      service.close();
    }
    const { maxRSS: peakKiB } = process.resourceUsage();
    const bytes = readdirSync(dir).reduce(
      (sum, file) => sum + statSync(join(dir, file)).size,
      0,
    );
    // batch() reports candidates. Check actual writes outside the measured work.
    const verify = new DatabaseSync(options.indexPath ?? path, {
      readOnly: true,
    });
    try {
      const table = mode === "inline" ? "passages" : "embeddings";
      const { n } = verify
        .prepare(
          `SELECT count(*) n FROM ${table} WHERE model=? AND length(embedding)=?`,
        )
        .get(model, dimensions * Float64Array.BYTES_PER_ELEMENT);
      assert.equal(n, count);
    } finally {
      verify.close();
    }
    return {
      indexMs,
      bytes,
      peakKiB,
      digest: digest.digest("hex"),
      ...times,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function latency(values) {
  values.sort((a, b) => a - b);
  const percentile = (p) => round(values[Math.ceil(values.length * p) - 1]);
  return {
    queries: values.length,
    p50ms: percentile(0.5),
    p95ms: percentile(0.95),
  };
}

function compare(count) {
  const dir = mkdtempSync(join(tmpdir(), "loom-seed-"));
  const path = join(dir, "seed.sqlite");
  const runs = Object.fromEntries(modes.map((mode) => [mode, []]));
  try {
    seed(path, count);
    // Each arm runs once in each position, in a fresh process every time.
    for (let round = 0; round < modes.length; round++) {
      for (let i = 0; i < modes.length; i++) {
        const mode = modes[(round + i) % modes.length];
        const output = execFileSync(
          process.execPath,
          [fileURLToPath(import.meta.url), "--sample", path, mode, count],
          { encoding: "utf8" },
        );
        const trial = JSON.parse(output);
        runs[mode].push(trial);
        assert.equal(trial.digest, runs.inline[0].digest);
      }
    }
    for (const [mode, trials] of Object.entries(runs)) {
      const full = trials.flatMap((t) => t.full);
      const selective = trials.flatMap((t) => t.selective);
      console.log(
        JSON.stringify({
          count,
          dimensions,
          mode,
          trials: trials.map(({ indexMs, bytes, peakKiB }) => ({
            indexMs,
            bytes,
            peakKiB,
          })),
          mixed: latency([...full, ...selective]),
          full: latency(full),
          selective: latency(selective),
          digest: trials[0].digest,
        }),
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--sample") {
  console.log(
    JSON.stringify(
      sample(process.argv[3], process.argv[4], Number(process.argv[5])),
    ),
  );
} else {
  for (const count of [8192, 16384]) compare(count);
}
