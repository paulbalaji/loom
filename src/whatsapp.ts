import { z } from "zod";
import { converse } from "./chat";
import { now } from "./memory";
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

export async function webhook(req: Request, env: Env, raw: Uint8Array) {
  if (
    !env.WA_OWNER ||
    !env.WA_PHONE_ID ||
    !env.WA_APP_SECRET ||
    !env.WA_VERIFY_TOKEN
  ) {
    throw new Failure(404, "Disabled");
  }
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
          !body ||
          body.length > 4000 ||
          timestamp > Date.now() + 60_000 ||
          timestamp < Date.now() - 23 * 3600_000
        )
          continue;
        await converse(
          env,
          {
            provider: env.OLLAMA_CHAT_MODEL ? "ollama" : "extract",
            thread: "whatsapp",
            message: body,
          },
          {
            id: message.id,
            recipient: message.from,
            at: new Date(timestamp).toISOString(),
          },
        );
      }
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
    "UPDATE replies SET state='sending' WHERE approval_id=? AND recipient=? AND state='pending' AND expires>? RETURNING body",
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
    "UPDATE replies SET state=? WHERE approval_id=? AND state='sending'",
  )
    .bind(state, id)
    .run();
  return { state };
}
