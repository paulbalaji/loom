import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createTestWorker, owner, reader } from "./worker.mjs";

const note = {
  kind: "note",
  key: "field-book",
  raw: "The observation is booked for Saturday.",
};
const from = "2025-02-01T00:00:00Z",
  until = "2025-03-01T00:00:00Z";
async function fixture(t) {
  const { mf, db, api } = await createTestWorker();
  t.after(() => mf.dispose());
  const { id } = await api("/sources", note);
  const proposal = {
    source_id: id,
    ordinal: 0,
    text: "Meet at Alpine",
    model: "extract-test",
    from,
    until,
  };
  const find = async (filters = {}) =>
    (await api("/claims/search", filters)).claims;
  return { api, db, mf, proposal, find };
}

test("claims require owner access and a current source passage", async (t) => {
  const { api, proposal, find } = await fixture(t);
  for (const path of ["/claims", "/claims/review", "/claims/search"])
    await api(path, {}, 401, reader);
  await api("/claims", { ...proposal, status: "approved" }, 400);
  await api("/claims", { ...proposal, until: from }, 400);
  await api("/claims", { ...proposal, ordinal: 1 }, 404);
  await api("/claims/search", { from: until, until: from }, 400);
  const { id, revision, status } = await api("/claims", proposal);
  assert.equal(status, "pending");
  assert.deepEqual(await find(), []);
  const [pending] = await find({ status: "pending" });
  assert.equal(pending.evidence, note.raw);
  assert.equal(pending.source_key, note.key);
  assert.equal(pending.source_id, proposal.source_id);
  assert.equal(pending.ordinal, 0);
  const approved = await api("/claims/review", {
    id,
    revision,
    action: "approve",
  });
  assert.equal(approved.status, "approved");
  assert.deepEqual((await api("/search", { q: "Alpine" })).hits, []);
  assert.deepEqual((await api("/chat", { message: "Alpine" })).citations, []);
  await delay(5);
  await api("/sources", { ...note, raw: "Changed booking" });
  assert.deepEqual(await find(), []);
  assert.equal((await find({ asOf: approved.recorded_at }))[0].id, id);
  await api("/claims", proposal, 404);
  await api("/claims/review", { id, revision: 2, action: "reject" }, 409);
});

test("corrections preserve contradictory claims and use independent validity and review times", async (t) => {
  const { api, proposal, find } = await fixture(t);
  const { id } = await api("/claims", proposal);
  const original = await api("/claims/review", {
    id,
    revision: 1,
    action: "approve",
  });
  assert.deepEqual(await find({ from: until }), []);
  assert.deepEqual(await find({ until: from }), []);
  assert.equal((await find({ from, until })).length, 1);
  await delay(5);
  const rival = await api("/claims", { ...proposal, text: "Meet at the pier" });
  await api("/claims/review", { id: rival.id, revision: 1, action: "approve" });
  const edit = {
    id,
    revision: 2,
    action: "correct",
    text: "Meet at the quay",
    from: until,
  };
  await api("/claims/review", { ...edit, until: from }, 400);
  const corrected = await api("/claims/review", edit);
  assert.equal(corrected.model, proposal.model);
  assert.equal(corrected.revision, 3);
  assert.equal(corrected.valid_until, null);
  assert.equal((await find({ source_id: proposal.source_id })).length, 2);
  assert.deepEqual(await find({ q: "alpine" }), []);
  assert.deepEqual(await find({ id, until }), []);
  assert.equal(
    (await find({ id, asOf: original.recorded_at }))[0].text,
    proposal.text,
  );
  assert.equal(
    (await find({ id, asOf: corrected.recorded_at }))[0].text,
    edit.text,
  );
  await api("/claims/review", edit, 409);
  await api("/claims/review", { id, revision: 3, action: "reject" });
  assert.deepEqual(await find({ id }), []);
  assert.equal((await find({ id, status: "rejected" }))[0].revision, 4);
  await api("/claims/review", { id, revision: 4, action: "approve" }, 409);
  assert.equal((await find())[0].id, rival.id);
});

test("concurrent decisions append a single revision and preserve the pending snapshot", async (t) => {
  const { api, db, mf, proposal, find } = await fixture(t);
  const { id, revision, recorded_at } = await api("/claims", proposal);
  await delay(5);
  const replies = await Promise.all(
    ["approve", "reject"].map((action) =>
      mf.dispatchFetch("http://localhost/claims/review", {
        method: "POST",
        headers: {
          authorization: "Bearer " + owner,
          "content-type": "application/json",
        },
        body: JSON.stringify({ id, revision, action }),
      }),
    ),
  );
  assert.deepEqual(replies.map((r) => r.status).sort(), [200, 409]);
  assert.equal(
    (await db.prepare("SELECT count(*) AS n FROM claims").first()).n,
    2,
  );
  assert.deepEqual(await find({ status: "pending" }), []);
  assert.equal(
    (await find({ status: "pending", asOf: recorded_at }))[0].id,
    id,
  );
});

test("forgetting supporting evidence removes all revisions of its claims", async (t) => {
  const { api, db, proposal, find } = await fixture(t);
  const target = { kind: note.kind, key: note.key };
  const empty = await api("/forget", target);
  assert.equal(empty.claims, 0);
  const { id } = await api("/claims", proposal);
  await api("/forget", { ...target, confirm: empty.confirm }, 409);
  const stale = await api("/forget", target);
  assert.equal(stale.claims, 1);
  const approved = await api("/claims/review", {
    id,
    revision: 1,
    action: "approve",
  });
  await api("/forget", { ...target, confirm: stale.confirm }, 409);
  const { confirm } = await api("/forget", target);
  await api("/forget", { ...target, confirm });
  assert.deepEqual(await find({ asOf: approved.recorded_at }), []);
  assert.equal(await db.prepare("SELECT 1 FROM claims").first(), null);
});
