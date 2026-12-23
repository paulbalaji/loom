import assert from "node:assert/strict";
import test from "node:test";
import { ask, questionCommand } from "../scripts/native-ask.mjs";
import { archive, note, reader, target } from "./service-fixture.mjs";

const readOnly = (api) => (path, body) => api(path, body, 200, reader);

async function calendarFixture(t, reply) {
  const api = await archive(t).start();
  const calendar = { provider: "calendar", account: "fixture@example.test" };
  const item = {
    key: "trip",
    raw: "Ruby and Ewa meet at Cedar Pier.",
    at: "2025-04-01T09:00:00Z",
  };
  const first = await api("/sync/page", { ...calendar, items: [item] });
  const [hit] = (await api("/search", {})).hits;
  let paused;
  const defer = async () => {
    paused = await api("/sync/page", {
      ...calendar,
      expected: first.checkpoint,
      items: [],
      deferred: [{ key: item.key, reason: "unreadable" }],
    });
  };
  const retry = () =>
    api("/sync/retry", {
      ...calendar,
      expected: paused.checkpoint,
      items: [item],
    });
  const original = globalThis.fetch;
  const prompts = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.startsWith(api.url + "/")) return original(url, init);
    prompts.push(url);
    assert.equal(url, "http://127.0.0.1:11434/api/chat");
    const input = JSON.parse(JSON.parse(init.body).messages.at(-1).content);
    const content = JSON.stringify(await reply(input, defer));
    return Response.json({ message: { content } });
  });
  return { api, hit, retry, prompts };
}

test("a calendar deferral during review withholds the current answer but preserves explicit history", async (t) => {
  const { api, hit, prompts } = await calendarFixture(
    t,
    async (input, defer) => {
      if (input.support) {
        await defer();
        return { supported: true };
      }
      return {
        answer: "Cedar Pier",
        support: [{ number: 1, quote: "Cedar Pier" }],
      };
    },
  );
  const query = (options) =>
    ask(readOnly(api), "Where do Ruby and Ewa meet?", options);
  await assert.rejects(query({ chatModel: "fixture" }), /results changed/i);
  assert.equal((await query({ chatModel: "fixture" })).reason, "no_hits");
  assert.equal(prompts.length, 2);
  const earlier = await query({ asOf: hit.recorded_at });
  assert.match(earlier.answer, /Cedar Pier/);
  assert.equal(earlier.citations[0].source_id, hit.source_id);
});

test("calendar deferral during clarification pauses chat before further model calls until sync recovers", async (t) => {
  const { api, hit, prompts, retry } = await calendarFixture(
    t,
    async (_, defer) => {
      await defer();
      return { subjects: ["Ruby", "Ewa"] };
    },
  );
  const command = (name, ...args) =>
    questionCommand(api, [name, "trip", ...args]);
  const question = "Where do Ruby and Ewa meet?";
  const { id } = await command("chat", question);
  const options = JSON.stringify({
    followUp: true,
    chatModel: "fixture",
    embedModel: "local",
  });
  const follow = () => command("chat", "Where does she work?", options);
  const paused = /pending calendar update.*retry calendar sync/i;
  await assert.rejects(follow(), paused);
  const history = await command("history");
  assert.equal(history.calendar_pending, true);
  assert.equal(history.head, id);
  assert.equal(
    (await command("evidence", String(id))).passages[0].body,
    hit.body,
  );
  await assert.rejects(follow(), paused);
  await assert.rejects(command("chat", question), paused);
  await assert.rejects(
    command("chat", question, '{"chatModel":"fixture","embedModel":"local"}'),
    paused,
  );
  assert.equal(prompts.length, 1);
  await retry();
  assert.equal((await command("history")).calendar_pending, undefined);
  const next = await command("chat", question);
  assert.ok(next.id > id);
  assert.match(next.answer, /Cedar Pier/);
});

test("historical excerpts follow recording boundaries even when event dates run backwards", async (t) => {
  const api = await archive(t).start();
  const first = await api("/sources", {
    ...target,
    at: "2099-07-01T09:00:00Z",
    raw: "Meet at Cedar Pier.",
  });
  const second = await api("/sources", {
    ...target,
    at: "1999-07-01T09:00:00Z",
    raw: "Meet at Willow Wharf.",
  });
  const { recorded_at, superseded_at } = await api("/sources/" + first.id);
  assert.equal(superseded_at, (await api("/sources/" + second.id)).recorded_at);
  const question = "Where should we meet?";
  const query = (asOf) => ask(readOnly(api), question, { asOf });
  const before = new Date(Date.parse(recorded_at) - 1).toISOString();
  const empty = await query(before);
  assert.equal(empty.asOf, before);
  assert.equal(empty.reason, "no_hits");
  assert.deepEqual(empty.citations, []);
  const earlier = await query(recorded_at);
  assert.equal(earlier.asOf, recorded_at);
  assert.match(earlier.answer, /2099-07-01.*\nMeet at Cedar Pier\./);
  assert.deepEqual(earlier.citations, [{ source_id: first.id, ordinal: 0 }]);
  const later = await query(superseded_at);
  assert.equal(later.asOf, superseded_at);
  assert.match(later.answer, /1999-07-01.*\nMeet at Willow Wharf\./);
  assert.deepEqual(later.citations, [{ source_id: second.id, ordinal: 0 }]);
  const current = await ask(readOnly(api), question);
  assert.equal(current.asOf, undefined);
  assert.deepEqual(current.citations, later.citations);
});

test("a passage window includes overlapping meetings and excludes both touching edges", async (t) => {
  const api = await archive(t).start();
  const meeting = (key, at, until, venue) =>
    api("/sources", {
      kind: "note",
      key,
      at,
      until,
      raw: "Summit venue: " + venue,
    });
  const from = "2028-08-04T10:00:00.000Z";
  const until = "2028-08-04T11:00:00.000Z";
  const early = "2028-08-04T09:30:00.000Z";
  const late = "2028-08-04T11:30:00.000Z";
  await meeting("ends", early, from, "Foyer");
  await meeting("starts", until, late, "Gallery");
  const point = await meeting("point", from, undefined, "Cafe");
  const { id } = await meeting("spans", early, late, "Basil Hall");
  const { recorded_at: asOf } = await api("/sources/" + id);
  await meeting("spans", until, late, "Garden");
  const run = (opts) => ask(readOnly(api), "Summit venue?", opts);
  const past = await run({ asOf, from, until });
  assert.deepEqual(
    past.citations.map((c) => c.source_id),
    [point.id, id],
  );
  assert.equal(past.from, from);
  assert.equal(past.until, until);
  assert.equal(past.asOf, asOf);
  assert.match(past.answer, /Basil Hall/);
  assert.doesNotMatch(past.answer, /Foyer|Garden|Gallery/);
  assert.deepEqual((await run({ from, until })).citations, [
    { source_id: point.id, ordinal: 0 },
  ]);
  assert.equal((await run({ from: late })).reason, "no_hits");
  assert.equal((await run({ until: early })).reason, "no_hits");
});

test("an undated note uses its recorded time for passage windows", async (t) => {
  const api = await archive(t).start();
  const { id } = await api("/sources", {
    ...target,
    raw: "The lighthouse is blue.",
  });
  const { recorded_at: stamp } = await api("/sources/" + id);
  const run = (options) => ask(readOnly(api), "lighthouse", options);
  const next = new Date(Date.parse(stamp) + 1).toISOString();
  assert.equal((await run({ from: stamp })).citations[0].source_id, id);
  assert.equal((await run({ from: next })).reason, "no_hits");
  assert.equal((await run({ until: stamp })).reason, "no_hits");
  assert.equal(
    (await run({ from: stamp, until: next })).citations[0].source_id,
    id,
  );
});

test("a historical vector answer survives a later edit but not erasure during review", async (t) => {
  const api = await archive(t).start();
  const { id } = await api("/sources", note);
  const { recorded_at: asOf } = await api("/sources/" + id);
  const options = {
    asOf,
    from: note.at,
    until: note.until,
    chatModel: "fixture",
    embedModel: "local",
  };
  const vector = [1, 0];
  await api("/embeddings", {
    source_id: id,
    ordinal: 0,
    model: options.embedModel,
    vector,
  });
  const question = "Rendezvous location?";
  // Only the historical vector can recover this passage.
  assert.equal(
    (await ask(readOnly(api), question, { asOf })).reason,
    "no_hits",
  );
  const original = globalThis.fetch;
  const prompts = [];
  let reviews = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.startsWith(api.url + "/")) return original(url, init);
    if (url === "http://127.0.0.1:11434/api/embed")
      return Response.json({ embeddings: [vector] });
    assert.equal(url, "http://127.0.0.1:11434/api/chat");
    const input = JSON.parse(JSON.parse(init.body).messages.at(-1).content);
    prompts.push(input);
    if (input.support) {
      reviews++;
      if (reviews === 1) {
        await api("/sources", { ...note, raw: "Meet at Willow Wharf." });
      } else {
        const { confirm } = await api("/forget", target);
        await api("/forget", { ...target, confirm });
      }
    }
    const reply = input.support
      ? { supported: true }
      : {
          answer: "Cedar Pier",
          support: [{ number: 1, quote: "Cedar Pier" }],
        };
    return Response.json({ message: { content: JSON.stringify(reply) } });
  });
  const run = () => ask(readOnly(api), question, options);
  const outside = await ask(readOnly(api), question, {
    ...options,
    from: "2025-04-02T00:00:00Z",
    until: "2025-04-03T00:00:00Z",
  });
  assert.equal(outside.reason, "no_hits");
  assert.equal(prompts.length, 0);
  const first = await run();
  assert.equal(first.status, "answered");
  assert.equal(first.asOf, asOf);
  assert.equal(first.semantic, "active");
  assert.deepEqual(first.citations, [
    { source_id: id, ordinal: 0, quote: "Cedar Pier" },
  ]);
  await assert.rejects(run(), /results changed/i);
  assert.equal(reviews, 2);
  assert.equal(prompts.length, 4);
  for (const prompt of prompts) {
    assert.equal(prompt.asOf, asOf);
    assert.equal(prompt.from, new Date(note.at).toISOString());
    assert.equal(prompt.until, new Date(note.until).toISOString());
    assert.equal(prompt.question, question);
    assert.deepEqual(
      prompt.evidence.map((hit) => hit.body),
      [note.raw],
    );
  }
  assert.equal((await run()).reason, "no_hits");
  assert.equal(prompts.length, 4);
  assert.deepEqual((await api("/threads/list", {})).threads, []);
});
