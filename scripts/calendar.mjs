import { Temporal } from "@js-temporal/polyfill";
import { z } from "zod";

const endpoint = "calendars/primary/events";
const limit = 10;
const token = z.string().min(1);
const timestamp = z.iso
  .datetime({ offset: true })
  .transform((v) => new Date(v).toISOString());
const window = z.object({ from: timestamp, until: timestamp });
const cursorState = window
  .strict()
  .extend({
    pageToken: token.optional(),
    syncToken: token.optional(),
  })
  .refine((v) => v.pageToken || v.syncToken);
const reference = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]+$/) });
const page = z
  .object({
    items: z.array(reference).max(limit).default([]),
    timeZone: token.optional(),
    nextPageToken: token.optional(),
    nextSyncToken: token.optional(),
  })
  .refine((p) => Boolean(p.nextPageToken) !== Boolean(p.nextSyncToken));

function instant(time, zone) {
  if (time.date) {
    // Calendar-local midnights may use different UTC offsets on consecutive dates.
    if (!zone) throw new Error("Missing calendar time zone");
    return Temporal.PlainDate.from(z.iso.date().parse(time.date))
      .toZonedDateTime(zone)
      .toInstant().epochMilliseconds;
  }
  if (z.iso.datetime({ offset: true }).safeParse(time.dateTime).success)
    return Temporal.Instant.from(time.dateTime).epochMilliseconds;
  const local = z.iso.datetime({ local: true }).parse(time.dateTime);
  return Temporal.PlainDateTime.from(local).toZonedDateTime(
    time.timeZone ?? zone,
    { disambiguation: "reject" },
  ).epochMilliseconds;
}

// Fetch each changed ID once. A reordered or repeated listing must not replay a
// stale edit or cancellation over a newer event, including recurrence exceptions.
async function latest(get, key, zone, bounds) {
  let event;
  try {
    event = await get(endpoint + "/" + key);
  } catch (error) {
    if (error.status === 404 || error.status === 410)
      return { key, removed: true };
    throw error;
  }
  if (event.id !== key) throw new Error("Calendar event ID mismatch");
  const interval = calendarInterval(event, zone, bounds);
  if (!interval) return { key, removed: true };
  const raw = JSON.stringify(event);
  if (Buffer.byteLength(raw) > 500_000)
    throw new Error("Calendar event too large");
  return { key, raw, ...interval };
}

export function calendarInterval(event, zone, { from, until }) {
  if (event.status === "cancelled") return null;
  if (
    event.recurrence ||
    !event.start ||
    !event.end ||
    Boolean(event.start.date) !== Boolean(event.end.date)
  )
    throw new Error("Invalid calendar instance");
  const at = new Date(instant(event.start, zone)).toISOString();
  const end = new Date(instant(event.end, zone)).toISOString();
  if (end <= at) throw new Error("Invalid calendar interval");
  if (end <= from || at >= until) return null;
  return { at, until: end };
}

export async function calendarPage(
  get,
  cursor,
  bounds,
  filter = (keys) => keys,
) {
  const { from, until } = window.parse(bounds);
  const state = cursor === null ? { from, until } : cursorState.parse(cursor);
  if (from >= until || state.from !== from || state.until !== until)
    throw new Error("Invalid or changed calendar window");
  const params = {
    maxResults: limit,
    singleEvents: true,
    showDeleted: true,
    fields: "items(id),timeZone,nextPageToken,nextSyncToken",
  };
  if (state.pageToken) params.pageToken = state.pageToken;
  if (state.syncToken) params.syncToken = state.syncToken;
  else {
    // Google ignores milliseconds. Query outwards, then enforce exact bounds locally.
    params.timeMin = from;
    params.timeMax = new Date(
      Math.ceil(Date.parse(until) / 1000) * 1000,
    ).toISOString();
  }
  let response;
  try {
    response = await get(endpoint, params);
  } catch (error) {
    if (error.status !== 410) throw error;
    throw Object.assign(
      new Error("Calendar sync expired. Restart a full sync."),
      {
        status: 410,
        code: "CALENDAR_SYNC_EXPIRED",
      },
    );
  }
  const { items, timeZone, nextPageToken, nextSyncToken } =
    page.parse(response);
  const changes = [];
  for (const key of await filter([...new Set(items.map((item) => item.id))]))
    changes.push(await latest(get, key, timeZone, state));
  const next = nextPageToken
    ? { ...state, pageToken: nextPageToken }
    : { from, until, syncToken: nextSyncToken };
  return { changes, cursor: next, more: Boolean(nextPageToken) };
}
