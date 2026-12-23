import assert from "node:assert/strict";
import test from "node:test";
import { createConnection } from "node:net";
import { once } from "node:events";
import * as fs from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  archive,
  owner,
  reader,
  note,
  target,
  identity,
} from "./service-fixture.mjs";

test("a failed migration rolls back all schema changes and can be retried", async (t) => {
  const service = archive(t);
  const api = await service.start();
  const { id } = await api("/sources", note);
  await service.crash();
  const db = new DatabaseSync(service.file);
  try {
    // Recreate v1 and force a collision during the upgrade.
    db.exec(
      "DROP TRIGGER mark_event_review; DROP TRIGGER cancel_event_reminders; DROP TABLE reminders; DROP TRIGGER invalidate_turns_on_edit; DROP TRIGGER invalidate_turns_on_delete; DROP TABLE turn_inputs; DROP TABLE turns; DROP INDEX recent_sources; DROP TABLE relationships; DROP TABLE briefing_delivery; DROP TABLE sync_deferred; DROP TABLE sync_state; DROP TABLE sync_exclusions; DROP TABLE embeddings; PRAGMA user_version=1; CREATE TABLE embeddings(dummy)",
    );
    service.refuse();
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 1);
    assert.equal(
      db
        .prepare(
          "SELECT count(*) n FROM sqlite_schema WHERE name LIKE 'sync_%'",
        )
        .get().n,
      0,
    );
    db.exec("DROP TABLE embeddings");
  } finally {
    db.close();
  }
  const recovered = await service.start();
  assert.equal(
    (await recovered("/search", { q: "Cedar" })).hits[0].source_id,
    id,
  );
  assert.equal(
    (await recovered("/embeddings/pending", { model: "demo" })).items[0]
      .source_id,
    id,
  );
});

test("unsafe startup leaves existing files intact", (t) => {
  const { cwd, file, refuse } = archive(t);
  refuse({ LOOM_TOKEN: undefined });
  refuse({ LOOM_TOKEN: owner.slice(0, 31) });
  refuse({ LOOM_READ_TOKEN: "short" });
  refuse({ LOOM_READ_TOKEN: owner });
  refuse({ LOOM_DB: "relative.sqlite" });
  fs.chmodSync(cwd, 0o755);
  refuse();
  fs.chmodSync(cwd, 0o700);
  assert.deepEqual(fs.readdirSync(cwd), []);
  fs.writeFileSync(file, "");
  fs.chmodSync(file, 0o644);
  refuse();
  assert.equal(fs.statSync(file).size, 0);
  fs.chmodSync(file, 0o600);
  const foreign = new DatabaseSync(file);
  foreign.exec(
    "CREATE TABLE unrelated(value); INSERT INTO unrelated VALUES(1)",
  );
  foreign.close();
  const before = fs.readFileSync(file);
  refuse();
  assert.deepEqual(fs.readFileSync(file), before);
  fs.writeFileSync(file, note.raw);
  refuse();
  assert.equal(fs.readFileSync(file, "utf8"), note.raw);
});

test("owner-only originals and mutations, strict input and search-only access", async (t) => {
  const { start, cwd } = archive(t);
  const api = await start();
  for (const token of [null, reader + "x", owner.slice(1) + "x"])
    await api("/search", {}, 401, token);
  await api("/sources", note, 401, reader);
  await api("/identity", identity, 401, reader);
  await api("/forget", target, 401, reader);
  for (const invalid of [
    "{",
    target,
    { ...note, raw: " " },
    { ...note, raw: [65, 66] },
    { ...note, raw: null },
    { ...note, entities: [[65]] },
    { ...note, kind: "email" },
    { ...note, extra: true },
    { ...note, entities: [1] },
    { ...note, at: "2025-02-29T00:00:00Z" },
    { ...note, until: note.at },
  ])
    await api("/sources", invalid, 400);
  for (const invalid of [
    { limit: 0 },
    { limit: "3" },
    { limit: 21 },
    { q: "***" },
    { asOf: "today" },
    { from: note.until, until: note.at },
  ])
    await api("/search", invalid, 400);
  assert.deepEqual((await api("/search", {}, 200, reader)).hits, []);
  const { id } = await api("/sources", note);
  await api("/sources/" + id, undefined, 401, reader);
  await api("/forget", { ...target, confirm: true }, 400);
  const result = await api("/search", { q: "Cedar" }, 200, reader);
  assert.equal(result.semantic, "off");
  assert.equal(result.hits[0].source_id, id);
  for (const file of fs.readdirSync(cwd))
    assert.equal(fs.statSync(join(cwd, file)).mode & 0o077, 0);
});

test("passage boundaries count code points and source limits count UTF-8 bytes", async (t) => {
  const api = await archive(t).start();
  const prefix = "🥾".repeat(1100);
  const overlap = "é".repeat(99) + "世";
  const raw = prefix + overlap + "界";
  const added = await api("/sources", { ...note, raw });
  assert.equal(added.passages, 2);
  const { hits } = await api("/search", { kind: "note" });
  assert.deepEqual(
    hits.map((hit) => hit.body).sort(),
    [prefix + overlap, overlap + "界"].sort(),
  );
  await api("/sources", { ...note, raw: "🥾".repeat(125001) }, 413);
  assert.equal((await api("/sources/" + added.id)).original.raw, raw);
});

test("replay and crash recovery preserve historical search and confirmed erasure", async (t) => {
  const db = archive(t);
  let api = await db.start();
  const ids = async (query) =>
    (await api("/search", query)).hits.map((hit) => hit.source_id);
  const original = (id) => api("/sources/" + id);
  const first = await api("/sources", note);
  assert.equal(first.inserted, true);
  assert.equal(first.passages, 1);
  const { recorded_at: asOf } = await original(first.id);
  assert.ok(Number.isFinite(Date.parse(asOf)));
  const preview = await api("/forget", target);
  assert.equal(preview.versions, 1);
  const second = await api("/sources", {
    ...note,
    raw: "Meet at Willow Wharf.",
  });
  assert.notEqual(first.id, second.id);
  assert.equal((await api("/sources", note)).inserted, false);
  await api("/identity", identity);
  const other = await api("/sources", {
    kind: "document",
    key: note.key,
    raw: "Willow catalog.",
  });
  await db.crash();
  api = await db.start();
  assert.equal((await original(first.id)).original.raw, note.raw);
  assert.deepEqual(await ids({ q: "Cedar" }), []);
  assert.deepEqual(await ids({ q: "Cedar", asOf }), [first.id]);
  assert.deepEqual(await ids({ q: "Willow", asOf, kind: "note" }), []);
  assert.deepEqual(await ids({ q: '" OR () Willow *', entity: "Ada" }), [
    second.id,
  ]);
  assert.deepEqual(await ids({ q: "Willow", kind: "document" }), [other.id]);
  assert.deepEqual(await ids({ kind: "note", from: "2025-04-01T13:00:00Z" }), [
    second.id,
  ]);
  assert.deepEqual(await ids({ kind: "note", from: note.until }), []);
  assert.deepEqual(await ids({ kind: "note", until: note.at }), []);
  await api("/forget", { ...target, confirm: preview.confirm }, 409);
  const { versions, confirm } = await api("/forget", target);
  assert.equal(versions, 2);
  await api("/forget", { ...target, confirm }, 401, reader);
  assert.deepEqual(await api("/forget", { ...target, confirm }), {
    deleted: true,
    versions: 2,
  });
  await db.crash();
  api = await db.start({ LOOM_READ_TOKEN: undefined });
  await api("/search", {}, 401, reader);
  for (const { id } of [first, second])
    await api("/sources/" + id, undefined, 404);
  assert.deepEqual(await ids({ asOf, kind: "note" }), []);
  assert.deepEqual(await ids({ q: "Willow" }), [other.id]);
});

test("a corrupted original is never returned", async (t) => {
  const db = archive(t);
  let api = await db.start();
  const source = { kind: "silvergrain", key: "roll", raw: "Frame 14." };
  const { id } = await api("/sources", source);
  await db.crash();
  const disk = new DatabaseSync(db.file);
  try {
    const changed = disk
      .prepare("UPDATE originals SET blob=? WHERE id=?")
      .run(JSON.stringify({ ...source, raw: "Frame 15." }), id);
    assert.equal(changed.changes, 1);
  } finally {
    disk.close();
  }
  api = await db.start();
  const error = await api("/sources/" + id, undefined, 500);
  assert.equal(error.original, undefined);
});

test("workspace defaults off, only search credentials are accepted from a browser", async (t) => {
  const service = archive(t);
  const closed = await service.start();
  await closed("/", undefined, 401, null);
  await service.crash();
  const api = await service.start({ LOOM_WORKSPACE: "1" });
  for (const [token, origin, status] of [
    [owner, api.url, 401],
    [reader, "https://example.test", 400],
    [reader, api.url, 200],
  ]) {
    const res = await fetch(api.url + "/search", {
      method: "POST",
      headers: {
        origin,
        authorization: "Bearer " + token,
        "content-type": "application/json",
        "x-loom-workspace": "1",
      },
      body: "{}",
    });
    assert.equal(res.status, status);
    await res.json();
  }
});

test("management is opt-in, same-origin and limited to review and erasure", async (t) => {
  const service = archive(t);
  const manager = "manage".repeat(7);
  service.refuse({ LOOM_MANAGE_TOKEN: manager });
  for (const token of [owner, reader, "short"])
    service.refuse({ LOOM_WORKSPACE: "1", LOOM_MANAGE_TOKEN: token });

  let api = await service.start({ LOOM_WORKSPACE: "1" });
  async function post(
    path,
    body,
    expected,
    token = manager,
    origin = api.url,
    marker = "1",
  ) {
    const response = await fetch(api.url + path, {
      method: "POST",
      headers: {
        ...(origin && { origin }),
        ...(marker && { "x-loom-workspace": marker }),
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, expected, path);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(
      response.headers.get("x-loom-manage"),
      token === manager && expected === 200 ? "1" : "0",
    );
    return response.json();
  }
  await post("/search", {}, 401);
  await service.crash();
  api = await service.start({
    LOOM_WORKSPACE: "1",
    LOOM_MANAGE_TOKEN: manager,
  });
  await post("/activity", {}, 401, manager, null);
  await post("/activity", {}, 401, manager, api.url, null);
  await post("/activity", {}, 400, manager, "https://example.test");
  await post("/search", {}, 200, reader);
  await post("/search", {}, 200);
  for (const path of [
    "/activity",
    "/original",
    "/forget",
    "/relationships/search",
    "/relationships/review",
    "/relationships/history",
  ]) {
    await post(path, {}, 401, reader);
    await post(path, {}, 401, owner);
    await api(path, {}, 401, manager);
  }
  for (const path of [
    "/sources",
    "/sync/page",
    "/identity",
    "/briefing/due",
    "/relationships",
  ])
    await post(path, {}, 401);
  await post("/activity", { limit: 200 }, 400);
  const { id } = await api("/sources", note);
  const original = await post("/original", { id }, 200);
  assert.equal(original.original.raw, note.raw);
  const pending = await api("/relationships", {
    source_id: id,
    ordinal: 0,
    subject_id: "person:ada",
    subject: "Ada",
    relation: "attending",
    object_id: "event:cedar",
    object: "Cedar Pier",
    valid_from: note.at,
  });
  const listed = await post(
    "/relationships/search",
    { status: "pending" },
    200,
  );
  assert.equal(listed.relationships[0].body, note.raw);
  const decision = {
    id: pending.id,
    revision: pending.revision,
    action: "approve",
  };
  await post("/relationships/review", decision, 401, manager, null);
  await post("/relationships/review", decision, 401, manager, api.url, null);
  await post(
    "/relationships/review",
    decision,
    400,
    manager,
    "https://example.test",
  );
  assert.equal(
    (await post("/relationships/review", decision, 200)).status,
    "approved",
  );
  await post("/relationships/review", decision, 409);
  const history = await post("/relationships/history", { id: pending.id }, 200);
  assert.deepEqual(
    history.relationships.map((r) => r.revision),
    [2, 1],
  );
  const { confirm } = await post("/forget", target, 200);
  const latest = await api("/sources", { ...note, raw: "Updated" });
  await post("/forget", { ...target, confirm }, 409);
  const { items } = await post("/activity", {}, 200);
  assert.deepEqual(
    items.map((row) => row.source_id),
    [latest.id, id],
  );
  assert.equal(items[0].superseded_at, null);
  assert.equal(items[1].superseded_at, items[0].recorded_at);
  assert.equal(items[1].passages, 1);
  assert.equal(items[1].title, note.title);
  assert.ok(!JSON.stringify(items).includes(note.raw));
  const preview = await post("/forget", target, 200);
  await post("/forget", { ...target, confirm: preview.confirm }, 200);
  assert.deepEqual(await post("/activity", {}, 200), { items: [] });
  await post("/original", { id }, 404);
});

test("idle connections do not block other clients and concurrent writes serialize", async (t) => {
  const api = await archive(t).start();
  const pending = createConnection({
    host: "127.0.0.1",
    port: Number(new URL(api.url).port),
  });
  t.after(() => pending.destroy());
  await once(pending, "connect");
  const edits = Array.from({ length: 16 }, (_, i) => ({
    ...note,
    raw: "Vessel " + i,
  }));
  const written = await Promise.all(edits.map((n) => api("/sources", n)));
  assert.ok(written.every((w) => w.inserted));
  assert.equal((await api("/search", { q: "Vessel" })).hits.length, 1);
  assert.equal((await api("/forget", target)).versions, 16);
});

test("a preview cannot remove an identical note reimported after erasure", async (t) => {
  const api = await archive(t).start();
  await api("/sources", note);
  const { confirm } = await api("/forget", target);
  await api("/forget", { ...target, confirm });
  await api("/sources", note);
  await api("/forget", { ...target, confirm }, 409);
  assert.equal((await api("/search", { q: "Cedar" })).hits.length, 1);
});
