# Gmail sync semantics

Loom reads one Gmail mailbox using the [Gmail read-only scope](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/get). The adapter only makes GET requests. It never marks mail as read or changes labels. Grant access separately from Calendar.

## Initial scan and catch-up

1. Record the mailbox's current [profile history ID](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users/getProfile) **before** requesting the first page. Keep the ID as a string.
2. Walk [message list pages](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list) with up to ten IDs per request. The default mailbox view includes sent and archived mail and can include drafts. Spam and trash are excluded.
3. After the last page, read [history](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.history/list) from that original ID, even for an empty mailbox. This catches changes during the scan. The list is a moving view, so imports can repeat.
4. For later syncs, keep the same starting history ID while following page tokens. Resume from the new mailbox history ID only after processing the last page and every pending ID.

A history record can reference more than ten messages. Loom deduplicates IDs within each page, fetches at most ten current messages per batch and carries any remaining IDs in the cursor. Treat cursors as private mailbox metadata. Persist the returned cursor only after applying the entire batch. Keep the previous cursor on failure.

## Current message state

Loom fetches the latest copy by Gmail message ID, including for deletion and label events. Old events therefore cannot blindly replace a newer copy or undo a restoration. A missing message (HTTP 404 on the message itself), `TRASH` or `SPAM` produces a removal record for the sync runner. Moving a message out of the inbox alone keeps it in scope.

The [raw message](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages) is the full UTF-8 MIME text, including encoded attachments. The adapter rejects invalid base64url, invalid UTF-8 and decoded messages larger than 500,000 bytes. The email importer uses the message's Date header when present and Gmail's internal timestamp as a fallback. Existing import limits still apply. A failed read or import blocks progress by default. The [opt-in deferred queue](sync.md#deferred-gmail) records individual failures before the checkpoint advances. A separate single-message import accepts up to 4 MiB. No mode truncates mail.

## Expired history

Gmail [can expire history](https://developers.google.com/workspace/gmail/api/guides/sync) while a client is offline or during a long initial scan. HTTP 404 on the **history endpoint** raises `GMAIL_HISTORY_EXPIRED`. Explicitly start a full scan and reconcile previously imported IDs that no longer appear. Advancing to today's history ID alone would miss edits and deletions. Other errors, including revoked access and rate limits, surface to the sync runner.

Run `node --test test/gmail.test.mjs` for the synthetic protocol tests. They require no Google account.
