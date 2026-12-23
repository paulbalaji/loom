# Worker alerts

Use this check on the machine running the local Worker. Before upgrading, stop the Worker and let active sends finish. Apply [migration 0010](../migrations/0010_reply_attempts.sql) with `npm run setup` and restart with `npm run dev`. Keep `watch` or your normal tick schedule running separately.

```sh
node scripts/monitor.mjs --once
node scripts/monitor.mjs
```

The first command writes one JSON line and exits with 0 for a healthy sample or 1 for an alert. Invalid arguments exit with 2. The second checks immediately and then waits one minute after each check. Stop it with Ctrl+C.

Each request has a ten-second timeout. The first line reports `ok` or `alert`. The monitor prints again when the set of error classes changes. It suppresses repeated alerts even if counts rise. Run `--once` for current counts. A `cleared` line means a valid sample has no active alerts. A failed job can expire or be forgotten. Check the private inbox before drawing conclusions about a specific message.

## Respond to an alert

| Error class | Meaning and next check |
| --- | --- |
| `config`, `auth` | Check that the owner token is available and matches the running Worker. Keep it out of logs. |
| `unreachable`, `timeout`, `http`, `invalid` | Verify the process on port 8787, migrations and Worker revision. Check the next sample before assuming the queue is healthy. |
| `exhausted` | A job used all five attempts. Review the affected jobs with `npm run loom -- inbox` in a private terminal. See [retry and expiry rules](architecture.md#intake-and-retries). |
| `overdue` | A job has been eligible for five minutes. Check the tick schedule, backlog and original phone, owner and model settings. |
| `cleanup` | A job expired at least five minutes ago and remains in D1. Check the schedule and R2 availability. |
| `uncertain` | A reply is `unknown`, or has been `sending` for at least a minute or since before the upgrade. Reconcile with the provider manually. Never resend automatically. |

## Access and retention

The process reads `LOOM_TOKEN` from the environment or the repository's `.dev.vars`. Use a trusted host because the token grants full owner access. The only request is `GET http://127.0.0.1:8787/ops`. The reader token cannot access it. The query checks all WhatsApp configurations and leaves reminders, jobs and approvals untouched.

The output includes UTC time, route, probe duration in milliseconds, state and fixed error classes. Valid samples include `queued` and `exhausted` counts for unexpired work, `uncertain` replies, and the oldest delays since eligibility and expiry in seconds. The delay starts when a job becomes due, including after backoff or lease expiry. A quiet queue cannot establish that the scheduler, models, indexing or provider are working.

The monitor keeps the previous alert classes in memory until exit. It sends no external notifications and creates no log file. Terminal scrollback and any redirected output can reveal activity. Restrict access and clear those copies after the drill.

## Local drill

With a disposable archive and no external integrations, start the continuous monitor. Once it prints `ok`, stop the development server for one poll. Confirm the terminal shows `unreachable`. Restart the server and check for `cleared`. Verify that only aggregate data appeared. This tests the local terminal path. [Production alert delivery](https://github.com/paulbalaji/loom/issues/72) still needs a separate check.
