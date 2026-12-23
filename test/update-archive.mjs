import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { input } from "../src/types.ts";

// Only for synthetic archives created by writeSnapshot.
export function openWriter(path) {
  const db = new DatabaseSync(path);
  try {
    db.exec(
      "PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL",
    );
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function transaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn(db);
    if (typeof result?.then === "function")
      throw new TypeError("Expected a synchronous transaction");
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function replace(db, { key, raw, at }) {
  const note = input.parse({ kind: "note", key, raw, at });
  if (!note.at || Array.from(raw).length > 1200)
    throw new Error("Expected a dated, single-passage note");
  const blob = JSON.stringify(note);
  const id = createHash("sha256").update(blob).digest("hex");
  return transaction(db, () => {
    const existing = db
      .prepare("SELECT id FROM passages WHERE source_id=? AND ordinal=0")
      .get(id);
    if (existing) return { id, passageId: existing.id };
    db.prepare(
      "UPDATE sources SET superseded_at=? WHERE kind='note' AND source_key=? AND superseded_at IS NULL",
    ).run(note.at, note.key);
    db.prepare(
      "INSERT INTO sources(id,kind,source_key,recorded_at) VALUES(?,'note',?,?)",
    ).run(id, note.key, note.at);
    db.prepare("INSERT INTO originals(id,blob) VALUES(?,?)").run(id, blob);
    const { lastInsertRowid } = db
      .prepare(
        "INSERT INTO passages(source_id,ordinal,title,body,entities,starts) VALUES(?,0,?,?,'[]',?)",
      )
      .run(id, note.key, raw, note.at);
    return { id, passageId: lastInsertRowid };
  });
}

export function forget(db, key) {
  return transaction(
    db,
    () =>
      db
        .prepare("DELETE FROM sources WHERE kind='note' AND source_key=?")
        .run(key).changes,
  );
}
