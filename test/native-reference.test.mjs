import assert from "node:assert/strict";
import test from "node:test";
import {
  needsConfirmation,
  resolveCandidates,
  resolveSubject,
  validSubject,
} from "../scripts/native-reference.mjs";

const model = "local";
const previous = "Where is Willow Hall?";
const latest = "When does it open?";

function fixture(t) {
  const requests = [];
  const replies = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "http://127.0.0.1:11434/api/chat");
    const request = JSON.parse(init.body);
    assert.equal(request.model, model);
    assert.equal(request.format, "json");
    requests.push(JSON.parse(request.messages.at(-1).content));
    const raw = replies.shift();
    if (raw instanceof Response) return raw;
    return Response.json({ message: { content: raw } });
  });
  return { requests, replies };
}

test("only sends a plausible reference and its previous question to the selected model", async (t) => {
  const { requests, replies } = fixture(t);
  for (const args of [
    [undefined, previous, latest],
    [model, undefined, latest],
    [model, previous, "Where is Elm Park?"],
    [model, "Which is nearer, Willow Hall or Elm Park?", latest],
  ])
    assert.equal(await resolveSubject(...args), undefined);
  assert.deepEqual(requests, []);
  replies.push('{"subject":"Willow Hall"}');
  assert.equal(await resolveSubject(model, previous, latest), "Willow Hall");
  assert.deepEqual(requests, [{ previous, latest }]);
});

test("skips ambiguous, malformed and invented subjects without rewriting the question", async (t) => {
  const { replies } = fixture(t);
  for (const reply of [
    "{}",
    "not JSON",
    '{"subject":"Willow Hall","extra":true}',
    '{"subject":["Willow Hall"]}',
    '{"subject":""}',
    '{"subject":"Elm Park"}',
    '{"subject":"willow hall"}',
    '{"subject":" Willow Hall"}',
    Response.json({}),
  ]) {
    replies.push(reply);
    assert.equal(await resolveSubject(model, previous, latest), undefined);
  }
});

test("bounds the literal subject and combined query in UTF-8 bytes", async (t) => {
  const { replies } = fixture(t);
  const subject = "é".repeat(64);
  const exact = latest.padEnd(4000 - Buffer.byteLength(subject + ": "), "?");
  const resolve = (name, question) => {
    replies.push(JSON.stringify({ subject: name }));
    return resolveSubject(model, "Where is " + name + "?", question);
  };
  assert.equal(await resolve(subject, exact), subject);
  assert.equal(await resolve(subject, exact + "?"), undefined);
  for (const invalid of [
    subject + "a",
    "A\u0000B",
    "A\u0085B",
    "A\nB",
    "A\u00a0",
    "A\ud800",
  ])
    assert.equal(await resolve(invalid, latest), undefined);
});

test("model transport failures surface to the caller", async (t) => {
  const { replies } = fixture(t);
  replies.push(new Response(null, { status: 503 }));
  await assert.rejects(
    resolveSubject(model, previous, latest),
    /Model unavailable/,
  );
});

test("candidate selection sends just two questions and keeps all alternatives", async (t) => {
  const { requests, replies } = fixture(t);
  for (const [prior, subjects] of [
    ["Did Willow Hall or Oak House reopen?", ["Willow Hall", "Oak House"]],
    ["Did Kim inspect Willow Hall and leave?", ["Willow Hall"]],
    ["Did Kim inspect Willow Hall?", []],
  ]) {
    replies.push(JSON.stringify({ subjects }));
    assert.deepEqual(await resolveCandidates(model, prior, latest), subjects);
    assert.deepEqual(requests.splice(0), [{ previous: prior, latest }]);
  }
});

test("missing or unusable input never requests candidates", async (t) => {
  const { requests } = fixture(t);
  for (const args of [
    [undefined, previous, latest],
    [model, undefined, latest],
    [model, previous, undefined],
    [model, previous, "Which door is open?"],
    [model, "   ", latest],
    [model, "x".repeat(4001), latest],
    [model, previous, latest + "é".repeat(2000)],
    [model, previous + "\0", latest],
  ])
    assert.deepEqual(await resolveCandidates(...args), []);
  assert.deepEqual(requests, []);
});

test("a malformed alternative invalidates the entire response", async (t) => {
  const { replies } = fixture(t);
  const prior = "Did Annette, Oren, OREN and Lakeview see it?";
  const run = () => resolveCandidates(model, prior, "Where were they?");
  for (const raw of [
    "invalid",
    "{}",
    '{"subjects":["Oren"],"chosen":0}',
    '{"subjects":"Oren"}',
    Response.json({}),
    ...[
      "Oren",
      "OREN",
      "Ann",
      "ette",
      "Invented",
      "it",
      "it?",
      " Oren",
      "",
      null,
      1,
      ["Lakeview"],
    ].map((s) => JSON.stringify({ subjects: ["Oren", s] })),
  ]) {
    replies.push(raw);
    assert.deepEqual(await run(), []);
  }
  replies.push(new Response(null, { status: 503 }));
  await assert.rejects(run(), /Model unavailable/);
});

test("remaining names and alternatives pause a single suggestion", () => {
  for (const [prior, subject] of [
    ["Did Ruby meet Ewa?", "Ruby"],
    ["Did Ruby meet Ewa?", "Ewa"],
    ["Éva met Lea?", "Lea"],
    ["Did you mean the hat or the coat?", "the coat"],
    ["How about Aster Pier versus the ferry?", "Aster Pier"],
  ])
    assert.ok(needsConfirmation(prior, subject));
  assert.equal(
    needsConfirmation("Where is the Cedar ferry?", "the Cedar ferry"),
    false,
  );
  assert.equal(needsConfirmation("Did I pack the hat?", "the hat"), false);
});

test("a weekday can qualify a name but locations, competing names and bundled alternatives still pause", () => {
  for (const [prior, subject] of [
    ["Did Ruby confide in Ewa?", "Ruby"],
    ["Did Ruby travel in Ewa's car?", "Ruby"],
    ["Did Ruby confide in June?", "Ruby"],
    ["Did Ruby or Ewa call?", "Ruby or Ewa"],
    ["Did Ruby and Ewa call?", "Ruby and Ewa"],
    ["Did Ruby meet Ewa on Tuesday?", "Ruby"],
    ["Did the carpet cover the car and the bike?", "car"],
    ["Did you pack the iPad with the charger?", "charger"],
    ["Did we take the red kayak on Sunday?", "kayak"],
  ])
    assert.equal(needsConfirmation(prior, subject), true, prior);
  assert.equal(needsConfirmation("Did Ruby call on Tuesday?", "Ruby"), false);
  assert.equal(
    needsConfirmation("Did you unplug and pack the iPad?", "iPad"),
    false,
  );
});

test("reject repeated phrases and more than six alternatives", async (t) => {
  const { replies } = fixture(t);
  const subjects = ["Ava", "Bo", "Cam", "Dan", "Eve", "Fran", "Gabriel"];
  replies.push(
    JSON.stringify({ subjects }),
    JSON.stringify({ subjects: ["the hat", "hat"] }),
  );
  assert.deepEqual(
    await resolveCandidates(model, subjects.join(", "), latest),
    [],
  );
  assert.deepEqual(
    await resolveCandidates(model, "Where is the hat?", latest),
    [],
  );
});

test("owner and model subject spans require whole words and fit the replay query", () => {
  const check = (s) => validSubject("Is " + s + " open?", latest, s);
  for (const s of ["Žofia", "Hall (A)", "X.Y", "山田", "é".repeat(64)])
    assert.ok(check(s));
  for (const s of [
    "",
    undefined,
    "...",
    "you",
    "we",
    "which",
    "it",
    "a\nb",
    "a\u0085b",
    "A\u202eb",
    "A\ud800",
    "é".repeat(65),
  ])
    assert.equal(check(s), false);
  for (const [prior, s] of [
    ["Will Willow open?", "Willowx"],
    ["Renée", "Ren"],
    ["E\u0301ric", "E"],
    ["Jean-Paul", "Jean"],
    ["Room12", "Room1"],
    ["A_B", "B"],
    ["Hall (A)", "Hall .A."],
  ])
    assert.equal(validSubject(prior, latest, s), false);
  assert.ok(validSubject("Anne, then Ann?", latest, "Ann"));
  const exact = latest.padEnd(4000 - Buffer.byteLength("Éva: "), "?");
  assert.ok(validSubject("Éva?", exact, "Éva"));
  assert.equal(validSubject("Éva?", exact + "?", "Éva"), false);
});
