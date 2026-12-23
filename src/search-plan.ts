import { normalize, Failure, type Search } from "./types.ts";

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
