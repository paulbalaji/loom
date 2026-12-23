import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createCipheriv, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { questionCommand } from "../scripts/native-ask.mjs";
import { archive, identity, note, owner, reader } from "./service-fixture.mjs";

const cli = resolve("scripts/native-backup.mjs");
function fixture(t) {
  const service = archive(t);
  const { cwd } = service;
  const restored = join(cwd, "recovered");
  const key = join(cwd, "backup.key");
  const file = join(cwd, "memory.loom");
  writeFileSync(key, randomBytes(32), { mode: 0o600 });
  function run(action, status = 0, input = file, secret = key) {
    const result = spawnSync(process.execPath, [cli, action, input], {
      cwd,
      env: {
        LOOM_NATIVE_DIR: action === "create" ? cwd : restored,
        LOOM_BACKUP_KEY_FILE: secret,
      },
      encoding: "utf8",
      timeout: 10000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    const output = result.stdout + result.stderr;
    for (const value of [cwd, note.raw, note.key, owner, reader])
      assert.ok(!output.includes(value));
    return result.stderr;
  }
  return { service, restored, key, file, run };
}

test("restore recovers committed WAL history, citations and aliases without credentials", async (t) => {
  const { service, restored, file, run } = fixture(t);
  const api = await service.start();
  for (const [name, token] of [
    ["owner", owner],
    ["search", reader],
  ])
    writeFileSync(join(service.cwd, name + ".token"), token, { mode: 0o600 });
  await api("/identity", identity);
  const previous = await api("/sources", note);
  const asOf = (await api("/sources/" + previous.id)).recorded_at;
  const current = await api("/sources", {
    ...note,
    raw: "Depart from Willow Wharf.",
  });
  const { id, revision } = await api("/relationships", {
    source_id: current.id,
    ordinal: 0,
    subject_id: "person:ada",
    subject: "Ada",
    relation: "attends",
    object_id: "event:trip",
    object: "Trip",
    valid_from: note.at,
  });
  await api("/relationships/review", { id, revision, action: "approve" });
  const links = await api("/relationships/search", {});
  assert.equal(links.relationships[0].source_id, current.id);
  const query = { q: "Willow", entity: "Ada" };
  const expected = await api("/search", query);
  assert.equal(expected.hits[0].source_id, current.id);
  const thread = "trip-planning";
  const question = "Where does the Willow trip depart?";
  const { id: head } = await api("/threads/append", {
    thread,
    head: 0,
    question,
    answer: "Willow Wharf",
    status: "answered",
    model: "fixture",
    citations: [{ source_id: current.id, ordinal: 0, quote: "Willow Wharf" }],
    inputs: [expected.hits[0].id],
  });
  const follow = await api("/threads/append", {
    thread,
    head,
    question: "Which wharf is it?",
    subject: "Willow trip",
    subject_confirmed: true,
    answer: "Willow Wharf",
    status: "answered",
    model: "fixture",
    citations: [{ source_id: current.id, ordinal: 0, quote: "Willow Wharf" }],
    inputs: [expected.hits[0].id],
  });
  const history = await api("/threads/history", { thread });
  assert.equal(history.head, follow.id);
  assert.equal(history.turns[0].question, question);
  assert.equal(history.turns[0].subject, null);
  assert.equal(history.turns[0].subject_confirmed, false);
  assert.equal(history.turns[1].subject, "Willow trip");
  assert.equal(history.turns[1].subject_confirmed, true);
  const request = { thread, turnId: follow.id };
  const evidence = await api("/threads/evidence", request);
  assert.deepEqual(evidence.passages[0].citations, history.turns[1].citations);
  assert.equal(evidence.passages[0].body, "Depart from Willow Wharf.");
  await service.crash();
  assert.ok(statSync(service.file + "-wal").size > 0);

  // Leave another connection's DELETE uncommitted throughout the snapshot.
  const db = new DatabaseSync(service.file);
  try {
    db.exec("BEGIN IMMEDIATE; DELETE FROM sources");
    run("create");
  } finally {
    db.close();
  }
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const encrypted = readFileSync(file);
  for (const value of [
    note.raw,
    note.key,
    owner,
    reader,
    thread,
    question,
    "SQLite format 3",
  ])
    assert.ok(!encrypted.includes(value));
  run("create", 1);
  assert.deepEqual(readFileSync(file), encrypted);
  run("restore");
  assert.deepEqual(readdirSync(restored), ["archive.sqlite"]);
  const path = join(restored, "archive.sqlite");
  assert.equal(statSync(restored).mode & 0o777, 0o700);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  run("restore", 1);
  const recovered = await service.start({ LOOM_DB: path });
  assert.deepEqual(await recovered("/search", query), expected);
  assert.deepEqual(await recovered("/relationships/search", {}), links);
  assert.deepEqual(await recovered("/threads/history", { thread }), history);
  assert.deepEqual(await recovered("/threads/evidence", request), evidence);
  const continued = await recovered("/threads/append", {
    thread,
    head: history.head,
    question: "Which wharf is it?",
    subject: "Willow trip",
    subject_confirmed: true,
    answer: "Willow Wharf",
    status: "answered",
    model: "other",
    citations: [{ source_id: current.id, ordinal: 0, quote: "Willow Wharf" }],
    inputs: [expected.hits[0].id],
  });
  assert.ok(continued.id > history.head);
  const { hits } = await recovered("/search", { q: "Cedar", asOf });
  assert.equal(hits[0].source_id, previous.id);
  assert.equal(
    (await recovered("/sources/" + hits[0].source_id)).original.raw,
    note.raw,
  );
  assert.equal((await recovered("/sources", note)).inserted, false);
  await recovered("/sources", { ...note, raw: "Depart from Ash Quay." });
  assert.deepEqual(await recovered("/threads/history", { thread }), {
    head: 0,
    total: 0,
    next: null,
    turns: [],
  });
});

const overdue = {
  id: "pier",
  due: "2020-01-01T10:00:00.000Z",
  body: "Meet Zoë at the pier",
};
const future = {
  id: "tickets",
  due: "2099-01-01T10:00:00.000Z",
  body: "Book ferry tickets",
};

for (const snapshot of ["before", "after"])
  test(`restore preserves reminder retries from a snapshot ${snapshot} dismissal`, async (t) => {
    const { service, restored, file, run } = fixture(t);
    const api = await service.start();
    await api("/reminders", overdue);
    await api("/reminders", future);
    if (snapshot === "before") run("create");
    await api("/ack", { id: overdue.id });
    await api("/reminders/cancel", { id: future.id });
    if (snapshot === "after") run("create");
    await service.crash();
    const ciphertext = readFileSync(file);
    run("restore");
    const recovered = await service.start({
      LOOM_DB: join(restored, "archive.sqlite"),
    });
    for (const reminder of [overdue, future]) {
      assert.ok(!ciphertext.includes(reminder.body));
      const { id, due } = reminder;
      assert.deepEqual(await recovered("/reminders", reminder), { id, due });
      const pending = snapshot === "before";
      assert.deepEqual(await recovered("/reminders/status", { id }), {
        id,
        due,
        state: pending
          ? "pending"
          : reminder === overdue
            ? "acknowledged"
            : "cancelled",
        ready: pending && reminder === overdue,
      });
      await recovered("/reminders", { ...reminder, body: "Changed" }, 409);
    }
    const items =
      snapshot === "before"
        ? [
            { ...overdue, ready: true },
            { ...future, ready: false },
          ]
        : [];
    assert.deepEqual(await recovered("/reminders/list", {}), {
      items,
      next: null,
    });
    assert.deepEqual(await recovered("/inbox", {}), {
      items: items.slice(0, 1),
      next: null,
    });
    assert.deepEqual(await recovered("/ack", { id: overdue.id }), {
      id: overdue.id,
      state: "acknowledged",
    });
    assert.deepEqual(await recovered("/reminders/cancel", { id: future.id }), {
      id: future.id,
      state: "cancelled",
    });
  });

test("create rejects damaged pending bodies and dismissed reminder digests", async (t) => {
  const { service, file, run } = fixture(t);
  const api = await service.start();
  await api("/reminders", overdue);
  await service.crash();
  const db = new DatabaseSync(service.file);
  try {
    db.exec("UPDATE reminders SET body='Different text'");
    assert.match(run("create", 1), /Damaged reminder/);
    db.prepare(
      "UPDATE reminders SET state='cancelled',body=NULL,body_digest=?",
    ).run("z".repeat(64));
    assert.match(run("create", 1), /Damaged reminder/);
    assert.ok(!existsSync(file));
  } finally {
    db.close();
  }
});

const downgradeToV9 = `
  DROP TRIGGER mark_event_review;
  DROP INDEX reminder_changes;
  ALTER TABLE reminders DROP COLUMN review_token;
  PRAGMA user_version=9;`;

test("version 8 reminders upgrade without inventing calendar links", async (t) => {
  const { service, restored, run } = fixture(t);
  const api = await service.start();
  await api("/reminders", overdue);
  await service.crash();
  const db = new DatabaseSync(service.file);
  try {
    db.exec(downgradeToV9);
    db.exec("DROP TRIGGER cancel_event_reminders");
    assert.match(run("create", 1), /Incomplete native schema/);
    db.exec(`DROP INDEX reminders_by_source;
      ALTER TABLE reminders DROP COLUMN source_id;
      PRAGMA user_version=8`);
  } finally {
    db.close();
  }
  run("create");
  run("restore");
  const recovered = await service.start({
    LOOM_DB: join(restored, "archive.sqlite"),
  });
  assert.deepEqual(await recovered("/inbox", {}), {
    items: [{ ...overdue, ready: true }],
    next: null,
  });
});

const calendar = { provider: "calendar", account: "synthetic@example.test" };

test("reapplying a calendar erasure after restore clears linked data and blocks resync", async (t) => {
  const { service, restored, run } = fixture(t);
  const api = await service.start();
  const event = { key: "ferry", raw: "Board the ferry", at: overdue.due };
  const page = { ...calendar, items: [event] };
  const first = await api("/sync/page", page);
  const [hit] = (await api("/search", {})).hits;
  const target = { kind: hit.kind, key: hit.source_key };
  const id = "depart";
  await api("/reminders/event", { id, source_id: hit.source_id, minutes: 0 });
  await api("/reminders", overdue);
  const thread = "travel";
  const turn = await questionCommand(api, ["chat", thread, "ferry"]);
  assert.equal(turn.citations[0].source_id, hit.source_id);
  const { checkpoint } = await api("/sync/page", {
    ...calendar,
    expected: first.checkpoint,
    items: [],
    deferred: [{ key: event.key, reason: "unreadable" }],
  });
  run("create");
  const { confirm } = await api("/forget", target);
  assert.equal((await api("/forget", { ...target, confirm })).deleted, true);
  await service.crash();

  run("restore");
  const recovered = await service.start({
    LOOM_DB: join(restored, "archive.sqlite"),
  });
  const inbox = { items: [{ ...overdue, ready: true }], next: null };
  assert.deepEqual(await recovered("/inbox", {}), inbox);
  assert.equal(
    (await recovered("/threads/history", { thread })).calendar_pending,
    true,
  );
  assert.equal((await recovered("/reminders/changes", {})).items[0].id, id);
  const preview = await recovered("/forget", target);
  assert.equal(preview.deferred, true);
  assert.equal(preview.reminders, 1);
  assert.equal(preview.turns, 1);
  const erased = await recovered("/forget", {
    ...target,
    confirm: preview.confirm,
  });
  assert.equal(erased.deleted, true);

  const next = await recovered("/sync/page", { ...page, expected: checkpoint });
  assert.equal(next.excluded, 1);
  assert.deepEqual((await recovered("/sync/deferred", calendar)).items, []);
  await recovered("/sources/" + hit.source_id, undefined, 404);
  await recovered("/reminders/status", { id }, 404);
  await recovered("/threads/evidence", { thread, turnId: turn.id }, 404);
  assert.deepEqual((await recovered("/threads/history", { thread })).turns, []);
  assert.deepEqual((await recovered("/reminders/changes", {})).items, []);
  assert.deepEqual(await recovered("/inbox", {}), inbox);
});

async function scheduleFerry(api) {
  const event = {
    key: "ferry",
    raw: "Board the ferry",
    title: "Trip",
    at: "2099-01-01T10:15:00Z",
  };
  const { checkpoint } = await api("/sync/page", {
    ...calendar,
    items: [event],
  });
  const [{ source_id }] = (await api("/search", { q: "ferry" })).hits;
  const id = "depart";
  const { due } = await api("/reminders/event", { id, source_id, minutes: 15 });
  return {
    status: { id, due, source_id, ready: false },
    removal: {
      ...calendar,
      expected: checkpoint,
      items: [],
      removed: [event.key],
    },
  };
}

async function changeEvents(api) {
  const { removal } = await scheduleFerry(api);
  const bus = { key: "bus", raw: "Board the bus", at: future.due };
  const { checkpoint } = await api("/sync/page", { ...removal, items: [bus] });
  const [{ source_id }] = (await api("/search", { q: "bus" })).hits;
  await api("/reminders/event", { id: "ride", source_id, minutes: 15 });
  await api("/sync/page", {
    ...calendar,
    expected: checkpoint,
    items: [],
    deferred: [{ key: bus.key, reason: "unreadable" }],
  });
}

test("version 9 restore flags paused reminders but leaves old cancellations alone", async (t) => {
  const { service, restored, run } = fixture(t);
  await changeEvents(await service.start());
  await service.crash();
  const db = new DatabaseSync(service.file);
  try {
    db.exec(downgradeToV9);
  } finally {
    db.close();
  }
  run("create");
  run("restore");
  const recovered = await service.start({
    LOOM_DB: join(restored, "archive.sqlite"),
  });
  const { items } = await recovered("/reminders/changes", {});
  assert.equal(items.length, 1);
  assert.equal(items[0].id, "ride");
  assert.equal(items[0].reason, "deferred");
  assert.match(items[0].token, /^[0-9a-f]{32}$/);
  assert.equal(
    (await recovered("/reminders/status", { id: "depart" })).state,
    "cancelled",
  );
});

for (const reviewed of [false, true])
  test(`encrypted restore preserves ${reviewed ? "cleared" : "outstanding"} reminder notices`, async (t) => {
    const { service, restored, file, run } = fixture(t);
    const api = await service.start();
    await changeEvents(api);
    const changes = await api("/reminders/changes", {});
    assert.deepEqual(changes.items.map((item) => item.reason).sort(), [
      "deferred",
      "removed",
    ]);
    if (reviewed)
      for (const { id, token } of changes.items)
        await api("/reminders/review", { id, token });
    run("create");
    await service.crash();
    run("restore");
    const recovered = await service.start({
      LOOM_DB: join(restored, "archive.sqlite"),
    });
    const empty = { items: [], next: null };
    assert.deepEqual(
      await recovered("/reminders/changes", {}),
      reviewed ? empty : changes,
    );
    const ciphertext = readFileSync(file);
    for (const { id, token } of changes.items) {
      assert.ok(!ciphertext.includes(token));
      if (!reviewed)
        assert.deepEqual(await recovered("/reminders/review", { id, token }), {
          id,
          reviewed: true,
        });
      await recovered("/reminders/review", { id, token }, 409);
    }
    assert.deepEqual(await recovered("/reminders/changes", {}), empty);
  });

test("create rejects malformed or unrelated review tokens and missing review triggers", async (t) => {
  const { service, run } = fixture(t);
  const api = await service.start();
  const { status } = await scheduleFerry(api);
  await service.crash();
  const db = new DatabaseSync(service.file);
  try {
    const setToken = db.prepare(
      "UPDATE reminders SET review_token=? WHERE id=?",
    );
    setToken.run("a".repeat(32), status.id);
    assert.match(run("create", 1), /Invalid reminder review/);
    db.exec("UPDATE reminders SET state='cancelled', body=NULL");
    assert.match(run("create", 1), /Invalid reminder review/);
    // SQLite's length and GLOB constraints can also accept a BLOB.
    setToken.run(Buffer.from("a".repeat(32)), status.id);
    assert.match(run("create", 1), /Damaged reminder/);
    setToken.run(null, status.id);
    db.exec("DROP TRIGGER mark_event_review");
    assert.match(run("create", 1), /Incomplete native schema/);
  } finally {
    db.close();
  }
});

test("restored event reminders cancel when the linked revision is removed", async (t) => {
  const { service, restored, run } = fixture(t);
  const { status, removal } = await scheduleFerry(await service.start());
  run("create");
  await service.crash();
  run("restore");
  const recovered = await service.start({
    LOOM_DB: join(restored, "archive.sqlite"),
  });
  const { id } = status;
  assert.deepEqual(await recovered("/reminders/status", { id }), {
    ...status,
    state: "pending",
  });
  await recovered("/sync/page", removal);
  assert.deepEqual(await recovered("/reminders/status", { id }), {
    ...status,
    state: "cancelled",
  });
  assert.deepEqual(await recovered("/reminders/list", {}), {
    items: [],
    next: null,
  });
});

test("create rejects pending links to non-calendar or retired sources", async (t) => {
  const { service, run } = fixture(t);
  const api = await service.start();
  const { id } = await api("/sources", note);
  const { status, removal } = await scheduleFerry(api);
  await api("/sync/page", removal);
  await api("/reminders", future);
  await service.crash();
  // A cancelled reminder may still point at its retired source.
  run("create", 0, join(service.cwd, "cancelled.loom"));
  const db = new DatabaseSync(service.file);
  try {
    const link = db.prepare("UPDATE reminders SET source_id=? WHERE id=?");
    for (const invalid of [id, status.source_id]) {
      link.run(invalid, future.id);
      assert.match(run("create", 1), /Invalid calendar reminder link/);
    }
  } finally {
    db.close();
  }
});

for (const version of [5, 6, 7])
  test(`version ${version} conversations survive restore without invented confirmations`, async (t) => {
    const { service, restored, run } = fixture(t);
    const api = await service.start();
    const thread = "trip";
    const turn = {
      thread,
      head: 0,
      question: "Where is the Willow ferry?",
      answer: "No evidence.",
      status: "insufficient",
      model: null,
      citations: [],
      inputs: [],
    };
    const { id: head } = await api("/threads/append", turn);
    const { id } = await api("/threads/append", {
      ...turn,
      head,
      question: "When does it depart?",
      subject: "Willow ferry",
      subject_confirmed: version === 7,
      model: "fixture",
    });
    await service.crash();
    const db = new DatabaseSync(service.file);
    try {
      db.exec(
        "DROP TRIGGER mark_event_review; DROP TRIGGER cancel_event_reminders; DROP TABLE reminders",
      );
      if (version === 7)
        assert.match(run("create", 1), /Incomplete native schema/);
      if (version < 7) {
        db.exec("ALTER TABLE turns DROP COLUMN subject_confirmed");
        assert.match(run("create", 1), /Unexpected native schema/);
      }
      if (version === 5) db.exec("ALTER TABLE turns DROP COLUMN subject");
      db.exec(`PRAGMA user_version=${version}`);
    } finally {
      db.close();
    }
    run("create");
    run("restore");
    const recovered = await service.start({
      LOOM_DB: join(restored, "archive.sqlite"),
    });
    const saved = await recovered("/threads/history", { thread });
    assert.equal(saved.head, id);
    assert.equal(saved.turns[0].question, turn.question);
    assert.equal(saved.turns[0].subject, null);
    assert.equal(saved.turns[1].subject, version >= 6 ? "Willow ferry" : null);
    assert.equal(saved.turns[1].subject_confirmed, version === 7);
    assert.deepEqual(await recovered("/reminders/list", {}), {
      items: [],
      next: null,
    });
  });

for (const version of [1, 2, 3, 4])
  test(`version ${version} snapshots reopen through the native schema upgrade`, async (t) => {
    const { service, restored, run } = fixture(t);
    const api = await service.start();
    const { id } = await api("/sources", note);
    await service.crash();
    const db = new DatabaseSync(service.file);
    try {
      db.exec(
        "DROP TRIGGER mark_event_review; DROP TRIGGER cancel_event_reminders; DROP TABLE reminders; DROP TRIGGER invalidate_turns_on_edit; DROP TRIGGER invalidate_turns_on_delete; DROP TABLE turn_inputs; DROP TABLE turns; PRAGMA user_version=4",
      );
      if (version < 4)
        db.exec(
          "DROP INDEX recent_sources; DROP TABLE relationships; PRAGMA user_version=3",
        );
      if (version < 3)
        db.exec("DROP TABLE briefing_delivery; PRAGMA user_version=2");
      if (version === 1)
        db.exec(
          "DROP TABLE embeddings; DROP TABLE sync_deferred; DROP TABLE sync_state; DROP TABLE sync_exclusions; PRAGMA user_version=1",
        );
    } finally {
      db.close();
    }
    run("create");
    run("restore");
    const recovered = await service.start({
      LOOM_DB: join(restored, "archive.sqlite"),
    });
    assert.equal((await recovered("/sources/" + id)).original.raw, note.raw);
    assert.deepEqual(await recovered("/threads/history", { thread: "trip" }), {
      head: 0,
      total: 0,
      next: null,
      turns: [],
    });
    assert.deepEqual(await recovered("/relationships/search", {}), {
      relationships: [],
      next: null,
    });
    await recovered("/embeddings", {
      source_id: id,
      ordinal: 0,
      model: "fixture",
      vector: [1, 0],
    });
  });

test("wrong key, altered or truncated bytes and Worker archives cannot publish a restore", async (t) => {
  const { service, restored, key, file, run } = fixture(t);
  const api = await service.start();
  await api("/sources", note);
  run("create");
  const wrong = join(service.cwd, "different.key");
  writeFileSync(wrong, randomBytes(32), { mode: 0o600 });
  run("restore", 1, file, wrong);
  const damaged = readFileSync(file);
  damaged[Math.floor(damaged.length / 2)] ^= 1;
  for (const data of [
    damaged,
    damaged.subarray(0, -16),
    Buffer.concat([Buffer.from("LOOM\x04"), damaged]),
  ]) {
    const bad = join(service.cwd, "bad");
    writeFileSync(bad, data);
    run("restore", 1, bad);
    assert.equal(existsSync(restored), false);
    assert.ok(
      !readdirSync(service.cwd).some((name) =>
        name.startsWith(".loom-restore-"),
      ),
    );
  }
  chmodSync(key, 0o644);
  run("restore", 1);
  assert.equal(existsSync(restored), false);
  chmodSync(key, 0o600);
  mkdirSync(restored, { mode: 0o700 });
  run("restore", 1);
  assert.deepEqual(readdirSync(restored), []);
});

test("an interrupted restore leaves only private staging files and can be retried", async (t) => {
  const { service, restored, file, key, run } = fixture(t);
  const api = await service.start();
  await api("/sources", note);
  run("create");
  // Stop exactly before the atomic publication, without a production test hook.
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      "import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';" +
        "fs.renameSync = () => process.kill(process.pid,'SIGKILL');" +
        "syncBuiltinESMExports(); await import(process.argv[1]);",
      cli,
      "restore",
      file,
    ],
    {
      cwd: service.cwd,
      env: { LOOM_NATIVE_DIR: restored, LOOM_BACKUP_KEY_FILE: key },
      timeout: 10000,
    },
  );
  assert.ifError(child.error);
  assert.equal(child.signal, "SIGKILL");
  assert.equal(existsSync(restored), false);
  const name = readdirSync(service.cwd).find((s) =>
    s.startsWith(".loom-restore-"),
  );
  const stage = join(service.cwd, name);
  assert.equal(statSync(stage).mode & 0o777, 0o700);
  assert.equal(statSync(join(stage, "archive.sqlite")).mode & 0o777, 0o600);
  run("restore");
  assert.deepEqual(readdirSync(restored), ["archive.sqlite"]);
});

test("create refuses damaged originals, missing FTS rows, unknown schemas and public files", async (t) => {
  const { service, file, run } = fixture(t);
  const api = await service.start();
  await api("/sources", note);
  await service.crash();
  const db = new DatabaseSync(service.file);
  try {
    const blob = db.prepare("SELECT blob FROM originals").get().blob;
    db.exec("UPDATE originals SET blob='{}'");
    assert.match(run("create", 1), /original/);
    db.prepare("UPDATE originals SET blob=?").run(blob);
    db.exec("DELETE FROM fulltext");
    assert.match(run("create", 1), /passage/);
    db.exec("PRAGMA user_version=999");
    assert.match(run("create", 1), /Unsupported/);
  } finally {
    db.close();
  }
  chmodSync(service.file, 0o644);
  assert.match(run("create", 1), /private/);
  assert.equal(existsSync(file), false);
});

test("backup verifies saved citations against each turn's own inputs", async (t) => {
  const { service, file, run } = fixture(t);
  const api = await service.start();
  const { id } = await api("/sources", note);
  const other = await api("/sources", {
    kind: "note",
    key: "other",
    raw: "Wait at Elm Dock.",
  });
  const [hit] = (await api("/search", { q: "Cedar" })).hits;
  const citation = { source_id: id, ordinal: 0, quote: note.title };
  const { id: turn } = await api("/threads/append", {
    thread: "trip",
    head: 0,
    question: "Cedar",
    answer: note.title,
    model: "fixture",
    status: "answered",
    inputs: [hit.id],
    citations: [citation],
  });
  const excerpts = await questionCommand(api, ["chat", "places", "at"]);
  assert.equal(excerpts.citations.length, 2);
  const empty = await questionCommand(api, ["chat", "missing", "asparagus"]);
  await service.crash();
  const db = new DatabaseSync(service.file);
  try {
    const write = db.prepare("UPDATE turns SET citations=? WHERE id=?");
    for (const bad of [
      [],
      [{ ...citation, ordinal: 1 }],
      [{ ...citation, source_id: other.id, quote: "Elm Dock" }],
      [{ ...citation, quote: "Missing title" }],
      [{ ...citation, quote: " " }],
      [{ ...citation, quote: null }],
    ]) {
      write.run(JSON.stringify(bad), turn);
      assert.match(run("create", 1), /citation/);
      assert.equal(existsSync(file), false);
    }
    write.run(JSON.stringify([citation]), turn);
    write.run(JSON.stringify(excerpts.citations.toReversed()), excerpts.id);
    assert.match(run("create", 1), /citation/);
    write.run(JSON.stringify(excerpts.citations), excerpts.id);
    write.run(JSON.stringify([citation]), empty.id);
    assert.match(run("create", 1), /citation/);
    write.run("[]", empty.id);
  } finally {
    db.close();
  }
  run("create");
  run("restore");
});

test("restore discards an authenticated snapshot with a broken citation", async (t) => {
  const { service, restored, file, key, run } = fixture(t);
  const api = await service.start();
  await api("/sources", note);
  const turn = await questionCommand(api, ["chat", "travel", "Cedar"]);
  assert.equal(turn.citations.length, 1);
  await service.crash();

  // Reproduce an older writer that did not validate the saved citations.
  const db = new DatabaseSync(service.file);
  try {
    db.exec("UPDATE turns SET citations=json_set(citations,'$[0].ordinal',1)");
    const header = Buffer.from("LOOM-NATIVE\x01");
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", readFileSync(key), nonce);
    cipher.setAAD(header);
    writeFileSync(
      file,
      Buffer.concat([
        header,
        nonce,
        cipher.update(db.serialize()),
        cipher.final(),
        cipher.getAuthTag(),
      ]),
      { mode: 0o600 },
    );
  } finally {
    db.close();
  }
  assert.match(run("restore", 1), /Missing citation input/);
  assert.equal(existsSync(restored), false);
  assert.ok(
    !readdirSync(service.cwd).some((name) => name.startsWith(".loom-restore-")),
  );
});

test("create refuses a snapshot missing a conversation invalidation trigger", async (t) => {
  const { service, file, run } = fixture(t);
  await service.start();
  await service.crash();
  const db = new DatabaseSync(service.file);
  try {
    db.exec("DROP TRIGGER invalidate_turns_on_delete");
    assert.match(run("create", 1), /Incomplete native schema/);
    assert.equal(existsSync(file), false);
  } finally {
    db.close();
  }
});
