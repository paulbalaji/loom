import { now, prepareImport, search, stageOriginal } from "./memory";
import { answer } from "./models";
import { Failure, type Chat, type Env } from "./types";

// WhatsApp redeliveries can vary in timestamp. The message ID within the
// owner's thread identifies a turn, while the source digest identifies a version.
export const priorTurn = `SELECT 1 FROM sources s JOIN turns t ON t.source_id=s.id
  WHERE s.kind='chat' AND s.source_key=? AND t.thread=?`;
const active = `message=? AND owner=?
  AND available>unixepoch() AND expires>unixepoch()`;

type Delivery = {
  id: string;
  recipient: string;
  at: string;
  expires: string;
  message: string;
  owner: string;
};

export async function converse(env: Env, chat: Chat, incoming?: Delivery) {
  if (
    (chat.provider === "ollama" && !env.OLLAMA_CHAT_MODEL) ||
    (chat.provider === "anthropic" &&
      !(env.ANTHROPIC_MODEL && env.ANTHROPIC_API_KEY))
  )
    throw new Failure(409, "Requested provider is disabled");
  const thread = incoming ? "wa:" + incoming.recipient : "api:" + chat.thread;
  const context = await search(env, { q: chat.message, limit: 5 });
  const history =
    chat.provider === "extract" || context.hits.length === 0
      ? []
      : (
          await env.DB.prepare(
            "SELECT source_id,question,answer FROM turns WHERE thread=? ORDER BY created DESC,rowid DESC LIMIT 4",
          )
            .bind(thread)
            .all<{ source_id: string; question: string; answer: string }>()
        ).results.reverse();
  let response;
  try {
    response = await answer(
      env,
      chat,
      context.hits,
      history.map(({ question, answer }) => ({ question, answer })),
    );
  } catch (error) {
    if (error instanceof Failure) throw error;
    throw new Failure(502, "Model unavailable");
  }
  const { id, writes, blob } = await prepareImport(env, {
    kind: "chat",
    key: incoming?.id ?? crypto.randomUUID(),
    title: "Owner message",
    raw: chat.message,
    at: incoming?.at,
    entities: [],
  });
  if (writes.length) {
    if (incoming) {
      // Keep the original addressable for erasure even if the batch fails.
      const staged = await env.DB.prepare(
        `UPDATE whatsapp_jobs SET staged=? WHERE ${active}`,
      )
        .bind(id, incoming.message, incoming.owner)
        .run();
      if (!staged.meta.changes) throw new Failure(503, "Delivery expired");
    }
    await stageOriginal(env, id, blob);
  }
  const body = response.answer;
  // Keep every input for erasure, even if the answer cites only a subset.
  const citations = context.hits.map(({ source_id, ordinal }) => ({
    source_id,
    ordinal,
  }));
  const statements = [
    ...writes,
    env.DB.prepare(
      // Recheck in the write transaction when simultaneous deliveries race.
      `INSERT INTO turns(source_id,thread,question,answer,provider,citations,created,history_ids)
       SELECT ?,?,?,?,?,?,?,? WHERE NOT EXISTS (${priorTurn})
       ON CONFLICT(source_id) DO NOTHING`,
    ).bind(
      id,
      thread,
      chat.message,
      body,
      chat.provider,
      JSON.stringify(citations),
      now(),
      JSON.stringify(history.map((h) => h.source_id)),
      incoming?.id ?? null,
      thread,
    ),
  ];
  if (incoming) {
    // R2 staging yielded control. If ownership changed, the NOT NULL
    // constraint aborts the D1 batch before even the source version changes.
    statements.unshift(
      env.DB.prepare(
        `INSERT INTO whatsapp_jobs(message)
       SELECT NULL WHERE NOT EXISTS (SELECT 1 FROM whatsapp_jobs WHERE ${active})`,
      ).bind(incoming.message, incoming.owner),
    );
    statements.push(
      env.DB.prepare(
        `INSERT INTO replies(id,recipient,body,expires,state)
         SELECT source_id,?,?,?,'pending' FROM turns WHERE source_id=? AND thread=?
         ON CONFLICT(id) DO NOTHING`,
      ).bind(
        incoming.recipient,
        body.slice(0, 4000),
        incoming.expires,
        id,
        thread,
      ),
      env.DB.prepare(
        "DELETE FROM whatsapp_jobs WHERE message=? AND owner=?",
      ).bind(incoming.message, incoming.owner),
    );
  }
  await env.DB.batch(statements);
  return {
    id,
    ...response,
    provider: chat.provider,
    semantic: context.semantic,
  };
}
