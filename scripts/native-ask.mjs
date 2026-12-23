import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { answer } from "../src/models.ts";
import { chatInput } from "../src/types.ts";
import { queryEmbedding } from "./native-embeddings.mjs";

const localModel = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-z0-9][a-z0-9._:/-]*$/i)
  .refine((name) => !/[:-]cloud(?:$|:)/i.test(name));
const settings = z.strictObject({
  chatModel: localModel.optional(),
  embedModel: localModel.optional(),
});

export async function ask(api, message, options = {}) {
  const parsed = settings.safeParse(options);
  if (!parsed.success)
    throw new Error("Expected optional local chatModel and embedModel names");
  const { chatModel, embedModel } = parsed.data;
  const chat = chatInput.safeParse({
    message,
    provider: chatModel ? "ollama" : "extract",
  });
  if (!chat.success)
    throw new Error("Expected a non-empty question up to 4000 characters");
  const q = chat.data.message;
  const query = { q, limit: 5 };
  if (embedModel) {
    const embedding = await queryEmbedding(embedModel, q);
    if (embedding) query.embedding = embedding;
  }
  const { hits, semantic } = await api("/search", query);
  let response;
  try {
    response = await answer(
      { OLLAMA_CHAT_MODEL: chatModel },
      chat.data,
      hits,
      [],
    );
  } catch {
    throw new Error("Local chat model unavailable");
  }
  if (response.status === "answered") {
    // Generation can take seconds. Recheck every input, even uncited context,
    // against the same vector and ranking before handing off the answer.
    const current = await api("/search", query);
    if (!isDeepStrictEqual(current.hits, hits) || current.semantic !== semantic)
      throw new Error("Search results changed during generation. Ask again.");
  }
  return {
    ...response,
    semantic: embedModel && !query.embedding ? "unavailable" : semantic,
  };
}
