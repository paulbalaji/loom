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
    await assert.rejects(
      reminderCommand(assert.fail, [...command, text]),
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
  await api("/sync/page", {
    provider: "calendar",
    account: "fixture@example.test",
    items: [
      {
        key: "recital",
        title: "Recital",
        raw: "Private event notes",
        at: "2024-01-01T12:30:00Z",
        until: "2024-01-01T13:30:00Z",
      },
    ],
  });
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
