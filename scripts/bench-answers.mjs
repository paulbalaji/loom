import assert from "node:assert/strict";
import { answer, embed } from "../src/models.ts";
import { heldOut } from "../test/answer-fixture.mjs";
import { evaluate } from "../test/answer-metrics.mjs";
import { archive } from "../test/service-fixture.mjs";
import { createTestWorker } from "../test/worker.mjs";
import { hybrid, indexBatch } from "./native-embeddings.mjs";

// Keep the question set independent of earlier chat turns. Apply the same
// production answer policy to each backend's hits without writing a turn.
export async function benchmark(backend, model, chat) {
  assert.ok(backend === "zig" || backend === "worker");
  const native = backend === "zig" ? archive() : null;
  const worker = native
    ? null
    : await createTestWorker({
        bindings: model ? { OLLAMA_EMBED_MODEL: model } : {},
        outboundService: async (req) => {
          assert.equal(req.url, "http://127.0.0.1:11434/api/embed");
          const { input } = await req.json();
          return Response.json({ embeddings: await embed(model, input) });
        },
      });
  try {
    const api = native ? await native.start() : worker.api;
    const index = () => (native ? indexBatch(api, model) : api("/tick", {}));
    const { questions, stale } = await heldOut(api, model ? index : undefined);
    const search = async (q) => {
      const result =
        native && model
          ? await hybrid(api, model, q, { limit: 5 })
          : await api("/search", { q, limit: 5 });
      assert.equal(result.semantic, model ? "active" : "off");
      return result.hits;
    };
    const generate = (message, hits) =>
      answer(
        { OLLAMA_CHAT_MODEL: chat },
        { provider: "ollama", message },
        hits,
        [],
      );
    const scores = await evaluate(
      questions,
      stale,
      search,
      chat ? generate : undefined,
    );
    return { backend, model: model || null, chat: chat || null, ...scores };
  } finally {
    if (native) await native.close();
    else await worker.mf.dispose();
  }
}

if (import.meta.main) {
  const { LOOM_EVAL_MODEL, LOOM_EVAL_CHAT_MODEL } = process.env;
  for (const backend of ["zig", "worker"]) {
    const result = await benchmark(
      backend,
      LOOM_EVAL_MODEL,
      LOOM_EVAL_CHAT_MODEL,
    );
    console.log(JSON.stringify(result));
  }
}
