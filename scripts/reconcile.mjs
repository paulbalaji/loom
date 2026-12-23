import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { exclusiveLocal, local, LocalBusy } from "./local.mjs";

class ReconcileError extends Error {}
const digest = /^[a-f0-9]{64}$/;
const batchSize = 1000;

async function references(db, keys) {
  const [pending, staged, linked] = await db.batch([
    db.prepare("SELECT 1 FROM pending_erases LIMIT 1"),
    db.prepare("SELECT 1 FROM whatsapp_jobs WHERE staged IS NOT NULL LIMIT 1"),
    db
      .prepare(
        "SELECT id FROM sources WHERE id IN (SELECT value FROM json_each(?))",
      )
      .bind(JSON.stringify(keys)),
  ]);
  if (pending.results.length)
    throw new ReconcileError("Finish pending erasures first.");
  if (staged.results.length)
    throw new ReconcileError("Finish staged WhatsApp jobs first.");
  return new Set(linked.results.map((row) => row.id));
}

async function scan({ DB, ORIGINALS }, scope) {
  const hash = createHash("sha256").update(
    JSON.stringify(["loom-reconcile-v1", scope]),
  );
  const candidates = [];
  let cursor,
    referenced = 0,
    skipped = 0;
  do {
    const page = await ORIGINALS.list({ limit: batchSize, cursor });
    const linked = await references(
      DB,
      page.objects.map((item) => item.key),
    );
    for (const item of page.objects) {
      const { key, version, etag } = item;
      const live = linked.has(key);
      hash.update(JSON.stringify([key, version, etag, live]));
      if (live) referenced++;
      else if (digest.test(key)) candidates.push(key);
      else skipped++;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  const expected = await DB.prepare("SELECT count(*) AS n FROM sources").first(
    "n",
  );
  if (referenced !== expected)
    throw new ReconcileError(
      "Indexed originals missing. Check the local store before cleanup.",
    );
  return { candidates, referenced, skipped, confirm: hash.digest("hex") };
}

// The launcher holds the local lock across the full scan, deletion and verification.
export async function reconcile(env, scope, confirmation) {
  const { candidates, referenced, skipped, confirm } = await scan(env, scope);
  if (confirmation === undefined)
    return { referenced, skipped, unreferenced: candidates.length, confirm };
  if (confirmation !== confirm)
    throw new ReconcileError("Store or inventory changed. Preview again.");
  for (let i = 0; i < candidates.length; i += batchSize) {
    const keys = candidates.slice(i, i + batchSize);
    if ((await references(env.DB, keys)).size)
      throw new ReconcileError("New references found. Preview again.");
    await env.ORIGINALS.delete(keys);
  }
  const verified = await scan(env, scope);
  if (verified.candidates.length || verified.referenced !== referenced)
    throw new ReconcileError("Cleanup incomplete. Preview again.");
  return { deleted: candidates.length, referenced, skipped };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (
      args[0] !== "--offline" ||
      !(
        args.length === 1 ||
        (args.length === 3 && args[1] === "--confirm" && digest.test(args[2]))
      )
    )
      throw new ReconcileError(
        "Usage: node scripts/reconcile.mjs --offline [--confirm DIGEST]",
      );
    const result = await exclusiveLocal(async () => {
      const path = ".wrangler/state";
      const info = lstatSync(path, { throwIfNoEntry: false, bigint: true });
      if (!info?.isDirectory())
        throw new ReconcileError("Missing local state.");
      const scope = [
        realpathSync(path),
        String(info.dev),
        String(info.ino),
        createHash("sha256")
          .update(readFileSync("wrangler.jsonc"))
          .digest("hex"),
      ];
      return local(path, (env) => reconcile(env, scope, args[2]));
    });
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(
      error instanceof ReconcileError || error instanceof LocalBusy
        ? error.message
        : "Local reconciliation failed. Check migrations and preview again.",
    );
    process.exitCode = 1;
  }
}
