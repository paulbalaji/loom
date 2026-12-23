import { z } from "zod";
import { passages } from "./connectors";
import { embed } from "./models";
import {
  Failure,
  normalize,
  type Env,
  type Search,
  type Source,
} from "./types";

export const now = () => new Date().toISOString();

export async function digest(data: string) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(data),
  );
  return Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

export async function ingest(env: Env, source: Source) {
  if (source.key.startsWith("loom-sync:"))
    throw new Failure(400, "Reserved key");
  const plan = await prepareImport(env, source);
  if (!plan.writes.length)
    return { id: plan.id, inserted: false, passages: plan.passages };
  await env.ORIGINALS.put(plan.id, plan.blob, {
    onlyIf: { etagDoesNotMatch: "*" },
  });
  const [, insert] = await env.DB.batch(plan.writes);
  return {
    id: plan.id,
    inserted: insert!.meta.changes === 1,
    passages: plan.passages,
  };
}

export async function prepareImport(
  env: Env,
  source: Source,
  observation?: string,
) {
  const blob = JSON.stringify({ ...source, observation });
  const id = await digest(blob);
  const db = env.DB;
  // Do not recreate an object while the owner is erasing a previous import.
  const state = await db
    .prepare(
      `SELECT
      EXISTS(SELECT 1 FROM pending_erases e, json_each(e.ids) WHERE value=?) AS pending,
      (SELECT count(*) FROM passages WHERE source_id=?) AS indexed`,
    )
    .bind(id, id)
    .first<{ pending: number; indexed: number }>();
  if (state?.pending) throw new Failure(409, "Original pending deletion");
  if (state?.indexed) return { id, blob, writes: [], passages: state.indexed };
  const chunks = await passages(source, now());
  const rows = JSON.stringify(chunks);
  if (new TextEncoder().encode(rows).length > 1_500_000)
    throw new Failure(413, "Split into smaller imports");
  const recorded = now();
  const writes = [
    db
      .prepare(
        "UPDATE sources SET superseded_at=? WHERE kind=? AND source_key=? AND superseded_at IS NULL AND NOT EXISTS (SELECT 1 FROM sources WHERE id=?)",
      )
      .bind(recorded, source.kind, source.key, id),
    db
      .prepare(
        "INSERT INTO sources(id,kind,source_key,recorded_at) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING",
      )
      .bind(id, source.kind, source.key, recorded),
    db
      .prepare(
        "INSERT INTO passages(source_id,ordinal,title,body,entities,starts,ends) SELECT ?,key,json_extract(value,'$.title'),json_extract(value,'$.body'),json_extract(value,'$.entities'),json_extract(value,'$.starts'),json_extract(value,'$.ends') FROM json_each(?) WHERE NOT EXISTS (SELECT 1 FROM passages WHERE source_id=?)",
      )
      .bind(id, rows, id),
  ];
  return { id, blob, writes, passages: chunks.length };
}

export async function original(env: Env, id: string) {
  const source = await env.DB.prepare("SELECT * FROM sources WHERE id=?")
    .bind(id)
    .first();
  if (!source) throw new Failure(404, "Unknown source");
  const object = await env.ORIGINALS.get(id);
  if (!object) throw new Failure(503, "Original unavailable");
  const blob = await object.text();
  if ((await digest(blob)) !== id)
    throw new Failure(503, "Source integrity check failed");
  return { ...source, original: JSON.parse(blob) };
}

type Passage = {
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

export type Hit = Omit<Passage, "entities"> & { entities: string[] };

const fields =
  "p.id,p.source_id,p.ordinal,s.kind,s.source_key,s.recorded_at,p.starts,p.ends,p.title,p.body,p.entities";
const join = " FROM passages p JOIN sources s ON s.id=p.source_id ";
const ignored = new Set(
  "who what where when why how a an the is are was were do did does have has had to for from at of in on and or with my me i can you tell about".split(
    " ",
  ),
);

function cosine(a: number[], b: number[]) {
  if (a.length !== b.length) return 0;
  let dot = 0,
    left = 0,
    right = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    left += x * x;
    right += y * y;
  }
  return dot / Math.sqrt(left * right) || 0;
}

async function semanticMatches(
  db: D1Database,
  model: string,
  query: string,
  where: string,
  values: string[],
) {
  const [vector] = await embed(model, [query]);
  const pageSize = 128;
  const page = db.prepare(
    "SELECT p.id,p.embedding" +
      join +
      where +
      " AND p.model=? AND p.id<? ORDER BY p.id DESC LIMIT ?",
  );
  let before = Number.MAX_SAFE_INTEGER;
  const best: { id: number; score: number }[] = [];
  for (;;) {
    const { results } = await page
      .bind(...values, model, before, pageSize)
      .all<{ id: number; embedding: string }>();
    if (!results.length && before === Number.MAX_SAFE_INTEGER) return;
    for (const row of results) {
      const score = cosine(vector!, JSON.parse(row.embedding));
      if (score >= 0.5) best.push({ id: row.id, score });
    }
    // Stable sorting keeps the newest ID first on ties, even across pages.
    best.sort((a, b) => b.score - a.score);
    if (best.length > 50) best.length = 50;
    if (results.length < pageSize) break;
    before = results.at(-1)!.id;
  }
  if (!best.length) return [];
  // Recheck visibility when fetching the text of the winning passages.
  const ids = best.map(({ id }) => id);
  const hits = await db
    .prepare(
      "SELECT " +
        fields +
        join +
        "JOIN json_each(?) pick ON pick.value=p.id" +
        where +
        " AND p.model=? ORDER BY pick.key",
    )
    .bind(JSON.stringify(ids), ...values, model)
    .all<Passage>();
  return hits.results;
}

export async function search(env: Env, filters: Search) {
  const { q, asOf, kind, entity, from, until, limit } = filters;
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
  const sql =
    "SELECT " +
    fields +
    join +
    (expression ? "JOIN fulltext ON fulltext.rowid=p.id " : "") +
    where +
    (expression
      ? " AND fulltext MATCH ? ORDER BY bm25(fulltext,3,1,2),p.starts DESC,p.id DESC"
      : " ORDER BY p.starts DESC,p.id DESC") +
    " LIMIT 50";
  const ranked = new Map<number, { hit: Passage; score: number }>();
  function add(hit: Passage, index: number) {
    // Repeated questions should not crowd out primary sources.
    const weight = hit.kind === "chat" && !kind ? 0.25 : 1;
    const score = (ranked.get(hit.id)?.score ?? 0) + weight / (10 + index);
    ranked.set(hit.id, { hit, score });
  }
  let semantic = "off";
  let matches: Passage[] | undefined;
  const model = env.OLLAMA_EMBED_MODEL;
  if (model && q) {
    try {
      matches = await semanticMatches(env.DB, model, q, where, values);
      semantic = matches ? "active" : "unindexed";
    } catch {
      semantic = "unavailable";
    }
  }
  const lexical = await env.DB.prepare(sql)
    .bind(...values, ...(expression ? [expression] : []))
    .all<Passage>();
  lexical.results.forEach(add);
  matches?.forEach(add);
  const hits = [...ranked.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ hit }) => ({
      ...hit,
      entities: z.array(z.string()).parse(JSON.parse(hit.entities)),
    }));
  return { hits, semantic };
}

export async function indexBatch(env: Env) {
  const model = env.OLLAMA_EMBED_MODEL;
  if (!model) return 0;
  const rows = await env.DB.prepare(
    "SELECT p.id,p.title,p.body" +
      join +
      " WHERE s.superseded_at IS NULL AND p.model IS NOT ? ORDER BY p.id LIMIT 16",
  )
    .bind(model)
    .all<Pick<Hit, "id" | "title" | "body">>();
  if (!rows.results.length) return 0;
  const vectors = await embed(
    model,
    rows.results.map((r) => r.title + "\n" + r.body),
  );
  await env.DB.batch(
    rows.results.map((row, i) =>
      env.DB.prepare("UPDATE passages SET embedding=?,model=? WHERE id=?").bind(
        JSON.stringify(vectors[i]),
        model,
        row.id,
      ),
    ),
  );
  return rows.results.length;
}
