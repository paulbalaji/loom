import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { archive, owner } from "./service-fixture.mjs";

import { normalizePage } from "../scripts/native-provider.mjs";

const binding = { provider: "gmail", account: "sample@example.test" };
const key = "fixture";

test("the adapter rejects mismatched events and defers malformed items without leaking unrelated text", async () => {
  const calendar = {
    ...binding,
    provider: "calendar",
    timeZone: "Europe/London",
    from: "2026-01-01T00:00:00Z",
    until: "2027-01-01T00:00:00Z",
  };
  const raw = Buffer.from(
    JSON.stringify({ id: "other", status: "cancelled" }),
  ).toString("base64url");
  await assert.rejects(
    normalizePage({ ...calendar, items: [{ key, raw }] }),
    /mismatch/,
  );
  await assert.rejects(
    normalizePage({ ...binding, items: [{ key, raw: "AB" }] }),
  );
  const malformed = Buffer.from("not a JSON event").toString("base64url");
  const result = await normalizePage({
    ...calendar,
    items: [{ key, raw: malformed }],
  });
  assert.deepEqual(result.deferred, [{ key, reason: "unreadable" }]);
  assert.ok(!JSON.stringify(result).includes(malformed));
  const hidden = await normalizePage({
    ...binding,
    items: [{ key, raw, labelIds: ["TRASH"] }],
  });
  assert.deepEqual(hidden.removed, [key]);
  assert.deepEqual(hidden.items, []);
});

test("provider pages validate bytes, preserve provenance and apply removals atomically", async (t) => {
  const api = await archive(t).start();
  const ingest = (data, code = 200) =>
    api("/sync/page", { ...binding, items: [], ...data }, code);
  const item = { key, raw: "Walking by the lake." };
  for (const original of ["", "a", "AB", "aA==", "a+", "a/", "=Aa", [65, 65]]) {
    await ingest({ items: [{ ...item, original }] }, 400);
  }
  await ingest(
    {
      items: [
        { ...item, original: Buffer.alloc(500001).toString("base64url") },
      ],
    },
    413,
  );
  assert.deepEqual(await api("/sync/state", binding), { checkpoint: null });
  const original = Buffer.alloc(500000, 17).toString("base64url");
  const page = await ingest({
    items: [
      { ...item, original },
      { key: "large", raw: "x".repeat(410000) },
    ],
  });
  const [hit] = (await api("/search", { q: "lake" })).hits;
  assert.equal(
    (await api("/sources/" + hit.source_id)).original.provider_raw,
    original,
  );
  const legacy = await ingest({ expected: page.checkpoint, items: [item] });
  assert.equal(legacy.inserted, 0);
  const expected = legacy.checkpoint;
  await ingest({ expected, items: [{ ...item, raw: "New text" }] }, 409);
  for (const invalid of [
    { items: [item], removed: [key] },
    { removed: [key, key] },
    { removed: [key], deferred: [{ key, reason: "oversize" }] },
    { removed: [key, "invalid key"] },
    { removed: [false] },
    { removed: Array.from({ length: 11 }, (_, i) => "key" + i) },
  ])
    await ingest({ expected, ...invalid }, 400);
  assert.equal((await api("/sync/state", binding)).checkpoint, expected);
  assert.equal(
    (await api("/search", { q: "lake" })).hits[0].source_id,
    hit.source_id,
  );
  const retired = await ingest({ expected, removed: [key] });
  const { superseded_at: ended } = await api("/sources/" + hit.source_id);
  assert.ok(ended);
  await ingest({
    expected: retired.checkpoint,
    items: [{ ...item, original }],
  });
  assert.deepEqual((await api("/search", { q: "lake", asOf: ended })).hits, []);
  const [latest] = (await api("/search", { q: "lake" })).hits;
  assert.notEqual(latest.source_id, hit.source_id);
  assert.ok(latest.recorded_at > ended);
});

test("an oversized provider item can be retried or retired without advancing the page", async (t) => {
  const db = archive(t);
  const api = await db.start();
  const file = join(db.cwd, "batch.json");
  writeFileSync(join(db.cwd, "owner.token"), owner, { mode: 0o600 });
  function submit(command, data, success = true) {
    writeFileSync(file, JSON.stringify({ ...binding, ...data }), {
      mode: 0o600,
    });
    const child = spawnSync(
      process.execPath,
      ["scripts/loom.mjs", "--native", command, file],
      {
        env: {
          LOOM_NATIVE_DIR: db.cwd,
          LOOM_NATIVE_PORT: new URL(api.url).port,
        },
        encoding: "utf8",
        timeout: 10000,
      },
    );
    assert.ifError(child.error);
    assert.equal(child.status, success ? 0 : 1, child.stderr);
    assert.ok(!child.stderr.includes(binding.account));
    if (success) return JSON.parse(child.stdout);
  }
  const large = Buffer.alloc(500001, 65).toString("base64url");
  const page = submit("provider-page", {
    items: [
      { key, raw: large },
      { key: "other", raw: large },
    ],
  });
  const expected = page.checkpoint;
  assert.equal(page.inserted, 0);
  const pending = await api("/sync/deferred", binding);
  assert.equal(pending.items.length, 2);
  assert.equal(pending.items[0].reason, "oversize");
  submit("provider-retry", { expected, items: [{ key, raw: large }] }, false);
  assert.deepEqual(await api("/sync/deferred", binding), pending);
  const raw = Buffer.from("Subject: Journey\r\n\r\nTrain home.").toString(
    "base64url",
  );
  assert.equal(
    submit("provider-retry", { expected, items: [{ key, raw }] }).inserted,
    1,
  );
  assert.equal(
    submit("provider-retry", {
      expected,
      items: [{ key: "other", removed: true }],
    }).checkpoint,
    expected,
  );
  assert.deepEqual(await api("/sync/deferred", binding), { items: [] });
  assert.deepEqual(await api("/sync/state", binding), { checkpoint: expected });
  const [hit] = (await api("/search", { q: "Train" })).hits;
  assert.equal(
    (await api("/sources/" + hit.source_id)).original.provider_raw,
    raw,
  );
});
