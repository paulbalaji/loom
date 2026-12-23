# Local Zig service

Use synthetic data. The native service keeps a separate, readable SQLite archive on this computer. No cloud account or model is required. Search and indexing can optionally use a local embedding model. The native connector accepts synthetic pages from files and has no live account access.

## Start

On macOS or Linux install the [native prerequisites](native.md#reproduce) including SQLite 3.41 or later with FTS5. Before upgrading an existing installation, [back up](#backup-and-restore) the old archive with the new tools. First startup upgrades schemas 1 through 9 to schema 10 in one transaction. Older binaries cannot open schema 10. Subjects saved before schema 7 remain unconfirmed. Run these commands from the checkout.

```sh
npm ci
npm run build:service
npm run dev:native -- --workspace
```

Omit `-- --workspace` for API only. The launcher creates `private/native/` (0700), generates distinct owner and search credentials (0600) on first use and replaces itself with `dist/loomd`. Zig listens on `127.0.0.1:8788`. Use the exact address it prints. Stop with Ctrl+C and run the same command to reopen the archive. Keep one service per archive.

Set `LOOM_NATIVE_DIR` and `LOOM_NATIVE_PORT` in each terminal to change the directory and port. Choose a private directory outside cloud sync. The launcher never loads Worker credentials.

## Try the CLI

In another terminal, create a dated note, assign an alias, then search and request a daily briefing.

```sh
npm run loom:native -- remember locker 'The telescope is in locker 42.' '{"at":"2026-03-29T14:00:00Z","entities":["A. Reed"]}'
npm run loom:native -- identity Ada 'A. Reed'
npm run loom:native -- search telescope '{"entity":"Ada"}'
npm run loom:native -- ask 'Where is the telescope?'
npm run loom:native -- briefing 2026-03-29 Europe/London
```

Use `npm run loom:native -- source SOURCE_ID` with a hit's `source_id` to verify and retrieve the original. Edit a note by reusing its key. Run `npm run loom:native -- versions note locker` to [find the earlier revision](#source-history) and ask what it said. A replay of an already recorded version leaves the current version in place.

Import a UTF-8 file with `npm run loom:native -- import document ./sample.txt '{"key":"sample"}'`. The default key is the filename. Choose distinct keys for files with the same name. Shell history can retain command arguments.

To erase every version of the example note, preview with `npm run loom:native -- forget note locker`. Check the version, relationship and saved turn counts before repeating the command with the returned `confirm` value as a final argument. Changes to the affected versions, relationships or saved turns invalidate the preview. Erasure removes originals, versions, passages, cited relationships, dependent turns and index entries logically. Aliases are independent. Disk pages, journals and external copies may retain text. An explicit reimport can recreate the note.

## Import a WhatsApp text export

Save a synthetic UTF-8 export under `private/`. This example imports a British summer date with a fixed offset and searches by sender and UTC time.

```sh
printf '%s\n' '[03/07/26, 13:10] Ada: Bring the telescope' '[03/07/26, 13:11] Lee: See you there' > private/sky-demo.txt
npm run loom:native -- import whatsapp private/sky-demo.txt '{"key":"sky-demo","dateOrder":"DMY","offset":"+01:00"}'
npm run loom:native -- search telescope '{"kind":"whatsapp","entity":"Ada","from":"2026-07-03T12:00:00Z","until":"2026-07-03T13:00:00Z"}'
```

Use `DMY` or `MDY` and the numeric offset that applied when the messages were written. Split an export at offset changes and give each part a distinct key. The parser accepts slash or dot dates, optional brackets, 12 or 24 hour clocks and multiline messages. Two-digit years mean 2000 through 2099. A line starting with a supported message header begins a new message even inside pasted text. Check the original before relying on an inferred sender.

The original retains the export text, line endings and date settings. Derived passages carry UTC message times, sender labels and any supplied entities. Long messages produce overlapping passages with separate ordinals. A daily briefing cites the first matching message per export. Reusing a key replaces the whole visible export. Confirmed erasure covers the entire export history.

The limits are 500,000 UTF-8 bytes of raw text, 2,000 passages and 1,500,000 bytes of derived JSON per import. Split larger files at message boundaries. Media files are excluded. This workflow is offline and requires no WhatsApp account connection.

## Review relationships

Use the owner CLI to link two people, organizations or events. Give each participant a stable, case-sensitive ID such as `person:ada-reed`, `organization:studio` or `event:spring-meetup`. Use letters, digits, dots, underscores and hyphens after the prefix. Two people named Ada can have different IDs. Passage search aliases never merge these IDs.

Here is a complete example using a synthetic note and the JSON files expected by the CLI. Save the example files in a private directory. Run this command and copy its returned `id` into `proposal.json`.

```sh
npm run loom:native -- remember visit 'Ada Reed attended the spring meetup on 29 March 2026 from 10 to 11 UTC.'
```

```json
{
  "source_id": "REPLACE_WITH_NOTE_ID",
  "ordinal": 0,
  "subject_id": "person:ada-reed",
  "subject": "Ada Reed",
  "relation": "attended",
  "object_id": "event:spring-meetup",
  "object": "Spring meetup",
  "valid_from": "2026-03-29T10:00:00Z",
  "valid_until": "2026-03-29T11:00:00Z"
}
```

```sh
npm run loom:native -- relationship-propose proposal.json
printf '%s\n' '{"status":"pending"}' > pending.json
npm run loom:native -- relationships pending.json
```

To review this proposal in the [private workspace](#access), open **Relationships** with `manage.token`. Check the pending claim against its cited passage, including both participant IDs and the validity dates. **View original** opens the exact source version. Return to the list and choose **Approve**, **Reject** or **Correct**. Confirm your decision separately. A correction stays pending until you approve it. To withdraw an approval, choose **Approved** in the status menu, then **Revoke** and confirm.

If the source or revision changed, review the refreshed list. After an interrupted request, check the status before trying again. A decision may already have been saved.

Choose **History** to compare the revisions of one relationship, newest first. Each row shows what was recorded at that time, when the relationship applied and the passage supporting it. History is read-only. Go back to the list to act on the current revision.

For CLI approval, put the relationship ID and exact revision you reviewed in `decision.json`. Skip this step if you approved the proposal in the workspace.

```json
{"id":"REPLACE_WITH_RELATIONSHIP_ID","revision":1,"action":"approve"}
```

```sh
npm run loom:native -- relationship-review decision.json
printf '%s\n' '{"entity":"person:ada-reed","at":"2026-03-29T10:30:00Z"}' > query.json
npm run loom:native -- relationships query.json
```

- `at` filters when the relationship held. The start is inclusive and the optional end is exclusive. Omit `at` to include every validity period.
- `asOf` selects the review and source versions known at that UTC instant. A superseded source stops supporting current links. Use a prior `recorded_at` to inspect earlier decisions.
- Each decision appends a revision. Approve or reject a pending proposal, or revoke an approval. To correct a link, use `action: "correct"` with the latest ID and revision and all replacement fields from `subject_id` onward. A correction needs fresh approval. Revocation is final. To change evidence, propose a new link.
- The default query returns approved links. Specify `status` to inspect pending, rejected or revoked links. A stale review returns HTTP 409. Read the latest decision before retrying.

To read the same history from the CLI, save the relationship ID from the proposal receipt in `history.json` as `{"id":"REPLACE_WITH_RELATIONSHIP_ID"}`. Run `npm run loom:native -- relationship-history history.json`. For older revisions add the returned `next` number as `revision` in the file and repeat. A null `next` ends the history.

Replacing an original removes its relationships from the current workspace list. You can still inspect their history by ID from the CLI. Confirmed erasure removes the entire history associated with that source.

## Local reminders

Schedule a one-off reminder with the owner credential. Use a new, non-sensitive ID and a UTC timestamp ending in `Z`, with seconds or three fractional digits. The service accepts overdue reminders, so you can test the inbox immediately.

```sh
npm run loom:native -- remind r1 2024-01-01T12:00:00Z 'Collect telescope'
npm run loom:native -- reminders
npm run loom:native -- inbox
npm run loom:native -- ack r1
npm run loom:native -- reminder r1
```

Use `remind r2 2030-05-01T09:00:00Z - < reminder.txt` to keep the body out of command arguments and shell history. The CLI reads up to 4,000 UTF-8 bytes, including line breaks. IDs are case-sensitive and start with an ASCII letter or digit. The remaining characters can also include dots, underscores and hyphens, up to 64 characters in total.

`reminders` lists all pending items. `inbox` shows only those due by the service clock. Each page holds up to ten items, earliest first, ordered by ID for ties. Pass the returned `next` ID to the same command until it returns null. Reads never dismiss a reminder. Use `ack ID` once due or `cancel-reminder ID` at any time while pending.

For terminal notifications, run `npm run loom:native -- watch-reminders` in a private terminal. It checks immediately and every minute, printing each item when it first appears in the inbox. Stop with Ctrl+C. Items that came due during sleep or downtime appear on the next check. Restarting the watcher prints outstanding items again. There is no background installation or external delivery.

After a lost response, run `reminder ID` to see the current state without the text. Retrying the same creation returns the original receipt even after dismissal. Changing the text or time requires a new ID. The first dismissal wins. Repeating it succeeds.

Reminder rows stay separate from search and model input. The browser workspace can preview the count affected by deleting an event. Dismissal clears the text in the active row and retains the ID, due time, state and a SHA-256 digest for retries. A digest can reveal that two messages were identical. SQLite files and older backups can retain text. Restoring a snapshot taken before dismissal makes the item pending again.

### Calendar reminders

After [importing a synthetic Calendar page](#import-original-gmail-and-calendar-records), find the meeting with `npm run loom:native -- search MEETING`. Inspect its `source_id` with `source SOURCE_ID`. To set a reminder 15 minutes before that revision starts, substitute its ID below.

```sh
npm run loom:native -- remind-event r3 SOURCE_ID 15
npm run loom:native -- reminder r3
```

The lead time is a whole number of minutes from 0 through 10,080 (one week). The service uses the archived UTC start and event title. Pending lists, inbox entries and status include the source ID. The event itself remains searchable under its usual permissions.

A deferred update pauses delivery while the last known revision is uncertain. A successful retry with the same revision resumes delivery. Replacing or removing the invitation cancels the pending reminder. Check the new invitation and use a new reminder ID to schedule again. An exact retry can recover the old receipt, even after cancellation. Check status to see whether it is still pending.

Erasing the event deletes its linked reminders across all revisions, including receipts. An erased cursor returns 404. Restart the list from the beginning. Restoring an older backup restores that snapshot's events and reminders together.

### Review calendar changes

Use the owner CLI after importing a calendar update. The list shows reminders cancelled by sync and those paused for unreadable or oversized updates. Manual cancellations and acknowledgements stay off the list. During the upgrade Loom can identify existing pauses. It cannot distinguish old automatic cancellations from manual ones, so it leaves both out.

```sh
npm run loom:native -- reminder-changes
npm run loom:native -- reminder-change r3
```

The first command returns up to ten notices ordered by reminder ID. Pass `next` as the final argument for another page. A notice tracks the most recent revision, even if the invitation changed several times. The second command checks the original records and shows only the title and UTC times of the two invitations alongside the notice. Review these in a private terminal.

| Reason | What to check |
| --- | --- |
| `changed` | Compare `previous` with `current`. When both summaries match, `details_changed` says whether any other archived content changed. It is false if the invitation returned to its original content. |
| `removed` | The old reminder was cancelled. There is no current invitation. |
| `deferred` | Sync has an unresolved update. The last known `current_source_id` may be outdated. The comparison leaves `current` null. |

Use the notice's `token` to choose **one** action. To clear only the notice, run `npm run loom:native -- review-reminder r3 TOKEN`. A paused reminder stays paused until sync resolves the update. A cancelled reminder stays cancelled.

For a changed invitation with a confirmed start, you can instead create a new reminder and clear the notice in one transaction. Choose an unused ID and a lead time in minutes.

```sh
npm run loom:native -- replace-reminder r3 TOKEN r4 15
npm run loom:native -- reminder r4
```

A newer revision invalidates the token. On a conflict, read the notice again before deciding. If the response was lost, check the new ID first. A successful replacement consumes the token, so repeating it returns a conflict. A failed replacement leaves the notice available. There is no automatic rescheduling. Erasure removes notices with the linked reminders. Restoring a backup also restores the review state at that snapshot.

## Daily briefing

While a calendar update is deferred, both scheduled and on-demand briefings omit the uncertain meeting. The optional `deferred` count covers only matching calendar entries in that window. A successful sync retry makes a confirmed meeting eligible again. Use an on-demand briefing to check the corrected day.

The on-demand `briefing` command reads the latest versions. To opt in to scheduled output, keep this command running in a private terminal alongside the service.

```sh
npm run loom:native -- watch-briefing 08:00 Europe/London
```

It checks once a minute. After 08:00 local time it prints one JSON line with the day's cited events and dated notes, including tasks you record as notes. It catches up if started late on the same day. Stop with Ctrl+C. No background service is installed and nothing is sent externally. Terminal scrollback can retain the output.

For a single check use `npm run loom:native -- briefing-due 08:00 Europe/London`. Both commands share one schedule per archive. Choose a single timezone. The client computes local midnights independently. A skipped time moves forward by the clock change and a repeated time uses its first occurrence. The service checks its own clock and stores only the last claimed window start. Concurrent checks, retries and restarts cannot claim that window again. Restoring a snapshot also restores its last claim.

The claim commits before the client prints. If the connection drops at that point, or you need a correction after delivery, use `briefing` to read the day again. No missed days are replayed automatically.

## Backup and restore

Use a local filesystem that supports hard links and atomic directory renames. Keep the key outside the repository and separate from the backup. Use a new backup filename each time. Generate the 32-byte key once, then store a recoverable copy separately.

```sh
export LOOM_BACKUP_KEY_FILE="$HOME/.loom-native.key"
node scripts/backup.mjs key "$LOOM_BACKUP_KEY_FILE"
npm run backup:native -- create "$HOME/loom-sample.loom"
```

The [Worker backup](backup.md) and native backup share a key format. The native command reads one committed SQLite snapshot, including committed writes still in the WAL. It checks the schema, database integrity, foreign keys, original digests and passage index. It encrypts the snapshot with AES-256-GCM and excludes the token files. Anyone with both the key and backup can read the contents. The archive must fit in memory with room for temporary copies.

Stop the service before switching directories. Restore into a **new** path. The launcher generates fresh credentials when you open the recovered archive.

```sh
export LOOM_NATIVE_DIR="$HOME/loom-recovered"
npm run backup:native -- restore "$HOME/loom-sample.loom"
npm run dev:native
```

Set the same `LOOM_NATIVE_DIR` in a second terminal and verify a known search, original and historical version before retiring an older copy. Restore authenticates the ciphertext before writing plaintext, checks the staged database and publishes it in a single rename. A forced shutdown can leave a private `.loom-restore-*` directory beside the destination containing readable data. Inspect and remove abandoned staging directories after confirming no restore is running.

A snapshot includes the retry queue, exclusions, sync checkpoints and embeddings. It preserves SQLite pages, including possible residue from deleted records. Backups made before erasure can reintroduce earlier records and lack later exclusions. Retire old copies according to your retention needs. Restoring an old copy requires reviewing deletions before resuming imports.

Backup and restore check each saved citation against the passages retained for that turn. Extracted passages must still be in order. Generated answers must quote the recorded title or body literally. An invalid citation stops publication of the backup or restored directory. Keep the original archive and try another known-good snapshot if recovery fails. These checks cannot determine whether a quote answers the question.

### Rehearse native recovery

Run `npm run build:service` and then `node scripts/bench-native-recovery.mjs`. The [drill](../scripts/bench-native-recovery.mjs) creates a disposable archive and key in separate temporary directories. It writes 10,000 single-passage notes, saves a cited answer and a due reminder, erases one additional synthetic Gmail item and stops the service abruptly. Each round backs up the stopped archive and restores it into a new directory.

All three runs on a 48 GiB M5 Pro met the [local target](https://github.com/paulbalaji/loom/issues/79) of a successful search within 30 seconds with zero loss from the committed snapshot. The backup was 9,560,104 bytes. Times after backup are cumulative from invoking restore, including process startup. Verification checks all receipt IDs and passage bodies, a known original, saved history and evidence, the inbox and exclusion of the erased item during replay.

| Round | Backup (ms) | Restore command (ms) | Through first search (ms) | Through verification (ms) |
| --- | ---: | ---: | ---: | ---: |
| 1 | 87.447 | 83.885 | 89.529 | 103.882 |
| 2 | 85.346 | 82.922 | 87.118 | 100.420 |
| 3 | 85.447 | 84.367 | 88.503 | 101.338 |

[Raw results](benchmarks/native-recovery.json) used revision `681d390`, macOS 27.3, Node 26.15.1, Zig 0.17.1 ReleaseSafe and SQLite 3.54.1. This small same-machine trial used one saved turn and warm local storage. For a deployment, repeat with representative record sizes, conversation history, vectors, a separately recovered key and the intended replacement host. Include key retrieval and backup transfer in the recovery budget. Reapply any later erasures before restarting imports or reminder delivery.

## Read-only questions

`npm run loom:native -- ask 'Where is the telescope?'` uses only `search.token`. The Zig service returns up to five passages from current revisions by default. The CLI displays related excerpts with source IDs and ordinals, or `no_hits` when search returns nothing. It saves no questions or answers and reads no conversation history. Shell history may retain the command.

Current search, including vector and hybrid search, skips calendar entries with unresolved provider updates. If those are the only matches, `ask` returns `no_hits`. This does not establish that a meeting was cancelled. Check the [retry queue](#normalized-connector-pages). An explicit [historical question](#ask-about-an-earlier-date) can still show what the archive recorded at the selected time.

For optional generation, use [oMLX](#omlx-on-apple-silicon) or a trusted local Ollama server at `127.0.0.1:11434` with the model already installed. [Disable Ollama cloud access](https://docs.ollama.com/faq) with `OLLAMA_NO_CLOUD=1` on the server and restart it before use. Loom requests `think: false` for structured Ollama responses. The CLI rejects explicit cloud model tags, but a loopback address cannot guarantee how the server handles data.

```sh
npm run loom:native -- ask 'Where is the telescope?' '{"chatModel":"qwen2.5:7b"}'
npm run loom:native -- ask 'Where is the telescope?' '{"embedModel":"all-minilm","chatModel":"qwen2.5:7b"}'
```

Each model requires an explicit option per invocation. `embedModel` adds [hybrid search](#local-embeddings) and sends just the question for embedding. Index that model first. On embedding failure the CLI falls back to keywords and reports `semantic: "unavailable"`. With only `embedModel` you still get excerpts.

`chatModel` sends the question and retrieved passages to the model. A second request can include the proposed answer and exact quotes for review. The CLI uses the [same answer checks as the Worker](../README.md#chat-and-semantic-search). Before printing a generated answer it repeats the search with the same query vector. If any input or its rank changed, the command exits without printing the draft. A write after that final read can still supersede an answer. Follow the citations when checking a fact.

### oMLX on Apple Silicon

See the [local inference trials](local-inference.md) for Qwen and Jina results. Warm up the model before using Loom. A cold load can exceed the 20 s request deadline.

Start [oMLX](https://github.com/jundot/omlx/releases/tag/v0.8.9) with downloaded models in separate subdirectories. This example assumes a trusted single-user machine, local inference and no API key. Point the server at the directory containing your models.

```sh
omlx serve --model-dir "$HOME/Models" --host 127.0.0.1 --port 8000 --headless
```

In another terminal, check the IDs returned by `curl -fsS http://127.0.0.1:8000/v1/models`. Prefix the exact ID with `omlx+` for the native CLI. Plain names still select Ollama. Chat and embedding models are independent.

```sh
npm run loom:native -- ask 'Where is the telescope?' '{"chatModel":"omlx+Qwen3.5-9B-4bit"}'
npm run loom:native -- chat travel 'Where did I park?' '{"chatModel":"omlx+Qwen3.5-9B-4bit"}'
npm run loom:native -- index omlx+jina-embeddings-v5-omni-nano-retrieval-mlx
npm run loom:native -- hybrid omlx+jina-embeddings-v5-omni-nano-retrieval-mlx 'Where is the telescope?'
```

Use the same prefixed ID in `embedModel` on `ask` or `chat`. Loom keeps the prefix in saved turns and embedding keys, and removes it for requests to `/v1/chat/completions` and `/v1/embeddings`. For the exact [Jina Omni Nano retrieval ID](https://huggingface.co/jinaai/jina-embeddings-v5-omni-nano-retrieval-mlx) above, Loom marks indexed text with `Document: ` and queries with `Query: `. Aliases and other IDs receive unprefixed text. Only text is sent.

Warm the selected model before use. Each request has a 20-second timeout. Chat requests disable thinking, request JSON and cap generation at 800 tokens. A failed or truncated chat request stops the turn. The CLI never switches model servers on error. Keep server-side model fallback, remote helpers and prompt logging disabled for private use. Review server caches and retention separately. These options apply to the native CLI only.

### Source history

Use the owner credential to find a source's revision dates. Supply the `kind` and `source_key` from a search hit. To inspect an earlier revision, use its `source_id` with `source` or its `recorded_at` with `ask`.

```sh
npm run loom:native -- versions note locker
npm run loom:native -- ask 'Where is the telescope?' '{"asOf":"2026-03-29T14:05:00.123Z"}'
```

Replace the sample time with an actual `recorded_at`. The list contains up to ten versions, newest first, without originals. If `next` is present and non-null, pass that exact timestamp as the last argument to `versions note locker BEFORE` for the next page. A revision is visible from `recorded_at` up to but excluding `superseded_at`. A null end means current. Cancellation and reinstatement can leave a gap.

### Ask about an earlier date

To check what Monday's archive said about Friday's meeting, set `asOf` to Monday's cutoff and use Friday's time window. All three filters are optional. Each accepts UTC with seconds or three fractional digits and a trailing `Z`.

```sh
npm run loom:native -- ask 'Where is the Orchid meeting?' '{"asOf":"2028-07-31T18:00:00Z","from":"2028-08-04T00:00:00Z","until":"2028-08-05T00:00:00Z"}'
```

- `asOf` selects versions recorded by that instant, even when their events take place later. Omit it to check the latest venue. Erased sources stay unavailable.
- `from` includes passages starting at that time and events still in progress. `until` excludes passages starting at or after that time. An undated note uses its recorded time. When both bounds are supplied, `from` must precede `until`.
- The response echoes the selected bounds in UTC milliseconds, even without hits. Each citation identifies the source version and passage ordinal. Optional local generation and review receive the same bounds and evidence. The final search checks those bounds again.

Historical questions use today's search index and any available embeddings. Later indexing can change the ranking. To see the passages actually used for a saved answer, [inspect its evidence](#inspect-a-saved-answer). Named chat rejects time filters.

## Saved conversations

Use `chat` with a thread name to save a question and its result. It requires `owner.token`. Use `ask` for a one-off question. Both commands work offline without a model.

```sh
npm run loom:native -- chat astronomy 'Where is the telescope?'
npm run loom:native -- threads
npm run loom:native -- history astronomy
```

Names are case-sensitive. Start with an ASCII letter or digit and use up to 64 letters, digits, dots, underscores or hyphens. Reuse a name after restarting Loom or switching models. To send the latest question, current passages and up to four previous question and answer pairs to a trusted local model, choose it explicitly for that turn.

```sh
npm run loom:native -- chat astronomy 'Who has the telescope key?' '{"chatModel":"qwen2.5:7b"}'
```

The [local model precautions and embedding options](#read-only-questions) also apply here. History can clarify a reference during drafting. By default, search and review use the current question. Repeat the subject when accuracy matters. Older excerpts can be sent as history even if you originally read them offline.

The Zig service stores each question, result, status, chat model name, citations and ordered passage IDs separately from searchable sources. This includes unsuccessful answers with status `insufficient`. Before committing, it checks the thread head and repeats the search under the same write lock. If the thread or ranked input IDs changed, it rejects the turn. Check history before retrying an interrupted command in case it committed before the connection closed.

**Pending calendar updates.** If any saved turn used an invitation now awaiting a sync retry, the thread pauses. Even an uncited input from an older page can affect later answers. You can still inspect history and evidence. Retry sync or start another thread. An unchanged retry lets you continue. A revision or removal applies the usual retention rules.

**Retention.** Editing, retiring or forgetting a source removes the first turn that used it in each thread, including as uncited input, and every later turn in that thread. Later answers may depend on earlier replies. This is automatic, including during sync. Unrelated threads and earlier turns remain. Independently typed text in another conversation is outside this dependency check. Native backups include saved turns. Older backups, shell history and model logs may retain deleted material.

**Inspect and delete.** Both listing commands return at most ten items. If `next` is present and non-null, use its value as the last argument to `threads AFTER_NAME` or `history astronomy BEFORE_ID`. History shows the newest page first, ordered oldest to newest within a page. Check `total` and review the latest page before deleting a conversation. Run `npm run loom:native -- forget-thread astronomy HEAD` with the numeric `head` from that review. This deletes the entire thread and leaves source records intact. A changed head invalidates the request.

### Inspect a saved answer

Use the thread name and the specific turn ID from history. For example, to check turn 17 in the astronomy thread, run the following command.

```sh
npm run loom:native -- evidence astronomy 17
```

This owner-only command reads up to five passages in their original search order. Each includes the source key, version ID (`source_id`), recording time, passage ordinal, title, body and matching citations. An empty `citations` array marks uncited context. Offline excerpts have citations without quotes. A turn with no search hits has an empty `passages` array.

The command doesn't rerun search or call a model. It shows the retrieved passages for that turn only. Use history to review earlier dialogue. If a turn was removed or belongs to a different thread, the command returns a missing-turn error. Treat uncited text as private too.

### Resolve a follow-up

In a named conversation, `followUp` asks the local model to identify a subject from your immediately preceding question. Enable it for one question at a time. For example, after storing a note with the Cedar ferry timetable, try the following with an installed model.

```sh
npm run loom:native -- chat crossing 'Where does the Cedar ferry depart from?'
npm run loom:native -- chat crossing 'When does it leave?' '{"chatModel":"qwen3.5:9b-q4_K_M","followUp":true}'
npm run loom:native -- history crossing
```

With an English pronoun, Loom asks the selected local model to list possible subjects. That extra request contains only your previous question and this one. It never uses the generated answer as a source of names. Only named chat with a local chat model accepts this option.

- One valid subject usually goes straight to search. **Check the returned `subject`**. A model can miss another person or object and guess wrong.
- If the model offers multiple subjects, Loom asks you to choose. It also asks for confirmation of one suggestion when another capitalized word or an explicit alternative such as “or” remains. This English heuristic checks for nearby alternatives such as “the coat and the hat”. It ignores weekday modifiers like “on Sunday” for capitalized names. It can still flag a place needlessly or miss a lowercase alternative.
- A clarification returns a question, choices and the current thread head. An empty list means you should name the subject in a new question without `followUp`. No clarification runs an embedding, searches the archive or saves a turn. There is no pending request to clear.

For example, after “Did Ruby meet Ewa at the summit?”, “Which language does she speak?” might produce the following response.

```json
{"status":"clarification","thread":"travel","head":12,"question":"Is this the subject you mean?","choices":["Ruby"]}
```

If you meant Ewa, repeat the question using the returned head and the exact name from your previous question.

```sh
npm run loom:native -- chat travel 'Which language does she speak?' '{"chatModel":"qwen3.5:9b-q4_K_M","followUp":{"head":12,"subject":"Ewa"}}'
```

You can also supply an exact whole phrase from your immediately preceding question directly. You are free to correct an incomplete list. The CLI checks the thread head and phrase before it calls a model. If the conversation changed, review the latest turn and ask again. An explicit choice saves `subject_confirmed: true`. Automatic selections stay unconfirmed.

Loom uses “Ewa: Which language does she speak?” for keyword search, optional embedding, drafting and review. The Zig service checks the prior question and repeats the search under the write lock. It saves the subject separately from your original wording. Only current sources can support an answer. See the [clarification comparison](retrieval.md#clarifying-questions).

### Continue a confirmed subject

To keep asking about Ewa without typing the name again, use the `id` of the turn that saved your choice as `head`. If that ID was 13, the next question could be the following.

```sh
npm run loom:native -- chat travel 'Where does she work?' '{"chatModel":"qwen3.5:9b-q4_K_M","followUp":{"head":13,"continue":true}}'
```

Use the new reply's ID each time. This explicitly reuses the last confirmed subject without a model selection step, including after restart, restore or a model change. It still searches the archive for current evidence. To change topics, omit `followUp`. Loom won't skip over an intervening turn, continue an automatic guess or accept an outdated head. A plain `followUp: true` still considers only the last question.

## Local embeddings

Use a trusted local [oMLX](#omlx-on-apple-silicon) or Ollama server with an installed embedding model. Use a distinct name for each model revision.

`index`, `hybrid`, `ask` and `chat` accept an optional lowercase `omlx+` prefix followed by an ASCII letter or digit and then ASCII letters, digits or `._:/-`. The full name is limited to 256 characters. They reject explicit `:cloud` and `-cloud` tags before accessing the archive or model server. A local name cannot guarantee that your model server keeps the data on this machine.

```sh
npm run loom:native -- index all-minilm
npm run loom:native -- hybrid all-minilm 'Where is the telescope?'
```

Indexing sends up to 16 titles and excerpts to the selected loopback server for vectors, including historical versions. Hybrid search sends the query. Check how your model server handles input before opting in. The native service itself performs no network calls to models.

Repeat `index` while `more` is true. A retry skips passages already committed for that model. You can keep querying an old model while building a replacement. A query explicitly selects one model and can see partial coverage during indexing. With no matching vectors the keyword results remain available. If the model call fails, the CLI uses keyword search and reports `unavailable`. The normal `search` command, browser and MCP use keywords by default.

## Import original Gmail and Calendar records

Use `provider-page` on synthetic files. It makes no Google requests. Keep the same `provider` and `account` between pages. Encode the exact bytes in `raw` using unpadded base64url. This example writes a synthetic MIME page in the private directory created at startup.

```sh
node --input-type=module <<'JS'
import { writeFileSync } from "node:fs";
const raw = Buffer.from("Subject: Station\\r\\n\\r\\nMeet at platform six.").toString("base64url");
const page = {provider:"gmail",account:"sample@example.test",items:[{key:"demo",raw}]};
writeFileSync("private/native/demo.json", JSON.stringify(page), {flag:"wx", mode:0o600});
JS
npm run loom:native -- provider-page private/native/demo.json
npm run loom:native -- search platform
```

Use `npm run loom:native -- provider-export SOURCE_ID NEW_FILE` to recover exact bytes from a search result, including attachments. The owner client fetches the digest-checked source and writes a new file with permissions 0600. The stored envelope separates `provider_raw` from extracted text. Search indexes the extracted fields. The original may contain private headers or untrusted attachments. Handle the exported file accordingly.

- Gmail accepts optional `labelIds` and `internalDate` (milliseconds as a string). Spam and trash labels retire the item.
- Calendar requires `timeZone`, `from` and `until` on the page. Use UTC bounds and one expanded event per item. Encode the original UTF-8 JSON object, including its exact whitespace. Its `id` must match the item key. Cancellations and events outside the half-open window retire the item.
- Use `{"key":"demo","removed":true}` for an explicit provider removal. Retirement ends current visibility and preserves previous citations. Use confirmed `forget` for erasure and exclusion.
- Supply the last checkpoint in `expected` after the first page. A malformed binding, mismatched ID or invalid base64url rejects the page. Unreadable records and originals above 500,000 decoded bytes are queued for retry. Run `provider-retry FILE` with the current checkpoint and one corrected or removed item. A retry keeps the main checkpoint unchanged.

### Normalized connector pages

Use `npm run loom:native -- sync-page page.json` with a normalized file such as this first page.

```json
{
  "provider": "gmail",
  "account": "sample@example.test",
  "expected": null,
  "items": [{ "key": "msg_1", "raw": "Meet at Cedar Pier." }],
  "deferred": [{ "key": "msg_2", "reason": "oversize" }]
}
```

A binding file contains only `provider` (gmail or calendar) and `account`. Use it with `sync-state` for the current checkpoint or `sync-deferred` for outstanding items. Supply that checkpoint as `expected` on the next page. A replay of the last page is safe. A stale write returns 409. Each page accepts at most 10 distinct keys of 1 to 256 ASCII letters, digits, underscores or hyphens. Each item can carry a title, entities and UTC times. Connector originals are normalized documents with a revision and a reserved source key derived from the provider, account and item ID. Use the provider commands above to retain bytes. A normalized update cannot replace a current original with different text and no bytes.

The retry queue holds up to 1,000 items per binding. Overflow rolls back the entire page. It stores remote IDs and failure reasons (`oversize` or `unreadable`). A deferred Gmail update leaves the last good version visible. A deferred calendar update preserves the archived invitation but withholds it from current search, answers, reminder delivery and daily briefings. Use `sync-retry retry.json` with the same binding, current checkpoint and a single corrected item in `items`. This leaves the checkpoint unchanged. To erase a synced or queued item, use `forget document` with its exact `source_key` and review the preview before confirming. The confirmed exclusion blocks future pages for that item.

## Access

Start with `npm run dev:native -- --workspace` for search-only access. To review relationships or inspect and delete originals, stop the service and run `npm run dev:native -- --manage`. This also creates a private `manage.token` file in the archive directory. Existing management tokens can now decide relationship reviews. Keep that credential private. Restarting without `--manage` disables it.

Open the printed loopback address and paste the contents of `search.token` or, in management mode, `manage.token`. Keep `owner.token` out of the browser. Avoid shared clipboard history. Lock the page to clear results and the in-memory credential. The page has no persistent login.

**Activity** lists the 30 most recently recorded source versions, including earlier versions. Choose **View original** from activity or search. A deletion preview covers every version of that kind and key, even when viewing a historical result. Check the counts, any pending retry and any sync exclusion before confirming. Erasure also deletes all relationship revisions citing those versions, linked reminders and dependent [saved turns](#saved-conversations). Backups are separate copies.

For MCP stdio use `node /absolute/path/to/loom/scripts/mcp.mjs --native`. Its only tool is `search_memory`. Search access can reveal all indexed text through repeated queries, and an external agent may forward results to a model. For isolation, run the client under a separate account or sandbox with access only to a private copy of `search.token` in its own `LOOM_NATIVE_DIR`. A process with access to the server directory can read the database and owner token directly.

## HTTP contract

Requests have a three-second deadline from the start of socket handling. A request still waiting for the archive mutex at expiry cannot start an operation. If another process holds the SQLite writer lock, a conflicting write returns HTTP 503 immediately, even for brief contention. Startup and migrations can still wait up to five seconds for the lock.

Closing a socket doesn't cancel work already running. After a lost response, check the stored result before repeating a write. For a missed scheduled briefing, use `briefing` to read the day on demand.

Use a bearer token and JSON for POST bodies. The search token only permits `/search`. Management requires the exact loopback origin and `X-Loom-Workspace: 1`. Its only routes are `/search`, `/activity`, `/original`, `/forget`, `/relationships/search`, `/relationships/history` and `/relationships/review`. New proposals require `owner.token`.

| Route | Behavior |
| --- | --- |
| POST `/sources` | Accepts `kind` (note, document, silvergrain or whatsapp), `key`, `raw` and optional `title`, `entities`. WhatsApp requires `dateOrder` and `offset`. Other sources accept optional `at` and `until`. Returns a version ID, insertion flag and passage count. |
| GET `/sources/{id}` | Checks the stored envelope digest and returns the original and its recorded validity interval. |
| POST `/sources/versions` | Owner only. Accepts `kind`, `key` and an optional exclusive UTC `before`. Returns up to ten `versions` and a `next` timestamp or null. Unknown and erased keys return an empty list. |
| POST `/activity` | Accepts `{}` and lists up to 30 recent source versions. |
| POST `/original` | Accepts `id` and returns the same verified record as GET `/sources/{id}`. |
| POST `/search` | Accepts `q`, `kind`, `entity`, `from`, `until`, `asOf` and `limit` (1 to 20, default 6). Optional `embedding` holds a `model` and `vector`. An empty query uses just the vector if supplied, otherwise it browses by time. |
| POST `/threads/list` | Owner only. Names, latest turn IDs and counts after the optional exclusive name `after`. |
| POST `/threads/history` | Owner only. Includes `calendar_pending: true` while an unresolved calendar update pauses the thread. Accepts `thread` and optional exclusive `beforeId`. Returns the current `head` (0 for an empty thread), `total`, `turns` and `next`. |
| POST `/threads/evidence` | Owner only. Accepts `thread` and a positive numeric `turnId`. Returns `thread`, `id` and ordered `passages` or 404 for a missing turn in that thread. |
| POST `/threads/append` | Owner only. Accepts `thread`, `head`, `question`, `answer`, `status`, `model` (null for extraction), `citations`, ordered passage IDs in `inputs`, optional `embedding` and optional `subject` with a chat model. The subject must be a literal span of up to 128 UTF-8 bytes from the preceding question or the identical confirmed subject on the current head. Set `subject_confirmed` to true only for an explicit owner choice or continuation. The default is false. Replays a five-hit search including that subject. Returns the new `id` or 409 for stale inputs or history. The CLI checks answer support. The service validates references and literal quotes. |
| POST `/threads/forget` | Owner only. Requires `thread` and matching `head`. Returns the number of turns deleted. |
| POST `/embeddings/pending` | Accepts a model name in `model`. Returns up to 16 passages missing an embedding for that model. |
| POST `/embeddings` | Indexes a `source_id`, `ordinal`, `model` and `vector`. Use `embedding FILE` to supply the same JSON via the CLI. |
| POST `/sync/state`, `/sync/deferred` | Read the checkpoint or queue for a binding. |
| POST `/sync/page`, `/sync/retry` | Commit a normalized page or retry one queued item. |
| POST `/identity` | Maps 1 to 32 explicit `aliases` to an `entity`. ASCII case folding and the current mapping apply even to historical queries. |
| POST `/relationships`, `/relationships/review` | Propose a cited link or review its latest revision. See [Review relationships](#review-relationships). |
| POST `/relationships/search` | Optional `entity`, `relation`, `at`, `asOf`, `status` and `limit` (1 to 100, default 20). For the next page pass the returned `next` string as `before` with the same filters. A null `next` ends the list. |
| POST `/relationships/history` | Requires a relationship `id`. Returns up to 10 revisions, starting at the latest or the optional inclusive `revision` number. Returns 404 for unknown or erased relationships. |
| POST `/reminders` | Owner only. Accepts `id`, `due` and `body`. Returns `id` and normalized UTC `due`. Conflicting reuse returns 409. |
| POST `/reminders/event` | Owner only. Accepts `id`, a synced calendar `source_id` and integer `minutes`. Returns `id` and `due`. A new reminder on a superseded or deferred revision returns 409. |
| POST `/reminders/status` | Owner only. Accepts `id`. Returns `id`, `due`, `state` and `ready`. Unknown IDs return 404. |
| POST `/reminders/list`, POST `/inbox` | Owner only. Optional `after` ID. Returns `items` with ID, due time, body and readiness, plus a `next` cursor. The inbox includes only due items. |
| POST `/reminders/changes` | Owner only. Optional exclusive `after` ID. Returns `items` and `next`. Each notice includes `id`, `due`, `state`, `reason`, `source_id`, `current_source_id` and `token`. |
| POST `/reminders/change` | Owner only. Accepts `id`. Returns the notice plus verified `previous` and `current` summaries. No open notice returns 404. |
| POST `/reminders/review` | Owner only. Clears the notice matching `id` and `token`. A stale or consumed token returns 409. |
| POST `/reminders/replace` | Owner only. Accepts `id`, `token`, `new_id` and `minutes`. Returns the new `id` and `due`. A conflict rolls back both changes. |
| POST `/ack`, POST `/reminders/cancel` | Owner only. Accepts `id`. Returns `id` and state (`acknowledged` or `cancelled`). Early acknowledgement or an incompatible state returns 409. |
| POST `/briefing` | Requires `from` and `until`. Returns the first matching passage of up to 20 current sources in time order and a `more` flag. The CLI defaults to today in the local timezone and computes both midnights separately. |
| POST `/briefing/due` | Claims a newer daily window when `at` is due and `until` has yet to pass. Accepts UTC `from`, `at` and `until`. Only a successful claim includes the briefing. |
| POST `/forget` | Accepts `kind` and `key` for preview, plus `confirm` to delete. |

Use UTC timestamps with whole seconds or milliseconds and a trailing Z. The event interval starts at `at` (default recording time). A supplied end requires an explicit start. Time filters include overlaps with the requested half-open window. `asOf` selects versions by recording time independently of event time.

The service retains raw text in a normalized source envelope and indexes overlapping passages in separate tables. A write transaction updates the original, version history, passages and FTS5 index together. Requests are limited to 1 MiB except for `/sync/page` and `/sync/retry`, which accept up to 4 MiB of combined JSON including the extracted text and encoded originals. Use fewer items per page when needed. Raw text is limited to 500,000 UTF-8 bytes. When a query includes an embedding, the service filters both rankings before taking up to 50 candidates from each. The Zig kernels score cosine similarity and fuse the rankings. Vector candidates need a score of at least 0.5. Vectors must have 1 to 8,192 finite components, a usable nonzero norm and consistent width per model. See the [retrieval evaluation](retrieval.md) for the shared Worker and native tests.

## Verification

Run `npm run test:service`. With Chromium and WebKit installed for Playwright, run `node --test test/workspace.mjs`. Both use disposable archives.

Run `npm run bench:service` to reproduce the [synthetic trial](benchmarks/service.json). This run used Apple M5 Pro, macOS arm64, Node 26.15.1, Zig 0.17.1 ReleaseSafe and SQLite 3.54.1. The client wrote 1,000 single-passage notes and 64 replacements over loopback. The recovery timer includes killing the process, starting a fresh one and checking the first result. After 10 warmups, the client timed 200 sequential HTTP searches across 10 queries, including response decoding. It checked each set of source IDs against write receipts. This measures a small local workload with warm OS caches. It does not measure ranking quality or concurrent throughput.

| Metric | Value |
| --- | ---: |
| Initial ingestion, mean ms/note | 0.377 |
| Database, WAL and shared memory after writes, bytes | 5,320,712 |
| Kill to first verified search, ms | 5.65 |
| Search p50, ms/request | 0.294 |
| Search p95, ms/request | 0.425 |

### Thread history with deferred sync

A single pending Gmail item made the calendar check in both history and append walk the thread's inputs. On SQLite 3.54.1, `EXPLAIN QUERY PLAN` starts with `turns_by_thread`, then visits inputs, passages, sources and deferred keys. The new `EXISTS` first probes `deferred_by_account` by provider. With no calendar retries it skips that walk. A completely empty queue already had SQLite's `IfEmpty` shortcut. When calendar retries exist, the original check still covers every earlier turn. Forcing a different join order could move the cost to large unrelated queues.

[Raw samples](benchmarks/thread-history.jsonl) compare `f01dda7` with `92b4dff` on an Apple M5 Pro, macOS 27.3 arm64, Node 26.15.1, Zig 0.17.1 ReleaseSafe and SQLite 3.54.1. Eight pairs alternated which binary ran first. Each ran a fresh synthetic archive, one client, one passage per turn, ten warmups then 50 sequential reads per case. Each read checked the complete latest ten turns, cursor, totals and pause state against an independent expectation. Timing includes loopback HTTP and JSON decoding, excludes assertions and setup.

| Deferred items | Turns | p50 before (ms/read) | p50 after (ms/read) | p95 before (ms/read) | p95 after (ms/read) |
| --- | ---: | ---: | ---: | ---: | ---: |
| None | 10,000 | 0.511 | 0.513 | 0.647 | 0.632 |
| Gmail | 10 | 0.345 | 0.339 | 0.463 | 0.422 |
| Gmail | 10,000 | 2.376 | 0.432 | 2.502 | 0.732 |
| Gmail and unrelated calendar | 10,000 | 2.355 | 2.370 | 2.457 | 2.513 |
| Both plus oldest turn's event | 10,000 | 0.439 | 0.440 | 0.558 | 0.550 |

Each cell is the median of eight nearest-rank percentiles. The Gmail-only long thread saw a 5.50× p50 speedup (ratio of medians, individual pairs 5.29× to 5.74×). The unrelated calendar case still scans history and p95 increased by 0.056 ms. All controls stayed within [the local thresholds](https://github.com/paulbalaji/loom/issues/70). These short warm runs don't establish production tails, append latency or throughput.

Reproduce from this checkout with the pinned tools, Homebrew SQLite and jq. Run in a subshell. Keep stdout for the samples.

```sh
(
set -e
control=$(mktemp -d)
trap 'rm -rf "$control"' EXIT
git archive f01dda7 | tar -x -C "$control"
(cd "$control" && npm run build:service >&2)
npm run build:service >&2
root=$PWD
for pair in 1 2 3 4 5 6 7 8; do
  if [ $((pair%2)) = 1 ]; then order="base candidate"; else order="candidate base"; fi
  for version in $order; do
    dir=$root
    if [ "$version" = base ]; then dir=$control; fi
    (cd "$dir"; node "$root/scripts/bench-thread-history.mjs") >"$control/sample"
    jq -c --arg version "$version" --argjson pair "$pair" '{pair:$pair,version:$version} + .' "$control/sample"
  done
done
)
```
