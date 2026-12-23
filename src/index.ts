import { deferred, syncCheck, syncStatus, syncPage } from "./sync";
import { z } from "zod";
import { converse } from "./chat";
import { proposeClaim, reviewClaim, searchClaims } from "./claims";
import { forget } from "./forget";
import { indexBatch, ingest, now, original, search } from "./memory";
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

async function tick(env: Env) {
  await due(env);
  await retryWhatsApp(env);
  const indexed = await indexBatch(env);
  return { indexed };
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
    if (path === "/ops") return json(await env.DB.prepare(whatsAppOps).first());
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
    await tick(env);
  },
} satisfies ExportedHandler<Env>;
