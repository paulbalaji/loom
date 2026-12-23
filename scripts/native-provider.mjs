import PostalMime from "postal-mime";
import { z } from "zod";
import { emailRecord } from "../src/connectors.ts";
import { googleRecord } from "../src/google-calendar.ts";
import { normalize } from "../src/types.ts";
import { calendarInterval } from "./calendar.mjs";
import { gmailDate, gmailRemoved } from "./gmail.mjs";

const limit = 500_000;
const readable = (text) =>
  text.isWellFormed() && !text.includes("\0") && text.trim().length > 0;
const label = (text) => readable(text) && Buffer.byteLength(text) <= 256;
const key = z.string().regex(/^[\w-]{1,256}$/);
const removed = z.strictObject({ key, removed: z.literal(true) });
const raw = z.strictObject({ key, raw: z.string().min(1) });
const mail = raw.extend({
  labelIds: z.array(z.string().min(1)).default([]),
  internalDate: z.string().regex(/^\d+$/).optional(),
});
const binding = {
  account: z.string().refine((s) => label(s) && s.trim() === s),
  expected: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullish(),
};
const utc = z.iso.datetime().transform((s) => new Date(s).toISOString());
const page = z.discriminatedUnion("provider", [
  z.strictObject({
    ...binding,
    provider: z.literal("gmail"),
    items: z.array(z.union([mail, removed])).max(10),
  }),
  z.strictObject({
    ...binding,
    provider: z.literal("calendar"),
    items: z.array(z.union([raw, removed])).max(10),
    timeZone: z.string().min(1),
    from: utc,
    until: utc,
  }),
]);

async function message(bytes, internalDate) {
  // Parse bytes directly. A binary attachment need not be valid UTF-8.
  const mail = await PostalMime.parse(bytes);
  if (!mail.headers.length) throw new Error("Missing email headers");
  return emailRecord(
    mail,
    "Email",
    internalDate ? gmailDate(internalDate) : "",
  );
}

export async function normalizePage(data) {
  const parsed = page.safeParse(data);
  if (!parsed.success) throw new Error("Invalid provider page");
  const { provider, account, expected, items, timeZone, from, until } =
    parsed.data;
  if (new Set(items.map((i) => i.key)).size !== items.length)
    throw new Error("Duplicate provider key");
  if (provider === "calendar") {
    if (from >= until) throw new Error("Invalid calendar window");
    try {
      Intl.DateTimeFormat("en", { timeZone });
    } catch {
      throw new Error("Invalid calendar time zone");
    }
  }
  const output = { provider, account, items: [] };
  if (expected !== undefined) output.expected = expected;
  for (const item of items) {
    const { key, raw: original } = item;
    if (item.removed) {
      (output.removed ??= []).push(key);
      continue;
    }
    const bytes = Buffer.from(original, "base64url");
    if (bytes.toString("base64url") !== original)
      throw new Error("Invalid provider base64url");
    const oversized = bytes.length > limit;
    const defer = () =>
      (output.deferred ??= []).push({
        key,
        reason: oversized ? "oversize" : "unreadable",
      });
    let event;
    if (provider === "calendar") {
      try {
        event = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        );
      } catch {
        defer();
        continue;
      }
      // A cancellation or oversized record must never affect another ID.
      if (event?.id !== key) throw new Error("Calendar event ID mismatch");
    }
    try {
      const span = event && calendarInterval(event, timeZone, { from, until });
      if (event ? !span : gmailRemoved(item.labelIds)) {
        (output.removed ??= []).push(key);
        continue;
      }
      if (oversized) {
        defer();
        continue;
      }
      const record = event
        ? googleRecord(event, "Calendar event", span.at, span.until)
        : await message(bytes, item.internalDate);
      const { title, body, starts, ends } = record;
      const raw = body.trim() || title;
      const entities = [
        ...new Set(record.entities.map(normalize).filter(Boolean)),
      ];
      if (Buffer.byteLength(raw) > limit) {
        (output.deferred ??= []).push({ key, reason: "oversize" });
        continue;
      }
      if (
        !readable(raw) ||
        !label(title) ||
        entities.length > 32 ||
        !entities.every(label)
      ) {
        defer();
        continue;
      }
      const change = { key, raw, original, title, entities };
      if (starts) change.at = utc.parse(starts);
      if (ends) change.until = utc.parse(ends);
      output.items.push(change);
    } catch {
      defer();
    }
  }
  return output;
}
