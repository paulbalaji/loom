# Loom

[loom.party](https://loom.party) · [Architecture](docs/architecture.md) · [Issues](https://github.com/paulbalaji/loom/issues)

Loom is a single-owner memory service for personal records. Import an original once, search it by text, person or time, and follow a citation back to the exact version that supplied it. Chat models and interfaces can change without rebuilding the archive.

**Local prototype. Use synthetic data while testing.** The default setup runs a Cloudflare Worker, D1 and R2 on your machine. It needs no cloud account or model. The local files contain readable personal information. Review [backup and recovery](docs/backup.md) and [source deletion](docs/forget.md) before importing records.

Prefer a standalone local backend? The [Zig service](docs/native-service.md) stores notes, documents and [WhatsApp text exports](docs/native-service.md#import-a-whatsapp-text-export) in its own SQLite archive. It supports [read-only questions with citations](docs/native-service.md#read-only-questions), [historical answers](docs/native-service.md#ask-about-an-earlier-date), [opt-in saved conversations](docs/native-service.md#saved-conversations) with [follow-up questions](docs/native-service.md#resolve-a-follow-up) and [evidence inspection](docs/native-service.md#inspect-a-saved-answer), keyword and optional local vector search, [exact Gmail and Calendar originals from synthetic files](docs/native-service.md#import-original-gmail-and-calendar-records), historical citations, [reviewed relationships](docs/native-service.md#review-relationships), daily briefings, a read-only MCP tool and a [local workspace](docs/native-service.md#access) for search, original inspection, relationship review and confirmed erasure. Use the [native backup commands](docs/native-service.md#backup-and-restore) for this archive.

The native CLI accepts [oMLX on Apple Silicon](docs/native-service.md#omlx-on-apple-silicon) or Ollama for optional generation and embeddings. With neither selected it returns excerpts.

## Try the Worker

Use Node 26.1 or newer. From the repository root, run these commands and accept the local migration prompt.

```sh
npm ci
npm run setup
npm run dev
```

In a second terminal, save a note and ask about it.

```sh
npm run loom -- remember ticket 'The copper telescope is in locker 42.'
npm run loom -- ask 'Where is the telescope?'
npm run loom -- search telescope '{"kind":"note"}'
```

The default answer quotes the matching passage. Each citation contains a `source_id` and zero-based passage `ordinal`. Run `npm run loom -- source <source_id>` to retrieve the original. Stop and restart the Worker to verify persistence.

Setup creates two random credentials in a gitignored `.dev.vars` and preserves existing files. The CLI connects to `127.0.0.1:8787`. Keep this port local. Data lives under `.wrangler/state`. Store import files outside the checkout or in the ignored `private/` directory. CLI arguments may remain in shell history.

## Import and retrieve

```sh
npm run loom -- import document private/notes.md '{"key":"trip/notes","entities":["Ada"]}'
npm run loom -- import email private/message.eml
npm run loom -- import calendar private/events.ics
npm run loom -- import whatsapp private/export.txt '{"dateOrder":"DMY","offset":"+01:00"}'
npm run loom -- identity ada@example.test Ada
npm run loom -- search '' '{"entity":"ada@example.test","from":"2025-02-14T00:00:00Z","until":"2025-02-15T00:00:00Z"}'
```

Use a stable, unique key within each kind. File imports default to the basename. Changing content under the same key replaces the whole visible version. Old originals remain readable by ID. An identical replay has no effect, even after replacement. For a deliberate reversion, include a new observation time in `at`.

- Text, Markdown, notes and `silvergrain` accept UTF-8 text and optional `title`, `at`, `until` and `entities`. Silvergrain is a text input shape for a future adapter.
- Email accepts a single UTF-8 MIME message. Attachments remain in the original. Calendar accepts non-recurring VEVENTs with UTC times, embedded zones or all-day dates. Expand recurrence before importing.
- WhatsApp accepts common bracketed and unbracketed slash or dot dates and multiline text. Supply `DMY` or `MDY` and the actual offset. Split at daylight saving changes and use distinct keys. Two-digit years mean 2000 through 2099.
- Split large files into uniquely keyed pieces. Limits include 1 MiB of request JSON, 500,000 UTF-16 code units of raw text, 2,000 passages and 1.5 MB of extracted JSON per import.

Search combines optional `q`, `entity`, `kind`, `from` (inclusive), `until` (exclusive), `asOf` and `limit` (1 to 20). Event times use ISO 8601 with a zone. `asOf` selects the version visible at an earlier ingestion time. Identity mappings apply at query time, including to historical searches. Only link aliases you have confirmed.

## Read-only sync

The [local sync prototype](docs/sync.md) imports one page at a time from Gmail or a primary Google Calendar. Each service needs a separate, short-lived read-only token. Sync is off by default. Synthetic tests cover interruptions, cancellations, replay and erasure. For Gmail, [defer failed messages](docs/sync.md#deferred-gmail) to a private queue and retry or import one larger original separately.

## Try the hybrid search experiment

With [Zig and SQLite headers](docs/native.md#reproduce) installed, run a read-only hybrid search against a disposable sample archive.

```sh
npm run demo:search -- '{"q":"cycling","entity":"Ada"}'
```

Zig scores embeddings and combines the text and vector rankings. SQLite applies filters and loads the matching passages. The demo verifies the original behind each citation, prints the hits and removes its temporary archive. Its synthetic vectors exercise ranking behavior. Use the [full search benchmark](docs/search-backends.md) to compare it with the Worker. The [archive update experiment](docs/archive-updates.md) compares three vector layouts and tests what happens when a note changes or disappears during search. The [model migration prototype](docs/model-migration.md) keeps the previous index searchable while its replacement builds.

## Review claims

Use the owner-only [claims ledger](docs/claims.md) to submit an interpretation of a specific passage, compare it with the original, and approve, correct or reject it. Query earlier decisions with `asOf`. Review keeps conflicting proposals and revision history separate from raw search, chat and MCP.

## Backup and deletion

Stop all writers before creating an [encrypted offline backup](docs/backup.md). Test the restore in a fresh checkout. The archive excludes credentials and cached embeddings. Local working data is still readable on disk.

To preview deleting all revisions of the example note and its dependent answers, run `npm run loom -- forget note ticket`. Review the counts before repeating with the returned confirmation. Independent questions and backups remain. See [deletion scope and retries](docs/forget.md). If an import was interrupted before its database commit, [preview unreferenced originals offline](docs/reconcile.md). Removal requires a separate confirmation.

## Chat and semantic search

The default `extract` provider works offline. Owner messages become searchable across threads. Threads select recent conversation history and share the same memory. Chat returns a `status`, a human-readable `answer` and a list of `citations`.

| Status | Meaning |
| --- | --- |
| `excerpts` | Related source passages from offline search. They may leave the question unanswered. |
| `answered` | A model proposed an answer with exact quotes and accepted it in a separate support check. Check the quoted text yourself. The same model can make the same mistake twice. |
| `insufficient` | Loom withheld the answer. The `reason` field explains why. Raw results remain available through `search`. |

`no_hits` means search returned nothing. The model can decline to propose an answer (`declined`) or reject one during review (`rejected`). Treat `invalid_proposal`, `invalid_quote` and `invalid_verdict` as model output failures when [measuring answer quality](docs/retrieval.md#held-out-answer-quality). Loom returns no proposed text or citations in these cases.

With a model selected, Loom makes up to two generation requests. It checks each quote against the referenced passage before asking the same model to review the answer without conversation history. If an answer introduces a number in digits absent from the quotes, Loom returns `unsupported_number` before review. This literal check can withhold reformatted numbers. It cannot verify units, numbers written in words or whether a cited figure answers the question. No chat model runs when retrieval is empty. Transport errors still surface as errors.

- For local generation, set `OLLAMA_CHAT_MODEL` in `.dev.vars` to an installed local [Ollama model](https://docs.ollama.com/api/chat). Restart the Worker and run `npm run loom -- ask 'Where is the telescope?' '{"provider":"ollama","thread":"trip"}'`.
- For semantic search, set `OLLAMA_EMBED_MODEL` to a local [embedding model](https://docs.ollama.com/api/embed) and restart the Worker. The local runtime uses port 11434 on loopback. Enabling this processes all current passages and text queries. Check progress with `npm run loom -- indexing`. To [catch up](docs/monitor.md#check-indexing-progress) by up to 10 batches, run `npm run loom -- index-batches 10`. Search falls back to full text if embeddings fail.
- To use [Anthropic](https://platform.claude.com/docs/en/api/messages/create), set `ANTHROPIC_API_KEY` and `ANTHROPIC_MODEL` and select `"provider":"anthropic"` per request. This sends the question, up to five retrieved passages and up to four previous turns in that thread to Anthropic. The second request includes the question, evidence, proposed answer and selected quotes. Leave it disabled for local-only use.

## Reminders and actions

The Zig service has its own [owner-only reminder inbox](docs/native-service.md#local-reminders). Use `npm run loom:native -- inbox` to catch up after downtime. After a calendar import, [review changed invitations](docs/native-service.md#review-calendar-changes) with `npm run loom:native -- reminder-changes`. The following commands use the Worker.

```sh
npm run loom -- remind 2030-05-01T09:00:00Z 'Collect telescope'
npm run loom -- inbox
npm run loom -- watch
```

`watch` polls every minute, prints newly seen inbox items to that terminal and processes an embedding batch. The local development server needs this loop or manual ticks for periodic work. Reading the inbox also checks due reminders. Use `ack <id>` to dismiss one. A restart can show unacknowledged reminders again.

The optional WhatsApp adapter saves signed owner texts in D1 before acknowledging them. It drafts replies in the background using local retrieval or Ollama. Check `inbox` for queued messages and drafts. Sending requires `approve <id>`. Each draft has a fresh approval ID, including after a replay. Review the exact body and recipient in the inbox. The adapter is disabled by default. See [eligibility and configuration](docs/architecture.md#whatsapp) before considering a live connection.

For [local operator alerts](docs/monitor.md), run `node scripts/monitor.mjs` in a separate terminal. Use `--once` for a single check. The monitor checks completed ticks, indexing failures and aggregate queue health without processing jobs or printing messages. Add `--cron` to require successful scheduled ticks independently of manual runs.

## Other clients

Use JSON over HTTP with `Authorization: Bearer <LOOM_TOKEN>`. POST routes require `Content-Type: application/json`. The separate `LOOM_READ_TOKEN` only authorizes `POST /search`. Keep both secret. Search alone can disclose the entire indexed archive.

| Route | Input |
| --- | --- |
| POST /sync/status, /sync/check, /sync/page, /sync/deferred | Owner-only [sync protocol](docs/sync.md) used by the CLI |
| POST /sources | `{kind,key,raw,...metadata}` |
| GET /sources/:id | Original and version metadata |
| POST /forget | Preview with `{kind,key}` or `{slot}` for deferred mail. Repeat with `confirm` to erase. |
| POST /search | Search fields above, or `{}` for recent passages |
| POST /chat | `{message,thread?,provider?}` |
| POST /claims | `{source_id,ordinal,text,model,from,until?}` |
| POST /claims/review | `{id,revision,action}`, plus replacement text and validity for a correction |
| POST /claims/search | [Claim filters](docs/claims.md), defaulting to approved records |
| POST /identity | `{entity,aliases}` |
| POST /reminders | `{body,due}` |
| POST /tick | `{}` |
| POST /index | `{}` processes one embedding batch only and returns `indexed` and `more` |
| GET /inbox | Outstanding reminders, reply drafts and queued WhatsApp jobs |
| GET /ops | Owner-only [tick, indexing and queue health](docs/monitor.md) |
| GET /ops/indexing | Owner-only [pending passages and batches](docs/monitor.md#check-indexing-progress) via `npm run loom -- indexing` |
| POST /ack-reply | `{id}` after [manual reconciliation](docs/monitor.md#acknowledge-an-uncertain-reply) of an uncertain send |
| POST /ack, POST /approve | `{id}` for a reminder or draft respectively |

For MCP, configure a trusted stdio client with command `node` and argument `/absolute/path/to/loom/scripts/mcp.mjs`. The Worker must be running. The server exposes only `search_memory`. The client may forward results to its own model provider. For isolation, pass only the read token via the environment and run the adapter without filesystem access to owner credentials or the database.

## Development

Run `npm run check`, `npm test` and `npm run build`. The check runs TypeScript 7, Oxlint and Oxfmt. Use `npm run format` to apply formatting. Keep [Node](.node-version) and [Zig](.zig-version) on their latest stable releases and verify both native test suites when updating the pins. CI reads the same files. See the [retrieval evaluation](docs/retrieval.md) for the optional local embedding comparison. The [native Zig experiment](docs/native.md) benchmarks SQLite vector ranking with `npm run bench:native`. The Worker runs without a Zig installation. Tests use Miniflare with real local D1 and R2 bindings, synthetic data and intercepted provider requests. Build runs a Wrangler dry run. No deploy step is configured.

The public [website](website/public/) is a separate static deployment. For resize checks, run `npx playwright install --only-shell chromium webkit` once and then `npm run test:layout`. Preview it with `npx wrangler dev --local --config website/wrangler.jsonc`. Only the files under `website/public/` are served. The site has no backend bindings. A separate [HTTP-only route](website/redirect.jsonc) upgrades requests on the apex to HTTPS. The redirect Worker runs only on plain HTTP. Deploy these two configurations independently with `npx wrangler deploy --config website/wrangler.jsonc` and `npx wrangler deploy --config website/redirect.jsonc` after verifying your zone.

[MIT license](LICENSE)
