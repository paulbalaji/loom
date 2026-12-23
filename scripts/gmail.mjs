import { z } from "zod";

const limit = 10;
const maxMimeBytes = 500_000;
const token = z.string().min(1);
const messageId = z.string().regex(/^[A-Za-z0-9_-]+$/);
const ref = z.object({ id: messageId });
const events = z.array(z.object({ message: ref })).default([]);
const historyRecord = z.object({
  messages: z.array(ref).default([]),
  messagesAdded: events,
  messagesDeleted: events,
  labelsAdded: events,
  labelsRemoved: events,
});
const historyPage = z.object({
  history: z.array(historyRecord).default([]),
  historyId: token,
  nextPageToken: token.optional(),
});
const messagePage = z.object({
  messages: z.array(ref).max(limit).default([]),
  nextPageToken: token.optional(),
});
const message = ref.extend({
  labelIds: z.array(token).default([]),
  raw: token.optional(),
  internalDate: z.string().regex(/^\d+$/).optional(),
});
const checkpoint = z.strictObject({
  phase: z.enum(["messages", "history"]),
  historyId: token,
  pageToken: token.optional(),
  pending: z.array(messageId).min(1).optional(),
});

async function latest(get, key) {
  let result;
  try {
    result = message.parse(await get("messages/" + key, { format: "raw" }));
  } catch (error) {
    if (error.status === 404) return { key, removed: true };
    throw error;
  }
  if (result.id !== key) throw new Error("Gmail message ID mismatch");
  if (result.labelIds.some((label) => label === "TRASH" || label === "SPAM"))
    return { key, removed: true };

  // Node's base64url decoder silently ignores some malformed input.
  const encoded = result.raw;
  if (encoded && Buffer.byteLength(encoded, "base64url") > maxMimeBytes)
    throw new Error("Gmail message exceeds 500,000 bytes");
  if (
    !encoded ||
    !/^[\w-]+={0,2}$/.test(encoded) ||
    (encoded.endsWith("=") && encoded.length % 4 !== 0)
  ) {
    throw new Error("Invalid Gmail MIME data");
  }
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.toString("base64url") !== encoded.replace(/=+$/, ""))
    throw new Error("Invalid Gmail MIME data");
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    bytes,
  );
  const change = { key, raw };
  if (result.internalDate)
    change.at = new Date(Number(result.internalDate)).toISOString();
  return change;
}

async function history(get, params) {
  let response;
  try {
    response = await get("history", params);
  } catch (error) {
    if (error.status !== 404) throw error;
    throw Object.assign(
      new Error("Gmail history expired. Restart a full sync."),
      {
        status: 404,
        code: "GMAIL_HISTORY_EXPIRED",
      },
    );
  }
  return historyPage.parse(response);
}

export async function gmailPage(get, cursor, filter = (keys) => keys) {
  // Anchor the subsequent catch-up before reading even the first list page.
  const state =
    cursor === null
      ? {
          phase: "messages",
          historyId: token.parse((await get("profile")).historyId),
        }
      : checkpoint.parse(cursor);
  const { historyId, pageToken, pending } = state;
  const params = { maxResults: limit };
  if (pageToken) params.pageToken = pageToken;
  const ids = new Set();
  let next;
  let more;
  if (pending) {
    // A Gmail history record can contain thousands of message references.
    for (const key of pending) ids.add(key);
    next = { phase: "history", historyId, ...(pageToken && { pageToken }) };
    more = Boolean(pageToken);
  } else if (state.phase === "messages") {
    const page = messagePage.parse(await get("messages", params));
    for (const ref of page.messages) ids.add(ref.id);
    next = page.nextPageToken
      ? { phase: "messages", historyId, pageToken: page.nextPageToken }
      : { phase: "history", historyId };
    more = true;
  } else {
    const page = await history(get, { ...params, startHistoryId: historyId });
    for (const record of page.history) {
      for (const ref of record.messages) ids.add(ref.id);
      for (const events of [
        record.messagesAdded,
        record.messagesDeleted,
        record.labelsAdded,
        record.labelsRemoved,
      ]) {
        for (const { message } of events) ids.add(message.id);
      }
    }
    // Keep startHistoryId fixed across paginated requests, even when Gmail
    // returns a newer mailbox watermark on each page.
    next = page.nextPageToken
      ? { phase: "history", historyId, pageToken: page.nextPageToken }
      : { phase: "history", historyId: page.historyId };
    more = Boolean(page.nextPageToken);
  }
  const keys = [...ids];
  const changes = [];
  for (const key of await filter(keys.slice(0, limit)))
    changes.push(await latest(get, key));
  if (keys.length > limit) next.pending = keys.slice(limit);
  return { changes, cursor: next, more: more || keys.length > limit };
}
