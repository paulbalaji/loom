import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { archive, identity, note, reader, target } from "./service-fixture.mjs";

const link = {
  subject_id: "person:ada-1",
  subject: "Ada",
  relation: "member",
  object_id: "organization:cedar",
  object: "Cedar Club",
  valid_from: "2025-04-01T00:00:00Z",
  valid_until: "2025-05-01T00:00:00Z",
};
const proposal = (source, fields = {}) => ({
  source_id: source.id,
  ordinal: 0,
  ...link,
  ...fields,
});
const review = (api, { id, revision }, action, status = 200, fields = {}) =>
  api("/relationships/review", { id, revision, action, ...fields }, status);
const search = async (api, query = {}) =>
  (await api("/relationships/search", query)).relationships;

test("the search token cannot propose, review or list relationships", async (t) => {
  const api = await archive(t).start();
  const source = await api("/sources", note);
  const data = proposal(source);
  for (const path of [
    "/relationships",
    "/relationships/review",
    "/relationships/search",
    "/relationships/history",
  ])
    await api(path, data, 401, reader);
  for (const invalid of [
    { subject_id: "Ada" },
    { subject_id: "person:" },
    { subject_id: link.object_id },
    { object_id: "place:cedar" },
    { relation: " " },
    { valid_until: link.valid_from },
    { valid_from: "2025-02-29T00:00:00Z" },
    { ordinal: "0" },
    { status: "approved" },
  ])
    await api("/relationships", { ...data, ...invalid }, 400);
  await api("/relationships", { ...data, ordinal: 1 }, 404);
  await api("/relationships", { ...data, source_id: "0".repeat(64) }, 404);
  const pending = await api("/relationships", data);
  assert.equal(pending.status, "pending");
  assert.equal(pending.revision, 1);
  assert.deepEqual(await search(api), []);
  assert.equal((await search(api, { status: "pending" }))[0].id, pending.id);
  await review(api, pending, "0", 400);
  await review(api, pending, "revoke", 409);
  await review(api, pending, "approve", 400, { subject: "Eve" });
  await review(api, pending, "correct", 400, { subject: "Eve" });
  await review(api, pending, "approve", 400, { revision: "1" });
  const rejected = await review(api, pending, "reject");
  assert.equal(rejected.status, "rejected");
  await review(api, rejected, "approve", 409);
  await review(api, pending, "approve", 409);
  assert.deepEqual(await search(api), []);
  assert.equal((await search(api, { status: "rejected" }))[0].id, pending.id);
  for (const query of [
    { status: "unknown" },
    { status: "0" },
    { entity: "Ada" },
    { at: "today" },
    { limit: 0 },
    { before: "" },
    { before: "x".repeat(56) },
    { before: "2025-04-01T00:00:00.000Z" + "g".repeat(32) },
  ])
    await api("/relationships/search", query, 400);
});

test("a review between pages cannot skip pending links, including timestamp ties", async (t) => {
  const service = archive(t);
  const api = await service.start();
  const source = await api("/sources", note);
  const ids = [];
  for (let i = 0; i < 101; i++) {
    const row = await api(
      "/relationships",
      proposal(source, { subject_id: "person:" + i }),
    );
    ids.push(row.id);
  }
  // Use a single recorded instant so ordering cannot depend on the wall clock.
  const db = new DatabaseSync(service.file);
  try {
    db.exec(
      "UPDATE relationships SET recorded_at=(SELECT max(recorded_at) FROM relationships)",
    );
  } finally {
    db.close();
  }
  ids.sort().reverse();
  const page = (before) =>
    api("/relationships/search", { status: "pending", limit: 100, before });
  const first = await page();
  assert.deepEqual(
    first.relationships.map((row) => row.id),
    ids.slice(0, 100),
  );
  assert.ok(first.next);
  await review(api, first.relationships.at(-1), "approve");
  const last = await page(first.next);
  assert.deepEqual(
    last.relationships.map((row) => row.id),
    ids.slice(100),
  );
  assert.equal(last.next, null);
  assert.equal((await page()).next, null);
});

test("decision history is stable across pages, edits and source replacement until erasure", async (t) => {
  const api = await archive(t).start();
  const source = await api("/sources", note);
  let latest = await api("/relationships", proposal(source));
  const { id } = latest;
  const history = (revision) => api("/relationships/history", { id, revision });
  for (const fields of [
    {},
    { id: "bad" },
    { id, revision: 0 },
    { id, revision: "1" },
    { id, action: "approve" },
  ])
    await api("/relationships/history", fields, 400);
  await api("/relationships/history", { id: "0".repeat(32) }, 404);

  for (let i = 0; i < 5; i++) {
    latest = await review(api, latest, "approve");
    latest = await review(api, latest, "correct", 200, {
      ...link,
      relation: "member-" + i,
    });
  }
  const page = await history();
  assert.deepEqual(
    page.relationships.map((r) => r.revision),
    [11, 10, 9, 8, 7, 6, 5, 4, 3, 2],
  );
  assert.equal(page.next, 1);
  assert.equal(page.relationships[0].relation, "member-4");
  assert.equal(page.relationships[1].relation, "member-3");
  assert.equal(page.relationships[1].status, "approved");
  assert.equal(page.relationships[0].superseded_at, null);
  latest = await review(api, latest, "approve");
  const last = await history(page.next);
  assert.equal(last.next, null);
  assert.deepEqual(
    last.relationships.map((r) => r.revision),
    [1],
  );
  assert.equal(last.relationships[0].body, note.raw);
  assert.equal(last.relationships[0].source_id, source.id);
  assert.equal(last.relationships[0].status, "pending");
  await review(api, last.relationships[0], "reject", 409);
  await api("/sources", { ...note, raw: "Updated" });
  const prior = (await history()).relationships[0];
  assert.equal(prior.revision, latest.revision);
  assert.equal(prior.body, note.raw);
  assert.ok(prior.superseded_at);
  await review(api, prior, "revoke", 409);
  const { confirm } = await api("/forget", target);
  await api("/forget", { ...target, confirm });
  await api("/relationships/history", { id }, 404);
});

test("exact IDs distinguish shared names and keep contradictory evidence separate from alias search", async (t) => {
  const api = await archive(t).start();
  await api("/identity", identity);
  const first = await api("/sources", {
    ...note,
    raw: "a".repeat(1200) + " Ada joined Cedar Club.",
  });
  const second = await api("/sources", {
    ...note,
    key: "other",
    raw: "Ada did not join Cedar Club.",
  });
  const raw = await api("/search", { entity: "Ada" });
  for (const item of [
    proposal(first, { ordinal: 1 }),
    proposal(second, { relation: "not-member" }),
    proposal(first, { subject_id: "person:ada-2" }),
  ])
    await review(api, await api("/relationships", item), "approve");
  assert.deepEqual(await api("/search", { entity: "Ada" }), raw);
  const [hit] = await search(api, {
    entity: link.subject_id,
    relation: link.relation,
  });
  assert.equal(hit.source_id, first.id);
  assert.equal(hit.ordinal, 1);
  assert.equal(hit.body, "a".repeat(100) + " Ada joined Cedar Club.");
  assert.equal(hit.title, note.title);
  assert.equal(hit.kind, note.kind);
  assert.equal(hit.source_key, note.key);
  assert.equal((await search(api, { entity: link.object_id })).length, 3);
  assert.equal((await search(api, { entity: link.subject_id })).length, 2);
  assert.equal((await search(api, { entity: "person:ada-2" })).length, 1);
  assert.deepEqual(await search(api, { entity: "person:Ada-2" }), []);
  assert.equal(
    (await search(api, { relation: "not-member", limit: 1 }))[0].source_id,
    second.id,
  );
  assert.equal((await search(api, { at: link.valid_from })).length, 3);
  assert.deepEqual(await search(api, { at: link.valid_until }), []);
});

test("correction requires fresh approval and revocation retains point-in-time history across restart", async (t) => {
  const service = archive(t);
  const api = await service.start();
  const source = await api("/sources", note);
  const pending = await api("/relationships", proposal(source));
  const approved = await review(api, pending, "approve");
  const replacement = {
    ...link,
    relation: "attends",
    object: "Meetup",
    object_id: "event:meetup",
    valid_until: undefined,
  };
  await review(api, approved, "correct", 400, { ...replacement, ordinal: 0 });
  const edited = await review(api, approved, "correct", 200, replacement);
  assert.equal(edited.status, "pending");
  assert.deepEqual(await search(api), []);
  const current = await review(api, edited, "approve");
  assert.equal(
    (await search(api, { at: link.valid_until }))[0].valid_until,
    null,
  );
  const revoked = await review(api, current, "revoke");
  await review(api, revoked, "correct", 409, replacement);
  await service.crash();
  const recovered = await service.start();
  assert.deepEqual(await search(recovered), []);
  assert.equal((await search(recovered, { status: "revoked" }))[0].revision, 5);
  for (const state of [pending, approved, edited, current, revoked]) {
    const [hit] = await search(recovered, {
      asOf: state.recorded_at,
      status: state.status,
    });
    assert.equal(hit.revision, state.revision);
    assert.equal(hit.source_id, source.id);
    assert.equal(
      hit.object_id,
      state.revision < 3 ? link.object_id : replacement.object_id,
    );
  }
  assert.deepEqual(
    await search(recovered, {
      asOf: edited.recorded_at,
      relation: link.relation,
    }),
    [],
  );
});

test("source replacement hides relationships, stale erasures fail and confirmed erasure cascades", async (t) => {
  const service = archive(t);
  const api = await service.start();
  const first = await api("/sources", note);
  const before = await api("/forget", target);
  const pending = await api("/relationships", proposal(first));
  await api("/forget", { ...target, confirm: before.confirm }, 409);
  const preview = await api("/forget", target);
  const approved = await review(api, pending, "approve");
  await api("/forget", { ...target, confirm: preview.confirm }, 409);
  const newer = await api("/sources", { ...note, raw: "Rescheduled." });
  await api("/relationships", proposal(first), 404);
  await review(api, approved, "revoke", 409);
  assert.deepEqual(await search(api), []);
  assert.equal(
    (await search(api, { asOf: approved.recorded_at }))[0].source_id,
    first.id,
  );
  await api("/relationships", proposal(newer));
  const other = await api("/sources", { ...note, key: "independent" });
  await review(api, await api("/relationships", proposal(other)), "approve");
  const { relationships, confirm } = await api("/forget", target);
  assert.equal(relationships, 2);
  await api("/forget", { ...target, confirm });
  assert.deepEqual(
    (await search(api)).map((row) => row.source_id),
    [other.id],
  );
  assert.deepEqual(await search(api, { status: "pending" }), []);
  await service.crash();
  const db = new DatabaseSync(service.file, { readOnly: true });
  try {
    assert.equal(
      db
        .prepare("SELECT count(*) n FROM relationships WHERE source_id<>?")
        .get(other.id).n,
      0,
    );
    assert.equal(db.prepare("PRAGMA foreign_key_check").get(), undefined);
  } finally {
    db.close();
  }
});
