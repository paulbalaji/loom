import test from "node:test";
import assert from "node:assert/strict";
import { gmailPage } from "../scripts/gmail.mjs";

const start = "90071992547409931";
const mime = "Subject: Café\r\n\r\nHello, 世界!\r\n";
const raw = Buffer.from(mime).toString("base64url");
const status = (status) =>
  Object.assign(new Error("synthetic error"), { status });
const ref = (id) => ({ id });
const event = (id) => ({ message: ref(id) });
const resume = (page) => JSON.parse(JSON.stringify(page.cursor));

async function emptyMailbox() {
  const page = await gmailPage(
    async (path) => (path === "profile" ? { historyId: start } : {}),
    null,
  );
  assert.equal(page.more, true);
  return resume(page);
}

test("initial scan catches changes since the profile read, even across list pages", async () => {
  const calls = [];
  const get = async (path, params = {}) => {
    calls.push(path);
    if (path === "profile") return { historyId: start };
    if (path === "messages") {
      assert.equal(params.maxResults, 10);
      if (!params.pageToken)
        return { messages: [ref("old"), ref("old")], nextPageToken: "next" };
      assert.equal(params.pageToken, "next");
      return { messages: [ref("gone")] };
    }
    if (path === "history") {
      assert.equal(params.startHistoryId, start);
      assert.equal(params.pageToken, undefined);
      return {
        historyId: "90071992547409939",
        history: [{ messagesAdded: [event("new")] }],
      };
    }
    assert.deepEqual(params, { format: "raw" });
    if (path === "messages/gone") throw status(404);
    return { id: path.slice(9), raw, internalDate: "1735689600000" };
  };
  const first = await gmailPage(get, null);
  assert.equal(first.more, true);
  assert.deepEqual(first.changes, [
    { key: "old", raw: mime, at: "2025-01-01T00:00:00.000Z" },
  ]);
  const second = await gmailPage(get, resume(first));
  assert.equal(second.more, true);
  assert.deepEqual(second.changes, [{ key: "gone", removed: true }]);
  const last = await gmailPage(get, resume(second));
  assert.equal(last.more, false);
  assert.equal(last.changes[0].key, "new");
  assert.deepEqual(calls, [
    "profile",
    "messages",
    "messages/old",
    "messages",
    "messages/gone",
    "history",
    "messages/new",
  ]);
  const caughtUp = await gmailPage(async (path, params) => {
    assert.equal(path, "history");
    assert.equal(params.startHistoryId, "90071992547409939");
    return { historyId: "90071992547409940" };
  }, resume(last));
  assert.equal(caughtUp.more, false);
  assert.deepEqual(caughtUp.changes, []);
});

test("history uses current state for duplicates, stale deletions, spam, trash and permanent removal", async () => {
  const calls = [];
  const page = await gmailPage(
    async (path) => {
      if (path === "history")
        return {
          historyId: "100000000000000000",
          history: [
            {
              messages: [ref("back"), ref("generic")],
              messagesDeleted: [event("back"), event("gone")],
            },
            {
              labelsAdded: [event("spam"), event("trash")],
              labelsRemoved: [event("back")],
              messagesAdded: [event("back")],
            },
          ],
        };
      const id = path.slice(9);
      calls.push(id);
      if (id === "gone") throw status(404);
      if (id === "spam" || id === "trash")
        return { id, labelIds: [id.toUpperCase()] };
      return {
        id,
        raw: Buffer.from(mime)
          .toString("base64")
          .replaceAll("+", "-")
          .replaceAll("/", "_"),
      };
    },
    await emptyMailbox(),
  );
  assert.equal(calls.length, 5);
  assert.deepEqual(page.changes, [
    { key: "back", raw: mime },
    { key: "generic", raw: mime },
    { key: "gone", removed: true },
    { key: "spam", removed: true },
    { key: "trash", removed: true },
  ]);
});

test("history fanout drains in bounded pages, preserving the original history ID across tokens", async () => {
  const historyCalls = [];
  const get = async (path, params) => {
    if (path !== "history") return { id: path.slice(9), raw };
    historyCalls.push(params);
    const count = params.pageToken ? 11 : 23;
    return {
      historyId: params.pageToken ? "91000000000000002" : "91000000000000001",
      nextPageToken: params.pageToken ? undefined : "token",
      history: [
        {
          messagesAdded: Array.from({ length: count }, (_, i) =>
            event((params.pageToken ? "b" : "a") + i),
          ),
        },
      ],
    };
  };
  let cursor = await emptyMailbox();
  const seen = new Set();
  for (const [i, count] of [10, 10, 3, 10, 1].entries()) {
    const page = await gmailPage(get, cursor);
    assert.equal(page.changes.length, count);
    assert.equal(page.more, i !== 4);
    for (const { key } of page.changes) seen.add(key);
    cursor = resume(page);
    assert.ok(!JSON.stringify(cursor).includes(raw));
  }
  assert.equal(seen.size, 34);
  assert.deepEqual(historyCalls, [
    { maxResults: 10, startHistoryId: start },
    { maxResults: 10, startHistoryId: start, pageToken: "token" },
  ]);
  await gmailPage(async (path, params) => {
    assert.equal(path, "history");
    assert.equal(params.startHistoryId, "91000000000000002");
    return { historyId: params.startHistoryId };
  }, cursor);
});

test("expired history requires a fresh scan, other errors propagate unchanged", async () => {
  const cursor = await emptyMailbox();
  for (const code of [404, 401, 403, 429, 500]) {
    const error = status(code);
    await assert.rejects(
      gmailPage(async (path) => {
        assert.equal(path, "history");
        throw error;
      }, cursor),
      code === 404
        ? { status: 404, code: "GMAIL_HISTORY_EXPIRED" }
        : (e) => e === error,
    );
  }
});

test("a failed batch can be retried without dropping a message or changing the input cursor", async () => {
  const cursor = await emptyMailbox();
  const before = structuredClone(cursor);
  let fail = true;
  const get = async (path) => {
    if (path === "history")
      return {
        historyId: "91000000000000002",
        history: [{ messages: [ref("a"), ref("b")] }],
      };
    if (fail && path === "messages/b") throw status(429);
    return { id: path.slice(9), raw };
  };
  await assert.rejects(gmailPage(get, cursor), { status: 429 });
  assert.deepEqual(cursor, before);
  fail = false;
  assert.deepEqual(
    (await gmailPage(get, cursor)).changes.map((item) => item.key),
    ["a", "b"],
  );
});

test("malformed history, wrong message IDs, invalid base64url and non-UTF-8 MIME fail closed", async () => {
  const cursor = await emptyMailbox();
  await assert.rejects(gmailPage(async () => ({ history: [{}] }), cursor));
  for (const message of [
    { id: "x", raw },
    { id: "a" },
    { id: "a", raw: "a*bc" },
    { id: "a", raw: "_w" },
  ]) {
    await assert.rejects(
      gmailPage(
        async (path) =>
          path === "history"
            ? {
                historyId: "91000000000000002",
                history: [{ messages: [ref("a")] }],
              }
            : message,
        cursor,
      ),
    );
  }
});

test("MIME limit counts decoded bytes, including multibyte characters", async () => {
  const cursor = await emptyMailbox();
  const read = (text) =>
    gmailPage(
      async (path) =>
        path === "history"
          ? { historyId: start, history: [{ messages: [ref("large")] }] }
          : { id: "large", raw: Buffer.from(text).toString("base64url") },
      cursor,
    );
  const atLimit = "é".repeat(250_000);
  assert.equal((await read(atLimit)).changes[0].raw, atLimit);
  await assert.rejects(read(atLimit + "a"), /exceeds 500,000 bytes/);
});
