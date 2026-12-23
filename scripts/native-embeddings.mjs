import { z } from "zod";
import { embed as ollamaEmbed, post } from "../src/models.ts";

export const omlxPrefix = "omlx+";

export const localModel = z
  .string()
  .min(1)
  .max(256)
  .regex(/^(?:omlx\+)?[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/)
  .refine((name) => !/[:-]cloud(?:$|:)/i.test(name));

function checkModel(model) {
  if (!localModel.safeParse(model).success)
    throw new Error("Expected a local embedding model name");
}

const row = z.object({
  index: z.int(),
  embedding: z.array(z.number()).min(1).max(8192),
});

async function embed(model, input, role) {
  if (!model.startsWith(omlxPrefix)) return ollamaEmbed(model, input);
  const name = model.slice(omlxPrefix.length);
  // Jina's retrieval checkpoint requires asymmetric text prefixes. A batch
  // of one can be either a query or the last document in an index run.
  if (name === "jina-embeddings-v5-omni-nano-retrieval-mlx")
    input = input.map((text) => role + ": " + text);
  const response = await post("http://127.0.0.1:8000/v1/embeddings", {
    model: name,
    input,
  });
  const { data } = z
    .object({ data: z.array(row).length(input.length) })
    .parse(response);
  return data.map(({ index, embedding }, i) => {
    if (index !== i || embedding.length !== data[0].embedding.length)
      throw new Error("Invalid embedding batch");
    // Match native/semantic.zig's cosine check before committing any passage.
    const squared = embedding.reduce((sum, x) => sum + x * x, 0);
    if (!Number.isFinite(squared * squared) || squared * squared === 0)
      throw new Error("Invalid embedding norm");
    return embedding;
  });
}

export async function indexBatch(api, model) {
  checkModel(model);
  const { items, more } = await api("/embeddings/pending", { model });
  if (!items.length) return { indexed: 0, more };
  let vectors;
  try {
    vectors = await embed(
      model,
      items.map((p) => p.title + "\n" + p.body),
      "Document",
    );
  } catch {
    throw new Error(
      "Local embedding model unavailable. Retry the same command to resume.",
    );
  }
  // Commit each passage independently. A retry only receives missing rows.
  for (const [i, { source_id, ordinal }] of items.entries()) {
    await api("/embeddings", { source_id, ordinal, model, vector: vectors[i] });
  }
  return { indexed: items.length, more };
}

export async function queryEmbedding(model, q) {
  checkModel(model);
  if (!q?.trim()) throw new Error("Expected a search query");
  try {
    const [vector] = await embed(model, [q], "Query");
    return { model, vector };
  } catch {
    return undefined;
  }
}

export async function hybrid(api, model, q, filters = {}) {
  const embedding = await queryEmbedding(model, q);
  const result = await api("/search", { ...filters, q, embedding });
  return embedding ? result : { ...result, semantic: "unavailable" };
}
