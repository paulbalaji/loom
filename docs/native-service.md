# Local Zig service

Use synthetic data. The native service keeps a separate, readable SQLite archive on this computer. It has no cloud account, model calls, connector sync or outbound messaging. The [Worker backup](backup.md) excludes this archive. [Native backup and restore](https://github.com/paulbalaji/loom/issues/32) is still open.

## Start

On macOS or Linux install the [native prerequisites](native.md#reproduce) including SQLite with FTS5. Run these commands from the checkout.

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
npm run loom:native -- briefing 2026-03-29 Europe/London
```

Use `npm run loom:native -- source SOURCE_ID` with a hit's `source_id` to verify and retrieve the original. Edit a note by reusing its key. Search with `{"asOf":"..."}` using the first result's `recorded_at` to see the earlier version. A replay of an already recorded version leaves the current version in place.

Import a UTF-8 file with `npm run loom:native -- import document ./sample.txt '{"key":"sample"}'`. The default key is the filename. Choose distinct keys for files with the same name. Shell history can retain command arguments.

To erase every version of the example note, preview with `npm run loom:native -- forget note locker`. Check the version count before repeating the command with the returned `confirm` value as a final argument. A changed version set invalidates the preview. Erasure removes originals, versions, passages and index entries logically. Aliases are independent. Disk pages, journals and external copies may retain text. An explicit reimport can recreate the note.

## Access

The optional page accepts only `search.token`. Open that file privately and paste its contents into the local page. Avoid shared clipboard history. Lock the page to clear results and the in-memory credential. The page has no persistent login.

For MCP stdio use `node /absolute/path/to/loom/scripts/mcp.mjs --native`. Its only tool is `search_memory`. Search access can reveal all indexed text through repeated queries, and an external agent may forward results to a model. For isolation, run the client under a separate account or sandbox with access only to a private copy of `search.token` in its own `LOOM_NATIVE_DIR`. A process with access to the server directory can read the database and owner token directly.

## HTTP contract

Use a bearer token and JSON for POST bodies. Only search accepts the restricted token. The owner CLI uses `owner.token`.

| Route | Behavior |
| --- | --- |
| POST `/sources` | Accepts `kind` (note, document or silvergrain), `key`, `raw` and optional `title`, `entities`, `at`, `until`. Returns a version ID, insertion flag and passage count. |
| GET `/sources/{id}` | Checks the stored envelope digest and returns the original and its recorded validity interval. |
| POST `/search` | Accepts `q`, `kind`, `entity`, `from`, `until`, `asOf` and `limit` (1 to 20, default 6). An empty query browses by time. |
| POST `/identity` | Maps 1 to 32 explicit `aliases` to an `entity`. ASCII case folding and the current mapping apply even to historical queries. |
| POST `/briefing` | Requires `from` and `until`. Returns the first passage of up to 20 current sources in time order and a `more` flag. The CLI defaults to today in the local timezone and computes both midnights separately. |
| POST `/forget` | Accepts `kind` and `key` for preview, plus `confirm` to delete. |

Use UTC timestamps with whole seconds or milliseconds and a trailing Z. The event interval starts at `at` (default recording time). A supplied end requires an explicit start. Time filters include overlaps with the requested half-open window. `asOf` selects versions by recording time independently of event time.

The service retains raw text in a normalized source envelope and indexes overlapping passages in separate tables. A write transaction updates the original, version history, passages and FTS5 index together. Requests are limited to 1 MiB and raw text to 500,000 UTF-8 bytes. The service uses keyword ranking and structured filters. The [hybrid search experiment](search-backends.md) remains separate.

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
