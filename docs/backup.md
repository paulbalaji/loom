# Worker backup and recovery

For the standalone Zig service use [native backup and restore](native-service.md#backup-and-restore). The archive formats and storage locations are separate.

Use Node 26.1 or newer and the same repository revision on both machines. Run commands from the repository root. The local Worker, watchers and any other writers must be stopped throughout the export or restore. D1 and R2 cannot take a shared snapshot while writes continue.

Before stopping the Worker, check `npm run loom -- inbox`. Export refuses unexpired WhatsApp jobs. Let them finish with `npm run loom -- tick` as they become due or [forget](forget.md) them explicitly. A job that reached five attempts must expire or be forgotten. Expired jobs and uncommitted originals stay out of the archive.

## Create

Apply current local migrations with `npm run setup` before backing up an older checkout. Choose a private key location outside the repository and a separate destination for the archive. Create the key once. The commands refuse to overwrite files.

```sh
export LOOM_BACKUP_KEY_FILE="$HOME/.loom-backup.key"
node scripts/backup.mjs key "$LOOM_BACKUP_KEY_FILE"
node scripts/backup.mjs create /path/to/backup.loom
```

Protect the key and keep a recoverable copy separate from the archive. Anyone with both can read the archive. Losing the key makes recovery impossible. The key is 32 random bytes. All versions use [Node's AES-256-GCM](https://nodejs.org/docs/latest-v24.x/api/crypto.html#class-cipheriv) with a fresh 12-byte nonce, an authenticated version header and a 16-byte tag. Both files request owner-only permissions.

## Restore

Use a fresh checkout with no `.wrangler/state`. Install dependencies but wait to run setup until after restoring.

```sh
npm ci
export LOOM_BACKUP_KEY_FILE="/path/to/recovered.key"
node scripts/backup.mjs restore /path/to/backup.loom
npm run setup
npm run dev
```

The command authenticates the archive before writing data. It applies local migrations in a temporary directory, imports the records, checks original digests and citation targets, then moves the verified state into place. An interrupted restore can leave readable files under `.wrangler/restore-*`. Inspect and remove only that interrupted restore's directory before retrying.

From another terminal, search for a known passage and use `npm run loom -- source <source_id>` to compare the original. Check `npm run loom -- inbox`. A restored reminder may reappear. A reply may have been sent after the backup. Restore resets send timestamps, review acknowledgements and [tick health](monitor.md). [Reconcile every uncertain reply](monitor.md#acknowledge-an-uncertain-reply) using its new inbox ID. New local credentials come from setup. Reconfigure optional integrations separately.

## Sync after restore

Version 4 also preserves the [deferred Gmail queue](sync.md#deferred-gmail), including private provider IDs, local slots and retry state. Earlier versions restore an empty queue. Review the current slots after restoring before choosing an action.

Version 3 introduced the exclusion list for erased provider items. Each key contains the provider name and digests of the account and item IDs. After restore, a new scan of the same account skips those items. Earlier archives have no exclusions. Version 2 includes the claim ledger, while version 1 restores with no claims.

Sync does not resume automatically. The archive keeps the account digest and calendar window to prevent a different account or time range from replacing restored data. It omits cursors and scan progress. Explicitly start a new full sync for each provider. If the backup predates an erasure, repeat that erasure before syncing. A newer deletion cannot change an older backup.

## Scope and retention

- The encrypted JSON snapshot includes all indexed source revisions, referenced R2 originals, passages, claim revisions, aliases, conversation history, citations, reminders and reply records. Export fails on pending erasures, damaged originals, invalid conversation dependencies or broken citation targets.
- Restore rebuilds full-text search from the preserved passages. Cached vectors, credentials and unreferenced objects are excluded. With a local embedding model configured, run `npm run loom -- tick` until zero passages are indexed.
- The archive is held in memory. This prototype targets small local archives and does not back up a deployed Cloudflare account. Local state stays readable on disk.
- Archives remain until you delete them. Deleting a source from Loom leaves older backups intact. Retire affected copies or repeat deletion after restoring them. Keep independent originals and test a restore before relying on a backup.
