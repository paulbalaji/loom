import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { reminderCommand } from "../scripts/native-reminders.mjs";
import { archive, owner } from "./service-fixture.mjs";

const base = ["scripts/loom.mjs", "--native"];
const due = "2024-01-01T12:00:00.000Z";
const calendar = { provider: "calendar", account: "fixture@example.test" };
const recital = {
  key: "recital",
  title: "Recital",
  raw: "Private event notes",
  at: "2024-01-01T12:30:00Z",
  until: "2024-01-01T13:30:00Z",
};

async function setup(t) {
  const service = archive(t);
  const api = await service.start();
  writeFileSync(join(service.cwd, "owner.token"), owner, { mode: 0o600 });
  const env = {
    LOOM_NATIVE_DIR: service.cwd,
    LOOM_NATIVE_PORT: new URL(api.url).port,
  };
  const cli = (...args) =>
    JSON.parse(
      execFileSync(process.execPath, [...base, ...args], {
        env,
        encoding: "utf8",
        stdio: "pipe",
        timeout: 5000,
      }),
    );
  return { api, cli, env };
}

test("native reminder CLI rejects missing or extra arguments before sending", async () => {
  for (const args of [
    ["remind", "trip", due],
    ["remind", "trip", due, "two", "words"],
    ["remind-event", "trip", "source"],
    ["remind-event", "trip", "source", "30", "extra"],
    ["reminder", "trip", "extra"],
    ["reminders", "a", "b"],
    ["reminder-changes", "a", "b"],
    ["reminder-change"],
    ["reminder-change", "a", "b"],
    ["review-reminder", "trip"],
    ["review-reminder", "trip", "a".repeat(32), "extra"],
    ["review-reminder", "trip", "a".repeat(31)],
    ["review-reminder", "trip", "A".repeat(32)],
    ["review-reminder", "trip", "z".repeat(32)],
    ["replace-reminder", "trip", "a".repeat(32), "next"],
    ["replace-reminder", "trip", "a".repeat(32), "next", "0", "extra"],
    ["replace-reminder", "trip", "A".repeat(32), "next", "0"],
    ["replace-reminder", "trip", "a".repeat(32), "", "0"],
    ["inbox", "a", "b"],
    ["ack"],
    ["cancel-reminder", "a", "b"],
    ["watch-reminders", "a"],
  ])
    await assert.rejects(reminderCommand(assert.fail, args), /Expected/);
});

test("event reminders accept only decimal minute offsets from zero through one week", async () => {
  const source_id = "c".repeat(64);
  const command = ["remind-event", "trip", source_id];
  const replace = ["replace-reminder", "trip", "a".repeat(32), "next"];
  for (const text of [
    "",
    " 1",
    "2 ",
    "-1",
    "+1",
    "01",
    "1.0",
    "1e2",
    "0x10",
    "10081",
  ]) {
    for (const args of [command, replace])
      await assert.rejects(
        reminderCommand(assert.fail, [...args, text]),
        /MINUTES/,
      );
  }
  for (const minutes of [0, 10080]) {
    const request = await reminderCommand(
      (path, body) => ({ path, body }),
      [...command, String(minutes)],
    );
    assert.deepEqual(request, {
      path: "/reminders/event",
      body: { id: "trip", source_id, minutes },
    });
  }
});

test("native event reminders link to the calendar source and keep status text-free", async (t) => {
  const { cli, api } = await setup(t);
  await api("/sync/page", { ...calendar, items: [recital] });
  const [{ source_id }] = (await api("/search", { q: "Private" })).hits;
  const id = "music";
  assert.deepEqual(cli("remind-event", id, source_id, "30"), { id, due });
  const linked = { id, due, source_id, ready: true };
  assert.deepEqual(cli("reminder", id), { ...linked, state: "pending" });
  for (const command of ["reminders", "inbox"])
    assert.deepEqual(cli(command).items, [
      { ...linked, body: "Calendar: Recital" },
    ]);
});

test("native CLI pages calendar changes and rejects stale reminder reviews", async (t) => {
  const { cli, api } = await setup(t);
  const first = await api("/sync/page", { ...calendar, items: [recital] });
  const current = async () => (await api("/search", {})).hits[0].source_id;
  const source_id = await current();
  const ids = Array.from({ length: 11 }, (_, i) => "music" + (10 + i));
  for (const id of ids.toReversed())
    await api("/reminders/event", { id, source_id, minutes: 30 });
  assert.deepEqual(cli("reminder-changes"), { items: [], next: null });
  const changed = await api("/sync/page", {
    ...calendar,
    expected: first.checkpoint,
    items: [
      {
        key: recital.key,
        title: "Encore",
        raw: "Updated private notes",
        at: "2024-01-01T14:00:00Z",
      },
    ],
  });
  const page = cli("reminder-changes");
  assert.deepEqual(
    page.items.map((item) => item.id),
    ids.slice(0, 10),
  );
  assert.equal(page.next, ids[9]);
  const id = ids[10];
  const last = { id, due, source_id, state: "cancelled" };
  const second = cli("reminder-changes", page.next);
  const { token } = second.items[0];
  assert.match(token, /^[a-f0-9]{32}$/);
  assert.deepEqual(second, {
    items: [
      { ...last, reason: "changed", current_source_id: await current(), token },
    ],
    next: null,
  });
  const previous = {
    title: recital.title,
    at: "2024-01-01T12:30:00.000Z",
    until: "2024-01-01T13:30:00.000Z",
  };
  // Neither revision's private notes belong in the comparison.
  assert.deepEqual(cli("reminder-change", id), {
    ...second.items[0],
    previous,
    current: { title: "Encore", at: "2024-01-01T14:00:00.000Z", until: null },
  });

  await api("/sync/page", {
    ...calendar,
    expected: changed.checkpoint,
    items: [],
    removed: [recital.key],
  });
  assert.throws(() => cli("review-reminder", id, token), /Conflict/);
  const [removed] = cli("reminder-changes", page.next).items;
  assert.notEqual(removed.token, token);
  assert.deepEqual(removed, {
    ...last,
    reason: "removed",
    current_source_id: null,
    token: removed.token,
  });
  assert.deepEqual(cli("reminder-change", id), {
    ...removed,
    previous,
    current: null,
  });
  assert.deepEqual(cli("review-reminder", id, removed.token), {
    id,
    reviewed: true,
  });
  assert.throws(() => cli("reminder-change", id), /Not Found/);
  assert.deepEqual(cli("reminder-changes", page.next), {
    items: [],
    next: null,
  });
});

test("CLI replaces only the reviewed revision and leaves both reminders intact on conflict", async (t) => {
  const { cli, api } = await setup(t);
  const sync = (title, expected) =>
    api("/sync/page", {
      ...calendar,
      expected,
      items: [{ ...recital, title }],
    });
  const first = await sync("Recital");
  const [{ source_id }] = (await api("/search", {})).hits;
  const id = "music";
  await api("/reminders/event", { id, source_id, minutes: 0 });
  const occupied = { id: "taken", due, body: "Get tickets" };
  await api("/reminders", occupied);
  const second = await sync("Encore", first.checkpoint);
  const stale = cli("reminder-change", id);
  await sync("Finale", second.checkpoint);
  const notice = cli("reminder-change", id);
  const replace = (token, next) =>
    cli("replace-reminder", id, token, next, "30");
  assert.throws(() => replace(stale.token, "next"), /Conflict/);
  assert.throws(() => replace(notice.token, occupied.id), /Conflict/);
  assert.deepEqual(cli("reminder-change", id), notice);
  assert.deepEqual(cli("reminders").items, [{ ...occupied, ready: true }]);

  assert.deepEqual(replace(notice.token, "next"), { id: "next", due });
  assert.deepEqual(cli("reminder-changes").items, []);
  assert.deepEqual(cli("reminders").items, [
    {
      id: "next",
      due,
      source_id: notice.current_source_id,
      body: "Calendar: Finale",
      ready: true,
    },
    { ...occupied, ready: true },
  ]);
});

test("deferred reminder details never substitute private notes for a missing title", async (t) => {
  const { cli, api } = await setup(t);
  const { checkpoint } = await api("/sync/page", {
    ...calendar,
    items: [{ key: recital.key, at: due, raw: recital.raw }],
  });
  const [{ source_id }] = (await api("/search", {})).hits;
  const id = "tickets";
  await api("/reminders/event", { id, source_id, minutes: 0 });
  await api("/sync/page", {
    ...calendar,
    expected: checkpoint,
    items: [],
    deferred: [{ key: recital.key, reason: "unreadable" }],
  });
  const [notice] = cli("reminder-changes").items;
  assert.equal(notice.reason, "deferred");
  assert.deepEqual(cli("reminder-change", id), {
    ...notice,
    previous: { title: null, at: due, until: null },
    current: null,
  });
});

test("private stdin preserves multiline text and status omits it even before dismissal", async (t) => {
  const { cli, env } = await setup(t);
  const input = "Ticket 🎫\nSecond line\n";
  const send = (input) =>
    execFileSync(process.execPath, [...base, "remind", "private", due, "-"], {
      env,
      input,
      encoding: "utf8",
      stdio: "pipe",
      timeout: 5000,
    });
  assert.throws(() => send("é".repeat(2001)), /exceeds 4000 bytes/);
  assert.throws(() => send(Buffer.from([0xff])));
  const receipt = { id: "private", due };
  assert.deepEqual(JSON.parse(send(input)), receipt);
  assert.deepEqual(cli("reminder", "private"), {
    ...receipt,
    state: "pending",
    ready: true,
  });
  assert.equal(cli("inbox").items[0].body, input);
  cli("cancel-reminder", "private");
  assert.deepEqual(JSON.parse(send(input)), receipt);
  assert.deepEqual(cli("reminder", "private"), {
    ...receipt,
    state: "cancelled",
    ready: false,
  });
});

test("native reminder CLI returns receipts and separates pending from due", async (t) => {
  const { cli } = await setup(t);
  const later = "2099-01-01T00:00:00.123Z";
  assert.deepEqual(
    cli("remind", "trip", "2024-01-01T12:00:00Z", "Find tickets"),
    {
      id: "trip",
      due,
    },
  );
  assert.deepEqual(cli("remind", "book", later, "Book hotel"), {
    id: "book",
    due: later,
  });
  const item = { id: "trip", due, body: "Find tickets", ready: true };
  assert.deepEqual(cli("inbox"), { items: [item], next: null });
  assert.deepEqual(cli("reminders").items, [
    item,
    { id: "book", due: later, body: "Book hotel", ready: false },
  ]);
  assert.deepEqual(cli("ack", "trip"), { id: "trip", state: "acknowledged" });
  assert.deepEqual(cli("cancel-reminder", "book"), {
    id: "book",
    state: "cancelled",
  });
  assert.deepEqual(cli("reminders"), { items: [], next: null });
});

test("native watcher prints all pages on the first poll without dismissing reminders", async (t) => {
  const { api, cli, env } = await setup(t);
  const items = [];
  for (let i = 10; i <= 20; i++) {
    const item = { id: "trip" + i, due, body: 'Collect "tickets" ' + i };
    await api("/reminders", item);
    items.push({ ...item, ready: true });
  }
  const watch = spawn(process.execPath, [...base, "watch-reminders"], { env });
  const finished = once(watch, "close");
  const deadline = setTimeout(() => watch.kill("SIGKILL"), 5000);
  const lines = [];
  try {
    for await (const line of createInterface({ input: watch.stdout })) {
      lines.push(JSON.parse(line));
      if (lines.length === items.length) break;
    }
  } finally {
    clearTimeout(deadline);
    watch.kill();
    await finished;
  }
  assert.deepEqual(lines, items);
  for (const command of ["inbox", "reminders"]) {
    const first = cli(command);
    assert.deepEqual(first, { items: items.slice(0, 10), next: "trip19" });
    assert.deepEqual(cli(command, first.next), {
      items: items.slice(10),
      next: null,
    });
  }
});

test("watcher retries from the start without printing duplicates and stops on auth failure", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const log = t.mock.method(console, "log", () => {});
  const error = t.mock.method(console, "error", () => {});
  const a = { id: "a" };
  const b = { id: "b" };
  const cursors = [];
  const watching = reminderCommand(
    async (path, { after }) => {
      cursors.push([path, after]);
      if (cursors.length === 1) return { items: [a], next: "a" };
      if (cursors.length === 2) throw new Error("offline");
      if (cursors.length === 3) return { items: [b, a], next: null };
      throw Object.assign(new Error("Unauthorized"), { status: 401 });
    },
    ["watch-reminders"],
  );
  await setImmediate();
  assert.equal(error.mock.callCount(), 1);
  t.mock.timers.tick(60_000);
  await setImmediate();
  t.mock.timers.tick(60_000);
  await assert.rejects(watching, /Unauthorized/);
  assert.deepEqual(cursors, [
    ["/inbox", undefined],
    ["/inbox", "a"],
    ["/inbox", undefined],
    ["/inbox", undefined],
  ]);
  assert.deepEqual(
    log.mock.calls.map((call) => JSON.parse(call.arguments[0])),
    [a, b],
  );
});

test("watcher recovers from an erased cursor and prints reused linked IDs", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const log = t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  const first = { id: "trip", source_id: "a", due, body: "Calendar: Rail" };
  const replacement = { ...first, source_id: "b", body: "Calendar: Flight" };
  const ordinary = { id: "note", due, body: "Tickets" };
  const pages = [
    { items: [ordinary, first], next: first.id },
    null,
    { items: [ordinary, replacement], next: null },
    { items: [ordinary], next: null },
    { items: [ordinary, replacement], next: null },
    null,
  ];
  const watching = reminderCommand(async () => {
    const page = pages.shift();
    if (!page) throw Object.assign(new Error("Not found"), { status: 404 });
    return page;
  }, ["watch-reminders"]);
  const finished = assert.rejects(watching, /Not found/);
  for (let i = 0; i < 4; i++) {
    await setImmediate();
    t.mock.timers.tick(60_000);
  }
  await finished;
  assert.deepEqual(
    log.mock.calls.map((call) => JSON.parse(call.arguments[0])),
    [ordinary, first, replacement, replacement],
  );
});
