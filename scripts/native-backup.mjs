import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dir } from "./service-config.mjs";

const header = Buffer.from("LOOM-NATIVE\x01");
const archive = join(dir, "archive.sqlite");
const exclusive = { flag: "wx", mode: 0o600, flush: true };
class BackupError extends Error {}

function check(info, directory = false) {
  if (
    info.uid !== process.getuid() ||
    info.mode & 0o077 ||
    (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1)
  )
    throw new BackupError("Expected private owner-only files and directory.");
}

function readKey() {
  const path = process.env.LOOM_BACKUP_KEY_FILE;
  if (!path) throw new BackupError("Set LOOM_BACKUP_KEY_FILE.");
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = fstatSync(fd);
    check(info);
    if (info.size !== 32) throw new BackupError("Expected a 32-byte key.");
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

// SQLite foreign keys protect turn_inputs, but the citations inside a turn
// are JSON. Check them against the saved inputs, never a new search.
function verifyCitations(db) {
  const inputs = db.prepare(
    `SELECT i.position,p.source_id,p.ordinal,p.title,p.body
     FROM turn_inputs i JOIN passages p ON p.id=i.passage_id
     WHERE i.turn_id=? ORDER BY i.position LIMIT 6`,
  );
  for (const turn of db
    .prepare("SELECT id,status,citations FROM turns")
    .iterate()) {
    const citations = JSON.parse(turn.citations);
    const hits = inputs.all(turn.id);
    if (
      !Array.isArray(citations) ||
      citations.length > 5 ||
      hits.length > 5 ||
      hits.some((hit, i) => hit.position !== i) ||
      (turn.status === "insufficient") !== (citations.length === 0) ||
      (turn.status === "excerpts" && citations.length !== hits.length)
    )
      throw new BackupError("Damaged turn citations.");
    for (const [i, citation] of citations.entries()) {
      const hit = hits.find(
        (h) =>
          h.source_id === citation?.source_id && h.ordinal === citation.ordinal,
      );
      if (!hit) throw new BackupError("Missing citation input.");
      const { quote } = citation;
      if (turn.status === "excerpts") {
        if (hit.position !== i || quote != null)
          throw new BackupError("Damaged excerpt citation.");
      } else if (
        typeof quote !== "string" ||
        !/[^ \t\n\r]/.test(quote) ||
        quote.includes("\0") ||
        Buffer.byteLength(quote) > 4800 ||
        (!hit.title.includes(quote) && !hit.body.includes(quote))
      )
        throw new BackupError("Damaged citation quote.");
    }
  }
}

function verify(db) {
  const version = db.prepare("PRAGMA user_version").get().user_version;
  if (
    db.prepare("PRAGMA application_id").get().application_id !== 0x4c4f4f4d ||
    ![1, 2, 3, 4, 5, 6, 7, 8, 9, 10].includes(version)
  )
    throw new BackupError("Unsupported native database.");
  const tables = new Map([
    ["sources", "id,kind,source_key,recorded_at,superseded_at"],
    ["passages", "id,source_id,ordinal,title,body,entities,starts,ends"],
    ["originals", "id,blob"],
    ["identities", "alias,entity"],
    ["fulltext", "title,body,entities"],
  ]);
  if (version >= 2) {
    tables.set("sync_state", "provider,account,checkpoint");
    tables.set("sync_exclusions", "source_key");
    tables.set(
      "sync_deferred",
      "source_key,provider,account,remote_id,reason,attempts",
    );
    tables.set("embeddings", "passage_id,model,embedding");
  }
  if (version >= 3) tables.set("briefing_delivery", "id,last_start");
  if (version >= 4)
    tables.set(
      "relationships",
      "id,revision,recorded_at,status,source_id,ordinal,subject_id,subject,relation,object_id,object,valid_from,valid_until",
    );
  if (version >= 5) {
    tables.set(
      "turns",
      "id,thread,question,answer,status,model,citations,created_at" +
        (version >= 6 ? ",subject" : "") +
        (version >= 7 ? ",subject_confirmed" : ""),
    );
    tables.set("turn_inputs", "turn_id,passage_id,position");
  }
  if (version >= 8)
    tables.set(
      "reminders",
      "id,due,body,body_digest,state" +
        (version >= 9 ? ",source_id" : "") +
        (version >= 10 ? ",review_token" : ""),
    );
  const columns = db.prepare(
    "SELECT name FROM pragma_table_info(?) ORDER BY cid",
  );
  for (const { name, type } of db
    .prepare(
      "SELECT name,type FROM pragma_table_list WHERE schema='main' AND type!='shadow' AND name NOT GLOB 'sqlite_*'",
    )
    .all()) {
    if (
      type !== (name === "fulltext" ? "virtual" : "table") ||
      tables.get(name) !==
        columns
          .all(name)
          .map((c) => c.name)
          .join(",")
    )
      throw new BackupError("Unexpected native schema.");
    tables.delete(name);
  }
  if (
    tables.size ||
    db
      .prepare(
        "SELECT count(*) n FROM sqlite_schema WHERE type='trigger' AND name IN ('index_passage','forget_passage')",
      )
      .get().n !== 2 ||
    (version >= 5 &&
      db
        .prepare(
          "SELECT count(*) n FROM sqlite_schema WHERE type='trigger' AND tbl_name='sources' AND name IN ('invalidate_turns_on_edit','invalidate_turns_on_delete')",
        )
        .get().n !== 2) ||
    (version >= 9 &&
      (!db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type='trigger' AND tbl_name='sources' AND name='cancel_event_reminders'",
        )
        .get() ||
        !db
          .prepare(
            `SELECT 1 FROM pragma_foreign_key_list('reminders')
             WHERE "from"='source_id' AND "table"='sources' AND "to"='id' AND on_delete='CASCADE'`,
          )
          .get())) ||
    (version >= 10 &&
      !db
        .prepare(
          `SELECT 1 FROM sqlite_schema
           WHERE type='trigger' AND tbl_name='sources' AND name='mark_event_review'
             AND EXISTS (SELECT 1 FROM pragma_index_list('reminders')
                         WHERE name='reminder_changes' AND partial=1)`,
        )
        .get())
  )
    throw new BackupError("Incomplete native schema.");
  if (
    db.prepare("PRAGMA integrity_check").get().integrity_check !== "ok" ||
    db.prepare("PRAGMA foreign_key_check").get()
  )
    throw new BackupError("Native integrity check failed.");

  if (version >= 5) verifyCitations(db);
  if (version >= 8) {
    for (const { body, body_digest, review_token } of db
      .prepare(
        version >= 10
          ? "SELECT body,body_digest,review_token FROM reminders"
          : "SELECT body,body_digest,NULL AS review_token FROM reminders",
      )
      .iterate()) {
      if (
        typeof body_digest !== "string" ||
        !/^[0-9a-f]{64}$/.test(body_digest) ||
        (review_token !== null &&
          (typeof review_token !== "string" ||
            !/^[0-9a-f]{32}$/.test(review_token))) ||
        (body !== null &&
          (typeof body !== "string" ||
            createHash("sha256").update(body).digest("hex") !== body_digest))
      )
        throw new BackupError("Damaged reminder.");
    }
  }
  if (
    version >= 9 &&
    db
      .prepare(
        `SELECT 1 FROM reminders r
         WHERE r.source_id IS NOT NULL AND NOT EXISTS (
           SELECT 1 FROM sources s JOIN originals o USING(id)
           WHERE s.id=r.source_id AND (r.state!='pending' OR s.superseded_at IS NULL)
             AND s.kind='document' AND s.source_key GLOB 'loom-sync:calendar:*'
             AND json_type(o.blob,'$.at')='text'
         ) LIMIT 1`,
      )
      .get()
  )
    throw new BackupError("Invalid calendar reminder link.");
  if (
    version >= 10 &&
    db
      .prepare(
        `SELECT 1 FROM reminders r
         WHERE r.review_token IS NOT NULL AND NOT EXISTS (
           SELECT 1 FROM sources s WHERE s.id=r.source_id AND (
             (r.state='cancelled' AND s.superseded_at IS NOT NULL) OR
             (r.state='pending' AND EXISTS (
               SELECT 1 FROM sync_deferred d WHERE d.source_key=s.source_key AND d.provider='calendar'
             ))
           )
         ) LIMIT 1`,
      )
      .get()
  )
    throw new BackupError("Invalid reminder review.");

  for (const { id, blob } of db
    .prepare(
      "SELECT s.id,o.blob FROM sources s LEFT JOIN originals o ON o.id=s.id",
    )
    .iterate()) {
    if (!blob || createHash("sha256").update(blob).digest("hex") !== id)
      throw new BackupError("Missing or damaged original.");
  }
  if (
    db
      .prepare(
        "SELECT 1 FROM sources s WHERE NOT EXISTS (SELECT 1 FROM passages p WHERE p.source_id=s.id AND p.ordinal=0) LIMIT 1",
      )
      .get() ||
    db
      .prepare(
        "SELECT 1 FROM passages p LEFT JOIN fulltext f ON f.rowid=p.id WHERE p.title IS NOT f.title OR p.body IS NOT f.body OR p.entities IS NOT f.entities LIMIT 1",
      )
      .get() ||
    db
      .prepare(
        "SELECT (SELECT count(*) FROM fulltext)!=(SELECT count(*) FROM passages) AS mismatch",
      )
      .get().mismatch
  )
    throw new BackupError("Missing or damaged passage index.");
}

function inspect(file, snapshot) {
  const db = new DatabaseSync(file, { readOnly: true, timeout: 2000 });
  try {
    // Keep validation and serialization on the same committed WAL snapshot.
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; BEGIN");
    verify(db);
    if (snapshot) return db.serialize();
  } finally {
    db.close();
  }
}

function create(file, key) {
  check(lstatSync(dir), true);
  check(lstatSync(archive));
  for (const suffix of ["-shm", "-wal", "-journal"]) {
    const info = lstatSync(archive + suffix, { throwIfNoEntry: false });
    if (info) check(info);
  }
  const data = inspect(archive, true);
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(header);
  const encrypted = Buffer.concat([
    header,
    nonce,
    cipher.update(data),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const stage = mkdtempSync(join(dirname(file), ".loom-backup-"));
  try {
    const temp = join(stage, "snapshot");
    writeFileSync(temp, encrypted, exclusive);
    linkSync(temp, file);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function restore(file, key) {
  if (lstatSync(dir, { throwIfNoEntry: false }))
    throw new BackupError("Restore requires a new native directory.");
  if (!lstatSync(file).isFile())
    throw new BackupError("Expected an archive file.");
  const bytes = readFileSync(file);
  const start = header.length + 12;
  if (
    bytes.length <= start + 16 ||
    !bytes.subarray(0, header.length).equals(header)
  )
    throw new BackupError("Unsupported native backup.");
  const cipher = createDecipheriv(
    "aes-256-gcm",
    key,
    bytes.subarray(header.length, start),
    { authTagLength: 16 },
  );
  cipher.setAAD(header);
  cipher.setAuthTag(bytes.subarray(-16));
  let data;
  try {
    data = Buffer.concat([
      cipher.update(bytes.subarray(start, -16)),
      cipher.final(),
    ]);
  } catch {
    throw new BackupError("Archive damaged or incorrect key.");
  }
  // Do not write plaintext until authentication succeeds. Publish the complete
  // directory in one rename, never an in-progress copy or a multiply linked DB.
  mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
  const stage = mkdtempSync(join(dirname(dir), ".loom-restore-"));
  try {
    const temp = join(stage, "archive.sqlite");
    writeFileSync(temp, data, exclusive);
    inspect(temp, false);
    // Read-only verification can create disposable SQLite sidecars.
    for (const suffix of ["-shm", "-wal"])
      rmSync(temp + suffix, { force: true });
    if (lstatSync(dir, { throwIfNoEntry: false }))
      throw new BackupError("Restore requires a new native directory.");
    renameSync(stage, dir);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

try {
  process.umask(0o077);
  const [action, file, ...extra] = process.argv.slice(2);
  if (!file || extra.length || !["create", "restore"].includes(action))
    throw new BackupError(
      "Usage: node scripts/native-backup.mjs create|restore FILE",
    );
  const key = readKey();
  if (action === "create") create(resolve(file), key);
  else restore(resolve(file), key);
  console.log("Completed", action);
} catch (error) {
  console.error(
    error instanceof BackupError
      ? error.message
      : "Native backup failed. Check the paths, file permissions and database.",
  );
  process.exitCode = 1;
}
