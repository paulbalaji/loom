# Reconcile local originals

An interrupted import can write an original to R2 before its D1 transaction commits. If restarting the import does not recover the object, it can remain outside search, backups and ordinary source deletion.

Run from the repository root on the machine holding the local archive. Use the normal `.wrangler/state` directory and the dedicated Loom originals bucket. This command works only with local bindings.

1. Finish any [pending erasure](forget.md#interrupted-deletion). Resolve [WhatsApp jobs](architecture.md#intake-and-retries) with staged originals first. Run a tick to clean up expired jobs. Stop sync, watch, the development server and other writers. Let in-flight imports finish. Keep writers stopped through verification.
2. Make an [encrypted backup](backup.md) of the indexed archive. It excludes unreferenced objects. If an interrupted import contains the only copy of a file, recover it before cleanup.
3. Preview with `node scripts/reconcile.mjs --offline`. Review the counts. `referenced` includes superseded source revisions. `unreferenced` counts deletion candidates with Loom's 64-character lowercase hexadecimal keys. `skipped` counts other unreferenced keys, which the command preserves. No raw data or object keys are printed.
4. To permanently delete the candidates, replace `DIGEST` with the preview's `confirm` value and run `node scripts/reconcile.mjs --offline --confirm DIGEST`. The command reports the deleted count after verifying that the remaining indexed originals are present.

The digest binds the local state directory, Wrangler configuration and every listed object's identity and reference status. A different inventory requires a new preview. The command checks D1 again before each deletion batch. Missing indexed originals or outstanding erasures block cleanup. After a crash or partial deletion, repeat the preview and inspect the remaining count before confirming again.

`npm run dev`, backup, restore and reconciliation share an exclusive SQLite lock outside the archive. The operating system releases it on process exit. Direct Wrangler invocations, other tools and processes in other checkouts can bypass this lock. The `--offline` flag confirms that you have stopped those writers too. Do not move or remove `.wrangler/local-lock.sqlite` while the store is in use. D1 and R2 cannot atomically reserve an object across both stores.
