# Switching local embedding models

The synthetic [SQLite index](../test/model-index.mjs) keeps at most two generations. A generation identifies a model and its expected vector width. Search stays on the active generation while the other builds. The Worker still uses its single configured model.

1. Stage the replacement. Each batch embeds missing passages outside the write lock and rechecks the generation, source digest and passage ordinal when publishing. The index includes retained historical versions. Dropping a passage removes its vectors from both generations.
2. Restart by staging the same model and dimensions. SQLite tracks completed work. Cancelling and restaging allocates a new generation ID so delayed jobs cannot publish.
3. Activate only when every retained passage has a vector. The completeness check and switch share a write transaction. A prior generation remains available for rollback. Index any later arrivals on it before rolling back. Discard it explicitly before staging another model.
4. During ordinary ingestion, newly written passages are immediately eligible for keyword search. Semantic matches for those passages require a batch on the active model. This experiment has no automatic background scheduler.

[Search](../scripts/sqlite-search.mjs) embeds and scores each attempt with one generation. Switching during the read invalidates the attempt, even with equal vector widths. A transactionally updated revision catches visibility changes and ignores staging writes, which could otherwise exhaust the three read attempts. A missing provider or invalid query vector leaves keyword search available. Three consecutive visibility changes still return a conflict.

## Disk usage

[Measured allocations](benchmarks/models.json) for 8,192 synthetic notes, two 768-dimensional Float64 models, 128 passages per commit. Both runs start from the same checkpointed archive. One run holds a read transaction on the old generation throughout staging and releases it just after activation. The other has no concurrent reader. Each value sums allocated blocks of the database, WAL and shared-memory file.

| Phase | Ordinary (MiB) | Long read (MiB) |
| --- | ---: | ---: |
| Initial generation | 71.109 | 71.109 |
| Activate second generation | 139.621 | 138.840 |
| Full checkpoint before truncation | 139.621 | 203.105 |
| Both generations after truncation | 135.375 | 135.500 |
| Discard old generation and truncate WAL | 135.375 | 135.500 |
| Optional VACUUM before truncation | 142.152 | 142.152 |
| Compacted and truncated | 70.945 | 70.945 |

A long read raised the largest observed allocation through retirement by 45.5%. Its WAL reached 67.605 MiB at activation. The highest sample came just after checkpointing, when the main file had grown and the WAL was still present. Discarding old vectors makes pages reusable. Compacting the database to recover disk space is a separate operation.

Reproduce with `npm run bench:models` after `npm ci`. Run `npm run test:native` with the [native prerequisites](native.md#reproduce) for [lifecycle](../test/model-migration.mjs) and [reader](../test/model-reader.mjs) tests. This run used macOS arm64, Node 26.13.1, SQLite 3.54.1, 4 KiB pages and a 1,000-page autocheckpoint. Samples after commits and checkpoint operations miss temporary files and shorter peaks inside statements. These measurements are not a free-space guarantee.
