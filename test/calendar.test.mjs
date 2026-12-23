import assert from "node:assert/strict";
import test from "node:test";
import { calendarPage } from "../scripts/calendar.mjs";
import { createTestWorker } from "./worker.mjs";

const events = "calendars/primary/events";
const bounds = {
  from: "2026-03-01T00:00:00.000Z",
  until: "2026-04-01T00:00:00.000Z",
};
const timed = {
  id: "series_20260303T120000Z",
  recurringEventId: "series",
  originalStartTime: { dateTime: "2026-03-03T12:00:00Z" },
  start: { dateTime: "2026-03-04T12:00:00+01:00" },
  end: { dateTime: "2026-03-04T13:00:00+01:00" },
  summary: "Workshop",
  description: "Bring tools",
  location: "Studio",
  organizer: { email: "pat@example.test" },
  attendees: [{ email: "Ada@example.test" }],
  status: "confirmed",
  etag: "synthetic",
};
const error = (status) =>
  Object.assign(new Error("synthetic failure"), { status });
function read(event) {
  return async (path) =>
    path === events
      ? {
          items: [{ id: event.id }],
          timeZone: "Europe/London",
          nextSyncToken: "delta",
        }
      : event;
}

test("calendar follows empty pages, pins the sync token and reads current state once per instance", async () => {
  const get = async (path, params) => {
    assert.equal(path, events);
    assert.equal(params.maxResults, 10);
    assert.equal(params.singleEvents, true);
    assert.equal(params.showDeleted, true);
    assert.equal(params.timeMin, bounds.from);
    assert.equal(params.timeMax, bounds.until);
    return params.pageToken === "p"
      ? { nextSyncToken: "old" }
      : { nextPageToken: "p" };
  };
  const first = await calendarPage(get, null, bounds);
  assert.equal(first.more, true);
  const second = await calendarPage(get, first.cursor, bounds);
  assert.equal(second.more, false);
  const calls = [];
  const delta = async (path, params) => {
    if (path !== events) {
      calls.push(path);
      return timed;
    }
    assert.equal(params.syncToken, "old");
    assert.ok(!("timeMin" in params || "timeMax" in params));
    if (params.pageToken === "q") return { nextSyncToken: "new" };
    return {
      items: [{ id: timed.id, status: "cancelled" }, { id: timed.id }],
      nextPageToken: "q",
    };
  };
  const third = await calendarPage(delta, second.cursor, bounds);
  assert.deepEqual(calls, [events + "/" + timed.id]);
  assert.deepEqual(third.changes, [
    {
      key: timed.id,
      raw: JSON.stringify(timed),
      at: "2026-03-04T11:00:00.000Z",
      until: "2026-03-04T12:00:00.000Z",
    },
  ]);
  assert.equal(third.more, true);
  const last = await calendarPage(
    delta,
    JSON.parse(JSON.stringify(third.cursor)),
    bounds,
  );
  assert.equal(last.more, false);
  assert.deepEqual(last.cursor, { ...bounds, syncToken: "new" });
});

test("cancelled, missing and moved instances remove only their own IDs", async () => {
  const get = async (path) => {
    if (path === events)
      return {
        nextSyncToken: "done",
        items: ["a", "b", "c", "d", "e", "f"].map((id) => ({ id })),
      };
    const id = path.split("/").at(-1);
    if (id === "a")
      return { id, status: "cancelled", recurringEventId: "series" };
    if (id === "b") throw error(404);
    if (id === "c") throw error(410);
    if (id === "d")
      return {
        id,
        start: { dateTime: "2026-02-28T23:00:00Z" },
        end: { dateTime: bounds.from },
      };
    if (id === "e")
      return {
        id,
        start: { dateTime: bounds.until },
        end: { dateTime: "2026-04-01T01:00:00Z" },
      };
    return {
      id,
      start: { dateTime: "2026-02-28T23:00:00Z" },
      end: { dateTime: "2026-03-01T00:01:00Z" },
    };
  };
  const { changes } = await calendarPage(
    get,
    { ...bounds, syncToken: "old" },
    bounds,
  );
  assert.deepEqual(
    changes.slice(0, 5),
    ["a", "b", "c", "d", "e"].map((key) => ({ key, removed: true })),
  );
  assert.equal(changes[5].at, "2026-02-28T23:00:00.000Z");
});

test("calendar expiry, changed windows, access failures and invalid pages never advance the cursor", async () => {
  const cursor = Object.freeze({ ...bounds, syncToken: "old" });
  await assert.rejects(
    calendarPage(
      async () => {
        throw error(410);
      },
      cursor,
      bounds,
    ),
    { code: "CALENDAR_SYNC_EXPIRED" },
  );
  await assert.rejects(
    calendarPage(read(timed), cursor, {
      ...bounds,
      from: "2026-03-02T00:00:00Z",
    }),
    /window/,
  );
  await assert.rejects(
    calendarPage(
      async (path) => {
        if (path === events)
          return { items: [{ id: timed.id }], nextSyncToken: "new" };
        throw error(403);
      },
      cursor,
      bounds,
    ),
    { status: 403 },
  );
  await assert.rejects(calendarPage(async () => ({}), cursor, bounds));
  await assert.rejects(
    calendarPage(
      read({ ...timed, description: "a".repeat(500000) }),
      cursor,
      bounds,
    ),
    /too large/,
  );
  await assert.rejects(
    calendarPage(
      read({ ...timed, end: { date: "2026-03-03" } }),
      cursor,
      bounds,
    ),
    /instance/,
  );
});

test("timed instances honor explicit zones and reject nonexistent local times", async () => {
  const event = {
    ...timed,
    start: { dateTime: "2026-03-04T12:00:00", timeZone: "Europe/Berlin" },
    end: { dateTime: "2026-03-04T12:00:00" },
  };
  const {
    changes: [change],
  } = await calendarPage(read(event), null, bounds);
  assert.equal(change.at, "2026-03-04T11:00:00.000Z");
  assert.equal(change.until, "2026-03-04T12:00:00.000Z");
  await assert.rejects(
    calendarPage(
      read({
        ...event,
        start: { dateTime: "2026-03-29T01:30:00" },
        end: { dateTime: "2026-03-29T02:30:00" },
      }),
      null,
      bounds,
    ),
    RangeError,
  );
});

test("a calendar-local all-day event crosses DST and retains its exact Google original", async (t) => {
  const { mf, api } = await createTestWorker();
  t.after(() => mf.dispose());
  const event = {
    ...timed,
    start: { date: "2026-03-29" },
    end: { date: "2026-03-30" },
  };
  const {
    changes: [change],
  } = await calendarPage(read(event), null, bounds);
  assert.equal(change.at, "2026-03-29T00:00:00.000Z");
  assert.equal(change.until, "2026-03-29T23:00:00.000Z");
  const source = { ...change, kind: "calendar", format: "google-event" };
  const { id } = await api("/sources", source);
  assert.equal((await api("/sources", source)).inserted, false);
  assert.equal(
    (await api("/sources/" + id)).original.raw,
    JSON.stringify(event),
  );
  const {
    hits: [hit],
  } = await api("/search", { entity: "ada@example.test", q: "Studio" });
  assert.equal(hit.title, "Workshop");
  assert.equal(hit.starts, change.at);
  assert.equal(hit.ends, change.until);
  assert.deepEqual(hit.entities, ["pat@example.test", "ada@example.test"]);
  assert.deepEqual((await api("/search", { from: change.until })).hits, []);
  await api(
    "/sources",
    { ...source, raw: JSON.stringify({ ...event, start: undefined }) },
    422,
  );
  await api(
    "/sources",
    { ...source, raw: JSON.stringify({ ...event, status: "cancelled" }) },
    422,
  );
});
