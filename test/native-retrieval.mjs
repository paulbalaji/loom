import test from "node:test";
import { archive } from "./service-fixture.mjs";
import { corpus, measure } from "./retrieval-fixture.mjs";
import { indexBatch, hybrid } from "../scripts/native-embeddings.mjs";
import { embed } from "../src/models.ts";

test("native recall@5 on the shared Worker questions", async (t) => {
  const api = await archive(t).start();
  const model = process.env.LOOM_EVAL_MODEL;
  const fixture = await corpus(
    api,
    model ? () => indexBatch(api, model) : undefined,
  );
  if (model)
    t.diagnostic(
      `embedding model=${model} initial index=${fixture.initialMs.toFixed(2)}ms for 12 passages`,
    );
  for (const structured of [false, true]) {
    await measure(t, api, fixture, "lexical", structured);
    if (!model) continue;
    await measure(
      t,
      (_, { q, ...filters }) => hybrid(api, model, q, filters),
      fixture,
      "hybrid",
      structured,
    );
    await measure(
      t,
      async (path, { q, ...filters }) => {
        const [vector] = await embed(model, [q]);
        return api(path, { ...filters, embedding: { model, vector } });
      },
      fixture,
      "semantic",
      structured,
    );
  }
});
