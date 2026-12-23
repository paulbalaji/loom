import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { archive, owner, reader } from "./service-fixture.mjs";

const changes = "/reminders/changes";
const change = "/reminders/change";
const review = "/reminders/review";
const replace = "/reminders/replace";
const replacementFields = { new_id: "replacement", minutes: 15 };
const empty = { items: [], next: null };
const calendar = { provider: "calendar", account: "example@example.test" };
const meeting = {
  key: "trip",
  title: "Cedar trip",
  raw: "Private itinerary",
  at: "2024-03-01T00:05:00.123Z",
};
const edited = { ...meeting, at: "2024-03-01T01:00:00.000Z" };
const removed = { ...calendar, items: [], removed: [meeting.key] };
const deferred = {
  ...calendar,
  items: [],
  deferred: [{ key: meeting.key, reason: "unreadable" }],
};
const current = async (api) => (await api("/search", {})).hits[0];
const target = ({ id, token }) => ({ id, token });

async function seed(api, ids = ["trip"]) {
  const { checkpoint } = await api("/sync/page", {
    ...calendar,
    items: [meeting],
  });
  const { source_id, source_key } = await current(api);
  for (const id of ids)
    await api("/reminders/event", { id, source_id, minutes: 0 });
  return { checkpoint, source_id, source_key };
}

async function notice(api, source_id, reason, current_source_id) {
  const page = await api(changes, {});
  const token = page.items[0]?.token;
  assert.match(token, /^[0-9a-f]{32}$/);
  assert.deepEqual(page, {
    items: [
      {
        id: "trip",
        due: meeting.at,
        source_id,
        state: source_id === current_source_id ? "pending" : "cancelled",
        reason,
        current_source_id,
        token,
      },
    ],
    next: null,
  });
  return target(page.items[0]);
}

async function details(api, expected) {
  const [item] = (await api(changes, {})).items;
  const detail = await api(change, { id: item.id });
  assert.deepEqual(detail, {
    ...item,
    previous: { title: meeting.title, at: meeting.at, until: null },
    current: expected,
  });
  return target(detail);
}

test("only the owner can read or review changes and malformed requests leave notices intact", async (t) => {
  const manager = "manage".repeat(7);
  const api = await archive(t).start({
    LOOM_WORKSPACE: "1",
    LOOM_MANAGE_TOKEN: manager,
  });
  const { checkpoint, source_id } = await seed(api);
  await api(change, { id: "trip" }, 404);
  await api("/sync/page", { ...removed, expected: checkpoint });
  const request = await notice(api, source_id, "removed", null);
  assert.deepEqual(await details(api, null), request);
  for (const [path, body] of [
    [changes, {}],
    [change, { id: request.id }],
    [review, request],
    [replace, { ...request, ...replacementFields }],
  ]) {
    for (const token of [null, reader]) await api(path, body, 401, token);
    const response = await fetch(api.url + path, {
      method: "POST",
      headers: {
        origin: api.url,
        "x-loom-workspace": "1",
        authorization: "Bearer " + manager,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 401, path);
    await response.json();
  }
  for (const id of ["", "bad id", "a".repeat(65), 1]) {
    await api(changes, { after: id }, 400);
    await api(change, { id }, 400);
    await api(review, { ...request, id }, 400);
  }
  await api(change, {}, 400);
  await api(change, request, 400);
  for (const token of [
    undefined,
    1,
    "a".repeat(31),
    "A".repeat(32),
    "g".repeat(32),
    "0".repeat(33),
  ])
    await api(review, { ...request, token }, 400);
  await api(review, { ...request, id: "missing" }, 404);
  assert.deepEqual(await notice(api, source_id, "removed", null), request);
});

test("an unreviewed cancellation tracks the latest revision across restart, replay and removal", async (t) => {
  const service = archive(t);
  let api = await service.start();
  const { checkpoint, source_id } = await seed(api, ["trip", "manual", "done"]);
  await api("/reminders/cancel", { id: "manual" });
  await api("/ack", { id: "done" });
  assert.deepEqual(await api(changes, {}), empty);
  const page = { ...calendar, expected: checkpoint, items: [edited] };
  // A duplicate key fails after the first edit. Its cancellation must roll back too.
  await api("/sync/page", { ...page, removed: [meeting.key] }, 400);
  assert.deepEqual(await api(changes, {}), empty);
  assert.equal(
    (await api("/reminders/status", { id: "trip" })).state,
    "pending",
  );
  const first = await api("/sync/page", page);
  const replacement = (await current(api)).source_id;
  assert.notEqual(replacement, source_id);
  const old = await notice(api, source_id, "changed", replacement);
  await service.crash();
  api = await service.start();
  assert.equal((await api("/sync/page", page)).replayed, true);
  assert.deepEqual(await notice(api, source_id, "changed", replacement), old);
  const second = await api("/sync/page", {
    ...calendar,
    expected: first.checkpoint,
    items: [{ ...edited, title: "Updated itinerary", at: undefined }],
  });
  await api(review, old, 409);
  const next = await notice(
    api,
    source_id,
    "changed",
    (await current(api)).source_id,
  );
  assert.notEqual(next.token, old.token);
  assert.deepEqual(
    await details(api, { title: "Updated itinerary", at: null, until: null }),
    next,
  );
  await api(replace, { ...next, ...replacementFields }, 409);
  const final = { ...removed, expected: second.checkpoint };
  await api("/sync/page", final);
  await api(review, next, 409);
  const latest = await notice(api, source_id, "removed", null);
  await api(replace, { ...latest, ...replacementFields }, 409);
  assert.deepEqual(await api(review, latest), { id: "trip", reviewed: true });
  await api(change, { id: latest.id }, 404);
  await api(review, latest, 409);
  assert.equal((await api("/sync/page", final)).replayed, true);
  assert.deepEqual(await api(changes, {}), empty);
  assert.equal(
    (await api("/reminders/status", { id: "trip" })).state,
    "cancelled",
  );
});

test("a cancelled change survives deferral and unchanged retry, with a fresh review token each time", async (t) => {
  const api = await archive(t).start();
  const { checkpoint, source_id } = await seed(api);
  const until = "2024-03-01T02:30:00.123Z";
  const items = [{ ...edited, title: undefined, until, entities: ["Ada"] }];
  const expected = { title: null, at: edited.at, until };
  const first = await api("/sync/page", {
    ...calendar,
    expected: checkpoint,
    items,
  });
  const replacement = (await current(api)).source_id;
  await notice(api, source_id, "changed", replacement);
  const initial = await details(api, expected);
  const second = await api("/sync/page", {
    ...deferred,
    expected: first.checkpoint,
  });
  await notice(api, source_id, "deferred", replacement);
  const paused = await details(api, null);
  await api(replace, { ...paused, ...replacementFields }, 409);
  await api(review, initial, 409);
  const retry = await api("/sync/retry", {
    ...calendar,
    expected: second.checkpoint,
    items,
  });
  assert.equal(retry.inserted, 0);
  await notice(api, source_id, "changed", replacement);
  const resolved = await details(api, expected);
  await api(replace, { ...initial, ...replacementFields }, 409);
  await api(review, initial, 409);
  await api(review, paused, 409);
  await api(review, resolved);
  await api(replace, { ...resolved, ...replacementFields }, 409);
  await api("/reminders/status", { id: replacementFields.new_id }, 404);
});

test("replacement rejects malformed requests and never reuses an existing event receipt", async (t) => {
  const api = await archive(t).start();
  const { checkpoint, source_id } = await seed(api);
  await api("/sync/page", {
    ...calendar,
    expected: checkpoint,
    items: [edited],
  });
  const latest = (await current(api)).source_id;
  const initial = await notice(api, source_id, "changed", latest);
  const request = { ...initial, ...replacementFields };
  for (const fields of [
    { id: "bad id" },
    { new_id: undefined },
    { new_id: "/path" },
    { token: undefined },
    { token: "A".repeat(32) },
    { minutes: undefined },
    { minutes: -1 },
    { minutes: 10081 },
    { minutes: 1.5 },
    { minutes: "15" },
    { source_id: latest },
  ])
    await api(replace, { ...request, ...fields }, 400);
  await api(replace, { ...request, id: "missing" }, 404);
  const id = request.new_id;
  await api("/reminders/event", {
    id,
    source_id: latest,
    minutes: request.minutes,
  });
  await api(replace, request, 409);
  await api("/ack", { id });
  await api(replace, request, 409);
  assert.equal((await api("/reminders/status", { id })).state, "acknowledged");
  assert.deepEqual(await notice(api, source_id, "changed", latest), initial);
});

test("private edits and restored content stay distinct when the visible summary matches", async (t) => {
  const api = await archive(t).start();
  const { checkpoint, source_id } = await seed(api);
  const privateText = "Different private itinerary";
  const first = await api("/sync/page", {
    ...calendar,
    expected: checkpoint,
    items: [{ ...meeting, raw: privateText }],
  });
  const editedNotice = await api(change, { id: "trip" });
  assert.deepEqual(editedNotice.previous, editedNotice.current);
  assert.equal(editedNotice.details_changed, true);
  assert.ok(!JSON.stringify(editedNotice).includes(privateText));

  await api("/sync/page", {
    ...calendar,
    expected: first.checkpoint,
    items: [meeting],
  });
  const restored = await api(change, { id: "trip" });
  assert.equal(restored.details_changed, false);
  assert.notEqual(restored.current_source_id, source_id);
  assert.notEqual(restored.current_source_id, editedNotice.current_source_id);
  await api(replace, { ...target(editedNotice), ...replacementFields }, 409);
  await api(replace, { ...target(restored), ...replacementFields });
  const scheduled = await api("/reminders/status", {
    id: replacementFields.new_id,
  });
  assert.equal(scheduled.source_id, restored.current_source_id);
});

test("a failed insert rolls back replacement and only one concurrent retry wins", async (t) => {
  const service = archive(t);
  let api = await service.start();
  const { checkpoint, source_id } = await seed(api);
  const item = { ...edited, title: "New trip", at: "2024-03-01T01:00:00.123Z" };
  await api("/sync/page", { ...calendar, expected: checkpoint, items: [item] });
  const latest = (await current(api)).source_id;
  const initial = await notice(api, source_id, "changed", latest);
  const request = { ...initial, ...replacementFields };
  await service.crash();
  const db = new DatabaseSync(service.file);
  try {
    // FAIL leaves the inserted row in the transaction until the service rolls it back.
    db.exec(
      "CREATE TRIGGER fail_after_insert AFTER INSERT ON reminders WHEN NEW.id='blocked' BEGIN SELECT RAISE(FAIL,'synthetic failure'); END",
    );
  } finally {
    db.close();
  }
  api = await service.start();
  await api(replace, { ...request, new_id: "blocked" }, 500);
  await api("/reminders/status", { id: "blocked" }, 404);
  assert.deepEqual(await notice(api, source_id, "changed", latest), initial);

  const attempts = [request, { ...request, new_id: "competing" }];
  const results = await Promise.all(
    attempts.map(async (body) => {
      const response = await fetch(api.url + replace, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + owner,
        },
        body: JSON.stringify(body),
      });
      return { status: response.status, receipt: await response.json() };
    }),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  const winner = results.findIndex((r) => r.status === 200);
  const receipt = {
    id: attempts[winner].new_id,
    due: "2024-03-01T00:45:00.123Z",
  };
  assert.deepEqual(results[winner].receipt, receipt);
  await service.crash();
  api = await service.start();
  for (const attempt of attempts) await api(replace, attempt, 409);
  await api("/reminders/status", { id: attempts[1 - winner].new_id }, 404);
  assert.deepEqual(await api(changes, {}), empty);
  assert.deepEqual(await api("/reminders/status", { id: initial.id }), {
    id: initial.id,
    source_id,
    due: meeting.at,
    state: "cancelled",
    ready: false,
  });
  assert.deepEqual((await api("/inbox", {})).items, [
    { ...receipt, source_id: latest, body: "Calendar: New trip", ready: true },
  ]);
});

for (const revision of ["previous", "current"]) {
  test(
    "change details reject a damaged " + revision + " original",
    async (t) => {
      const service = archive(t);
      const api = await service.start();
      const { checkpoint, source_id } = await seed(api);
      await api("/sync/page", {
        ...calendar,
        expected: checkpoint,
        items: [edited],
      });
      const replacement = (await current(api)).source_id;
      const request = await notice(api, source_id, "changed", replacement);
      await service.crash();
      const db = new DatabaseSync(service.file);
      try {
        const result = db
          .prepare(
            "UPDATE originals SET blob=json_set(blob,'$.title','Damaged title') WHERE id=?",
          )
          .run(revision === "previous" ? source_id : replacement);
        assert.equal(result.changes, 1);
      } finally {
        db.close();
      }
      const restarted = await service.start();
      const error = await restarted(change, { id: request.id }, 500);
      assert.deepEqual(error, { error: "Internal Server Error" });
      assert.deepEqual(
        await notice(restarted, source_id, "changed", replacement),
        request,
      );
    },
  );
}

test("deferred changes resolve silently when unchanged and notify again on replacement", async (t) => {
  const api = await archive(t).start();
  const { checkpoint, source_id } = await seed(api);
  const first = await api("/sync/page", { ...deferred, expected: checkpoint });
  const paused = await notice(api, source_id, "deferred", source_id);
  assert.deepEqual(await details(api, null), paused);
  await api(replace, { ...paused, ...replacementFields }, 409);
  await api("/sync/retry", {
    ...calendar,
    expected: first.checkpoint,
    items: [meeting],
  });
  assert.deepEqual(await api(changes, {}), empty);
  await api(review, paused, 409);
  const second = await api("/sync/page", {
    ...deferred,
    expected: first.checkpoint,
  });
  const again = await notice(api, source_id, "deferred", source_id);
  await api(review, paused, 409);
  await api(review, again);
  assert.deepEqual(await api(changes, {}), empty);
  assert.deepEqual(await api("/inbox", {}), empty);
  await api("/sync/retry", {
    ...calendar,
    expected: second.checkpoint,
    items: [edited],
  });
  await api(review, again, 409);
  await notice(api, source_id, "changed", (await current(api)).source_id);
});

test("manual cancellation clears a pause notice even if the event is later removed", async (t) => {
  const api = await archive(t).start();
  const { checkpoint, source_id } = await seed(api);
  const first = await api("/sync/page", { ...deferred, expected: checkpoint });
  const pending = await notice(api, source_id, "deferred", source_id);
  await api("/reminders/cancel", { id: pending.id });
  await api(review, pending, 409);
  assert.deepEqual(await api(changes, {}), empty);
  await api("/sync/retry", { ...removed, expected: first.checkpoint });
  assert.deepEqual(await api(changes, {}), empty);
});

test("changes page by exclusive ASCII ID even after review, and forget erases notices", async (t) => {
  const api = await archive(t).start();
  const ids = ["0", "A", "B", "C", "D", "E", "F", "G", "H", "Z", "a", "z"];
  const { checkpoint, source_key } = await seed(api, ids.toReversed());
  await api("/sync/page", { ...removed, expected: checkpoint });
  const first = await api(changes, {});
  assert.deepEqual(
    first.items.map((item) => item.id),
    ids.slice(0, 10),
  );
  assert.equal(first.next, "Z");
  await api(review, { id: first.next, token: first.items[0].token }, 409);
  await api(review, target(first.items.at(-1)));
  const last = await api(changes, { after: first.next });
  assert.deepEqual(
    last.items.map((item) => item.id),
    ["a", "z"],
  );
  assert.equal(last.next, null);
  assert.deepEqual(await api(changes, { after: "Y" }), last);
  await api(review, target(first.items[0]));
  const full = await api(changes, {});
  assert.equal(full.items.length, 10);
  assert.equal(full.next, null);
  const selector = { kind: "document", key: source_key };
  const { confirm } = await api("/forget", selector);
  await api("/forget", { ...selector, confirm });
  assert.deepEqual(await api(changes, {}), empty);
  await api(change, { id: last.items[0].id }, 404);
  await api(review, target(last.items[0]), 404);
});
