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

export function openSearch(
  path,
  { model, embed, models, control = false, indexPath, table = false },
) {
  if (models && (indexPath || table || model || embed))
    throw new Error("Models require the versioned vector table");
  if (indexPath && table) throw new Error("Choose one vector layout");
  const target = models
    ? "main.model_vectors"
    : indexPath
      ? "side.embeddings"
      : table
        ? "main.embeddings"
        : null;
  const vectorJoin = target
    ? ` JOIN ${target} v ON v.passage_id=p.id AND v.source_id=p.source_id AND v.ordinal=p.ordinal `
    : "";
  const vectorSource = target ? "v" : "p";
  if (endianness() !== "LE") throw new Error("Expected little-endian host");
  const db = new DatabaseSync(path, {
    readOnly: true,
    allowExtension: !control,
  });
  let active, revision;
  try {
    if (control) registerControl(db);
    else {
      const suffix = process.platform === "darwin" ? "dylib" : "so";
      const library = new URL(`../dist/loom_cosine.${suffix}`, import.meta.url);
      db.loadExtension(fileURLToPath(library));
      db.enableLoadExtension(false);
    }
    if (indexPath) db.prepare("ATTACH DATABASE ? AS side").run(indexPath);
    db.exec(
      "PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000",
    );
    active =
      models &&
      db.prepare(
        "SELECT id,model,dimensions FROM model_versions WHERE state='active'",
      );

    // Read outside each statement snapshot. In the versioned archive, staging
    // commits leave the active search unchanged and must not exhaust retries.
    revision = db.prepare(
      models
        ? "SELECT revision AS data_version FROM main.search_revision"
        : "PRAGMA main.data_version",
    );
  } catch (error) {
    db.close();
    throw error;
  }
  function stable(read) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = revision.get().data_version;
      const result = read();
      if (before === revision.get().data_version) return result;
    }
    throw new Failure(409, "Archive changed during read");
  }

  function loadOriginal(id) {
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

  function citation(hit, { asOf } = {}) {
    const { where, values } = searchPlan(searchInput.parse({ asOf }));
    return stable(() => {
      const row = db
        .prepare(
          `SELECT p.source_id ${join} ${where}
        AND p.id=? AND p.source_id=? AND p.ordinal=?`,
        )
        .get(...values, hit.id, hit.source_id, hit.ordinal);
      if (!row) throw new Failure(404, "Unknown citation");
      return loadOriginal(row.source_id);
    });
  }

  function search(input) {
    const filters = searchInput.parse(input);
    const plan = searchPlan(filters);
    // Cache only within this call. A retry spanning cutover must use the new
    // provider even when both models happen to have the same dimension.
    let cached;
    return stable(() => {
      const version = filters.q && active ? active.get() : null;
      const key = models ? version?.id : model;
      if (filters.q && key && cached?.key !== key) {
        let vector = null;
        try {
          const provider = models ? models.get(version.model) : embed;
          const data = provider(filters.q);
          if (
            data?.length &&
            data.length <= 8192 &&
            (!version || data.length === version.dimensions) &&
            data.every(Number.isFinite)
          )
            vector = Float64Array.from(data);
        } catch {
          // Preserve keyword search while the selected provider is unavailable.
        }
        cached = { key, vector };
      }
      const vector = key ? cached?.vector : null;
      const fallback = !filters.q
        ? "off"
        : key
          ? "unavailable"
          : models
            ? "unindexed"
            : "off";
      return rank(filters, plan, key, vector, fallback);
    });
  }

  function rank(filters, plan, key, vector, semantic) {
    const { where, values, lexical, lexicalValues, relevance } = plan;
    // Both rankings and the final visibility check share one SQLite statement.
    // Materialize just the IDs and sort keys, then hydrate the requested text.
    const vectors = vector
      ? `
      SELECT p.id,s.kind,loom_cosine(${vectorSource}.embedding,?) AS score
      ${join} ${vectorJoin} ${where} AND ${vectorSource}.${models ? "generation" : "model"}=? ORDER BY score DESC,p.id DESC LIMIT 50`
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
      ...(vector ? [vector, ...values, key] : []),
      ...values,
      filters.limit,
    ];
    const rows = db.prepare(sql).all(...args);
    if (vector) semantic = rows[0].indexed ? "active" : "unindexed";
    const hits = rows
      .filter((r) => r.id !== null)
      .map(({ indexed: _indexed, position: _position, ...hit }) => ({
        ...hit,
        entities: JSON.parse(hit.entities),
      }));
    return { hits, semantic };
  }
  return {
    search,
    citation,
    original: (id) => stable(() => loadOriginal(id)),
    close: () => db.close(),
  };
}
