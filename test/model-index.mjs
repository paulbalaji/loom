// Synthetic archives only. Pass an openWriter connection with FK cascades enabled.
import { transaction } from "./update-archive.mjs";

// Unlike data_version this revision ignores commits to invisible generations.
// The triggers participate in the same transaction as the data they protect.
function trackSearchRevision(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS search_revision(
      id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO search_revision VALUES(1,0);
  `);
  for (const event of ["INSERT", "UPDATE", "DELETE"]) {
    const rows =
      event === "INSERT"
        ? ["NEW"]
        : event === "DELETE"
          ? ["OLD"]
          : ["OLD", "NEW"];
    function watch(table, when = "") {
      db.exec(`CREATE TRIGGER IF NOT EXISTS revision_${table}_${event}
        AFTER ${event} ON ${table} ${when}
        BEGIN UPDATE search_revision SET revision=revision+1; END`);
    }
    for (const table of ["sources", "passages", "originals", "identities"])
      watch(table);
    const values = (column) => rows.map((row) => row + "." + column).join(",");
    watch("model_versions", `WHEN 'active' IN (${values("state")})`);
    watch(
      "model_vectors",
      `WHEN (SELECT id FROM model_versions WHERE state='active') IN (${values("generation")})`,
    );
  }
}

export function openModels(db) {
  transaction(db, () => {
    db.exec(`
    CREATE TABLE IF NOT EXISTS model_versions(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      model TEXT NOT NULL UNIQUE,
      dimensions INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('active','staging','previous'))
    );
    CREATE TABLE IF NOT EXISTS model_vectors(
      generation INTEGER NOT NULL REFERENCES model_versions(id) ON DELETE CASCADE,
      passage_id INTEGER NOT NULL REFERENCES passages(id) ON DELETE CASCADE,
      source_id TEXT NOT NULL, ordinal INTEGER NOT NULL, embedding BLOB NOT NULL,
      PRIMARY KEY(generation,passage_id)
    );
    CREATE INDEX IF NOT EXISTS vectors_by_passage ON model_vectors(passage_id);
  `);
    trackSearchRevision(db);
  });

  const versions = db.prepare("SELECT * FROM model_versions");
  function status() {
    const ids = { active: null, staging: null, previous: null };
    for (const row of versions.all()) ids[row.state] = row.id;
    return ids;
  }
  function version(id) {
    const row = versions.all().find((v) => v.id === id);
    if (!row) throw new Error("Unknown model generation");
    return row;
  }
  function stage(model, dimensions) {
    if (typeof model !== "string" || !model.trim())
      throw new Error("Invalid model name");
    if (
      !Number.isSafeInteger(dimensions) ||
      dimensions < 1 ||
      dimensions > 8192
    )
      throw new Error("Invalid model dimensions");
    return transaction(db, () => {
      const { active, staging, previous } = status();
      if (previous)
        throw new Error("Discard previous generation before staging");
      if (staging) {
        const row = version(staging);
        if (row.model === model && row.dimensions === dimensions)
          return staging;
        throw new Error("Another generation is staging");
      }
      if (active && version(active).model === model)
        throw new Error("Model is already active");
      return db
        .prepare(
          "INSERT INTO model_versions(model,dimensions,state) VALUES(?,?,'staging')",
        )
        .run(model, dimensions).lastInsertRowid;
    });
  }

  // A cursor speeds up sequential batches. On restart, find gaps from the
  // beginning using just the generation/passage index, including history.
  const after = new Map();
  const pending = db.prepare(`
    SELECT id,source_id,ordinal,title,body FROM passages p
    WHERE p.id>? AND NOT EXISTS (
      SELECT 1 FROM model_vectors WHERE generation=? AND passage_id=p.id
    ) ORDER BY p.id LIMIT ?`);
  const publish = db.prepare(`
    INSERT INTO model_vectors(generation,passage_id,source_id,ordinal,embedding)
    SELECT ?,id,source_id,ordinal,? FROM passages
    WHERE id=? AND source_id=? AND ordinal=?
    ON CONFLICT(generation,passage_id) DO NOTHING`);
  function batch(id, embed, limit = 16) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1024)
      throw new Error("Invalid batch size");
    const { dimensions } = version(id);
    const rows = pending.all(after.get(id) ?? 0, id, limit);
    if (!rows.length) {
      after.delete(id);
      return 0;
    }
    const vectors = rows.map((row) => {
      const v = embed(row.title + "\n" + row.body);
      if (v?.length !== dimensions)
        throw new Error("Invalid vector dimensions");
      const vector = new Float64Array(dimensions);
      for (let i = 0; i < dimensions; i++) {
        const value = v[i];
        if (!Number.isFinite(value)) throw new Error("Invalid vector values");
        vector[i] = value;
      }
      return vector;
    });
    transaction(db, () => {
      // Generation IDs are never reused, even if the same model is restaged.
      version(id);
      rows.forEach((row, i) =>
        publish.run(id, vectors[i], row.id, row.source_id, row.ordinal),
      );
    });
    after.set(id, rows.at(-1).id);
    return rows.length;
  }
  function activate(id) {
    after.delete(id);
    transaction(db, () => {
      version(id);
      if (pending.get(0, id, 1)) throw new Error("Incomplete model generation");
      db.exec(
        "UPDATE model_versions SET state='previous' WHERE state='active'",
      );
      db.prepare("UPDATE model_versions SET state='active' WHERE id=?").run(id);
    });
  }
  function discard(id) {
    transaction(db, () => {
      if (version(id).state === "active")
        throw new Error("Cannot discard active generation");
      db.prepare("DELETE FROM model_versions WHERE id=?").run(id);
    });
    after.delete(id);
  }
  return { stage, batch, activate, discard, status };
}
