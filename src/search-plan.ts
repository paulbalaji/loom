import { cosine } from "./cosine.ts";
import { unpack } from "./vectors.ts";
import { normalize, Failure, type Search } from "./types.ts";

export type Passage = {
  id: number;
  source_id: string;
  ordinal: number;
  kind: string;
  source_key: string;
  recorded_at: string;
  starts: string;
  ends: string | null;
  title: string;
  body: string;
  entities: string;
};

export const fields =
  "p.id,p.source_id,p.ordinal,s.kind,s.source_key,s.recorded_at,p.starts,p.ends,p.title,p.body,p.entities";
export const join = " FROM passages p JOIN sources s ON s.id=p.source_id ";
const ignored = new Set(
  "who what where when why how a an the is are was were do did does have has had to for from at of in on and or with my me i can you tell about".split(
    " ",
  ),
);

export function searchPlan(filters: Search) {
  const { q, asOf, kind, entity, from, until } = filters;
  const clauses: string[] = [],
    values: string[] = [];
  if (asOf) {
    clauses.push(
      "s.recorded_at<=? AND (s.superseded_at IS NULL OR s.superseded_at>?)",
    );
    values.push(asOf, asOf);
  } else clauses.push("s.superseded_at IS NULL");
  if (kind) {
    clauses.push("s.kind=?");
    values.push(kind);
  } else if (q) {
    clauses.push("(s.kind!='chat' OR p.body!=? COLLATE NOCASE)");
    values.push(q);
  }
  if (from) {
    clauses.push("(p.starts>=? OR p.ends>?)");
    values.push(from, from);
  }
  if (until) {
    clauses.push("p.starts<?");
    values.push(until);
  }
  if (entity) {
    clauses.push(
      "EXISTS (SELECT 1 FROM json_each(p.entities) e LEFT JOIN identities i ON i.alias=e.value WHERE coalesce(i.entity,e.value)=coalesce((SELECT entity FROM identities WHERE alias=?),?))",
    );
    values.push(normalize(entity), normalize(entity));
  }
  const where = " WHERE " + clauses.join(" AND ");
  const tokens = [...new Set(normalize(q).match(/[\p{L}\p{N}]+/gu) ?? [])];
  const keywords = tokens.filter((t) => !ignored.has(t));
  const expression = (keywords.length ? keywords : tokens)
    .slice(0, 24)
    .map((t) => '"' + t + '"')
    .join(" OR ");
  if (q && !expression)
    throw new Failure(400, "Query needs at least one letter or digit");

  const relevance = expression ? "bm25(fulltext,3,1,2)" : "0.0";
  const lexical =
    join +
    (expression ? "JOIN fulltext ON fulltext.rowid=p.id " : "") +
    where +
    (expression
      ? " AND fulltext MATCH ? ORDER BY " + relevance + ","
      : " ORDER BY ") +
    "p.starts DESC,p.id DESC LIMIT 50";
  return {
    where,
    values,
    lexical,
    relevance,
    lexicalValues: expression ? [...values, expression] : values,
  };
}

export async function semanticMatches(
  db: D1Database,
  model: string,
  vector: number[],
  where: string,
  values: string[],
) {
  const pageSize = 128;
  const page = (tables: string) =>
    db.prepare(
      "SELECT p.id,p.embedding" +
        tables +
        where +
        " AND p.model=? AND p.id<? ORDER BY p.id DESC LIMIT ?",
    );
  let queryPage = page(join);
  let before = Number.MAX_SAFE_INTEGER;
  const best: { id: number; score: number }[] = [];
  for (;;) {
    const { results } = await queryPage
      .bind(...values, model, before, pageSize)
      .all<{ id: number; embedding: string }>();
    if (!results.length && before === Number.MAX_SAFE_INTEGER) return;
    for (const row of results) {
      const stored = unpack(row.embedding, vector.length);
      if (!stored) continue;
      const score = cosine(vector, stored);
      if (score >= 0.5) best.push({ id: row.id, score });
    }
    // Stable sorting keeps the newest ID first on ties, even across pages.
    best.sort((a, b) => b.score - a.score);
    if (best.length > 50) best.length = 50;
    if (results.length < pageSize) break;
    // Let SQLite use a selective source index for the first page. Once a
    // full page matches, walk passage IDs instead of sorting all remaining
    // embeddings again for every cursor.
    if (before === Number.MAX_SAFE_INTEGER)
      queryPage = page(
        " FROM passages p CROSS JOIN sources s ON s.id=p.source_id ",
      );
    before = results.at(-1)!.id;
  }
  return visibleCandidates(
    db,
    model,
    best.map(({ id }) => id),
    where,
    values,
  );
}

// Candidate IDs carry rank only. Recheck visibility against D1 before
// returning text, then limit the surviving hits in their original order.
export async function visibleCandidates(
  db: D1Database,
  model: string,
  ids: number[],
  where: string,
  values: string[],
): Promise<Passage[]> {
  if (!Array.isArray(ids) || ids.length > 100)
    throw new Failure(400, "Expected at most 100 candidate IDs");
  const picks = [...new Set(ids)];
  if (picks.some((id) => !Number.isSafeInteger(id) || id < 1))
    throw new Failure(400, "Invalid candidate ID");
  if (!picks.length) return [];
  const hits = await db
    .prepare(
      "SELECT " +
        fields +
        join +
        "JOIN json_each(?) pick ON pick.value=p.id" +
        where +
        " AND p.model=? ORDER BY pick.key LIMIT 50",
    )
    .bind(JSON.stringify(picks), ...values, model)
    .all<Passage>();
  return hits.results;
}

export function fuse<T extends { id: number; kind: string }>(
  lexical: T[],
  matches: T[] | undefined,
  kind?: string,
) {
  const ranked = new Map<number, { hit: T; score: number }>();
  function add(hit: T, index: number) {
    // Repeated questions should not crowd out primary sources.
    const weight = hit.kind === "chat" && !kind ? 0.25 : 1;
    const score = (ranked.get(hit.id)?.score ?? 0) + weight / (10 + index);
    ranked.set(hit.id, { hit, score });
  }

  lexical.forEach(add);
  matches?.forEach(add);
  return [...ranked.values()]
    .sort((a, b) => b.score - a.score)
    .map(({ hit }) => hit);
}
