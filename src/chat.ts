import { ingest, now, search } from "./memory";
import { answer } from "./models";
import { Failure, type Chat, type Env } from "./types";

export async function converse(
  env: Env,
  chat: Chat,
  incoming?: { id: string; recipient: string; at: string },
) {
  const thread = incoming ? "wa:" + incoming.recipient : "api:" + chat.thread;
  const context = await search(env, { q: chat.message, limit: 5 });
  const history = await env.DB.prepare(
    "SELECT question,answer FROM turns WHERE thread=? ORDER BY created DESC,rowid DESC LIMIT 4",
  )
    .bind(thread)
    .all();
  let body: string;
  try {
    body = await answer(env, chat, context.hits, history.results.reverse());
  } catch (error) {
    if (error instanceof Failure) throw error;
    throw new Failure(502, "Model unavailable");
  }
  const { id } = await ingest(env, {
    kind: "chat",
    key: incoming?.id ?? crypto.randomUUID(),
    title: "Owner message",
    raw: chat.message,
    at: incoming?.at,
    entities: [],
  });
  const citations = context.hits.map(({ source_id, ordinal }) => ({
    source_id,
    ordinal,
  }));
  const statements = [
    env.DB.prepare(
      "INSERT INTO turns VALUES(?,?,?,?,?,?,?) ON CONFLICT(source_id) DO NOTHING",
    ).bind(
      id,
      thread,
      chat.message,
      body,
      chat.provider,
      JSON.stringify(citations),
      now(),
    ),
  ];
  if (incoming) {
    const expires = new Date(
      Date.parse(incoming.at) + 23 * 3600_000,
    ).toISOString();
    statements.push(
      env.DB.prepare(
        "INSERT INTO replies VALUES(?,?,?,?,'pending') ON CONFLICT(id) DO NOTHING",
      ).bind(id, incoming.recipient, body.slice(0, 4000), expires),
    );
  }
  await env.DB.batch(statements);
  return {
    id,
    answer: body,
    provider: chat.provider,
    citations,
    semantic: context.semantic,
  };
}
