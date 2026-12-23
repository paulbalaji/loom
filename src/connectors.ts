import { googleEvent } from "./google-calendar.ts";
import ICAL from "ical.js";
import PostalMime, { type Email } from "postal-mime";
import { Failure, instant, normalize, type Source } from "./types.ts";

type RecordText = {
  title: string;
  body: string;
  starts: string;
  ends?: string;
  entities: string[];
};

export function emailRecord(
  mail: Email,
  title: string,
  fallback: string,
): RecordText {
  const people = [mail.from, ...(mail.to ?? []), ...(mail.cc ?? [])].flatMap(
    (person) =>
      person ? (person.group ?? [person]).map((member) => member.address) : [],
  );
  const body = mail.text || mail.html?.replace(/<[^>]*>/g, " ") || "";
  if (!mail.subject && !body.trim())
    throw new Failure(422, "Missing email content");
  return {
    title: mail.subject || title,
    body,
    starts: mail.date ? new Date(mail.date).toISOString() : fallback,
    entities: people,
  };
}

function calendar(source: Source): RecordText[] {
  const calendar = new ICAL.Component(ICAL.parse(source.raw));
  return calendar.getAllSubcomponents("vevent").map((component) => {
    const event = new ICAL.Event(component);
    if (event.isRecurring() || event.isRecurrenceException()) {
      throw new Failure(422, "Expand recurring events before importing");
    }
    const start = event.startDate;
    const end = event.endDate;
    if ([start, end].some((t) => !t.isDate && t.zone.tzid === "floating")) {
      throw new Failure(422, "Supply UTC dates or include VTIMEZONE");
    }
    const starts = start.toJSDate().toISOString();
    const ends = end.toJSDate().toISOString();
    return {
      title: event.summary || source.key,
      body: [
        event.location,
        event.description,
        component.getFirstPropertyValue("status"),
      ]
        .filter(Boolean)
        .join("\n"),
      starts,
      ends: ends === starts ? undefined : ends,
      entities: component
        .getAllProperties("attendee")
        .map((p) => String(p.getFirstValue()).replace(/^mailto:/i, "")),
    };
  });
}

function whatsapp(source: Source): RecordText[] {
  if (!source.offset || !source.dateOrder)
    throw new Failure(422, "Set dateOrder and offset for WhatsApp");
  const messages: RecordText[] = [];
  const header =
    /^\[?(\d{1,2})[/.](\d{1,2})[/.](\d{2}|\d{4}),? +(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([ap]m))?\]?\s+(?:- )?(.*)$/i;
  for (const line of source.raw.split(/\r?\n/)) {
    const match = header.exec(
      line.replace(/[\u200e\u200f]/g, "").replace(/\u202f/g, " "),
    );
    if (!match) {
      const last = messages.at(-1);
      if (last) last.body += "\n" + line;
      else if (line.trim())
        throw new Failure(422, "Unsupported WhatsApp header");
      continue;
    }
    const [, a, b, year, hour, minute, seconds, period, text] = match;
    const day = source.dateOrder === "DMY" ? a : b;
    const month = source.dateOrder === "DMY" ? b : a;
    const pad = (v: string | number | undefined) => String(v).padStart(2, "0");
    if (period && (+hour! < 1 || +hour! > 12))
      throw new Failure(422, "Invalid hour");
    const h = period
      ? (Number(hour) % 12) + (period.toLowerCase() === "pm" ? 12 : 0)
      : Number(hour);
    const starts = instant.parse(
      (year!.length === 2 ? "20" : "") +
        year +
        "-" +
        pad(month) +
        "-" +
        pad(day) +
        "T" +
        pad(h) +
        ":" +
        minute +
        ":" +
        (seconds || "00") +
        source.offset,
    );
    const split = text!.indexOf(": ");
    messages.push({
      starts,
      title: source.title || source.key,
      body: text!,
      entities: split > 0 ? [text!.slice(0, split)] : [],
    });
  }
  return messages;
}

export async function passages(source: Source, recorded: string) {
  const starts = source.at ?? recorded;
  let rows: RecordText[];
  try {
    switch (source.kind) {
      case "email":
        rows = [
          emailRecord(
            await PostalMime.parse(source.raw),
            source.title || source.key,
            starts,
          ),
        ];
        break;
      case "calendar":
        rows =
          source.format === "google-event"
            ? googleEvent(source)
            : calendar(source);
        break;
      case "whatsapp":
        rows = whatsapp(source);
        break;
      default:
        rows = [
          {
            title: source.title || source.key,
            body: source.raw,
            starts,
            ends: source.until,
            entities: [],
          },
        ];
    }
  } catch (error) {
    if (error instanceof Failure) throw error;
    throw new Failure(422, "Invalid source format or timestamp");
  }
  if (!rows.length) throw new Failure(422, "Empty import");
  const chunks: RecordText[] = [];
  for (const row of rows) {
    if (row.ends && row.ends <= row.starts)
      throw new Failure(422, "Invalid time interval");
    const entities = [
      ...new Set(
        [...row.entities, ...source.entities].map(normalize).filter(Boolean),
      ),
    ];
    const chars = Array.from(row.body);
    for (let i = 0; i < Math.max(chars.length, 1); i += 1100) {
      chunks.push({
        ...row,
        title: row.title.slice(0, 512),
        entities,
        body: chars.slice(i, i + 1200).join(""),
      });
      if (chunks.length > 2000)
        throw new Failure(413, "Split into smaller imports");
      if (i + 1200 >= chars.length) break;
    }
  }
  return chunks;
}
