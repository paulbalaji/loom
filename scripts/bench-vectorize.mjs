import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { cosine } from "../src/cosine.ts";
import { embed } from "../src/models.ts";
import {
  fields,
  fuse,
  searchPlan,
  semanticMatches,
  visibleCandidates,
} from "../src/search-plan.ts";
import { searchInput } from "../src/types.ts";
import { unpack } from "../src/vectors.ts";
import { corpus, measure } from "../test/retrieval-fixture.mjs";
import { createTestWorker } from "../test/worker.mjs";
import { withVectorizeIndex } from "./vectorize-index.mjs";

const rank = (a, b) => b.score - a.score || Number(b.id) - Number(a.id);

// Exact global ranking at Vectorize's storage precision, before D1 filters.
export function exactIndex() {
  const vectors = new Map();
  return {
    async upsert(rows) {
      for (const { id, values } of rows)
        vectors.set(id, Float32Array.from(values));
      return vectors.size;
    },
    async query(values, topK) {
      const query = Float32Array.from(values);
      return Array.from(vectors, ([id, vector]) => ({
        id,
        score: cosine(query, vector),
      }))
        .sort(rank)
        .slice(0, topK);
    },
  };
}

export async function candidateHits(db, model, index, vector, filters, mode) {
  const input = searchInput.parse(filters);
  const { where, values, lexical, lexicalValues } = searchPlan(input);
  let matches;
  if (index === null) {
    matches = await semanticMatches(db, model, vector, where, values);
    assert.ok(matches, "D1 baseline has no indexed passages");
  } else {
    const candidates = await index.query(vector, 100);
    assert.ok(Array.isArray(candidates) && candidates.length <= 100);
    for (const { id, score } of candidates) {
      const value = Number(id);
      assert.ok(
        Number.isSafeInteger(value) && value > 0 && String(value) === id,
        "Invalid candidate ID",
      );
      assert.ok(Number.isFinite(score), "Invalid candidate score");
    }
    const ids = candidates
      .filter(({ score }) => score >= 0.5)
      .sort(rank)
      .map(({ id }) => Number(id));
    matches = await visibleCandidates(db, model, ids, where, values);
  }
  if (mode === "semantic") return matches.slice(0, input.limit);
  assert.equal(mode, "hybrid");
  const rows = await db
    .prepare("SELECT " + fields + lexical)
    .bind(...lexicalValues)
    .all();
  return fuse(rows.results, matches, input.kind).slice(0, input.limit);
}

async function benchmark(remote) {
  const model = "all-minilm";
  const { mf, db, api } = await createTestWorker({
    bindings: { OLLAMA_EMBED_MODEL: model },
    outboundService: async (request) => {
      assert.equal(request.url, "http://127.0.0.1:11434/api/embed");
      const { input } = await request.json();
      return Response.json({ embeddings: await embed(model, input) });
    },
  });
  try {
    let indexMs = 0;
    const fixture = await corpus(api, async () => {
      const start = performance.now();
      const result = await api("/tick", {});
      indexMs += performance.now() - start;
      return result;
    });
    const questions = fixture.questions.map(([q]) => q);
    const embeddings = await embed(model, questions);
    const cache = new Map(questions.map((q, i) => [q, embeddings[i]]));
    const dimensions = embeddings[0].length;
    const { results } = await db
      .prepare(
        "SELECT id,source_id,embedding FROM passages WHERE model=? ORDER BY id",
      )
      .bind(model)
      .all();
    assert.equal(results.length, 13);
    assert.equal(
      results.filter((r) => r.source_id === fixture.stale).length,
      1,
    );
    const vectors = results.map(({ id, embedding }) => ({
      id: String(id),
      values: Array.from(unpack(embedding, dimensions)),
    }));
    console.log(
      `model=${model} dimensions=${dimensions} cached queries=${cache.size} D1 /tick (including embedding)=${indexMs.toFixed(2)}ms for ${vectors.length} passages`,
    );

    async function compare(label, index) {
      if (index) {
        const start = performance.now();
        const count = await index.upsert(vectors);
        const elapsed = performance.now() - start;
        assert.equal(count, vectors.length, "incomplete index");
        console.log(
          `${label} upsert through processing=${elapsed.toFixed(2)}ms for ${vectors.length} passages`,
        );
      }
      const report = { diagnostic: (message) => console.log(label, message) };
      for (const mode of ["semantic", "hybrid"]) {
        const search = async (_, filters) => ({
          hits: await candidateHits(
            db,
            model,
            index,
            cache.get(filters.q),
            filters,
            mode,
          ),
          semantic: "active",
        });
        for (const structured of [false, true])
          await measure(report, search, fixture, mode, structured);
      }
    }
    await compare("D1", null);
    await compare("exact-f32", exactIndex());
    if (remote) {
      await withVectorizeIndex(dimensions, async (index) => {
        const counts = [];
        await compare("Vectorize", {
          upsert: index.upsert,
          async query(vector, topK) {
            const matches = await index.query(vector, topK);
            counts.push(new Set(matches.map((m) => m.id)).size);
            return matches;
          },
        });
        console.log(
          `Vectorize unique candidates/query=${Math.min(...counts)}..${Math.max(...counts)} over ${counts.length} queries`,
        );
      });
      console.log("Vectorize temporary index removal verified");
    }
  } finally {
    await mf.dispose();
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { remote: { type: "boolean" } } });
  await benchmark(values.remote);
}
