import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

function packed(text) {
  if (text === null) return null;
  if (text.startsWith("f64:")) {
    const bytes = Buffer.from(text.slice(4), "base64");
    assert.equal("f64:" + bytes.toString("base64"), text);
    assert.equal(bytes.length % 8, 0);
    return bytes;
  }
  const values = JSON.parse(text);
  assert.ok(Array.isArray(values) && values.every(Number.isFinite));
  return Float64Array.from(values);
}

// Only test-created archives enter this adapter. Preserve passage rowids for
// FTS tie-breaking, and source digests and ordinals for original citations.
export function writeSnapshot(path, rows, originals) {
  const db = new DatabaseSync(path);
  try {
    db.exec("BEGIN");
    for (const name of readdirSync("migrations")
      .filter((n) => n.endsWith(".sql"))
      .sort())
      db.exec(readFileSync("migrations/" + name, "utf8"));
    db.exec(
      "CREATE TABLE originals(id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,blob TEXT NOT NULL)",
    );
    for (const table of ["sources", "passages", "identities"]) {
      const columns = db
        .prepare("SELECT name FROM pragma_table_info(?)")
        .all(table)
        .map((x) => x.name);
      const insert = db.prepare(
        `INSERT INTO ${table} VALUES(${columns.map(() => "?")})`,
      );
      for (const row of rows[table]) {
        insert.run(
          ...columns.map((k) => (k === "embedding" ? packed(row[k]) : row[k])),
        );
      }
    }
    const insert = db.prepare("INSERT INTO originals VALUES (?,?)");
    for (const { id } of rows.sources) {
      const blob = originals.get(id);
      assert.equal(createHash("sha256").update(blob).digest("hex"), id);
      insert.run(id, blob);
    }
    db.exec("COMMIT");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(
      db.prepare("PRAGMA integrity_check").get().integrity_check,
      "ok",
    );
  } finally {
    db.close();
  }
}
