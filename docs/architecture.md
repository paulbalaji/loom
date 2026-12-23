# Memory architecture

## Local service

The [standalone Zig backend](native-service.md) runs the storage, indexing and HTTP request path in one process. Its SQLite archive is independent of D1 and R2. Node launches the binary and supplies CLI and MCP clients. The Worker remains available for connectors, claims, model calls and delivery experiments.

## Worker design

Start with one owner and a small archive. Keep a stable HTTP contract around original records, derived passages and source-backed chat. A model receives a bounded selection from memory. It cannot grant permissions, invoke the send endpoint or promote its own output into evidence.

| Cloudflare component | Decision | Reason |
| --- | --- | --- |
| [Workers](https://developers.cloudflare.com/workers/configuration/cron-triggers/) | Use locally | HTTP and the scheduled handler share a TypeScript implementation. A one-minute UTC cron is configured for a future deployment. |
| [D1](https://developers.cloudflare.com/d1/sql-api/sql-statements/) | Use locally | SQLite FTS5 handles lexical queries. A [transactional batch](https://developers.cloudflare.com/d1/worker-api/d1-database/) updates version visibility, inserts passages and runs index triggers. |
| [R2](https://developers.cloudflare.com/r2/reference/consistency/) | Use locally | Strong read-after-write consistency lets Loom store an original before publishing its reference. Keep the bucket private. |
| [Queues](https://developers.cloudflare.com/queues/reference/delivery-guarantees/) | Defer | D1 holds pending WhatsApp messages and lets the Worker commit each draft and remove its job in one transaction. Revisit Queues for larger imports. |
| [Vectorize](https://developers.cloudflare.com/vectorize/reference/client-api/) | Benchmark only | The [synthetic comparison](retrieval.md#vectorize-comparison) found no hybrid recall gain. Filtering after a global top 100 can omit the only eligible passage. Keep local filter-first search and recheck candidate IDs against D1. |
| [Durable Objects](https://developers.cloudflare.com/durable-objects/api/alarms/) | Defer | D1 conditional updates handle draft approval. Consider a per-owner coordinator for ordering or finer reminder timing. One alarm per object means scheduling the next due item and handling retries. |

## Memory lifecycle

1. Validate a source envelope, parse it into dated records and split long text into 1,200 character passages with 100 characters of overlap. Store the validated envelope, including the original UTF-8 string, under its SHA-256 digest in R2. Raw text survives parser transformations. The digest identifies content and metadata, including the logical key.
2. In D1 supersede the previous version of the same kind and key only for a new digest. Store the observation interval independently of the ingestion timestamp. Calendar entries can overlap a query window. Undated text defaults to import time. Source versions follow import order. A previously unseen but stale upstream revision still needs connector-specific ordering checks.
3. The stores have no shared transaction. An interrupted import can leave an unreferenced object. Retrying a manual import with the same envelope reuses it. A [sync page](sync.md) assigns a fresh observation ID when bytes change or an archived item returns, so interrupted syncs can leave separate orphan objects. The [offline cleanup command](reconcile.md) requires a preview and confirmation. The original endpoint checks the digest. Conversation storage and reply drafting follow source ingestion in a second batch. A failure there may leave only the question indexed.
4. Filter by time, source and explicit alias mapping. Full-text search ranks up to 50 passages using BM25. Optional local embeddings are processed in batches of 16. New vectors use [packed Float64 data](retrieval.md#packed-worker-embeddings). The optional [Zig search backend](search-backends.md) runs on synthetic SQLite archives. The [update experiment](archive-updates.md) favors a separate embeddings table in the same file for local development. The Worker and the prototype share search filters, tokenization and lexical ordering. Query-time cosine similarity scans eligible vectors for that model in pages of 128, keeps the top 50 scores at or above 0.5 and checks visibility again when fetching text. [Local measurements](retrieval.md#older-passages) cover a 640-passage archive. Fuse both rankings by reciprocal rank and downweight prior questions. These are prototype heuristics. [Measure recall](https://github.com/paulbalaji/loom/issues/2) before scaling.
5. Keep the ordered input references on the stored turn for deletion, including uncited context. Return only the selected evidence in a generated answer. Check each quote against the original passage title or body, then ask the same provider whether the quoted evidence supports the answer in context. A failed check yields an insufficient-evidence response. Both calls can share the same reasoning errors. Model outputs only reappear as thread history. [Claim proposals](claims.md) live in a separate ledger. Each revision cites a specific passage and records the supplied model name, review status and validity interval. Source deletion removes linked claims. The ledger does not participate in retrieval for chat.

## Local sync

The CLI checks the selected Google account, reads a page of IDs and filters previously erased items locally before fetching current records. The Worker reserves the `loom-sync:` key prefix for provider records. It stores each changed original in R2, then writes the source versions, passages, full-scan markers and new cursor in a single D1 batch. A conditional ticket update rejects a competing page. A completed full scan retires absent records for that one service and account. Incremental pages retire only explicit removals. See [recovery and limits](sync.md).

## WhatsApp

Check [Meta's Business Solution Terms](https://www.whatsapp.com/legal/business-solution-terms/) and the [messaging policy](https://business.whatsapp.com/policy) before connecting. The terms restrict assistants whose primary function is general-purpose AI, with exceptions tied to region. A private use case does not establish eligibility. This adapter has only been exercised with synthetic traffic. The local HTTP API works independently.

- The disabled-by-default `/whatsapp` route needs `WA_VERIFY_TOKEN`, `WA_APP_SECRET`, `WA_PHONE_ID` and `WA_OWNER` (exact sender ID). GET handles the subscription challenge. POST checks the [signed body](https://developers.facebook.com/docs/graph-api/webhooks/getting-started), receiving number and sender. Only recent text messages are handled. The message ID is the logical source key.
- To enable [sends](https://www.postman.com/meta/whatsapp-business-platform/request/8gvd47s/send-text-message), configure `WA_GRAPH_VERSION` and `WA_ACCESS_TOKEN` separately. Each draft gets its own random approval ID, independent of the message ID. An owner request claims one unexpired, pending draft and sends that stored body to the configured owner. Drafts expire after 23 hours. This margin does not establish platform compliance.
- A successful HTTP response means the API accepted the request. Delivery receipts are pending work. An uncertain result remains `unknown` or `sending` for manual reconciliation. Do not resend automatically.
- A future deployment should expose only the webhook route publicly and isolate the owner API behind private access. Keep verification query strings out of logs. See [channel validation](https://github.com/paulbalaji/loom/issues/4).

### Intake and retries

Stop incoming deliveries, let existing attempts finish and stop the old Worker and scheduler before applying [migration 0009](../migrations/0009_whatsapp_jobs.sql). It drops the temporary claims table. For local development use `npm run setup`. The standalone Zig archive is unchanged.

For an eligible text, HTTP 200 means D1 accepted the work or already knows the message ID. The Worker saves the eligible messages in one transaction before starting retrieval. A failed batch returns an error so the sender can retry. Copies with different timestamps share a job. Once committed, the turn suppresses later copies until erased. Separate messages can finish out of order.

The pending row contains readable text, the provider ID and timing data. It stays out of search and model history. The Worker starts up to four new jobs per request with [waitUntil](https://developers.cloudflare.com/workers/runtime-apis/context/). Background HTTP work can be cancelled 30 seconds after the response. The minute schedule or `npm run loom -- tick` processes up to four due jobs, including interrupted attempts after their two-minute leases expire. Locally, run `npm run loom -- watch` for regular ticks. Retries require the webhook to be enabled with the original owner, phone ID and Ollama model names.

A failed attempt waits at least 1, 2, 4 or 8 minutes before retrying. After five attempts Loom stops trying. Run `npm run loom -- inbox` to see the full unexpired count in `queue.total` and how many have run out of attempts in `queue.exhausted`. The fifth attempt can still finish while it holds a live lease. The `queued` list shows up to 100 jobs, exhausted first, then by earliest expiry within each group. Each entry shows its message ID, attempt count, availability and expiry in Unix seconds.

A tick removes expired jobs after any active lease ends, even with WhatsApp disabled. Until a tick runs, expired text may remain on disk. The 23-hour window for both intake and approval starts at the original message timestamp.

A retry may repeat inference. Only the current attempt can publish its source, passages, turn and pending draft and remove the job in one D1 transaction. R2 writes are separate. Expiry and [forget](forget.md) clean up staged originals. Use [offline reconciliation](reconcile.md) for leftovers after an interruption. A replay after erasure needs fresh approval before sending.

## Before real use

Keep original files independently backed up. Historical versions, generated answers and indexed messages persist until explicitly removed. [Encrypted offline backups](backup.md) can restore a small local archive. The working state stays readable on disk. [Source deletion](forget.md) covers linked turns and drafts, with retryable original cleanup. It cannot revoke external copies or sanitize storage media. There is no multi-user isolation. Do not publish local state, credentials or personal fixtures. Treat imported content and model output as untrusted. Only enable model endpoints and MCP clients allowed to see the selected data.

Rehearse recovery and deletion on disposable records before [live sync](https://github.com/paulbalaji/loom/issues/15). For a remote pilot, provision separate D1 and private R2 resources, apply migrations, inject secrets, restrict ingress, establish retention and review logs. Use a reachable approved model service. A deployed Worker cannot use the development machine's loopback Ollama endpoint. Test with synthetic data first.
