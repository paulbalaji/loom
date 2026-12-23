import { z } from "zod";
import { now } from "./memory";
import { Failure, instant, label, type Env } from "./types";

const sourceId = z.string().regex(/^[0-9a-f]{64}$/);
const content = {
  text: z.string().trim().min(1).max(2000),
  from: instant,
  until: instant.optional(),
};
const interval = ({ from, until }: { from?: string; until?: string }) =>
  !from || !until || from < until;

const proposal = z
  .strictObject({
    ...content,
    source_id: sourceId,
    ordinal: z.int().nonnegative(),
    model: label,
  })
  .refine(interval);
const version = { id: z.uuid(), revision: z.int().positive() };
const review = z.discriminatedUnion("action", [
  z.strictObject({ ...version, action: z.enum(["approve", "reject"]) }),
  z
    .strictObject({ ...version, action: z.literal("correct"), ...content })
    .refine(interval),
]);
const query = z
  .strictObject({
    id: z.uuid().optional(),
    source_id: sourceId.optional(),
    q: label.optional(),
    status: z.enum(["pending", "approved", "rejected"]).default("approved"),
    from: instant.optional(),
    until: instant.optional(),
    asOf: instant.optional(),
    limit: z.int().min(1).max(50).default(20),
  })
  .refine(interval);

export async function proposeClaim(env: Env, data: unknown) {
  const p = proposal.parse(data);
  const claim = await env.DB.prepare(
    `
    INSERT INTO claims
    SELECT ?,1,p.source_id,p.ordinal,?,?,?,?,'pending','propose',?
    FROM passages p JOIN sources s ON s.id=p.source_id
    WHERE p.source_id=? AND p.ordinal=? AND s.superseded_at IS NULL
    RETURNING *
  `,
  )
    .bind(
      crypto.randomUUID(),
      p.text,
      p.model,
      p.from,
      p.until ?? null,
      now(),
      p.source_id,
      p.ordinal,
    )
    .first();
  if (!claim) throw new Failure(404, "Current source passage not found");
  return claim;
}

export async function reviewClaim(env: Env, data: unknown) {
  const r = review.parse(data);
  const edit = r.action === "correct" ? r : null;
  // A unique (id, revision) lets only one reviewer append the next revision.
  const claim = await env.DB.prepare(
    `
    INSERT INTO claims
    SELECT c.id,c.revision+1,c.source_id,c.ordinal,coalesce(?1,c.text),c.model,
      coalesce(?2,c.valid_from),CASE WHEN ?1 IS NULL THEN c.valid_until ELSE ?3 END,
      ?4,?5,?6
    FROM claims c JOIN sources s ON s.id=c.source_id
    WHERE c.id=?7 AND c.revision=?8 AND s.superseded_at IS NULL
      AND (c.status='pending' OR ?5='correct' OR (?5='reject' AND c.status='approved'))
    ON CONFLICT(id,revision) DO NOTHING RETURNING *
  `,
  )
    .bind(
      edit?.text ?? null,
      edit?.from ?? null,
      edit?.until ?? null,
      r.action === "reject" ? "rejected" : "approved",
      r.action,
      now(),
      r.id,
      r.revision,
    )
    .first();
  if (!claim)
    throw new Failure(
      409,
      "Review unavailable. Check the latest claim and source.",
    );
  return claim;
}

export async function searchClaims(env: Env, data: unknown) {
  const f = query.parse(data);
  // Pick the revision before filtering status, text or validity. Otherwise a
  // superseded statement could reappear just because it matched the filter.
  const { results } = await env.DB.prepare(
    `
    WITH latest AS (
      SELECT id,max(revision) AS revision FROM claims
      WHERE ?1 IS NULL OR recorded_at<=?1 GROUP BY id
    )
    SELECT c.*,s.kind,s.source_key,p.title,p.body AS evidence
    FROM latest JOIN claims c USING(id,revision)
    JOIN sources s ON s.id=c.source_id
    JOIN passages p ON p.source_id=c.source_id AND p.ordinal=c.ordinal
    WHERE c.status=?2 AND (?1 IS NULL OR s.recorded_at<=?1)
      AND (s.superseded_at IS NULL OR s.superseded_at>?1)
      AND (?3 IS NULL OR c.id=?3)
      AND (?4 IS NULL OR c.source_id=?4)
      AND (?5 IS NULL OR instr(lower(c.text),lower(?5))>0)
      AND (?6 IS NULL OR c.valid_until IS NULL OR c.valid_until>?6)
      AND (?7 IS NULL OR c.valid_from<?7)
    ORDER BY c.recorded_at DESC,c.id LIMIT ?8
  `,
  )
    .bind(
      f.asOf ?? null,
      f.status,
      f.id ?? null,
      f.source_id ?? null,
      f.q ?? null,
      f.from ?? null,
      f.until ?? null,
      f.limit,
    )
    .all();
  return { claims: results };
}
