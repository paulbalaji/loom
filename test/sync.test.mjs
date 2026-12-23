import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { failure, googleGet, options, sync } from "../scripts/sync.mjs";
import { createTestWorker, reader, owner } from "./worker.mjs";

const gmail = options(["gmail"]);
const binding = { ...gmail, account: "a".repeat(64) };
const letter = { key: "a", raw: "Subject: Amber\r\n\r\nLighthouse" };
const page = {
  ...binding,
  ticket: null,
  changes: [letter],
  cursor: { historyId: "1" },
  more: false,
};

async function local(t) {
  const worker = await createTestWorker();
  t.after(() => worker.mf.dispose());
  const bucket = await worker.mf.getR2Bucket("ORIGINALS");
  const hits = async (filters = {}) =>
    (await worker.api("/search", filters)).hits;
  return { ...worker, bucket, hits };
}

test("Gmail sync checkpoints, resumes after revocation and only reconciles a complete fresh scan", async (t) => {
  const { api, hits } = await local(t);
  let calls = [];
  const get = async (path, params) => {
    calls.push(path);
    if (path === "profile")
      return { emailAddress: "owner@example.test", historyId: "100" };
    if (path === "messages") return { messages: [{ id: "a" }, { id: "b" }] };
    if (path === "history") {
      assert.equal(params.startHistoryId, "100");
      return { historyId: "101" };
    }
    return {
      id: path.split("/")[1],
      raw: Buffer.from(letter.raw).toString("base64url"),
    };
  };
  assert.deepEqual(await sync(gmail, get, api), {
    processed: 2,
    inserted: 2,
    excluded: 0,
    more: true,
  });
  assert.deepEqual(calls, ["profile", "messages", "messages/a", "messages/b"]);
  await assert.rejects(
    sync(
      gmail,
      (p) => (p === "profile" ? get(p) : Promise.reject({ status: 401 })),
      api,
    ),
    { status: 401 },
  );
  calls = [];
  assert.equal((await sync(gmail, get, api)).more, false);
  assert.deepEqual(calls, ["profile", "history"]);
  const next = (p, params) =>
    p === "messages" ? { messages: [{ id: "b" }] } : get(p, params);
  await assert.rejects(
    sync(
      gmail,
      (p) => (p === "history" ? Promise.reject({ status: 404 }) : get(p)),
      api,
    ),
    { code: "GMAIL_HISTORY_EXPIRED" },
  );
  assert.equal(
    (await sync(options(["gmail", "--restart"]), next, api)).inserted,
    0,
  );
  assert.equal((await hits()).length, 2);
  await sync(gmail, next, api);
  const [kept] = await hits();
  assert.equal((await hits()).length, 1);
  const target = { kind: "email", key: kept.source_key };
  const { confirm } = await api("/forget", target);
  await api("/forget", { ...target, confirm });
  calls = [];
  const fresh = await sync(options(["gmail", "--restart"]), get, api);
  assert.deepEqual(fresh, {
    processed: 2,
    inserted: 1,
    excluded: 1,
    more: true,
  });
  assert.deepEqual(calls, ["profile", "messages", "messages/a"]);
  await assert.rejects(
    sync(
      gmail,
      async (p) => {
        assert.equal(p, "profile");
        return { emailAddress: "wrong@example.test" };
      },
      (path, data) =>
        api(path, data, 409).then(() => {
          throw new Error("wrong account");
        }),
    ),
    /wrong account/,
  );
});

test("Calendar sync applies the current occurrence, then retires a cancellation", async (t) => {
  const { api, hits } = await local(t);
  const calendar = options([
    "calendar",
    "2026-04-01T00:00:00Z",
    "2026-05-01T00:00:00Z",
  ]);
  let cancelled = false;
  const get = async (path, params) => {
    if (path === "calendars/primary") return { id: "owner@example.test" };
    if (path.endsWith("/events")) {
      if (cancelled) assert.equal(params.syncToken, "A");
      return { items: [{ id: "one" }], nextSyncToken: cancelled ? "B" : "A" };
    }
    return cancelled
      ? { id: "one", status: "cancelled" }
      : {
          id: "one",
          summary: "Lighthouse",
          start: { dateTime: "2026-04-04T18:00:00Z" },
          end: { dateTime: "2026-04-04T18:30:00Z" },
        };
  };
  await sync(calendar, get, api);
  const [hit] = await hits({ q: "lighthouse" });
  assert.equal(hit.kind, "calendar");
  cancelled = true;
  await sync(calendar, get, api);
  assert.equal((await hits()).length, 0);
  assert.equal((await hits({ asOf: hit.recorded_at })).length, 1);
});

test("owner-only page rejects broken records and rolls back D1 and staged originals together", async (t) => {
  const { api, bucket, db, hits } = await local(t);
  await api("/sync/status", binding, 401, reader);
  await api("/sync/page", page, 401, reader);
  await api(
    "/sync/check",
    { ...binding, ticket: null, keys: ["a"] },
    401,
    reader,
  );
  await api("/sync/page", { ...page, changes: [letter, letter] }, 400);
  await api(
    "/sync/page",
    { ...page, changes: [letter, { key: "b", raw: "X: empty\r\n\r\n" }] },
    422,
  );
  await db
    .prepare(
      "CREATE TRIGGER fail_test BEFORE INSERT ON passages BEGIN SELECT raise(ABORT, 'test'); END",
    )
    .run();
  await api("/sync/page", page, 500);
  assert.deepEqual(await api("/sync/status", binding), {
    ticket: null,
    cursor: null,
  });
  assert.equal((await bucket.list()).objects.length, 0);
  assert.equal((await hits()).length, 0);
  await db.prepare("DROP TRIGGER fail_test").run();
  await api("/sync/page", page);
  assert.equal((await hits()).length, 1);
  await api("/sync/page", page, 409);
  await api(
    "/sync/status",
    { ...binding, account: "b".repeat(64), restart: true },
    409,
  );
});

test("two overlapping writers only commit one observation and one cursor", async (t) => {
  const { mf, api, bucket, hits } = await local(t);
  const results = await Promise.all(
    ["1", "2"].map(async (historyId) => {
      const res = await mf.dispatchFetch("http://localhost/sync/page", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + owner,
        },
        body: JSON.stringify({
          ...page,
          cursor: { historyId },
          changes: [{ ...letter, raw: letter.raw + historyId }],
        }),
      });
      return res.status;
    }),
  );
  assert.deepEqual([...results].sort(), [200, 409]);
  const winner = String(results.indexOf(200) + 1);
  assert.equal((await api("/sync/status", binding)).cursor.historyId, winner);
  assert.equal((await hits())[0].body.trim(), "Lighthouse" + winner);
  assert.equal((await bucket.list()).objects.length, 1);
});

test("identical replay, provider deletion, reappearance and permanent owner erasure", async (t) => {
  const { api, bucket, db, hits } = await local(t);
  async function apply(change, restart = false) {
    const { ticket } = await api("/sync/status", binding);
    return api("/sync/page", { ...page, ticket, changes: [change], restart });
  }
  await apply(letter);
  const [first] = await hits();
  assert.equal((await apply(letter)).inserted, 0);
  await apply({ key: letter.key, removed: true });
  assert.equal((await hits()).length, 0);
  assert.equal((await apply(letter)).inserted, 1);
  assert.notEqual((await hits())[0].source_id, first.source_id);
  const target = { kind: "email", key: first.source_key };
  const { confirm, versions } = await api("/forget", target);
  assert.equal(versions, 2);
  await api("/forget", { ...target, confirm });
  assert.equal((await apply(letter, true)).excluded, 1);
  assert.equal(
    (await apply({ ...letter, raw: letter.raw + " edit" })).excluded,
    1,
  );
  assert.equal((await hits({ asOf: first.recorded_at })).length, 0);
  assert.equal((await bucket.list()).objects.length, 0);
  await api("/sources", { ...target, raw: letter.raw }, 400);
  await assert.rejects(
    db
      .prepare(
        "INSERT INTO sources(id,kind,source_key,recorded_at) VALUES(?,?,?,?)",
      )
      .bind("late", "email", target.key, first.recorded_at)
      .run(),
    /Excluded source/,
  );
});

test("only private token files, fixed Google GETs and redacted failures", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "loom-sync-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "credential");
  writeFileSync(file, "canary\n", { mode: 0o600 });
  const get = googleGet("gmail", file, async (url, init) => {
    assert.equal(
      url.href,
      "https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=10",
    );
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.authorization, "Bearer canary");
    return new Response("canary", { status: 403 });
  });
  await assert.rejects(get("https://example.test"), /Unexpected/);
  await assert.rejects(get("../other"), /Unexpected/);
  await assert.rejects(get("messages", { maxResults: 10 }), { status: 403 });
  chmodSync(file, 0o644);
  assert.throws(() => googleGet("gmail", file));
  assert.doesNotMatch(failure(new Error("canary")), /canary/);
  assert.throws(() => options(["gmail", "token"]));
});
