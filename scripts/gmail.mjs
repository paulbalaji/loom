import { z } from "zod";

const limit = 10;
const maxMimeBytes = 500_000;
const maxImportBytes = 4 * 1024 * 1024;
const interrupted = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_BODY_TIMEOUT",
]);
const token = z.string().min(1);
const messageId = z.string().regex(/^[A-Za-z0-9_-]{1,1024}$/);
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

export async function gmailMessage(get, key, { defer, large } = {}) {
  messageId.parse(key);
  let data;
  try {
    data = await get("messages/" + key, { format: "raw" });
  } catch (error) {
    if (error.status === 404) return { key, removed: true };
    if (!defer) throw error;
    if (error.status) {
      if (error.status !== 408 && !(error.status >= 500 && error.status < 600))
        throw error;
      return { key, deferred: "transient" };
    }
    if (
      error.name === "TimeoutError" ||
      interrupted.has(error.cause?.code ?? error.code)
    )
      return { key, deferred: "transient" };
    if (error instanceof SyntaxError) return { key, deferred: "malformed" };
    throw error;
  }
  if (data?.id !== key) throw new Error("Gmail message ID mismatch");
  try {
    return decode(key, message.parse(data), defer, large);
  } catch (error) {
    if (!defer) throw error;
    return { key, deferred: "malformed" };
  }
}

export function gmailRemoved(labels) {
  return labels.some((label) => label === "TRASH" || label === "SPAM");
}

export function gmailDate(internalDate) {
  return z.iso.datetime().parse(new Date(Number(internalDate)).toISOString());
}

function decode(key, result, defer, large) {
  if (gmailRemoved(result.labelIds)) return { key, removed: true };

  // Node's base64url decoder silently ignores some malformed input.
  const encoded = result.raw;
  const max = large ? maxImportBytes : maxMimeBytes;
  if (encoded && Buffer.byteLength(encoded, "base64url") > max) {
    if (defer) return { key, deferred: "oversized" };
    throw new Error("Gmail message exceeds 500,000 bytes");
  }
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
  if (!raw.trim() || raw.includes("\0"))
    throw new Error("Invalid Gmail MIME data");
  const change = { key, raw };
  if (result.internalDate) change.at = gmailDate(result.internalDate);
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

export async function gmailPage(
  get,
  cursor,
  filter = (keys) => keys,
  defer = false,
) {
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
    changes.push(await gmailMessage(get, key, { defer }));
  if (keys.length > limit) next.pending = keys.slice(limit);
  return { changes, cursor: next, more: more || keys.length > limit };
}
