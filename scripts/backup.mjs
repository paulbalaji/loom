import { execFileSync } from "node:child_process";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { exclusiveLocal, local, LocalBusy } from "./local.mjs";

const state = resolve(".wrangler/state");
const version = Buffer.from("LOOM\x04");
const v3 = Buffer.from("LOOM\x03");
const v2 = Buffer.from("LOOM\x02");
const v1 = Buffer.from("LOOM\x01");
const exclusive = { flag: "wx", mode: 0o600 };
class BackupError extends Error {}

// Keep passage IDs and ordinals stable for citations. Rebuild FTS via the
// normal triggers and let the configured model regenerate embeddings.
const tables = {
  sync_state: "service,account,bounds",
  sync_exclusions: "source_key",
  sync_deferred: "slot,source_key,remote_id,reason,attempts,updated_at",
  sources: "id,kind,source_key,recorded_at,superseded_at",
  passages: "id,source_id,ordinal,title,body,entities,starts,ends",
  claims:
    "id,revision,source_id,ordinal,text,model,valid_from,valid_until,status,action,recorded_at",
  identities: "alias,entity",
  turns:
    "source_id,thread,question,answer,provider,citations,created,history_ids",
  reminders: "id,body,due,ready_at,acknowledged_at",
  replies: "id,recipient,body,expires,state",
};

function seal(snapshot, key) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(version);
  const body = cipher.update(JSON.stringify(snapshot));
  return Buffer.concat([
    version,
    nonce,
    body,
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

function open(bytes, key) {
  const header = bytes.subarray(0, version.length);
  if (![version, v3, v2, v1].some((format) => header.equals(format)))
    throw new BackupError("Unsupported archive version.");
  const start = version.length + 12;
  const cipher = createDecipheriv(
    "aes-256-gcm",
    key,
    bytes.subarray(version.length, start),
    { authTagLength: 16 },
  );
  cipher.setAAD(header);
  cipher.setAuthTag(bytes.subarray(-16));
  try {
    const archive = JSON.parse(
      Buffer.concat([
        cipher.update(bytes.subarray(start, -16)),
        cipher.final(),
      ]).toString(),
    );
    if (header.equals(v1)) archive.rows.claims = [];
    if (header.equals(v1) || header.equals(v2)) {
      archive.rows.sync_exclusions = [];
      archive.rows.sync_state = [];
    }
    if (!header.equals(version)) archive.rows.sync_deferred = [];
    return archive;
  } catch {
    throw new BackupError("Archive damaged or incorrect key.");
  }
}

async function snapshot({ DB, ORIGINALS }) {
  if (
    await DB.prepare(
      "SELECT 1 FROM whatsapp_jobs WHERE expires>unixepoch() LIMIT 1",
    ).first()
  )
    throw new BackupError(
      "Drain or forget queued WhatsApp messages before backup.",
    );
  if (await DB.prepare("SELECT 1 FROM pending_erases LIMIT 1").first())
    throw new BackupError("Finish pending erasures first.");
  if (
    await DB.prepare(
      `SELECT 1 FROM turns t, json_each(t.citations) c
    WHERE NOT EXISTS (SELECT 1 FROM passages p
      WHERE p.source_id=json_extract(c.value, '$.source_id')
        AND p.ordinal=json_extract(c.value, '$.ordinal')) LIMIT 1`,
    ).first()
  )
    throw new BackupError("Broken citation.");
  if (
    await DB.prepare(
      `
    SELECT 1 FROM turns t, json_each(t.history_ids) h
    WHERE NOT EXISTS (
      SELECT 1 FROM turns earlier WHERE earlier.source_id=h.value AND earlier.rowid<t.rowid
    ) LIMIT 1
  `,
    ).first()
  )
    throw new BackupError("Broken conversation history.");
  const rows = {};
  for (const [name, columns] of Object.entries(tables)) {
    rows[name] = (
      await DB.prepare(`SELECT ${columns} FROM ${name} ORDER BY rowid`).all()
    ).results;
  }
  const originals = {};
  for (const { id } of rows.sources) {
    const object = await ORIGINALS.get(id);
    const text = await object?.text();
    if (!text || createHash("sha256").update(text).digest("hex") !== id)
      throw new BackupError("Missing or damaged original.");
    originals[id] = text;
  }
  return { rows, originals };
}

async function restore({ rows, originals }) {
  if (lstatSync(state, { throwIfNoEntry: false }))
    throw new BackupError(
      "Restore requires a fresh checkout with no local state.",
    );
  mkdirSync(dirname(state), { recursive: true, mode: 0o700 });
  const temp = mkdtempSync(join(dirname(state), "restore-"));
  try {
    const wrangler = join(
      dirname(fileURLToPath(import.meta.resolve("wrangler/package.json"))),
      "bin/wrangler.js",
    );
    execFileSync(
      process.execPath,
      [
        wrangler,
        "d1",
        "migrations",
        "apply",
        "DB",
        "--local",
        "--persist-to",
        temp,
      ],
      { stdio: "ignore" },
    );
    await local(temp, async ({ DB, ORIGINALS }) => {
      for (const { id } of rows.sources) {
        await ORIGINALS.put(id, originals[id]);
      }
      for (const [name, columns] of Object.entries(tables)) {
        const fields = columns.split(",");
        if (name === "sync_state") fields.push("ticket");
        const insert = DB.prepare(
          `INSERT INTO ${name} (${fields.join(",")}) VALUES (${fields.map(() => "?")})`,
        );
        for (const row of rows[name]) {
          if (name === "sync_state") row.ticket = crypto.randomUUID();
          // A send may have completed after the snapshot. Require reconciliation.
          if (name === "replies" && row.state !== "sent") row.state = "unknown";
          await insert.bind(...fields.map((field) => row[field])).run();
        }
      }
      await snapshot({ DB, ORIGINALS });
    });
    renameSync(temp, state);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

const [action, file, ...extra] = process.argv.slice(2);
try {
  if (!file || extra.length || !["key", "create", "restore"].includes(action))
    throw new BackupError(
      "Usage: node scripts/backup.mjs <key|create|restore> <file>",
    );
  if (action === "key") {
    writeFileSync(file, randomBytes(32), exclusive);
  } else {
    const keyPath = process.env.LOOM_BACKUP_KEY_FILE;
    if (!keyPath) throw new BackupError("Set LOOM_BACKUP_KEY_FILE.");
    const key = readFileSync(keyPath);
    if (key.length !== 32) throw new BackupError("Expected a 32-byte key.");
    if (action === "create") {
      if (!lstatSync(state, { throwIfNoEntry: false })?.isDirectory())
        throw new BackupError("Missing local state.");
      const data = await exclusiveLocal(() => local(state, snapshot));
      writeFileSync(file, seal(data, key), exclusive);
    } else {
      await exclusiveLocal(() => restore(open(readFileSync(file), key)));
    }
  }
  console.log("Completed", action);
} catch (error) {
  console.error(
    error instanceof BackupError || error instanceof LocalBusy
      ? error.message
      : "Backup command failed. Check file paths, permissions and migrations. See docs/backup.md.",
  );
  process.exitCode = 1;
}
