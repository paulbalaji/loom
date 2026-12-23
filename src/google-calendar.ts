import { z } from "zod";
import { Failure, type Source } from "./types.ts";

const participant = z.object({ email: z.string().optional() });
const boundary = z.union([
  z.object({ date: z.iso.date(), dateTime: z.never().optional() }),
  z.object({
    dateTime: z.iso.datetime({ offset: true, local: true }),
    date: z.never().optional(),
  }),
]);
const event = z
  .object({
    id: z.string().min(1),
    start: boundary,
    end: boundary,
    summary: z.string().optional(),
    description: z.string().optional(),
    location: z.string().optional(),
    status: z.enum(["confirmed", "tentative"]).optional(),
    organizer: participant.optional(),
    attendees: z.array(participant).default([]),
    recurrence: z.never().optional(),
  })
  .refine((e) => Boolean(e.start.date) === Boolean(e.end.date));

export function googleEvent(source: Source) {
  // The importer resolves all-day boundaries in the calendar's time zone,
  // metadata that Google returns on the page rather than on each event.
  if (!source.at || !source.until)
    throw new Failure(422, "Missing event interval");
  return [
    googleRecord(
      JSON.parse(source.raw),
      source.title || source.key,
      source.at,
      source.until,
    ),
  ];
}

export function googleRecord(
  value: unknown,
  title: string,
  at: string,
  until: string,
) {
  const e = event.parse(value);
  return {
    title: e.summary || title,
    body: [e.location, e.description, e.status].filter(Boolean).join("\n"),
    starts: at,
    ends: until,
    entities: [e.organizer, ...e.attendees].flatMap((person) =>
      person?.email ? [person.email] : [],
    ),
  };
}
