import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { options, sync } from "../scripts/sync.mjs";
import { createTestWorker, reader } from "./worker.mjs";

const profile = { emailAddress: "owner@example.test", historyId: "100" };
const binding = {
  ...options(["gmail"]),
  account: createHash("sha256").update(profile.emailAddress).digest("hex"),
};

async function mailbox(t, messages) {
  const { mf, api } = await createTestWorker();
  t.after(() => mf.dispose());
  const fetched = [];
  function get(path) {
    if (path === "profile") return profile;
    if (path === "messages")
      return { messages: Object.keys(messages).map((id) => ({ id })) };
    if (path === "history") return { historyId: "101" };
    const id = path.slice("messages/".length);
    fetched.push(id);
    const value = messages[id];
    if (typeof value === "number")
      throw Object.assign(new Error("temporary"), { status: value });
    return { id, raw: Buffer.from(value).toString("base64url") };
  }
  async function run(...flags) {
    const result = await sync(options(["gmail", ...flags]), get, api);
    for (const id of Object.keys(messages))
      assert.ok(!JSON.stringify(result).includes(id));
    return result;
  }
  async function list() {
    const result = await api("/sync/deferred", {});
    assert.deepEqual(Object.keys(result), ["items"]);
    for (const id of Object.keys(messages))
      assert.ok(!JSON.stringify(result).includes(id));
    for (const item of result.items) {
      assert.deepEqual(Object.keys(item).sort(), [
        "attempts",
        "reason",
        "slot",
        "updated_at",
      ]);
      assert.ok(Number.isSafeInteger(item.slot) && item.slot > 0);
      assert.ok(Number.isFinite(Date.parse(item.updated_at)));
    }
    return result.items;
  }
  return {
    api,
    list,
    run,
    fetched,
    status: () => api("/sync/status", binding),
  };
}

test("Gmail commits a mixed page only with opt-in deferral, then imports the original attachment", async (t) => {
  const large = [
    "Subject: Expedition",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="demo"',
    "",
    "--demo",
    "Content-Type: text/plain; charset=UTF-8",
    "",
    "Lighthouse café",
    "--demo",
    "Content-Type: application/octet-stream",
    'Content-Disposition: attachment; filename="fixture.bin"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.alloc(400000, 42)
      .toString("base64")
      .match(/.{1,76}/g)
      .join("\r\n"),
    "--demo--",
    "",
  ].join("\r\n");
  const messages = {
    private_attachment: large,
    private_invalid: "X: no content\r\n\r\n",
    private_temporary: 503,
    private_valid: "Subject: Harbour\r\n\r\nBeacon",
  };
  const { run, api, status, list, fetched } = await mailbox(t, messages);
  await assert.rejects(run(), /exceeds 500,000 bytes/);
  assert.deepEqual(await status(), { cursor: null, ticket: null });
  assert.deepEqual(await list(), []);
  assert.deepEqual(await run("--defer"), {
    processed: 4,
    inserted: 1,
    excluded: 0,
    deferred: 3,
    more: true,
  });
  assert.equal((await api("/search", { q: "Beacon" })).hits.length, 1);
  const queued = await list();
  assert.deepEqual(queued.map((item) => item.reason).sort(), [
    "malformed",
    "oversized",
    "transient",
  ]);
  assert.ok(queued.every((item) => item.attempts === 1));
  const slot = (reason) =>
    String(queued.find((item) => item.reason === reason).slot);
  const before = await status();
  fetched.length = 0;
  const retry = await run("--retry", slot("oversized"));
  assert.equal(retry.deferred, 1);
  assert.equal(retry.more, false);
  const updated = (await list()).find((item) => item.reason === "oversized");
  assert.equal(String(updated.slot), slot("oversized"));
  assert.equal(updated.attempts, 2);
  const middle = await status();
  assert.notEqual(middle.ticket, before.ticket);
  assert.deepEqual(middle.cursor, before.cursor);
  assert.deepEqual(await run("--import", slot("oversized")), {
    processed: 1,
    inserted: 1,
    excluded: 0,
    deferred: 0,
    more: false,
  });
  const after = await status();
  assert.notEqual(after.ticket, middle.ticket);
  assert.deepEqual(after.cursor, before.cursor);
  const { hits } = await api("/search", { q: "Lighthouse" });
  assert.equal(hits.length, 1);
  const { original } = await api("/sources/" + hits[0].source_id);
  assert.ok(Buffer.from(original.raw).equals(Buffer.from(large)));

  messages.private_temporary = "Subject: Ferry\r\n\r\nQuayside";
  assert.equal((await run("--retry", slot("transient"))).inserted, 1);
  assert.deepEqual(fetched, [
    "private_attachment",
    "private_attachment",
    "private_temporary",
  ]);
  assert.deepEqual(
    (await list()).map((item) => item.reason),
    ["malformed"],
  );
  assert.equal((await api("/search", { q: "Quayside" })).hits.length, 1);
});

test("only the bound owner can retry, and forgetting a slot blocks a later scan", async (t) => {
  const messages = { private_remote: 503 };
  const { run, api, list, fetched } = await mailbox(t, messages);
  await run("--defer");
  await api("/sync/deferred", {}, 401, reader);
  const [{ slot }] = await list();
  const request = { ...binding, retry: slot };
  await api("/sync/status", request, 401, reader);
  await api("/sync/status", { ...request, account: "b".repeat(64) }, 409);
  const { ticket, key } = await api("/sync/status", request);
  assert.equal(key, "private_remote");
  const page = {
    ...request,
    ticket,
    defer: true,
    more: false,
    cursor: {},
    changes: [{ key, raw: "Subject: Late\r\n\r\nReject" }],
  };
  await api("/sync/page", page, 401, reader);
  await api("/sync/page", { ...page, retry: undefined, large: true }, 400);
  await api(
    "/sync/page",
    { ...page, changes: [{ key: "other", removed: true }] },
    400,
  );
  await run("--retry", String(slot));
  await api("/sync/page", page, 409);
  assert.equal((await list())[0].attempts, 2);
  await api("/forget", { slot }, 401, reader);
  const { confirm } = await api("/forget", { slot });
  assert.ok(confirm);
  await api("/forget", { slot, confirm });
  assert.deepEqual(await list(), []);
  await api("/sync/status", request, 404);
  fetched.length = 0;
  messages.private_remote = "Subject: Restored\r\n\r\nExcluded";
  assert.deepEqual(await run("--restart"), {
    processed: 1,
    inserted: 0,
    excluded: 1,
    more: true,
  });
  assert.deepEqual(fetched, []);
  assert.deepEqual((await api("/search", {})).hits, []);
});

test("a full queue rolls back valid mail, originals and the checkpoint", async (t) => {
  const { api, mf, db } = await createTestWorker();
  t.after(() => mf.dispose());
  await db
    .prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<100)
 INSERT INTO sync_deferred(source_key,remote_id,reason,attempts,updated_at)
 SELECT 'existing'||i,'item'||i,'transient',1,'2025-01-01' FROM n`,
    )
    .run();
  const page = {
    ...binding,
    more: true,
    ticket: null,
    cursor: { historyId: "1" },
    defer: true,
    changes: [
      { key: "ok", raw: "Subject: Beacon\r\n\r\nHarbour" },
      { key: "new", deferred: "malformed" },
    ],
  };
  await api("/sync/page", page, 507);
  assert.deepEqual(await api("/sync/status", binding), {
    ticket: null,
    cursor: null,
  });
  assert.equal((await api("/sync/deferred", {})).items.length, 100);
  assert.deepEqual((await api("/search", {})).hits, []);
  assert.equal(
    (await (await mf.getR2Bucket("ORIGINALS")).list()).objects.length,
    0,
  );
});

test("deferred edits keep the last good version through reconciliation and removal ends visibility", async (t) => {
  const { api, mf } = await createTestWorker();
  t.after(() => mf.dispose());
  const page = {
    ...binding,
    more: false,
    ticket: null,
    cursor: { historyId: "1" },
  };
  const key = "existing";
  const original = { key, raw: "Subject: Beacon\r\n\r\nHarbour" };
  await api("/sync/page", { ...page, changes: [original] });
  const { ticket } = await api("/sync/status", binding);
  const changes = [{ key, deferred: "transient" }];
  await api("/sync/page", { ...page, ticket, changes }, 400);
  await api(
    "/sync/page",
    { ...page, ticket, defer: true, large: true, changes },
    400,
  );
  await api("/sync/page", {
    ...page,
    ticket,
    defer: true,
    restart: true,
    changes,
  });
  const [{ slot }] = (await api("/sync/deferred", {})).items;
  const retry = {
    ...page,
    defer: true,
    retry: slot,
    ticket: (await api("/sync/status", binding)).ticket,
  };
  await api(
    "/sync/page",
    { ...retry, changes: [{ ...original, key: "unrelated" }] },
    400,
  );
  await api("/sync/page", { ...retry, changes: [original, original] }, 400);
  const [hit] = (await api("/search", { q: "Harbour" })).hits;
  assert.ok(hit);
  await api("/sync/page", { ...retry, changes: [{ key, removed: true }] });
  assert.deepEqual((await api("/sync/deferred", {})).items, []);
  assert.deepEqual((await api("/search", { q: "Harbour" })).hits, []);
  assert.equal(
    (await api("/sources/" + hit.source_id)).original.raw,
    original.raw,
  );
});
