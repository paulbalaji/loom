import { z } from "zod";
import { digest, now, original, prepareImport } from "./memory";
import { Failure, input, instant, rawText, type Env } from "./types";

const binding = z.strictObject({
  service: z.enum(["gmail", "calendar"]),
  account: z.string().regex(/^[a-f0-9]{64}$/),
  bounds: z
    .strictObject({ from: instant, until: instant })
    .refine((b) => b.from < b.until)
    .nullable(),
  restart: z.boolean(),
});
const remoteId = z.string().regex(/^[A-Za-z0-9_-]{1,1024}$/);
const selection = binding.extend({ retry: z.int().positive().optional() });
const reason = z.enum(["oversized", "malformed", "transient"]);
const maxLargeBytes = 4 * 1024 * 1024;
const largeEmail = input.extend({ raw: rawText(maxLargeBytes) });
const page = selection.extend({
  defer: z.literal(true).optional(),
  large: z.literal(true).optional(),
  ticket: z.uuid().nullable(),
  cursor: z.record(z.string(), z.json()),
  more: z.boolean(),
  changes: z
    .array(
      z.union([
        z.strictObject({ key: remoteId, deferred: reason }),
        z.strictObject({ key: remoteId, removed: z.literal(true) }),
        z.strictObject({
          key: remoteId,
          raw: largeEmail.shape.raw,
          at: instant.optional(),
          until: instant.optional(),
        }),
      ]),
    )
    .max(10),
});
type Binding = z.infer<typeof binding>;

async function state(env: Env, request: Binding) {
  if ((request.service === "calendar") !== Boolean(request.bounds))
    throw new Failure(400, "Calendar requires a fixed window");
  const row = await env.DB.prepare("SELECT * FROM sync_state WHERE service=?")
    .bind(request.service)
    .first<{
      account: string;
      bounds: string;
      ticket: string;
      cursor: string | null;
      snapshot: string | null;
    }>();
  if (
    row &&
    (row.account !== request.account ||
      row.bounds !== JSON.stringify(request.bounds))
  )
    throw new Failure(409, "Different sync account or window");
  return row;
}
function namespace({ service, account }: Binding) {
  return "loom-sync:" + service + ":" + account + ":";
}

// Only check the IDs on this page. Never send a list of erased records
// to Google. The transaction still enforces exclusions after this read.
export async function syncCheck(env: Env, data: unknown) {
  const request = binding
    .extend({ keys: z.array(remoteId).max(10), ticket: z.uuid().nullable() })
    .parse(data);
  const row = await state(env, request);
  if ((row?.ticket ?? null) !== request.ticket)
    throw new Failure(409, "Stale sync page");
  const keys = await Promise.all(
    request.keys.map(async (id) => namespace(request) + (await digest(id))),
  );
  const { results } = await env.DB.prepare(
    "SELECT x.key AS idx FROM json_each(?) x JOIN sync_exclusions e ON e.source_key=x.value",
  )
    .bind(JSON.stringify(keys))
    .all<{ idx: number }>();
  return { excluded: results.map((r) => r.idx) };
}
export async function deferred(env: Env, data: unknown) {
  z.strictObject({}).parse(data);
  const { results } = await env.DB.prepare(
    "SELECT slot,reason,attempts,updated_at FROM sync_deferred ORDER BY slot",
  ).all();
  return { items: results };
}

async function queuedKey(env: Env, request: Binding, slot: number) {
  if (request.service !== "gmail" || request.restart)
    throw new Failure(400, "Invalid retry");
  const row = await env.DB.prepare(
    "SELECT source_key,remote_id FROM sync_deferred WHERE slot=?",
  )
    .bind(slot)
    .first<{ source_key: string; remote_id: string }>();
  if (
    !row ||
    row.source_key !== namespace(request) + (await digest(row.remote_id))
  )
    throw new Failure(404, "Unknown queued item");
  return remoteId.parse(row.remote_id);
}

export async function syncStatus(env: Env, data: unknown) {
  const request = selection.parse(data);
  const row = await state(env, request);
  return {
    ...(request.retry && { key: await queuedKey(env, request, request.retry) }),
    ticket: row?.ticket ?? null,
    cursor: row?.cursor && !request.restart ? JSON.parse(row.cursor) : null,
  };
}

export async function syncPage(env: Env, data: unknown) {
  const request = page.parse(data);
  const { service, account, bounds, ticket, more, changes, cursor } = request;
  const row = await state(env, request);
  if ((row?.ticket ?? null) !== ticket)
    throw new Failure(409, "Stale sync page");
  const { retry, defer, large } = request;
  if ((defer && service !== "gmail") || (large && !retry))
    throw new Failure(400, "Invalid mail options");
  if (
    retry &&
    (!row ||
      !defer ||
      more ||
      changes.length !== 1 ||
      changes[0]?.key !== (await queuedKey(env, request, retry)))
  )
    throw new Failure(400, "Invalid retry");
  // A single-item retry competes for the same ticket, but cannot move
  // the cursor or complete a full scan.
  const snapshot = retry
    ? (row?.snapshot ?? null)
    : !row?.cursor || request.restart
      ? crypto.randomUUID()
      : row.snapshot;
  const prefix = namespace(request);
  const kind = service === "gmail" ? "email" : "calendar";
  const db = env.DB;
  // The ticket is NOT NULL. If another page won while we were preparing
  // the originals, the constraint rolls back the entire D1 batch.
  const writes = [
    db
      .prepare(
        `
    INSERT INTO sync_state(service,account,bounds,cursor,snapshot,ticket) VALUES(?,?,?,?,?,?)
    ON CONFLICT(service) DO UPDATE SET cursor=excluded.cursor,snapshot=excluded.snapshot,
    ticket=CASE WHEN sync_state.ticket=? THEN excluded.ticket END
  `,
      )
      .bind(
        service,
        account,
        JSON.stringify(bounds),
        retry ? (row?.cursor ?? null) : JSON.stringify(cursor),
        retry || more ? snapshot : null,
        crypto.randomUUID(),
        ticket,
      ),
  ];
  const objects = new Map<string, string>();
  const seen = new Set<string>();
  let excluded = 0;
  let queued = 0;
  function enqueue(key: string, id: string, why: z.infer<typeof reason>) {
    if (!defer) throw new Failure(400, "Deferral requires permission");
    writes.push(
      db
        .prepare(
          `INSERT INTO sync_deferred(source_key,remote_id,reason,attempts,updated_at) VALUES(?,?,?,1,?)
       ON CONFLICT(source_key) DO UPDATE SET reason=excluded.reason,attempts=attempts+1,updated_at=excluded.updated_at`,
        )
        .bind(key, id, why, now()),
    );
    queued++;
  }
  for (const change of changes) {
    if (seen.has(change.key)) throw new Failure(400, "Duplicate item");
    seen.add(change.key);
    const key = prefix + (await digest(change.key));
    if (
      await db
        .prepare("SELECT 1 FROM sync_exclusions WHERE source_key=?")
        .bind(key)
        .first()
    ) {
      excluded++;
      continue;
    }
    // A deferred edit preserves the last successfully imported version
    // through full-scan reconciliation, even when fetching the new one failed.
    const markSeen = () => {
      if (snapshot)
        writes.push(
          db
            .prepare(
              "UPDATE sources SET seen_in=? WHERE kind=? AND source_key=? AND superseded_at IS NULL",
            )
            .bind(snapshot, kind, key),
        );
    };
    const resolve = () => {
      if (service === "gmail")
        writes.push(
          db.prepare("DELETE FROM sync_deferred WHERE source_key=?").bind(key),
        );
    };
    if ("deferred" in change) {
      markSeen();
      enqueue(key, change.key, change.deferred);
      continue;
    }
    if ("removed" in change) {
      resolve();
      writes.push(
        db
          .prepare(
            "UPDATE sources SET superseded_at=? WHERE kind=? AND source_key=? AND superseded_at IS NULL",
          )
          .bind(now(), kind, key),
      );
      continue;
    }
    if (
      service === "gmail" &&
      new TextEncoder().encode(change.raw).length >
        (large ? maxLargeBytes : 500_000)
    )
      throw new Failure(413, "Email exceeds limit");
    const source = (large ? largeEmail : input).parse({
      ...change,
      kind,
      key,
      format: service === "calendar" ? "google-event" : undefined,
    });
    const current = await db
      .prepare(
        "SELECT id FROM sources WHERE kind=? AND source_key=? AND superseded_at IS NULL",
      )
      .bind(kind, key)
      .first<{ id: string }>();
    const prior = current ? (await original(env, current.id)).original : null;
    if (
      !prior ||
      prior.raw !== source.raw ||
      prior.at !== source.at ||
      prior.until !== source.until
    ) {
      // A reinstated item gets a fresh observation even when its bytes
      // match an archived version. Retries compare with the current bytes.
      try {
        const plan = await prepareImport(env, source, crypto.randomUUID());
        objects.set(plan.id, plan.blob);
        writes.push(...plan.writes);
      } catch (error) {
        if (
          !defer ||
          !(error instanceof Failure) ||
          ![413, 422].includes(error.status)
        )
          throw error;
        // Record the failed attempt against the same slot.
        markSeen();
        enqueue(
          key,
          change.key,
          error.status === 413 ? "oversized" : "malformed",
        );
        continue;
      }
    }
    markSeen();
    resolve();
  }
  if (snapshot && !more && !retry) {
    writes.push(
      db
        .prepare(
          "UPDATE sources SET superseded_at=? WHERE kind=? AND source_key GLOB ? AND superseded_at IS NULL AND seen_in IS NOT ?",
        )
        .bind(now(), kind, prefix + "*", snapshot),
    );
  }
  try {
    for (const [id, blob] of objects) await env.ORIGINALS.put(id, blob);
    await db.batch(writes);
  } catch (error) {
    // An interrupted response can also mean the batch committed. Only
    // remove this attempt's unreferenced originals, never a winner's.
    for (const id of objects.keys()) {
      if (
        !(await db.prepare("SELECT 1 FROM sources WHERE id=?").bind(id).first())
      )
        await env.ORIGINALS.delete(id);
    }
    if ((await state(env, request))?.ticket !== row?.ticket)
      throw new Failure(409, "Stale sync page");
    if (error instanceof Error && error.message.includes("Deferred queue full"))
      throw new Failure(507, "Deferred queue full");
    throw error;
  }
  return {
    ...(defer && { deferred: queued }),
    processed: changes.length,
    inserted: objects.size,
    excluded,
    more,
  };
}
