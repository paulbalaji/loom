# Local read-only sync

The opt-in CLI imports one page from [Gmail](gmail.md) or the [primary Google Calendar](calendar.md) into the local Worker. It is a prototype tested against synthetic Google responses. Use a disposable test account containing only sample data. Ordinary use of Loom never starts a sync.

## Before connecting

1. Run `npm run setup` for local migrations, then `npm run dev`. Verify that you control the Worker listening on loopback port 8787. Rehearse [backup and restore](backup.md) before granting access. Local D1 and R2 files are readable on disk.
2. Obtain a short-lived Google OAuth access token outside Loom for each service you intend to test. Use separate grants restricted to [`https://www.googleapis.com/auth/gmail.readonly`](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users/getProfile) or [`https://www.googleapis.com/auth/calendar.readonly`](https://developers.google.com/workspace/calendar/api/v3/reference/calendars/get). Calendar needs both primary calendar metadata and event reads. Loom cannot verify the scopes of a supplied bearer token. Avoid broader grants.
3. Store each bare access token in its own owner-only regular file outside the checkout (mode 0600 on macOS or Linux). Keep token values out of arguments, logs, shell history and `.dev.vars`. Set only the path for the service you want. There is no refresh token storage, OAuth callback, background sync or provider write operation.

## Run one page

Choose either command. The first successful page binds that service to the account. Calendar requires the same time window on every invocation.

```sh
LOOM_GMAIL_TOKEN_FILE="$HOME/.loom/gmail.token" npm run sync -- gmail
LOOM_CALENDAR_TOKEN_FILE="$HOME/.loom/calendar.token" npm run sync -- calendar 2026-01-01T00:00:00Z 2027-01-01T00:00:00Z
```

Gmail reads across the mailbox, including sent mail and potentially drafts. Calendar reads expanded occurrences in a fixed interval. Later Calendar changes can include events outside that interval. Loom checks current times before storing them. Review each adapter's scope before running it.

Each invocation reads up to ten distinct items. Repeat the command while `more` is true. A later run starts from the saved checkpoint. `processed` includes unchanged, removed and excluded records. `inserted` counts new versions. `excluded` counts records previously erased in Loom. The CLI prints only counts and continuation status on success.

The CLI reads a token once and sends it only to the selected Google API over HTTPS with redirects disabled. It sends source data, hashed account identity and private checkpoint metadata to the local Worker over loopback with owner authentication. Google access tokens never go to the Worker. The existing search, chat, embedding and MCP permissions apply to synced records. Review external model settings before asking about any imported record.

## Failure and recovery

- Stop by ceasing to run the command. Revoke the grant with Google and remove the token file to disconnect. Revocation leaves prior imports in Loom. For expired access, replace the token file for the same account. On rate limits, wait before retrying.
- On expired history or an invalidated Calendar sync token, append `--restart` **once** to the original command. Then repeat without that flag. A fresh scan marks each item seen and retires absent items only after the final page, including Gmail history catch-up. Restarting repeatedly discards progress. The fixed account and window survive backup and restore. A restore requires a new full scan.
- A page can contain up to 10 MiB of request JSON. Individual messages and events are limited to 500,000 bytes, with further [import limits](../README.md#import-and-retrieve). By default, an oversized or malformed item blocks its page. Gmail supports explicit deferral below.
- Original versions go into R2 before D1 commits the passages, visibility changes and cursor in one batch. A stale competing page fails. Retrying after a lost response reads the current checkpoint. Failed batches attempt to clean up staged objects. A process killed between stores can leave unindexed R2 data. Keep writers paused during backup and deletion.

## Deferred Gmail

Run `npm run setup` to apply migration 0007 before starting the local Worker. With the Gmail token file configured, add `--defer` to each page you want to process this way. A message that is too large, malformed or temporarily unreadable gets a slot in a local queue. The rest of the page, its checkpoint and those slots commit together. The CLI reports a deferred count. Inspect the queue without a Google connection.

```sh
npm run sync -- gmail --defer
npm run loom -- deferred
```

The owner sees a slot number, reason, number of unsuccessful attempts and last update time. D1 and new encrypted backups store the Gmail ID so the CLI can request that exact message again. The queue stores no MIME bodies. Protect these files as private mailbox metadata. A previously imported version remains visible when a replacement is deferred. Its text can be out of date.

Choose **one** of these actions for an actual slot. The examples use slot 3.

- `npm run sync -- gmail --retry 3` reads only that message after verifying the account. The standard 500,000-byte MIME limit applies.
- `npm run sync -- gmail --import 3` allows up to 4 MiB of UTF-8 MIME for this single message, including encoded attachments. Loom keeps the complete original and indexes the message text. Extraction and request limits still apply.
- `npm run loom -- forget-deferred 3` previews permanent local removal, including any previously imported versions and dependent answers. To confirm, repeat it with the returned confirmation as a final argument. This also excludes the item from later syncs. Nothing is deleted from Gmail.

A successful import or confirmed provider removal clears the slot. Another item failure updates it. Retries rotate the write ticket and leave the scan cursor alone. They report `more: false` for that one operation. Resume the main scan separately. A queue of 100 distinct items blocks any page that would overflow it. Resolve items and repeat the page. Authentication errors, rate limits, wrong message IDs, failed listings and storage errors still stop the page.

## Removal and erasure

A provider deletion, cancellation or move outside scope ends current visibility. The original, earlier searches via `asOf`, reviewed claims and previous conversations retain their history. To erase all versions, use [forget](forget.md) with the exact source key. This never alters Google.

Synced keys start with `loom-sync:` and contain the service and digests of the account and item IDs. Forgetting a synced record retains that key as a permanent exclusion, including in new backups. These digests can be linkable and are private metadata. A later list or history page can still reference the ID, but the CLI filters it before requesting the individual object. The Worker rechecks exclusions during import. A new provider ID, a separate manual copy or a backup made before erasure can reintroduce content.

Run `node --test test/{gmail,calendar,sync,backup}.test.mjs` to exercise the adapters, checkpoint protocol and recovery locally with synthetic data.
