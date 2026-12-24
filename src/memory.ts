import { z } from "zod";
import { passages } from "./connectors";
import { embed } from "./models";
import {
  fields,
  join,
  searchPlan,
  fuse,
  semanticMatches,
  type Passage,
} from "./search-plan.ts";
import { pack } from "./vectors";
import { Failure, type Env, type Search, type Source } from "./types";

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

export async function stageOriginal(env: Env, id: string, blob: string) {
  await env.ORIGINALS.put(id, blob, {
    onlyIf: { etagDoesNotMatch: "*" },
  });
}

export async function ingest(env: Env, source: Source) {
  const plan = await prepareImport(env, source);
  if (!plan.writes.length)
    return { id: plan.id, inserted: false, passages: plan.passages };
  await stageOriginal(env, plan.id, plan.blob);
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
  if (observation === undefined && source.key.startsWith("loom-sync:"))
    throw new Failure(400, "Reserved key");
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

export type Hit = Omit<Passage, "entities"> & { entities: string[] };

export async function search(env: Env, filters: Search) {
  const { q, kind, limit } = filters;
  const { where, values, lexical, lexicalValues } = searchPlan(filters);
  let semantic = "off";
  let matches: Passage[] | undefined;
  const model = env.OLLAMA_EMBED_MODEL;
  if (model && q) {
    try {
      const [vector] = await embed(model, [q]);
      matches = await semanticMatches(env.DB, model, vector!, where, values);
      semantic = matches ? "active" : "unindexed";
    } catch {
      semantic = "unavailable";
    }
  }
  const rows = await env.DB.prepare("SELECT " + fields + lexical)
    .bind(...lexicalValues)
    .all<Passage>();
  const hits = fuse(rows.results, matches, kind)
    .slice(0, limit)
    .map((hit) => ({
      ...hit,
      entities: z.array(z.string()).parse(JSON.parse(hit.entities)),
    }));
  return { hits, semantic };
}

const batchSize = 16;
const pendingPassages =
  join + " WHERE s.superseded_at IS NULL AND p.model IS NOT ?";

export async function indexingStatus(env: Env) {
  const model = env.OLLAMA_EMBED_MODEL;
  if (!model) return { pending: null, batches: null };
  const pending = await env.DB.prepare(
    "SELECT count(*) AS pending" + pendingPassages,
  )
    .bind(model)
    .first<number>("pending");
  if (pending === null) throw new Failure(500, "Indexing status unavailable");
  return { pending, batches: Math.ceil(pending / batchSize) };
}

export async function indexBatch(env: Env) {
  const model = env.OLLAMA_EMBED_MODEL;
  if (!model) return { indexed: 0, more: false };
  const { results } = await env.DB.prepare(
    "SELECT p.id,p.title,p.body" + pendingPassages + " ORDER BY p.id LIMIT ?",
  )
    .bind(model, batchSize + 1)
    .all<Pick<Hit, "id" | "title" | "body">>();
  if (!results.length) return { indexed: 0, more: false };
  const more = results.length > batchSize;
  if (more) results.pop();
  const vectors = await embed(
    model,
    results.map((r) => r.title + "\n" + r.body),
  );
  // An erasure or another batch may have finished during the model call.
  const writes = await env.DB.batch(
    results.map((row, i) =>
      env.DB.prepare(
        "UPDATE passages SET embedding=?1,model=?2 WHERE id=?3 AND model IS NOT ?2",
      ).bind(pack(vectors[i]!), model, row.id),
    ),
  );
  const indexed = writes.reduce(
    (total, write) => total + write.meta.changes,
    0,
  );
  return { indexed, more };
}
