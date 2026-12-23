import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { answer } from "../src/models.ts";
import { chatInput } from "../src/types.ts";
import { queryEmbedding } from "./native-embeddings.mjs";
import {
  needsConfirmation,
  resolveCandidates,
  validSubject,
} from "./native-reference.mjs";

const localModel = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-z0-9][a-z0-9._:/-]*$/i)
  .refine((name) => !/[:-]cloud(?:$|:)/i.test(name));
// Match records.instant in the native service before sending anything to Ollama.
const utc = z.iso
  .datetime({ precision: 0 })
  .or(z.iso.datetime({ precision: 3 }))
  .transform((value) => new Date(value).toISOString());
const settings = z.strictObject({
  asOf: utc.optional(),
  from: utc.optional(),
  until: utc.optional(),
  chatModel: localModel.optional(),
  embedModel: localModel.optional(),
  followUp: z
    .union([
      z.literal(true),
      z.strictObject({ head: z.int().positive(), subject: z.string().min(1) }),
      z.strictObject({ head: z.int().positive(), continue: z.literal(true) }),
    ])
    .optional(),
});

function threadName(name) {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(name ?? ""))
    throw new Error(
      "Expected a thread name of 1 to 64 letters, digits, dots, underscores or hyphens starting with a letter or digit",
    );
  return name;
}

function turnId(raw) {
  const id = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id))
    throw new Error("Expected a positive turn ID from history");
  return id;
}

export async function questionCommand(api, [command, ...args]) {
  if (command === "threads") {
    if (args.length > 1) throw new Error("Expected threads [AFTER_NAME]");
    return api(
      "/threads/list",
      args.length ? { after: threadName(args[0]) } : {},
    );
  }
  const thread = command === "ask" ? undefined : threadName(args.shift());
  if (command === "history") {
    if (args.length > 1) throw new Error("Expected history THREAD [BEFORE_ID]");
    return api(
      "/threads/history",
      args.length ? { thread, beforeId: turnId(args[0]) } : { thread },
    );
  }
  if (command === "evidence") {
    if (args.length !== 1) throw new Error("Expected evidence THREAD TURN_ID");
    return api("/threads/evidence", { thread, turnId: turnId(args[0]) });
  }
  if (command === "forget-thread") {
    if (args.length !== 1)
      throw new Error("Expected forget-thread THREAD HEAD");
    return api("/threads/forget", { thread, head: turnId(args[0]) });
  }
  if (command !== "chat" && command !== "ask")
    throw new Error("Unknown question command");
  if (args.length < 1 || args.length > 2)
    throw new Error("Expected a question and optional JSON options");
  let options;
  try {
    options = JSON.parse(args[1] ?? "{}");
  } catch {
    throw new Error("Expected JSON options for " + command);
  }
  return question(api, args[0], options, thread);
}

export function ask(api, message, options = {}) {
  return question(api, message, options);
}

async function chatHistory(api, thread) {
  const history = await api("/threads/history", { thread });
  if (history.calendar_pending)
    throw new Error(
      "This thread has a pending calendar update. Retry calendar sync or start a new thread.",
    );
  return history;
}

async function question(api, message, options, thread) {
  const parsed = settings.safeParse(options);
  if (!parsed.success)
    throw new Error(
      "Expected local model options, followUp or UTC asOf, from and until with seconds or milliseconds and Z",
    );
  const { chatModel, embedModel, followUp, ...scope } = parsed.data;
  const scoped = Object.keys(scope).length > 0;
  if (thread && scoped) throw new Error("Time filters require read-only ask");
  if (scope.from && scope.until && scope.from >= scope.until)
    throw new Error("Expected from before until");
  if (followUp && (!thread || !chatModel))
    throw new Error("followUp requires chat with a local chatModel");
  const chat = chatInput.safeParse({
    message,
    provider: chatModel ? "ollama" : "extract",
  });
  if (!chat.success)
    throw new Error("Expected a non-empty question up to 4000 characters");
  const q = chat.data.message;
  if (thread && (Buffer.byteLength(q) > 4000 || q.includes("\0")))
    throw new Error(
      "Expected a question of at most 4000 UTF-8 bytes without NUL",
    );
  const prior = thread ? await chatHistory(api, thread) : null;
  let subject;
  if (followUp === true) {
    const previous = prior.turns.at(-1)?.question;
    let choices;
    try {
      choices = await resolveCandidates(chatModel, previous, q);
    } catch {
      throw new Error("Local chat model unavailable");
    }
    if (choices.length !== 1 || needsConfirmation(previous, choices[0])) {
      // No append will check the head before displaying these prior spans.
      if (choices.length) {
        const current = await chatHistory(api, thread);
        if (current.head !== prior.head)
          throw new Error("The conversation changed. Ask again.");
      }
      return {
        status: "clarification",
        thread,
        head: prior.head,
        question:
          choices.length === 0
            ? "Could you repeat the question with the subject named, without followUp?"
            : choices.length === 1
              ? "Is this the subject you mean?"
              : "Which subject do you mean?",
        choices,
      };
    }
    subject = choices[0];
  } else if (followUp) {
    if (followUp.head !== prior.head)
      throw new Error("The conversation changed. Ask again.");
    const last = prior.turns.at(-1);
    if (followUp.continue && last?.subject_confirmed !== true)
      throw new Error("No confirmed subject on the last turn. Name it again.");
    subject = followUp.continue ? last.subject : followUp.subject;
    if (
      !validSubject(
        followUp.continue ? last.subject : last?.question,
        q,
        subject,
      )
    )
      throw new Error("Choose an exact subject from the previous question.");
  }
  const binding = subject
    ? { subject, subject_confirmed: followUp !== true }
    : {};
  const query = { q: subject ? subject + ": " + q : q, limit: 5, ...scope };
  if (embedModel) {
    const embedding = await queryEmbedding(embedModel, query.q);
    if (embedding) query.embedding = embedding;
  }
  const { hits, semantic } = await api("/search", query);
  let response;
  try {
    response = await answer(
      { OLLAMA_CHAT_MODEL: chatModel },
      { ...chat.data, message: query.q, ...(scoped && { scope }) },
      hits,
      chatModel && prior
        ? prior.turns
            .slice(-4)
            .map(({ question, answer }) => ({ question, answer }))
        : [],
    );
  } catch {
    throw new Error("Local chat model unavailable");
  }
  const result = {
    ...response,
    ...scope,
    semantic: embedModel && !query.embedding ? "unavailable" : semantic,
  };
  if (thread) {
    // The owner endpoint checks the thread head and repeats this search
    // inside the write transaction. Never print a turn that failed to save.
    const { id } = await api("/threads/append", {
      thread,
      head: prior.head,
      question: q,
      ...binding,
      model: chatModel ?? null,
      status: response.status,
      answer: response.answer,
      citations: response.citations,
      inputs: hits.map((hit) => hit.id),
      embedding: query.embedding,
    });
    if (!Number.isSafeInteger(id) || id < 1)
      throw new Error("Could not confirm the saved turn");
    return { ...result, thread, id, ...binding };
  }
  if (response.status === "answered") {
    // Generation can take seconds. Recheck every input, even uncited context,
    // against the same vector and ranking before handing off the answer.
    const current = await api("/search", query);
    if (!isDeepStrictEqual(current.hits, hits) || current.semantic !== semantic)
      throw new Error("Search results changed during generation. Ask again.");
  }
  return result;
}
