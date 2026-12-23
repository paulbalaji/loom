import { z } from "zod";
import { digest } from "./memory";
import { Failure, kind, label, type Env } from "./types";

const confirmToken = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .optional();
const request = z.union([
  z.strictObject({ kind, key: label, confirm: confirmToken }),
  z.strictObject({ slot: z.int().positive(), confirm: confirmToken }),
]);

// Compare the same ordered snapshot again in the write itself. A new revision or
// citation between preview and confirmation must never widen the owner's consent.
const snapshot = `
  WITH RECURSIVE target(kind,source_key) AS (VALUES(?,?)), versions AS (
    SELECT id,recorded_at FROM sources JOIN target USING(kind,source_key) ORDER BY id
  ), dependent(id) AS (
    SELECT t.source_id FROM turns t
    WHERE t.source_id IN (SELECT id FROM versions) OR EXISTS (
      SELECT 1 FROM json_each(t.citations) c
      WHERE json_extract(c.value,'$.source_id') IN (SELECT id FROM versions)
    )
    UNION
    SELECT t.source_id FROM turns t, json_each(t.history_ids) h JOIN dependent d ON d.id=h.value
  ), linked_claims AS (
    SELECT id, max(revision) AS revision FROM claims
    WHERE source_id IN (SELECT id FROM versions) GROUP BY id ORDER BY id
  ), affected AS (
    SELECT d.id AS source_id,r.state FROM dependent d LEFT JOIN replies r ON r.id=d.id
    ORDER BY d.id
  )
  SELECT
    (SELECT json_group_array(json_array(id,recorded_at)) FROM versions) AS versions,
    (SELECT json_group_array(json_array(id,revision)) FROM linked_claims) AS claims,
    (SELECT json_group_array(json_array(source_id,state)) FROM affected) AS turns,
    d.slot,d.attempts,j.generation,j.staged,j.owner,j.available
  FROM target t LEFT JOIN sync_deferred d ON t.kind='email' AND t.source_key=d.source_key
  LEFT JOIN whatsapp_jobs j ON j.message=?
`;

function stale(): never {
  throw new Failure(409, "Deletion changed. Preview again.");
}

export async function forget(env: Env, data: unknown) {
  const { confirm, ...selector } = request.parse(data);
  const db = env.DB;
  const slot = "slot" in selector ? selector.slot : null;
  const kind = "kind" in selector ? selector.kind : "email";
  const key =
    "key" in selector
      ? selector.key
      : await db
          .prepare("SELECT source_key FROM sync_deferred WHERE slot=?")
          .bind(slot)
          .first<string>("source_key");
  const hash = key ? await digest(JSON.stringify([kind, key])) : null;
  const pending = await db
    .prepare(
      "SELECT target, confirmation, json_array_length(ids) AS versions FROM pending_erases WHERE target=? OR deferred_slot=?",
    )
    .bind(hash, slot)
    .first<{ target: string; confirmation: string; versions: number }>();
  const target = pending?.target ?? hash;
  if (!target) throw new Failure(404, "Unknown source");
  if (pending) {
    if (!confirm)
      return {
        ...selector,
        versions: pending.versions,
        pending: true,
        confirm: pending.confirmation,
      };
    if (confirm !== pending.confirmation) stale();
  } else {
    const view = await db.prepare(snapshot).bind(kind, key, target).first<{
      versions: string;
      turns: string;
      claims: string;
      slot: number | null;
      attempts: number | null;
      generation: string | null;
      staged: string | null;
    }>();
    if (!view) throw new Failure(500, "Preview unavailable");
    const versions: [string, string][] = JSON.parse(view.versions);
    const turns: [string, string | null][] = JSON.parse(view.turns);
    if (slot !== null && slot !== view.slot) stale();
    if (!versions.length && view.slot === null && view.generation === null)
      throw new Failure(404, "Unknown source");
    // A failed draft can leave its original in R2 before D1 records a source.
    const ids = versions.map(([id]) => id);
    if (view.staged !== null && !ids.includes(view.staged))
      ids.push(view.staged);
    const confirmation = await digest(
      JSON.stringify([
        target,
        versions,
        turns,
        view.claims,
        ...(view.slot === null ? [] : [view.slot, view.attempts]),
        ...(view.generation === null ? [] : [view.generation, view.staged]),
      ]),
    );
    if (!confirm)
      return {
        ...selector,
        ...(view.slot !== null && { slot: view.slot }),
        ...(view.generation !== null && { queued: true }),
        versions: ids.length,
        claims: JSON.parse(view.claims).length,
        turns: turns.length,
        replies: turns.filter(([, state]) => state !== null).length,
        confirm: confirmation,
      };
    if (confirm !== confirmation) stale();
    // A worker holding a live lease may still be staging the original in R2.
    // Only cancel the previewed job when the lease is idle or has expired.
    const receipt = await db
      .prepare(
        `
      INSERT INTO pending_erases(target,confirmation,ids,turn_ids,deferred_slot)
      SELECT ?,?,?,?,slot FROM (${snapshot})
      WHERE versions=? AND turns=? AND claims=? AND slot IS ? AND attempts IS ?
        AND generation IS ? AND staged IS ? AND (owner IS NULL OR available<=unixepoch())
      ON CONFLICT(target) DO NOTHING RETURNING target
    `,
      )
      .bind(
        target,
        confirm,
        JSON.stringify(ids),
        JSON.stringify(turns.map(([id]) => id)),
        kind,
        key,
        target,
        view.versions,
        view.turns,
        view.claims,
        view.slot,
        view.attempts,
        view.generation,
        view.staged,
      )
      .first();
    if (!receipt) stale();
  }

  // Only one request can delete these R2 keys at a time. A crash releases
  // the claim after five minutes. Ordinary failures allow immediate retry.
  const claim = await db
    .prepare(
      `
    UPDATE pending_erases SET claimed_until=unixepoch()+300
    WHERE target=? AND confirmation=? AND claimed_until<=unixepoch()
    RETURNING ids, claimed_until
  `,
    )
    .bind(target, confirm)
    .first<{ ids: string; claimed_until: number }>();
  if (!claim)
    throw new Failure(409, "Deletion already claimed. Preview again.");
  const ids: string[] = JSON.parse(claim.ids);
  const guard = " WHERE target=? AND confirmation=? AND claimed_until=?";
  try {
    for (let i = 0; i < ids.length; i += 1000)
      await env.ORIGINALS.delete(ids.slice(i, i + 1000));
  } catch {
    await db
      .prepare("UPDATE pending_erases SET claimed_until=0" + guard)
      .bind(target, confirm, claim.claimed_until)
      .run();
    throw new Failure(
      503,
      "Original cleanup pending. Retry the same confirmation.",
    );
  }
  await db
    .prepare("DELETE FROM pending_erases" + guard)
    .bind(target, confirm, claim.claimed_until)
    .run();
  return { deleted: true, versions: ids.length };
}
