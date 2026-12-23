import { z } from "zod";
import { embed } from "../src/models.ts";

export const localModel = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-z0-9][a-z0-9._:/-]*$/i)
  .refine((name) => !/[:-]cloud(?:$|:)/i.test(name));

function checkModel(model) {
  if (!localModel.safeParse(model).success)
    throw new Error("Expected a local embedding model name");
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
    const [vector] = await embed(model, [q]);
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
