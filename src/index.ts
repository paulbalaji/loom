import { deferred, syncCheck, syncStatus, syncPage } from "./sync";
import { z } from "zod";
import { converse } from "./chat";
import { proposeClaim, reviewClaim, searchClaims } from "./claims";
import { forget } from "./forget";
import {
  indexBatch,
  indexingStatus,
  ingest,
  now,
  original,
  search,
} from "./memory";
import {
  chatInput,
  Failure,
  input,
  instant,
  label,
  normalize,
  searchInput,
  type Env,
} from "./types";
import {
  acknowledgeReply,
  approve,
  queuedWhatsApp,
  retryWhatsApp,
  webhook,
  whatsAppOps,
} from "./whatsapp";

function json(value: unknown, status = 200) {
  return Response.json(value, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

async function read(req: Request, limit = 1) {
  const reader = req.body?.getReader();
  if (!reader) return new Uint8Array();
  const data = new Uint8Array(limit * 1024 * 1024);
  let offset = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (offset + value.byteLength > data.length) {
      await reader.cancel();
      throw new Failure(413, `Request exceeds ${limit} MiB`);
    }
    data.set(value, offset);
    offset += value.byteLength;
  }
  return data.subarray(0, offset);
}

async function due(env: Env) {
  const date = now();
  await env.DB.prepare(
    "UPDATE reminders SET ready_at=? WHERE ready_at IS NULL AND due<=?",
  )
    .bind(date, date)
    .run();
}

async function tick(env: Env, scheduled = false) {
  const sequence = await env.DB.prepare(
    "UPDATE tick_health SET started=started+1 WHERE slot=1 RETURNING started",
  ).first<number>("started");
  if (sequence === null) throw new Failure(500, "Tick state unavailable");
  let failure: string | null = "reminders";
  try {
    await due(env);
    failure = "whatsapp";
    await retryWhatsApp(env);
    failure = "indexing";
    const { indexed } = await indexBatch(env);
    failure = null;
    return { indexed };
  } finally {
    // A late cron success proves the scheduler worked, but must not
    // replace the result of a newer completed tick.
    await env.DB.prepare(
      `UPDATE tick_health SET
         reminder_failures=reminder_failures+(?2 IS 'reminders'),
         whatsapp_failures=whatsapp_failures+(?2 IS 'whatsapp'),
         indexing_failures=indexing_failures+(?2 IS 'indexing'),
         cron_at=CASE WHEN ?3 THEN unixepoch() ELSE cron_at END,
         finished_at=CASE WHEN finished<?1 THEN unixepoch() ELSE finished_at END,
         failure=CASE WHEN finished<?1 THEN ?2 ELSE failure END,
         finished=max(finished,?1)
       WHERE slot=1`,
    )
      .bind(sequence, failure, Number(scheduled && failure === null))
      .run();
  }
}

async function route(req: Request, env: Env, ctx: ExecutionContext) {
  const path = new URL(req.url).pathname;
  const method = req.method;
  if (path === "/whatsapp") return webhook(req, env, await read(req), ctx);
  const bearer = req.headers.get("authorization");
  const valid = (token?: string) =>
    token && token.length >= 32 && bearer === "Bearer " + token;
  const reader = valid(env.LOOM_READ_TOKEN);
  if (
    !valid(env.LOOM_TOKEN) &&
    !(reader && path === "/search" && method === "POST")
  ) {
    throw new Failure(401, "Unauthorized");
  }
  if (method === "GET") {
    if (/^\/sources\/[a-f0-9]{64}$/.test(path))
      return json(await original(env, path.slice(9)));
    if (path === "/ops/indexing") return json(await indexingStatus(env));
    if (path === "/ops") {
      const status = await env.DB.prepare(
        `SELECT q.*, max(0,unixepoch()-finished_at) AS tickAgeSeconds,
           max(0,unixepoch()-cron_at) AS cronAgeSeconds, failure AS tickFailure,
           reminder_failures AS reminderFailures, whatsapp_failures AS whatsappFailures,
           indexing_failures AS indexingFailures
         FROM tick_health CROSS JOIN (${whatsAppOps}) q WHERE slot=1`,
      ).first();
      if (!status) throw new Failure(500, "Tick state unavailable");
      return json(status);
    }
    if (path === "/inbox") {
      await due(env);
      const [reminders, replies, queued] = await env.DB.batch<
        Record<string, unknown>
      >([
        env.DB.prepare(
          "SELECT * FROM reminders WHERE ready_at IS NOT NULL AND acknowledged_at IS NULL ORDER BY due",
        ),
        env.DB.prepare(
          "SELECT approval_id AS id,recipient,body,expires,state FROM replies WHERE acknowledged_at IS NULL AND (state IN ('unknown','sending') OR (state='pending' AND expires>?))",
        ).bind(now()),
        env.DB.prepare(queuedWhatsApp),
      ]);
      const jobs = queued!.results;
      return json({
        reminders: reminders!.results,
        replies: replies!.results,
        queue: {
          total: jobs[0]?.total ?? 0,
          exhausted: jobs[0]?.exhaustedCount ?? 0,
        },
        queued: jobs.map(({ id, attempts, available, expires }) => ({
          id,
          attempts,
          available,
          expires,
        })),
      });
    }
  }
  if (method !== "POST") throw new Failure(404, "Not found");
  if (req.headers.get("content-type")?.split(";")[0] !== "application/json")
    throw new Failure(415, "Expected JSON");
  const data: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(
      await read(req, path === "/sync/page" ? 10 : 1),
    ),
  );
  switch (path) {
    case "/sync/deferred":
      return json(await deferred(env, data));
    case "/sync/status":
      return json(await syncStatus(env, data));
    case "/sync/check":
      return json(await syncCheck(env, data));
    case "/sync/page":
      return json(await syncPage(env, data));
    case "/claims":
      return json(await proposeClaim(env, data));
    case "/claims/review":
      return json(await reviewClaim(env, data));
    case "/claims/search":
      return json(await searchClaims(env, data));
    case "/sources":
      return json(await ingest(env, input.parse(data)));
    case "/forget":
      return json(await forget(env, data));
    case "/search":
      return json(await search(env, searchInput.parse(data)));
    case "/chat":
      return json(await converse(env, chatInput.parse(data)));
    case "/identity": {
      const { entity, aliases } = z
        .strictObject({ entity: label, aliases: z.array(label).min(1).max(30) })
        .parse(data);
      const canonical = normalize(entity);
      const names = [...new Set([canonical, ...aliases.map(normalize)])];
      await env.DB.batch(
        names.map((name) =>
          env.DB.prepare(
            "INSERT INTO identities VALUES(?,?) ON CONFLICT(alias) DO UPDATE SET entity=excluded.entity",
          ).bind(name, canonical),
        ),
      );
      return json({ entity: canonical, aliases: names });
    }
    case "/reminders": {
      const { due, body } = z
        .strictObject({
          due: instant,
          body: z.string().trim().min(1).max(2000),
        })
        .parse(data);
      const id = crypto.randomUUID();
      await env.DB.prepare("INSERT INTO reminders(id,due,body) VALUES(?,?,?)")
        .bind(id, due, body)
        .run();
      return json({ id, due, body });
    }
    case "/ack": {
      const { id } = z.strictObject({ id: z.uuid() }).parse(data);
      const change = await env.DB.prepare(
        "UPDATE reminders SET acknowledged_at=? WHERE id=? AND ready_at IS NOT NULL AND acknowledged_at IS NULL",
      )
        .bind(now(), id)
        .run();
      return json({ acknowledged: change.meta.changes === 1 });
    }
    case "/ack-reply":
    case "/approve": {
      const { id } = z
        .strictObject({ id: z.string().regex(/^[0-9a-f]{64}$/) })
        .parse(data);
      if (path === "/ack-reply") return json(await acknowledgeReply(env, id));
      return json(await approve(env, id));
    }
    case "/index":
      z.strictObject({}).parse(data);
      if (!env.OLLAMA_EMBED_MODEL) throw new Failure(409, "Embedding disabled");
      return json(await indexBatch(env));
    case "/tick":
      return json(await tick(env));
    default:
      throw new Failure(404, "Not found");
  }
}

export default {
  async fetch(req, env, ctx) {
    try {
      return await route(req, env, ctx);
    } catch (error) {
      if (error instanceof Failure)
        return json({ error: error.message }, error.status);
      if (error instanceof z.ZodError || error instanceof SyntaxError)
        return json({ error: "Invalid request" }, 400);
      return json({ error: "Operation failed" }, 500);
    }
  },
  async scheduled(_controller, env) {
    await tick(env, true);
  },
} satisfies ExportedHandler<Env>;
