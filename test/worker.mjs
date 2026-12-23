import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { unstable_splitSqlQuery } from "wrangler";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

export const owner = "x".repeat(40);
export const reader = "y".repeat(40);
export async function createTestWorker(
  overrides = {},
  { migrate = true } = {},
) {
  const bundle = await build({
    entryPoints: ["src/index.ts"],
    bundle: true,
    write: false,
    format: "esm",
    target: "es2023",
  });

  const options = {
    modules: true,
    script: bundle.outputFiles[0].text,
    compatibilityDate: "2026-06-01",
    d1Databases: ["DB"],
    r2Buckets: ["ORIGINALS"],
    outboundService: () => new Response("Outbound disabled", { status: 503 }),
    ...overrides,
    bindings: {
      LOOM_TOKEN: owner,
      LOOM_READ_TOKEN: reader,
      ...overrides.bindings,
    },
  };
  const mf = new Miniflare(convertV4MiniflareOptions(options));
  try {
    const db = await mf.getD1Database("DB");
    if (migrate) {
      for (const file of readdirSync("migrations")
        .filter((f) => f.endsWith(".sql"))
        .sort()) {
        const sql = readFileSync("migrations/" + file, "utf8");
        for (const statement of unstable_splitSqlQuery(sql))
          await db.prepare(statement).run();
      }
    }
    return { mf, db, api, options };
  } catch (error) {
    await mf.dispose();
    throw error;
  }
  async function api(path, data, status = 200, token = owner) {
    const res = await mf.dispatchFetch("http://localhost" + path, {
      method: data === undefined ? "GET" : "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: JSON.stringify(data),
    });
    const content = await res.json();
    assert.equal(res.status, status, JSON.stringify(content));
    assert.equal(res.headers.get("cache-control"), "no-store");
    return content;
  }
}
