# Search during archive updates

Use a separate embeddings table in the same SQLite file for the next local experiment. One backup preserves historical vectors and originals together. A foreign key removes vectors in the same transaction that erases the passages. In this test the table also had the lowest p95 at both sizes. The Worker remains the application backend. All writes here use temporary synthetic archives.

## Measurements

| Passages | Metric | Inline | Same-file table | Separate file |
| ---: | --- | ---: | ---: | ---: |
| 8,192 | Index (ms/archive) | 224.882 | 252.880 | 295.627 |
| 8,192 | Mixed p50 (ms/query) | 19.812 | 14.889 | 14.933 |
| 8,192 | Mixed p95 (ms/query) | 25.674 | 21.912 | 22.289 |
| 8,192 | Unfiltered p95 (ms/query) | 27.831 | 22.366 | 23.766 |
| 8,192 | Filtered p95 (ms/query) | 16.917 | 11.738 | 13.112 |
| 8,192 | Peak RSS (MiB/process) | 109.20 | 108.30 | 116.14 |
| 8,192 | Disk (MiB/archive) | 69.96 | 71.07 | 71.11 |
| 16,384 | Index (ms/archive) | 498.144 | 586.663 | 674.092 |
| 16,384 | Mixed p50 (ms/query) | 42.137 | 38.743 | 39.705 |
| 16,384 | Mixed p95 (ms/query) | 67.570 | 58.770 | 60.019 |
| 16,384 | Unfiltered p95 (ms/query) | 72.496 | 61.162 | 69.211 |
| 16,384 | Filtered p95 (ms/query) | 38.161 | 30.639 | 36.544 |
| 16,384 | Peak RSS (MiB/process) | 112.06 | 108.98 | 124.47 |
| 16,384 | Disk (MiB/archive) | 139.77 | 142.02 | 142.05 |

At 16,384 passages the table gave a 1.15× mixed p95 speedup over inline storage. Initial indexing took 17.8% longer and disk use increased 1.6%. The separate file came close on latency but required a second recovery procedure. This small run does not establish a lasting speed difference between the two tables.

## What happens on a write

- [Replacement](../test/update-archive.mjs) ends the previous version and stores the new note, original and passage in one transaction. Failed writes roll back together. The fixture uses one passage per note and chronological edits.
- [Indexing](../test/update-index.mjs) computes vectors outside the write transaction. Publication checks the passage ID, source digest, ordinal and current visibility again. Restart scans for missing work. Keyword search stays available while vectors are missing. Each passage has one model slot, so coverage can be partial during model changes. The [follow-up prototype](model-migration.md) stages a complete replacement first.
- [Search and citations](../scripts/sqlite-search.mjs) compare [SQLite data_version](https://sqlite.org/pragma.html#pragma_data_version) on the same read-only connection before and after assembling a result. A main archive commit during that interval discards the result. Three interrupted attempts return a conflict (409). Retrying reuses the query embedding. The final successful version check is the visibility boundary for each call. A later write cannot retract content already handed to a caller.
- Citation lookup checks passage ID, source digest, ordinal and visibility, then verifies the original digest. A superseded source needs an explicit historical time for citation. The owner can still inspect retained originals by ID. Erasure removes all versions from both paths. [Race tests](../test/update-visibility.mjs) commit from a second connection between materialization and handoff.
- [Recovery tests](../test/update-recovery.mjs) kill a writer after one committed batch, restart it, and separately restore SQLite backups taken after erasure. In WAL mode, [attached databases commit independently](https://sqlite.org/lang_attach.html). A separate index can retain orphan vectors until pruning. Its joins reject stale identities even when a restored archive reuses an ID. Rebuilding a lost index covers current notes only. Historical keyword hits survive.

These tests cover logical visibility. They do not prove physical erasure, invalidate pre-deletion backups or change [Worker backup behavior](backup.md). A copied archive cannot see later commits to its source.

## Reproduce

After `npm ci` and the [native prerequisites](native.md#reproduce), run `npm run test:native` and `npm run bench:updates`. [Recorded trials](benchmarks/updates.json) used Apple M5 Pro, macOS arm64, Node 26.13.1, SQLite 3.54.1 and Zig 0.17.1 ReleaseFast.

The [benchmark](../scripts/bench-updates.mjs) copies the same unindexed archive for each layout. Three fresh processes per layout rotate execution order. Index time is the median from opening the writer through closing it, including schema creation, 768-dimensional synthetic vectors and batches of 128. Each process reopens the files and verifies model and vector length counts. Disk sums file sizes after search closes. Peak RSS is the largest process high-water mark through indexing and search.

After six warmups per process, eight rotations yield 72 unfiltered and 72 entity or time-filtered searches per layout and size across the three processes. Percentiles use nearest rank. Complete ordered responses and semantic status matched by digest. Timings cover an in-process call with Zig scoring and fusion, including query embedding and visibility checks. They exclude live inference, HTTP, citations and competing writers. Compare layouts within this run. The [earlier benchmark](search-backends.md) measured a different HTTP workload.
