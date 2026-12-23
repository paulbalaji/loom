# Forget a source

Run `npm run setup` to apply pending migrations before starting Loom. Pause imports and let any active chat and approval requests finish. Choose the exact `kind` and `source_key` from a search result. For a note with key `ticket`, preview the deletion using the owner CLI.

```sh
npm run loom -- forget note ticket
```

The preview reports how many versions, linked claims, conversation turns and reply records would be removed. It leaves the archive unchanged. Check those counts before repeating the command with the returned `confirm` value.

```sh
npm run loom -- forget note ticket <confirm>
```

HTTP clients use owner-authenticated `POST /forget` with `{"kind":"note","key":"ticket"}`. Include the returned `confirm` string in the same object to proceed. A change to the selected versions, linked claims, linked turns or reply status invalidates the preview. On HTTP 409, preview again.

For a queued WhatsApp text, use the message ID in `inbox` with `npm run loom -- forget chat <id>`. The preview shows `queued: true` and counts any staged original. Confirming cancels that job and removes its text. If an attempt is active, wait for it to finish or its lease to expire, then preview again. A later delivery can create a new job.

## What gets removed

Loom removes every recorded version of this kind and key, all revisions of its claims, its passages, embeddings, full-text results and R2 originals. This includes superseded versions used for historical search. Deleting a chat source also removes its conversation turn. Any turn that received a deleted version as context loses its answer and associated reply record, even if it also cited another source.

For new model calls, Loom records which earlier turns it supplied as context. Deletion follows those links recursively, including turns that may have ignored the context. The preview includes them in its counts. Extractive responses use direct evidence alone. Older turns from before migration 0003 have no recorded history links.

The owner's question stays searchable as an independent chat source until you forget that chat key. This operation cannot identify copies in legacy answers based only on untracked history, independently imported files, aliases or reminders. It cannot recall sent messages, clear external model history, erase old backups or guarantee physical disk sanitization. A restore from an older backup or a fresh import can bring the data back. Review backup retention separately.

For [synced records](sync.md), Loom retains the service and digests of the account and provider item IDs to prevent later scans from restoring the same item. New backups keep these exclusions. Forgetting a record in Loom never changes the original at Google. Pause sync before confirming deletion.

## Interrupted deletion

One D1 write removes the searchable data and records digests for R2 cleanup. A failed cleanup can leave original objects in R2. HTTP 503 means you should retry the same confirmation. Preview again with the same kind and key to recover a lost confirmation. While `pending` is true, finish cleanup before backing up. A crashed request may hold the cleanup claim for up to five minutes. A successful retry reports `deleted: true`.

Keep concurrent writers paused until cleanup succeeds. D1 and R2 have separate transactions. An interrupted import can also leave an unindexed object with no source record for this operation to locate. Use the [offline reconciliation preview](reconcile.md) to check for these objects separately.
