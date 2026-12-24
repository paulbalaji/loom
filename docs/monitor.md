# Worker alerts

Use this check on the machine running the local Worker. Before upgrading, stop intake, let active work finish and stop the Worker. Apply migrations through [0012](../migrations/0012_tick_failures.sql) with `npm run setup` and restart with `npm run dev`. Run `npm run loom -- watch` in a separate private terminal for local ticks, or use your normal schedule. The first check alerts until a tick finishes.

```sh
node scripts/monitor.mjs --once
node scripts/monitor.mjs
```

The first command writes one JSON line and exits with 0 for a healthy sample or 1 for an alert. Invalid arguments exit with 2. The second checks immediately and then waits one minute after each check. Stop it with Ctrl+C.

Add `--cron` when the Worker should receive scheduled callbacks. For example, `node scripts/monitor.mjs --once --cron` requires a recent successful scheduled tick. Local `watch` and `npm run loom -- tick` use HTTP and cannot satisfy this extra check.

Each request has a ten-second timeout. The first line reports `ok` or `alert`. It reports changes in error classes or the number of exhausted jobs or uncertain replies. The same totals can hide a change in which messages are affected. Run `--once` for current counts. A `cleared` line means a valid sample has no active alerts. A failed job can expire or be forgotten. Check the private inbox before drawing conclusions about a specific message.

## Check indexing progress

Run `npm run loom -- indexing` to see how much work remains after an import, a model change or an outage. This owner-only `GET /ops/indexing` request counts current passages that lack the configured model's tag. It does not run a tick, call a model or read passage text into the Worker. The count can scan the archive, so the minute monitor skips it.

A result of `{"pending":33,"batches":3}` means three successful ticks could clear the current backlog at 16 passages per batch. New imports, overlapping ticks and failed calls can change that estimate. Two zeros mean the queue is empty. Two nulls mean embedding is disabled. The count does not validate stored vectors or model availability.

To catch up without running reminders or WhatsApp retries, give the Worker CLI a batch limit.

```sh
npm run loom -- index-batches 10
```

This sends up to ten sequential `POST /index` requests with the owner token. Each request sends up to 16 pending passages to the configured embedding model. The command stops on the first error or when it runs out of work. Earlier successful batches stay committed. After an interruption, check `indexing` again before resuming.

The result reports `indexed` passages, `batches` completed requests (including an empty check) and whether the last request saw `more` work. Concurrent imports can change that answer. Avoid overlapping runs with another indexer, including a scheduled tick, since both can embed the same passages. Manual indexing leaves tick health unchanged. Check the next scheduled result separately.

## Respond to an alert

| Error class | Meaning and next check |
| --- | --- |
| `config`, `auth` | Check that the owner token is available and matches the running Worker. Keep it out of logs. |
| `unreachable`, `timeout`, `http`, `invalid` | Verify the process on port 8787, migrations and Worker revision. Check the next sample before assuming the queue is healthy. |
| `tick` | No completed tick, or the latest result is at least five minutes old. Check the local watch loop or schedule. The monitor itself never triggers work. |
| `cron` | No scheduled tick succeeded in the last five minutes. Check the cron trigger, handler duration and any stage failure. |
| `reminders` | The tick failed while marking due reminders. Check D1 availability and migrations. |
| `whatsapp` | Maintenance failed during expiry or retry processing. Check D1 and R2. Individual draft failures follow their own retry policy. |
| `indexing` | The embedding batch failed. Check the configured model, its endpoint and D1. After fixing the cause, run a tick and verify semantic search. |
| `exhausted` | A job used all five attempts. Review the affected jobs with `npm run loom -- inbox` in a private terminal. See [retry and expiry rules](architecture.md#intake-and-retries). |
| `overdue` | A job has been eligible for five minutes. Check the tick schedule, backlog and original phone, owner and model settings. |
| `cleanup` | A job expired at least five minutes ago and remains in D1. Check the schedule and R2 availability. |
| `uncertain` | A reply is `unknown`, or has been `sending` for at least a minute or since before the upgrade. Reconcile with the provider manually. Never resend automatically. |

## Acknowledge an uncertain reply

Run `npm run loom -- inbox` in a private terminal. Check the exact recipient, body and provider records before acting. After manual review, run `npm run loom -- ack-reply <id>` with that reply's inbox ID. This records the review and removes the alert for that reply. It preserves the original send state. It never sends a message or claims delivery.

An `acknowledged` result of `false` means nothing changed. Check the inbox again. Pending drafts, recent send attempts and previously acknowledged replies cannot be acknowledged. A late send failure may reopen an alert. After a [restore](backup.md), every reply except those recorded as sent needs a fresh review, including old pending drafts.

## Access and retention

The process reads `LOOM_TOKEN` from the environment or the repository's `.dev.vars`. Use a trusted host because the token grants full owner access. The only request is `GET http://127.0.0.1:8787/ops`. The reader token cannot access it. The query checks all WhatsApp configurations and leaves reminders, jobs and approvals untouched.

The output includes UTC time, route, probe duration in milliseconds, state and fixed error classes. Valid samples include `queued` and `exhausted` counts for unexpired work, `uncertain` replies, and the oldest delays since eligibility and expiry in seconds. The delay starts when a job becomes due, including after backoff or lease expiry.

D1 keeps one row with run and failure counters, the latest completion time, the last successful scheduled completion time and the failing stage. `tickAgeSeconds` includes failed completions. `cronAgeSeconds` tracks successful scheduled completions only. Both are null before the first corresponding result. `tickFailure` names the stage of the newest completed run by start order, or is null. A late run cannot replace a newer result. [Restore](backup.md) starts fresh.

The continuous monitor compares `reminderFailures`, `whatsappFailures` and `indexingFailures` across valid samples. These count failed ticks by stage, including late failures. If indexing fails once and recovers before the next poll, a healthy sample prints `cleared` with `"failuresSinceLastCheck":{"indexing":1}`. An ongoing failure in the same stage stays quiet. An unreachable probe leaves the previous counts intact. The first valid sample, a decrease in any counter and each `--once` invocation establish a fresh baseline.

A process killed before it records a result or a failed D1 status write can leave a gap in the counters. Check tick freshness separately. A tick with no eligible passages or with embeddings disabled can succeed without contacting a model. A healthy sample cannot verify that all passages are indexed or that a provider is reachable.

The monitor keeps the previous alert classes and counts in memory until exit. D1 retains cumulative counts until the store is reset. There is no per-event history. It sends no external notifications and creates no log file. Terminal scrollback and any redirected output can reveal activity. Restrict access and clear those copies after the drill.

## Local drill

Run `node --test test/index-recovery.test.mjs` to check that a failed embedding request leaves all 33 eligible passages pending. Three scheduled callbacks drain the backlog and a semantic query verifies retrieval from the final batch.

Run `node scripts/bench-whatsapp.mjs` for two bursts of 24 simultaneous deliveries, each with 12 distinct messages sent twice. The second burst fails five model reviews. The drill uses disposable local storage and stubbed model responses. It checks that each message produces exactly one pending draft. Nothing is sent to WhatsApp.

By default the drill makes retries eligible immediately. Add `--realtime` to preserve the retry deadlines and wait one minute before each of two local callbacks. Both modes dispatch the callbacks manually. The output reports the slowest acknowledgement, elapsed time until the inbox shows all drafts, the oldest pending wait since acknowledgement and the oldest eligible delay before each callback. Model calls per distinct message include proposals, reviews and retries. These timings include local polling and exclude real provider latency.

With a disposable archive and no external integrations, run `npm run loom -- tick` once and start the continuous monitor without `--cron`. Once it prints `ok`, stop the development server for one poll. Confirm the terminal shows `unreachable`. Restart the server, run a tick and check for `cleared`. Verify that only aggregate data appeared. This tests the local terminal path. [Production alert delivery](https://github.com/paulbalaji/loom/issues/72) still needs a separate check.
