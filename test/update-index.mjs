// Synthetic experiment only. Embeddings are derived from authoritative passages.
// No transaction needs to commit writes to two different database files.
import { transaction } from "./update-archive.mjs";

export function openIndex(db, { model, embed, indexPath, table = false }) {
  if (indexPath && table) throw new Error("Choose one vector layout");
  const target = indexPath
    ? "side.embeddings"
    : table
      ? "main.embeddings"
      : null;
  if (indexPath) {
    db.prepare("ATTACH DATABASE ? AS side").run(indexPath);
    db.exec("PRAGMA side.journal_mode=WAL");
  }
  if (target)
    db.exec(`CREATE TABLE IF NOT EXISTS ${target}(
    passage_id INTEGER PRIMARY KEY ${table ? "REFERENCES passages(id) ON DELETE CASCADE" : ""},
    source_id TEXT NOT NULL, ordinal INTEGER NOT NULL, model TEXT NOT NULL, embedding BLOB NOT NULL
  )`);
  const relation = target
    ? `LEFT JOIN ${target} v ON v.passage_id=p.id AND v.source_id=p.source_id AND v.ordinal=p.ordinal`
    : "";
  const pending = db.prepare(`
    SELECT p.id,p.source_id,p.ordinal,p.title,p.body
    FROM passages p JOIN sources s ON s.id=p.source_id ${relation}
    WHERE s.superseded_at IS NULL AND ${target ? "v" : "p"}.model IS NOT ? AND p.id>?
    ORDER BY p.id LIMIT ?`);
  const current = `p.id=? AND p.source_id=? AND p.ordinal=?
    AND EXISTS(SELECT 1 FROM sources s WHERE s.id=p.source_id AND s.superseded_at IS NULL)`;
  const publish = db.prepare(
    target
      ? `INSERT OR REPLACE INTO ${target}(passage_id,source_id,ordinal,model,embedding)
     SELECT p.id,p.source_id,p.ordinal,?,? FROM passages p WHERE ${current}`
      : `UPDATE passages AS p SET model=?,embedding=? WHERE ${current}`,
  );
  let after = 0;
  function batch(limit = 16) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1024)
      throw new Error("Invalid batch size");
    const rows = pending.all(model, after, limit);
    if (!rows.length) {
      after = 0;
      return 0;
    }
    // Do expensive work outside the write transaction. A late job cannot
    // publish against a deleted, superseded or reused passage ID.
    const vectors = rows.map((row) => {
      const v = embed(row.title + "\n" + row.body);
      if (!v.length || v.length > 8192 || !v.every(Number.isFinite))
        throw new Error("Invalid vector");
      return Float64Array.from(v);
    });
    transaction(db, () => {
      rows.forEach((row, i) =>
        publish.run(model, vectors[i], row.id, row.source_id, row.ordinal),
      );
    });
    after = rows.at(-1).id;
    return rows.length;
  }
  function prune() {
    if (!indexPath) return 0;
    return db
      .prepare(
        `DELETE FROM side.embeddings AS v WHERE NOT EXISTS(
      SELECT 1 FROM main.passages p WHERE p.id=v.passage_id AND p.source_id=v.source_id AND p.ordinal=v.ordinal
    )`,
      )
      .run().changes;
  }
  function close() {
    if (indexPath) db.exec("DETACH DATABASE side");
  }
  return { batch, prune, close };
}
