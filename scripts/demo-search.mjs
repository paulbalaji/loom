import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixture, snapshotRows } from "../test/search-fixture.mjs";
import { writeSnapshot } from "../test/search-snapshot.mjs";
import { searchInput } from "../src/types.ts";
import { openSearch } from "./sqlite-search.mjs";

async function demo(query) {
  const dir = mkdtempSync(join(tmpdir(), "loom-demo-"));
  try {
    const file = join(dir, "search.sqlite");
    const f = await fixture({ count: 128, dimensions: 32 });
    try {
      writeSnapshot(file, await snapshotRows(f.db), f.originals);
    } finally {
      await f.mf.dispose();
    }
    const reader = openSearch(file, f);
    try {
      const { hits, semantic } = reader.search(query);
      for (const hit of hits) reader.citation(hit, { asOf: query.asOf });
      console.log(
        JSON.stringify({ fixture: "synthetic", semantic, hits }, null, 2),
      );
    } finally {
      reader.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

let query;
try {
  if (process.argv.length > 3) throw Error();
  query = searchInput.parse(
    process.argv[2]
      ? JSON.parse(process.argv[2])
      : { q: "cycling", entity: "Ada" },
  );
} catch {
  console.error(
    'Usage: npm run demo:search -- \'{"q":"cycling","entity":"Ada"}\'',
  );
  process.exitCode = 1;
}
if (query) await demo(query);
