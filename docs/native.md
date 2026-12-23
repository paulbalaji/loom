# Native Zig retrieval experiment

On the 4,096-passage fixture, scoring inside SQLite with Zig took 3.809 ms per query at p50. Paged TypeScript took 7.403 ms on the same packed vectors. Switching the TypeScript baseline from JSON to packed values saved more time than moving scoring into Zig.

The experiment measures filtered vector ranking. The Worker still owns retrieval, storage, permissions and source visibility. It does not load the extension. [The next comparison](https://github.com/paulbalaji/loom/issues/19) covers a complete local search request.

## Reproduce

Use Node 24 or newer, Zig 0.17.1 and SQLite development headers. On macOS the build uses Homebrew's `sqlite` headers. On Ubuntu install `libsqlite3-dev`. Set `ZIG` to the compiler executable if it is outside your PATH.

```sh
npm run test:native
npm run bench:native
```

The commands build a shared library in `dist/`. The test and benchmark processes load only that build into disposable in-memory SQLite connections and immediately disable further loading. The benchmark requires a little-endian host. It uses synthetic embeddings and does not touch Loom's local state.

The [Zig kernel](../native/cosine.zig) reads unaligned little-endian Float64 values with strict arithmetic. A [C wrapper](../native/sqlite.c) registers `loom_cosine` through the [SQLite extension API](https://sqlite.org/loadext.html). Only two equal-length BLOBs with 1 to 8,192 dimensions are accepted. Invalid storage or shape returns SQL NULL. Zero norms and nonfinite results score zero. Tests cover negative values, overflow, underflow, malformed inputs, model and visibility filters and ties at ranks 50 and 51.

## Local results

One warm run on Apple M5 Pro, macOS arm64, Node 26.13.1, SQLite 3.54.1, Zig 0.17.1 ReleaseFast. All four variants agreed on every ordered top 50 and every score within 1e-12.

| Passages | Eligible | Latency (ms/query) | Paged TS, JSON | Paged TS, packed | SQLite TS, packed | SQLite Zig, packed |
| ---: | ---: | --- | ---: | ---: | ---: | ---: |
| 640 | 499 | p50 | 9.708 | 0.980 | 1.035 | 0.501 |
| 640 | 499 | p95 | 10.644 | 1.181 | 1.480 | 0.627 |
| 4,096 | 3,192 | p50 | 61.732 | 7.403 | 7.310 | 3.809 |
| 4,096 | 3,192 | p95 | 64.260 | 8.170 | 7.650 | 4.564 |

At 4,096 passages, moving to packed values sped up the paged loop by 8.34×. The native function then delivered a further 1.94× over that loop and 1.92× over the TypeScript SQL function. Both SQL functions use the same query plan. Their difference includes the cost of invoking JavaScript from SQLite and transferring BLOBs. It cannot be attributed to compiler speed alone.

## Controls and limits

- The [benchmark](../scripts/bench-native.mjs) seeds the same four queries and 768-dimensional vectors for every variant. Two databases share insert order, IDs and metadata. Every seventh source is superseded and every eleventh passage has an old model. Some exclusions overlap.
- Each variant runs eight warmups and 32 timed queries per size. Query and variant order rotate. The table uses nearest-rank percentiles. Checks run after the timer stops. A single machine and short warm runs limit precision, particularly at p95.
- Paged TypeScript ranks in batches of 128. SQL orders by descending score and then descending passage ID. Applying the inclusive 0.5 threshold after SQL's top 50 avoids scoring qualifying rows twice. The benchmark asserts ordered ID and score parity against the JSON loop on every request.
- Both SQL variants include conversion of the query to Float64 and result transfer to Node. The measurements exclude fixture generation, process startup, embedding inference, HTTP, D1 transport, full-text fusion and loading the winning passage text. All variants still scan every eligible vector.
