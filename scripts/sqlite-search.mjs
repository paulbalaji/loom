import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { endianness } from "node:os";
import { cosine } from "../src/cosine.ts";
import { fields, join, searchPlan, fuse } from "../src/search-plan.ts";
import { searchInput, Failure } from "../src/types.ts";

// Control for the native experiment. Keep the exact SQL, BLOBs and runtime,
// substituting only the two callbacks that SQLite executes.
function registerControl(db) {
  const floats = (bytes) =>
    new Float64Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 8);
  db.function(
    "loom_cosine",
    { directOnly: true, deterministic: true },
    (a, b) =>
      a && b && a.byteLength === b.byteLength
        ? cosine(floats(a), floats(b))
        : null,
  );
  db.aggregate("loom_fuse", {
    directOnly: true,
    deterministic: true,
    start: () => [[], []],
    step(lists, id, channel, rank, discount) {
      lists[channel][rank] = { id, kind: discount ? "chat" : "other" };
      return lists;
    },
    result: ([words, vectors]) =>
      JSON.stringify(fuse(words, vectors).map((item) => item.id)),
  });
}

export function openSearch(path, { model, embed, control = false }) {
  if (endianness() !== "LE") throw new Error("Expected little-endian host");
  const db = new DatabaseSync(path, {
    readOnly: true,
    allowExtension: !control,
  });
  try {
    if (control) registerControl(db);
    else {
      const suffix = process.platform === "darwin" ? "dylib" : "so";
      const library = new URL(`../dist/loom_cosine.${suffix}`, import.meta.url);
      db.loadExtension(fileURLToPath(library));
      db.enableLoadExtension(false);
    }
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF");
  } catch (error) {
    db.close();
    throw error;
  }

  function original(id) {
    const row = db
      .prepare(
        "SELECT s.*,o.blob FROM sources s LEFT JOIN originals o ON o.id=s.id WHERE s.id=?",
      )
      .get(id);
    if (!row) throw new Failure(404, "Unknown source");
    const { blob, ...source } = row;
    if (blob === null) throw new Failure(503, "Original unavailable");
    if (createHash("sha256").update(blob).digest("hex") !== id)
      throw new Failure(503, "Source integrity check failed");
    return { ...source, original: JSON.parse(blob) };
  }

  function search(input) {
    const filters = searchInput.parse(input);
    const { where, values, lexical, lexicalValues, relevance } =
      searchPlan(filters);
    let semantic = "off";
    let vector = null;
    if (model && filters.q) {
      try {
        const data = embed(filters.q);
        if (!data?.length || data.length > 8192 || !data.every(Number.isFinite))
          throw new Error("Invalid query vector");
        vector = Float64Array.from(data);
      } catch {
        semantic = "unavailable";
      }
    }
    // Both rankings and the final visibility check share one SQLite statement.
    // Materialize just the IDs and sort keys, then hydrate the requested text.
    const vectors = vector
      ? `
      SELECT p.id,s.kind,loom_cosine(p.embedding,?) AS score
      ${join} ${where} AND p.model=? ORDER BY score DESC,p.id DESC LIMIT 50`
      : "SELECT NULL AS id,NULL AS kind,NULL AS score WHERE 0";
    const sql = `
      WITH words AS MATERIALIZED (
        SELECT p.id,s.kind,p.starts,${relevance} AS priority ${lexical}
      ), vectors AS MATERIALIZED (${vectors}),
      candidates AS (
        SELECT id,kind,0 AS channel,
          row_number() OVER (ORDER BY priority,starts DESC,id DESC)-1 AS position FROM words
        UNION ALL
        SELECT id,kind,1,row_number() OVER (ORDER BY score DESC,id DESC)-1
          FROM vectors WHERE score>=0.5
      ), winners AS (
        SELECT loom_fuse(id,channel,position,${filters.kind ? "0" : "kind='chat'"}) AS ids FROM candidates
      ), visible AS (
        SELECT ${fields},pick.key AS position
          FROM winners,json_each(winners.ids) pick
          -- Drive lookups from the short list, even when kind has its own index.
          CROSS JOIN passages p ON p.id=pick.value CROSS JOIN sources s ON s.id=p.source_id
          ${where} AND pick.key<?
      )
      SELECT visible.*,stats.indexed FROM (SELECT count(*) AS indexed FROM vectors) stats
        LEFT JOIN visible ON 1 ORDER BY visible.position`;
    const args = [
      ...lexicalValues,
      ...(vector ? [vector, ...values, model] : []),
      ...values,
      filters.limit,
    ];
    const rows = db.prepare(sql).all(...args);
    if (vector) semantic = rows[0].indexed ? "active" : "unindexed";
    const hits = rows
      .filter((r) => r.id !== null)
      .map(({ indexed, position, ...hit }) => ({
        ...hit,
        entities: JSON.parse(hit.entities),
      }));
    return { hits, semantic };
  }
  return { search, original, close: () => db.close() };
}
