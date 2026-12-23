import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { archive, reader } from "./service-fixture.mjs";

const hour = 3_600_000;
const base = Math.floor(Date.now() / hour) * hour;
const utc = (offset) => new Date(base + offset * hour).toISOString();
const window = { from: utc(-4), until: utc(4) };
const due = { ...window, at: utc(-1) };
const path = "/briefing/due";
const quiet = { ready: false };
const empty = { ready: true, briefing: { items: [], more: false } };

test("an external writer cannot consume a briefing claim or stall archive reads", async (t) => {
  const service = archive(t);
  const api = await service.start();
  const writer = new DatabaseSync(service.file);
  try {
    writer.exec("BEGIN IMMEDIATE");
    const busy = { error: "Service Unavailable" };
    assert.deepEqual(await api(path, due, 503), busy);
    const note = { kind: "note", key: "route", at: utc(1), raw: "Cedar Pier" };
    assert.deepEqual(await api("/sources", note, 503), busy);
    assert.deepEqual(await api("/ack", { id: "missing" }, 503), busy);
    assert.deepEqual(await api("/briefing", window), empty.briefing);
    writer.exec("ROLLBACK");
  } finally {
    writer.close();
  }
  assert.deepEqual(await api(path, due), empty);
  assert.deepEqual(await api(path, due), quiet);
});

test("unauthorized, invalid, early and expired checks cannot claim an empty briefing", async (t) => {
  const api = await archive(t).start();
  for (const token of [null, reader]) await api(path, due, 401, token);
  for (const invalid of [
    window,
    { ...window, at: utc(-5) },
    { ...window, at: window.until },
    { ...window, at: "2025-02-29T09:00:00Z" },
    { ...window, at: due.at.replace("Z", "+00:00") },
    { ...due, now: utc(1) },
  ])
    await api(path, invalid, 400);
  assert.deepEqual(await api(path, { ...due, at: utc(2) }), quiet);
  assert.deepEqual(
    await api(path, { ...due, at: utc(-3), until: utc(-2) }),
    quiet,
  );
  assert.deepEqual(await api(path, { ...window, at: window.from }), empty);
  // The same UTC start, even with different precision, time or end, stays claimed.
  assert.deepEqual(
    await api(path, {
      ...due,
      from: window.from.replace(".000Z", "Z"),
      until: utc(3),
    }),
    quiet,
  );
});

test("concurrent polls deliver one cited result and on-demand briefing reflects later edits", async (t) => {
  const api = await archive(t).start();
  const note = { kind: "note", key: "route", at: utc(1), raw: "Cedar Pier" };
  const first = await api("/sources", note);
  const briefing = await api("/briefing", window);
  assert.equal(briefing.items[0].source_id, first.id);
  const results = await Promise.all(
    Array.from({ length: 6 }, () => api(path, due)),
  );
  assert.deepEqual(
    results.filter((result) => result.ready),
    [{ ready: true, briefing }],
  );
  for (const result of results)
    if (!result.ready) assert.deepEqual(result, quiet);
  const edit = await api("/sources", { ...note, raw: "Willow Wharf" });
  assert.deepEqual(await api(path, due), quiet);
  const { items } = await api("/briefing", window);
  assert.deepEqual(
    items.map((item) => [item.source_id, item.body]),
    [[edit.id, "Willow Wharf"]],
  );
});

test("the delivery record survives process death and encrypted restore without blocking the next window", async (t) => {
  const service = archive(t);
  let api = await service.start();
  assert.deepEqual(await api(path, due), empty);
  await service.crash();
  api = await service.start();
  assert.deepEqual(await api(path, due), quiet);
  await service.crash();
  const key = join(service.cwd, "backup.key");
  const file = join(service.cwd, "schedule.loom");
  const restored = join(service.cwd, "restored");
  writeFileSync(key, randomBytes(32), { mode: 0o600 });
  for (const [action, dir] of [
    ["create", service.cwd],
    ["restore", restored],
  ]) {
    execFileSync(
      process.execPath,
      ["scripts/native-backup.mjs", action, file],
      {
        env: { LOOM_NATIVE_DIR: dir, LOOM_BACKUP_KEY_FILE: key },
        timeout: 10000,
      },
    );
  }
  api = await service.start({ LOOM_DB: join(restored, "archive.sqlite") });
  assert.deepEqual(await api(path, due), quiet);
  const next = { ...due, from: utc(-2) };
  assert.deepEqual(await api(path, next), empty);
  assert.deepEqual(await api(path, next), quiet);
  assert.deepEqual(await api(path, due), quiet);
});
