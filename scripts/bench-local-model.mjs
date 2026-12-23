import assert from "node:assert/strict";
import { heldOut } from "../test/answer-fixture.mjs";
import { evaluate } from "../test/answer-metrics.mjs";
import { archive } from "../test/service-fixture.mjs";
import { questionCommand } from "./native-ask.mjs";
import { hybrid, indexBatch } from "./native-embeddings.mjs";

const [model, embedModel] = process.argv.slice(2);
if (!model || process.argv.length > 4 || embedModel === "")
  throw new Error(
    "Usage: node scripts/bench-local-model.mjs MODEL [EMBED_MODEL]",
  );

// Each invocation gets the same synthetic notes and a fresh thread per trial.
// Pair runs by question ID and check ordered keys before comparing models.
const service = archive();
try {
  const api = await service.start();
  const { questions, stale } = await heldOut(
    api,
    embedModel ? () => indexBatch(api, embedModel) : undefined,
  );
  const options = JSON.stringify({ chatModel: model, embedModel });
  const chat = (client, thread, q) =>
    questionCommand(client, ["chat", thread, q, options]);
  await chat(api, "warmup", "Where was the advanced pottery class held?");

  let id = 0;
  const scores = await evaluate(
    questions,
    stale,
    async (q) => {
      const result = embedModel
        ? await hybrid(api, embedModel, q, { limit: 5 })
        : await api("/search", { q, limit: 5 });
      assert.equal(result.semantic, embedModel ? "active" : "off");
      return result.hits;
    },
    async (q, hits) => {
      id++;
      const client = async (path, data) => {
        const result = await api(path, data);
        if (path === "/search") assert.deepEqual(result.hits, hits);
        return result;
      };
      const start = performance.now();
      const { status, reason, answer, citations, semantic } = await chat(
        client,
        "trial-" + id,
        q,
      );
      const ms = Math.round(performance.now() - start);
      assert.equal(semantic, embedModel ? "active" : "off");
      console.log(
        JSON.stringify({
          model,
          embedModel,
          id,
          q,
          expected: questions[id - 1].expected,
          keys: hits.map((hit) => hit.source_key),
          ms,
          status,
          reason,
          answer,
          citations,
        }),
      );
      return { status, reason, answer, citations };
    },
  );
  // The evaluator times the entire native chat command on non-empty hits.
  const { generation, ...retrieval } = scores;
  console.log(
    JSON.stringify({ model, embedModel, retrieval, chat: generation }),
  );
} finally {
  await service.close();
}
