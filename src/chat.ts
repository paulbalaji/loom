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
  const history =
    chat.provider === "extract"
      ? []
      : (
          await env.DB.prepare(
            "SELECT source_id,question,answer FROM turns WHERE thread=? ORDER BY created DESC,rowid DESC LIMIT 4",
          )
            .bind(thread)
            .all<{ source_id: string; question: string; answer: string }>()
        ).results.reverse();
  let body: string;
  try {
    body = await answer(
      env,
      chat,
      context.hits,
      history.map(({ question, answer }) => ({ question, answer })),
    );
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
      "INSERT INTO turns(source_id,thread,question,answer,provider,citations,created,history_ids) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(source_id) DO NOTHING",
    ).bind(
      id,
      thread,
      chat.message,
      body,
      chat.provider,
      JSON.stringify(citations),
      now(),
      JSON.stringify(history.map((h) => h.source_id)),
    ),
  ];
  if (incoming) {
    const expires = new Date(
      Date.parse(incoming.at) + 23 * 3600_000,
    ).toISOString();
    statements.push(
      env.DB.prepare(
        "INSERT INTO replies(id,recipient,body,expires,state) VALUES(?,?,?,?,'pending') ON CONFLICT(id) DO NOTHING",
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
