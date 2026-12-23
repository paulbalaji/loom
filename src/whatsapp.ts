import { z } from "zod";
import { converse, priorTurn } from "./chat";
import { digest, now } from "./memory";
import { Failure, type Env } from "./types";

const notification = z.object({
  object: z.literal("whatsapp_business_account"),
  entry: z.array(
    z.object({
      changes: z.array(
        z.object({
          field: z.string(),
          value: z.object({
            metadata: z.object({ phone_number_id: z.string() }).optional(),
            messages: z
              .array(
                z.object({
                  type: z.string(),
                  from: z.string(),
                  id: z.string().min(1).max(256),
                  timestamp: z.string().regex(/^\d{1,12}$/),
                  text: z.object({ body: z.string() }).optional(),
                }),
              )
              .optional(),
          }),
        }),
      ),
    }),
  ),
});

const windowSeconds = 23 * 3600;
const maxAttempts = 5;
const eligible = `available<=unixepoch() AND expires>unixepoch() AND attempts<${maxAttempts}`;
const due = `account=? AND ${eligible}`;

// The fifth attempt can still succeed while its lease is live.
const exhausted = `attempts>=${maxAttempts} AND (owner IS NULL OR available<=unixepoch())`;
const uncertain = `acknowledged_at IS NULL AND (state='unknown'
  OR (state='sending' AND (sending_at IS NULL OR sending_at<=unixepoch()-60)))`;

// Monitor every configuration, including jobs stranded by account changes.
export const whatsAppOps = `
  SELECT
    count(*) FILTER (WHERE expires>unixepoch()) AS queued,
    count(*) FILTER (WHERE expires>unixepoch() AND ${exhausted}) AS exhausted,
    coalesce(max(unixepoch()-available) FILTER (WHERE ${eligible}), 0) AS oldestDueSeconds,
    coalesce(max(unixepoch()-expires) FILTER (WHERE expires<=unixepoch()), 0) AS oldestExpiredSeconds,
    (SELECT count(*) FROM replies WHERE ${uncertain}) AS uncertain
  FROM whatsapp_jobs`;

export async function acknowledgeReply(env: Env, id: string) {
  const change = await env.DB.prepare(
    `UPDATE replies SET acknowledged_at=unixepoch() WHERE approval_id=? AND ${uncertain}`,
  )
    .bind(id)
    .run();
  return { acknowledged: change.meta.changes === 1 };
}

// Count the entire queue before limiting the owner preview to its first 100 jobs.
export const queuedWhatsApp = `
  WITH jobs AS (
    SELECT id,attempts,available,expires,
      (${exhausted}) AS exhausted
    FROM whatsapp_jobs WHERE expires>unixepoch()
  )
  SELECT id,attempts,available,expires,
    count(*) OVER () AS total, sum(exhausted) OVER () AS exhaustedCount
  FROM jobs ORDER BY exhausted DESC,expires,id LIMIT 100`;

type Enabled = Env &
  Required<
    Pick<Env, "WA_OWNER" | "WA_PHONE_ID" | "WA_APP_SECRET" | "WA_VERIFY_TOKEN">
  >;

function enabled(env: Env): env is Enabled {
  return !!(
    env.WA_OWNER &&
    env.WA_PHONE_ID &&
    env.WA_APP_SECRET &&
    env.WA_VERIFY_TOKEN
  );
}

function account(env: Enabled) {
  return digest(
    JSON.stringify([
      env.WA_OWNER,
      env.WA_PHONE_ID,
      env.OLLAMA_CHAT_MODEL,
      env.OLLAMA_EMBED_MODEL,
    ]),
  );
}

// Only the claiming invocation reads the text. A cancelled waitUntil leaves
// a two-minute lease that the next scheduled run can reclaim.
async function processJobs(
  env: Enabled,
  binding: string,
  jobs: { generation: string }[],
) {
  for (const { generation } of jobs) {
    const owner = crypto.randomUUID();
    const job = await env.DB.prepare(
      `UPDATE whatsapp_jobs SET owner=?, available=unixepoch()+120, attempts=attempts+1
       WHERE generation=? AND ${due} RETURNING message,id,body,expires`,
    )
      .bind(owner, generation, binding)
      .first<{ message: string; id: string; body: string; expires: number }>();
    if (!job) continue;
    try {
      await converse(
        env,
        {
          provider: env.OLLAMA_CHAT_MODEL ? "ollama" : "extract",
          thread: "whatsapp",
          message: job.body,
        },
        {
          recipient: env.WA_OWNER,
          at: new Date((job.expires - windowSeconds) * 1000).toISOString(),
          expires: new Date(job.expires * 1000).toISOString(),
          id: job.id,
          message: job.message,
          owner,
        },
      );
    } catch {
      await env.DB.prepare(
        `UPDATE whatsapp_jobs SET owner=NULL,available=unixepoch()+(60 << (attempts-1))
         WHERE generation=? AND owner=?`,
      )
        .bind(generation, owner)
        .run();
    }
  }
}

async function expireJobs(env: Env) {
  const expired =
    "expires<=unixepoch() AND (owner IS NULL OR available<=unixepoch())";
  // Leave failed R2 cleanup retryable. An expired job cannot be claimed.
  const { results } = await env.DB.prepare(
    `SELECT generation,staged FROM whatsapp_jobs WHERE ${expired} AND staged IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM sources WHERE id=staged) LIMIT 100`,
  ).all<{ generation: string; staged: string }>();
  if (results.length)
    await env.ORIGINALS.delete(results.map((row) => row.staged));
  await env.DB.prepare(
    `DELETE FROM whatsapp_jobs WHERE ${expired} AND (staged IS NULL
     OR EXISTS (SELECT 1 FROM sources WHERE id=staged)
     OR generation IN (SELECT value FROM json_each(?)))`,
  )
    .bind(JSON.stringify(results.map((row) => row.generation)))
    .run();
}

export async function retryWhatsApp(env: Env) {
  await expireJobs(env);
  if (!enabled(env)) return;
  const binding = await account(env);
  const jobs = await env.DB.prepare(
    `SELECT generation FROM whatsapp_jobs WHERE ${due} ORDER BY available,rowid LIMIT 4`,
  )
    .bind(binding)
    .all<{ generation: string }>();
  await processJobs(env, binding, jobs.results);
}

export async function webhook(
  req: Request,
  env: Env,
  raw: Uint8Array,
  ctx: ExecutionContext,
) {
  if (!enabled(env)) throw new Failure(404, "Disabled");
  if (req.method === "GET") {
    const params = new URL(req.url).searchParams;
    if (
      params.get("hub.mode") === "subscribe" &&
      params.get("hub.verify_token") === env.WA_VERIFY_TOKEN
    ) {
      return new Response(params.get("hub.challenge"), {
        headers: { "content-type": "text/plain", "cache-control": "no-store" },
      });
    }
    throw new Failure(403, "Forbidden");
  }
  const signature = req.headers.get("x-hub-signature-256");
  if (
    req.method !== "POST" ||
    !signature ||
    !/^sha256=[0-9a-f]{64}$/.test(signature)
  )
    throw new Failure(403, "Forbidden");
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.WA_APP_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const bytes = Uint8Array.from(signature.slice(7).match(/../g)!, (hex) =>
    parseInt(hex, 16),
  );
  if (!(await crypto.subtle.verify("HMAC", key, bytes, raw)))
    throw new Failure(403, "Forbidden");
  const event = notification.parse(JSON.parse(new TextDecoder().decode(raw)));
  const binding = await account(env);
  const writes = [];
  for (const entry of event.entry)
    for (const change of entry.changes) {
      if (
        change.field !== "messages" ||
        change.value.metadata?.phone_number_id !== env.WA_PHONE_ID
      )
        continue;
      for (const message of change.value.messages ?? []) {
        const body = message.text?.body.trim();
        const timestamp = Number(message.timestamp) * 1000;
        if (
          message.type !== "text" ||
          message.from !== env.WA_OWNER ||
          message.id !== message.id.trim() ||
          message.id.includes("\0") ||
          message.id.startsWith("loom-sync:") ||
          !body ||
          body.includes("\0") ||
          body.length > 4000 ||
          timestamp > Date.now() + 60_000 ||
          timestamp <= Date.now() - windowSeconds * 1000
        )
          continue;
        const target = await digest(JSON.stringify(["chat", message.id]));
        writes.push(
          env.DB.prepare(
            `INSERT INTO whatsapp_jobs(message,account,id,body,expires)
           SELECT ?,?,?,?,? WHERE NOT EXISTS (${priorTurn})
           ON CONFLICT(message) DO NOTHING RETURNING generation`,
          ).bind(
            target,
            binding,
            message.id,
            body,
            timestamp / 1000 + windowSeconds,
            message.id,
            "wa:" + message.from,
          ),
        );
      }
    }
  if (writes.length) {
    const saved = await env.DB.batch<{ generation: string }>(writes);
    const jobs = saved.flatMap((row) => row.results);
    if (jobs.length) ctx.waitUntil(processJobs(env, binding, jobs.slice(0, 4)));
  }
  return new Response("ok");
}

export async function approve(env: Env, id: string) {
  if (
    !env.WA_PHONE_ID ||
    !env.WA_OWNER ||
    !env.WA_ACCESS_TOKEN ||
    !env.WA_GRAPH_VERSION?.match(/^v\d+\.\d+$/)
  ) {
    throw new Failure(409, "Messaging disabled");
  }
  // A concurrent approval cannot claim the same draft. Never retry an ambiguous delivery automatically.
  const draft = await env.DB.prepare(
    "UPDATE replies SET state='sending',sending_at=unixepoch() WHERE approval_id=? AND recipient=? AND state='pending' AND expires>? RETURNING body",
  )
    .bind(id, env.WA_OWNER, now())
    .first<{ body: string }>();
  if (!draft) throw new Failure(409, "Draft unavailable");
  let state = "unknown";
  try {
    const response = await fetch(
      "https://graph.facebook.com/" +
        env.WA_GRAPH_VERSION +
        "/" +
        encodeURIComponent(env.WA_PHONE_ID) +
        "/messages",
      {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(10000),
        headers: {
          authorization: "Bearer " + env.WA_ACCESS_TOKEN,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to: env.WA_OWNER,
          type: "text",
          text: { body: draft.body },
        }),
      },
    );
    if (response.ok) state = "sent";
  } catch {
    /* Persist uncertainty for manual reconciliation. */
  }
  await env.DB.prepare(
    "UPDATE replies SET state=?,sending_at=NULL,acknowledged_at=NULL WHERE approval_id=? AND state='sending'",
  )
    .bind(state, id)
    .run();
  return { state };
}
