import assert from "node:assert/strict";
import test from "node:test";
import { ask } from "../scripts/native-ask.mjs";
import { archive, note, reader, target } from "./service-fixture.mjs";

const path = "/sources/versions";
const empty = { versions: [], next: null };

test("source version metadata requires the owner and a strict UTC cursor", async (t) => {
  const manager = "manage".repeat(7);
  const api = await archive(t).start({
    LOOM_WORKSPACE: "1",
    LOOM_MANAGE_TOKEN: manager,
  });
  await api("/sources", note);
  await api(path, target, 401, reader);
  const response = await fetch(api.url + path, {
    method: "POST",
    headers: {
      origin: api.url,
      "x-loom-workspace": "1",
      authorization: "Bearer " + manager,
      "content-type": "application/json",
    },
    body: JSON.stringify(target),
  });
  assert.equal(response.status, 401);
  await response.json();
  for (const before of [
    "",
    "2024-02-30T12:00:00Z",
    "2024-02-29T12:00:00+00:00",
    "2024-02-29T12:00:00.12Z",
    null,
    4,
  ])
    await api(path, { ...target, before }, 400);
  for (const bad of [
    { key: target.key },
    { kind: target.kind },
    { ...target, key: "" },
    { ...target, kind: "unknown" },
  ])
    await api(path, bad, 400);
  assert.deepEqual(
    await api(path, { ...target, before: "1970-01-01T00:00:00Z" }),
    empty,
  );
});

test("version pages stay ordered across restart, newer writes and replay of old contents", async (t) => {
  const service = archive(t);
  let api = await service.start();
  const versions = [];
  for (let index = 0; index < 20; index++) {
    const { id } = await api("/sources", { ...note, raw: "Platform " + index });
    const { recorded_at } = await api("/sources/" + id);
    if (index) {
      assert.ok(versions[0].recorded_at < recorded_at);
      versions[0].superseded_at = recorded_at;
    }
    versions.unshift({ source_id: id, recorded_at, superseded_at: null });
  }
  const first = await api(path, target);
  assert.deepEqual(first, {
    versions: versions.slice(0, 10),
    next: versions[9].recorded_at,
  });
  await service.crash();
  api = await service.start();
  const newest = await api("/sources", note);
  const replay = await api("/sources", { ...note, raw: "Platform 0" });
  assert.equal(replay.inserted, false);
  assert.equal(replay.id, versions.at(-1).source_id);
  assert.equal((await api(path, target)).versions[0].source_id, newest.id);
  const second = await api(path, { ...target, before: first.next });
  assert.deepEqual(second, { versions: versions.slice(10), next: null });
  const earliest = second.versions.at(-1);
  assert.deepEqual(
    await api(path, { ...target, before: earliest.recorded_at }),
    empty,
  );
  const read = (url, data) => api(url, data, 200, reader);
  const past = await ask(read, "Platform?", { asOf: earliest.recorded_at });
  assert.equal(past.asOf, earliest.recorded_at);
  assert.deepEqual(past.citations, [
    { source_id: earliest.source_id, ordinal: 0 },
  ]);
  assert.match(past.answer, /Platform 0\b/);
  const { confirm } = await api("/forget", target);
  await api("/forget", { ...target, confirm });
  assert.deepEqual(await api(path, target), empty);
  assert.deepEqual(await api(path, { ...target, before: first.next }), empty);
  assert.equal(
    (await ask(read, "Platform?", { asOf: earliest.recorded_at })).reason,
    "no_hits",
  );
});

test("the same key in another kind and another key in the same kind stay separate", async (t) => {
  const api = await archive(t).start();
  const otherKind = { ...target, kind: "document" };
  const otherKey = { ...target, key: target.key + "-other" };
  const doc = await api("/sources", { ...note, ...otherKind });
  const sibling = await api("/sources", { ...note, ...otherKey });
  assert.deepEqual(await api(path, target), empty);
  const current = await api("/sources", note);
  for (const [selector, source] of [
    [target, current],
    [otherKind, doc],
    [otherKey, sibling],
  ]) {
    const { recorded_at } = await api("/sources/" + source.id);
    assert.deepEqual(await api(path, selector), {
      versions: [{ source_id: source.id, recorded_at, superseded_at: null }],
      next: null,
    });
  }
});
