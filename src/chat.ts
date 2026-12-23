import { digest, now, search, stageImport } from "./memory";
import { answer } from "./models";
import { Failure, type Chat, type Env } from "./types";

// WhatsApp redeliveries can vary in timestamp. The message ID within the
// owner's thread identifies a turn, while the source digest identifies a version.
const priorTurn = `SELECT 1 FROM sources s JOIN turns t ON t.source_id=s.id
  WHERE s.kind='chat' AND s.source_key=? AND t.thread=?`;
const active = `SELECT 1 FROM whatsapp_inflight
  WHERE message=? AND owner=? AND expires>unixepoch()`;

type Incoming = { id: string; recipient: string; at: string };
type Delivery = Incoming & { message: string; owner: string };

function release(db: D1Database, delivery: Delivery) {
  return db
    .prepare("DELETE FROM whatsapp_inflight WHERE message=? AND owner=?")
    .bind(delivery.message, delivery.owner);
}

export async function converse(env: Env, chat: Chat, incoming?: Incoming) {
  if (
    (chat.provider === "ollama" && !env.OLLAMA_CHAT_MODEL) ||
    (chat.provider === "anthropic" &&
      !(env.ANTHROPIC_MODEL && env.ANTHROPIC_API_KEY))
  )
    throw new Failure(409, "Requested provider is disabled");
  const thread = incoming ? "wa:" + incoming.recipient : "api:" + chat.thread;
  if (!incoming) return saveTurn(env, chat, thread);
  const message = await digest(JSON.stringify([thread, incoming.id]));
  const owner = crypto.randomUUID();
  // Claim before search (which can itself call an embedding model). A crashed
  // worker can be replaced after two minutes, beyond three 20 s model calls.
  const claim = await env.DB.prepare(
    `INSERT INTO whatsapp_inflight(message,owner,expires)
     SELECT ?,?,unixepoch()+120 WHERE NOT EXISTS (${priorTurn})
     ON CONFLICT(message) DO UPDATE SET owner=excluded.owner,expires=excluded.expires
     WHERE whatsapp_inflight.expires<=unixepoch()`,
  )
    .bind(message, owner, incoming.id, thread)
    .run();
  if (!claim.meta.changes) {
    // Acknowledge only committed work. A slow or failed owner needs a retry.
    for (const delay of [0, 100, 200, 400, 800]) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      if (await env.DB.prepare(priorTurn).bind(incoming.id, thread).first())
        return;
    }
    throw new Failure(503, "Delivery pending");
  }
  const delivery = { ...incoming, message, owner };
  try {
    return await saveTurn(env, chat, thread, delivery);
  } catch (error) {
    await release(env.DB, delivery).run();
    throw error;
  }
}

async function saveTurn(
  env: Env,
  chat: Chat,
  thread: string,
  incoming?: Delivery,
) {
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
  if (
    incoming &&
    !(await env.DB.prepare(active)
      .bind(incoming.message, incoming.owner)
      .first())
  )
    throw new Failure(503, "Delivery expired");
  const { id, writes } = await stageImport(env, {
    kind: "chat",
    key: incoming?.id ?? crypto.randomUUID(),
    title: "Owner message",
    raw: chat.message,
    at: incoming?.at,
    entities: [],
  });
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
        `INSERT INTO whatsapp_inflight(message,owner,expires)
       SELECT ?,NULL,0 WHERE NOT EXISTS (${active})`,
      ).bind(incoming.message, incoming.message, incoming.owner),
    );
    const expires = new Date(
      Date.parse(incoming.at) + 23 * 3600_000,
    ).toISOString();
    statements.push(
      env.DB.prepare(
        `INSERT INTO replies(id,recipient,body,expires,state)
         SELECT source_id,?,?,?,'pending' FROM turns WHERE source_id=? AND thread=?
         ON CONFLICT(id) DO NOTHING`,
      ).bind(incoming.recipient, body.slice(0, 4000), expires, id, thread),
      release(env.DB, incoming),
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
