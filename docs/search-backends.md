# Local hybrid search comparison

Keep the Zig path as an opt-in prototype. At 4,096 passages it had a 1.24× p95 speedup over the same SQLite backend using TypeScript callbacks. The median speedup was only 1.03×. The larger gain came from executing the full search in local SQLite. The [next decision](https://github.com/paulbalaji/loom/issues/22) depends on keeping results current across writes and erasures without a second stale archive.

## Results

Apple M5 Pro, macOS arm64, Node 26.13.1, SQLite 3.54.1, Zig 0.17.1 ReleaseFast, Miniflare 5.20261217.1 and workerd 1.20261217.1. All 1,152 timed HTTP responses matched the reference, including ordered IDs, passage text, metadata and semantic status. Each size used 768-dimensional synthetic embeddings. The Worker included the [filtered pagination fix](retrieval.md#broad-source-filters).

| Passages | Metric | Worker | SQLite with TS | SQLite with Zig |
| ---: | --- | ---: | ---: | ---: |
| 640 | p50 (ms/query) | 3.030 | 1.725 | 1.496 |
| 640 | p95 (ms/query) | 10.939 | 3.130 | 2.449 |
| 640 | Startup (ms/process) | 465.285 | 110.077 | 112.619 |
| 640 | Peak sampled tree RSS (MiB) | 507.625 | 165.578 | 114.016 |
| 4,096 | p50 (ms/query) | 8.140 | 6.446 | 6.239 |
| 4,096 | p95 (ms/query) | 64.379 | 17.641 | 14.250 |
| 4,096 | Startup (ms/process) | 430.448 | 102.079 | 101.760 |
| 4,096 | Peak sampled tree RSS (MiB) | 615.391 | 248.641 | 113.688 |

The two SQLite variants isolate the effect of changing the scoring and fusion callbacks, including the cost of crossing into JavaScript. At 4,096 passages the Zig path used 54.3% less sampled peak tree RSS than the TypeScript SQLite control. This is one local run. The Worker comparison also changes storage representation, development runtime, embedding transport and SQL execution. The 4.52× p95 speedup over the Worker therefore describes the complete prototype on this particular mix.

[Run output](benchmarks/search.json) includes per-query medians. At 4,096 passages the broad WhatsApp query took 65.075 ms on the Worker and 14.371 ms with Zig. The narrow document query took 2.951 ms and 0.484 ms respectively. Avoid extrapolating these values to a different mix of searches.

## Run it

Install dependencies with `npm ci`. Use Node 24 or newer and the [native build prerequisites](native.md#reproduce). The benchmark uses `ps` on macOS or Linux.

```sh
npm run test:native
npm run demo:search -- '{"q":"cycling","entity":"Ada"}'
npm run bench:search
```

The demo builds a temporary 128-passage archive and prints a cited result about a bicycle helmet. The mock embedding function recognizes a few fixture terms. Use sample queries only. Shell history may record the arguments.

## What runs

- **Worker** uses the existing Miniflare HTTP route, D1, R2 and TypeScript ranking. An intercepted local embedding request supplies the query vector.
- **SQLite with TypeScript** opens a read-only snapshot. SQLite calls TypeScript for cosine scoring and reciprocal rank fusion.
- **SQLite with Zig** runs the same SQL against the same file. The [native extension](../native/sqlite.c) registers [cosine](../native/cosine.zig) and [rank fusion](../native/fusion.zig). Node handles HTTP and validation. The two SQLite paths use the same in-process embedding stub.

The [fixture](../test/search-fixture.mjs) creates sample records through the Worker, supersedes one source, forgets another and leaves one embedding on a different model. The [snapshot writer](../test/search-snapshot.mjs) preserves IDs, aliases, source versions, passage ordinals and original envelopes, rebuilding FTS through the normal migrations. It verifies original digests and checks SQLite integrity before search. Packed vectors are stored as little-endian Float64 BLOBs. These commands never open the owner's archive.

The backends share [search rules](../src/search-plan.ts). SQLite computes both rankings, fuses up to 50 candidates per channel and reapplies visibility before loading text in a single statement. Search uses the database view as of the beginning of that statement. A subsequent request sees committed deletions in that same SQLite file. A separate snapshot cannot learn about later changes to D1. This is why the demo accepts no personal archive path.

The [parity tests](../test/search-parity.mjs) check hand-labelled matches, aliases, historical versions, interval boundaries, chat suppression, unanswerable queries, stale models, deletion, missing or damaged originals and lexical fallback. Original envelopes are checked separately from timed search.

## Method

At each size, the harness reopens the same prebuilt synthetic archive. It checks model counts, vector dimensions and response equality. Every timed request uses authenticated loopback HTTP, including JSON serialization and response parsing. The 16 queries run twice for warmup and 12 times for measurement. Engine and query order rotate. Each variant produces 192 timings per size. The benchmark checks complete results after stopping the timer. It reports nearest-rank percentiles and per-query medians in fixture order.

Startup is the median of three fresh processes, measured from spawn to the local service reporting ready. Worker startup includes loading the development tooling and bundling the Worker. The SQLite paths load their existing library or register callbacks. Archive creation, Zig compilation and live model inference are excluded.

Memory is the largest sampled sum of resident sizes across each process tree, including worker subprocesses. Sampling runs during startup and one query pass in each fresh process, separately from latency timing. Samples are approximately 20 ms apart plus the cost of running `ps`. Shared pages can count multiple times and short spikes can be missed. The numbers describe this local harness. They do not estimate deployed Cloudflare memory or latency.
