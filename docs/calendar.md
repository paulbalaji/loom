# Google Calendar sync

Loom reads the primary calendar with the [Calendar read-only scope](https://developers.google.com/workspace/calendar/api/v3/reference/calendars/get) for primary calendar metadata and [events](https://developers.google.com/workspace/calendar/api/v3/reference/events/get). Grant Calendar access separately from Gmail. The adapter makes only GET requests and uses one fixed interval. Choose `from` and `until` as ISO 8601 timestamps with explicit offsets.

## Events and time

The first [event listing](https://developers.google.com/workspace/calendar/api/v3/reference/events/list) requests individual occurrences, including recurrence exceptions. Each page contains up to ten IDs. Loom fetches the current event for each distinct ID, so repeated or reordered notifications cannot blindly replace an edit. A moved instance retains its ID. The importer uses its current start and end, even when the original start differs.

- Keep events whose end is after `from` and whose start is before `until`. The full interval is retained even if only part of it overlaps the window.
- All-day dates run from the start of the first date through the start of the exclusive end date in the [calendar's time zone](https://developers.google.com/workspace/calendar/api/concepts/events-calendars). This handles daylight saving transitions. For timed events, prefer the supplied offset. Without one, use the event or calendar time zone and reject ambiguous or nonexistent local times.
- A [cancelled instance](https://developers.google.com/workspace/calendar/api/v3/reference/events), a missing event (HTTP 404 or 410 on that event) or an event moved entirely outside the window produces a removal for that ID. Other occurrences keep their own IDs.
- An active event preserves the full JSON returned by Google. The index contains its title, location, description, status, interval and participant email addresses. Events larger than 500,000 UTF-8 bytes stop the page. The importer also enforces Loom's usual request and passage limits.

## Resume and recovery

Persist the returned cursor only after the whole page was applied. Follow `nextPageToken` even on an empty page. For [incremental sync](https://developers.google.com/workspace/calendar/api/guides/sync), keep the same sync token while following page tokens and switch to the new token only on the last page. Google disallows time filters with a sync token, so Loom also checks the saved window locally. Later update reads can include out-of-window events.

Treat cursors as private. Never reuse one with different bounds. HTTP 410 on the list endpoint raises `CALENDAR_SYNC_EXPIRED`. Start a fresh scan and reconcile missing IDs. Access failures and malformed responses stop the page. Resolve the failure before resuming. A complete rescan is also appropriate after changing the calendar's default time zone.

Run `node --test test/calendar.test.mjs` for the synthetic adapter and local Worker checks. No Google credentials are used.
