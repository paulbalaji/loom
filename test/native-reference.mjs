import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { archive } from "./service-fixture.mjs";
import { questionCommand } from "../scripts/native-ask.mjs";

const thread = "travel";
const history = (api) => api("/threads/history", { thread });
const append = (api, turn, status) => api("/threads/append", turn, status);
const search = async (api, q) => (await api("/search", { q, limit: 5 })).hits;

async function prior(api, question, name = thread) {
  const { head } = await api("/threads/history", { thread: name });
  const hits = await search(api, question);
  const turn = {
    thread: name,
    head,
    question,
    model: null,
    status: hits.length ? "excerpts" : "insufficient",
    answer: hits.map((h) => h.body).join(" ") || "No evidence.",
    citations: hits.map(({ source_id, ordinal }) => ({ source_id, ordinal })),
    inputs: hits.map((h) => h.id),
  };
  return (await append(api, turn)).id;
}

test("replay checks every resolved input while retaining the original follow-up", async (t) => {
  const service = archive(t);
  let api = await service.start();
  const ferry = await api("/sources", {
    kind: "note",
    key: "ferry",
    raw: "The Cedar ferry departs at 08:20.",
  });
  const train = {
    kind: "note",
    key: "train",
    raw: "The train will leave at 09:30.",
  };
  await api("/sources", train);
  await api("/sources", {
    kind: "note",
    key: "memo",
    raw: "Referring applicants to the office.",
  });
  const head = await prior(api, "Where is the Cedar ferry?");
  const question = "When does it leave?";
  const subject = "Cedar ferry";
  const raw = await search(api, question);
  assert.deepEqual(
    raw.map((h) => h.source_key),
    ["train"],
  );
  const hits = await search(api, subject + ": " + question);
  assert.deepEqual(hits.map((h) => h.source_key).sort(), ["ferry", "train"]);
  const turn = {
    thread,
    head,
    question,
    subject,
    model: "local",
    status: "answered",
    answer: "08:20",
    citations: [{ source_id: ferry.id, ordinal: 0, quote: "08:20" }],
    inputs: hits.map((h) => h.id),
  };
  await append(api, { ...turn, inputs: raw.map((h) => h.id) }, 409);
  await append(api, { ...turn, inputs: [...turn.inputs].reverse() }, 409);
  await append(api, { ...turn, subject: "08:20" }, 400);
  // A subject appended after 24 distinct search terms would be dropped.
  const longQuestion =
    question +
    " " +
    Array.from({ length: 24 }, (_, i) => "detail" + i).join(" ");
  const longHead = await prior(api, "Where is the Cedar ferry?", "long");
  await append(api, {
    ...turn,
    thread: "long",
    head: longHead,
    question: longQuestion,
  });
  const { id } = await append(api, turn);
  await service.crash();
  api = await service.start();
  const [original, saved] = (await history(api)).turns;
  assert.equal(original.subject, null);
  assert.equal(saved.question, question);
  assert.equal(saved.subject, subject);
  assert.deepEqual(saved.inputs, turn.inputs);
  await append(api, turn, 409);
  await append(api, { ...turn, head: id }, 400);
  // Editing the uncited train removes only the second turn. The previous
  // head is current again, but replay must still reject the obsolete IDs.
  await api("/sources", { ...train, raw: "The train will leave at noon." });
  assert.equal((await history(api)).head, head);
  await append(api, turn, 409);
});

test("a choice survives restart but cannot cross threads, intervening turns or erasure", async (t) => {
  const service = archive(t);
  let api = await service.start();
  const key = { kind: "note", key: "ewa" };
  const { id } = await api("/sources", { ...key, raw: "Ewa speaks Polish." });
  await api("/sources", {
    kind: "note",
    key: "ruby",
    raw: "Ruby speaks French.",
  });
  const first = "Did Ruby meet Ewa at the summit?";
  const q = "Which language does she speak?";
  const head = await prior(api, first);
  await prior(api, first, "other");
  const original = globalThis.fetch;
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url !== "http://127.0.0.1:11434/api/chat") return original(url, init);
    const input = JSON.parse(JSON.parse(init.body).messages.at(-1).content);
    requests.push(input);
    const reply = input.previous
      ? { subjects: ["Ruby"] }
      : input.support
        ? { supported: true }
        : {
            answer: "Polish",
            support: [
              {
                number: input.evidence.find((h) => h.body.includes("Polish"))
                  .number,
                quote: "Polish",
              },
            ],
          };
    return Response.json({ message: { content: JSON.stringify(reply) } });
  });
  const chat = (name, followUp) =>
    questionCommand(api, [
      "chat",
      name,
      q,
      JSON.stringify({ chatModel: "local", followUp }),
    ]);
  const before = await history(api);
  const prompt = await chat(thread, true);
  assert.deepEqual(prompt.choices, ["Ruby"]);
  assert.equal(prompt.head, head);
  assert.deepEqual(await history(api), before);
  assert.deepEqual(await search(api, "clarification subject mean"), []);
  await service.crash();
  api = await service.start();
  // The owner can supply a valid span the model missed.
  const choice = { head: prompt.head, subject: "Ewa" };
  await assert.rejects(chat("other", choice), /conversation changed/);
  const result = await chat(thread, choice);
  assert.equal(result.status, "answered");
  assert.equal(result.citations[0].source_id, id);
  const saved = (await history(api)).turns.at(-1);
  assert.equal(saved.question, q);
  assert.equal(saved.subject, "Ewa");
  assert.equal(saved.subject_confirmed, true);
  await assert.rejects(chat(thread, choice), /conversation changed/);
  await service.crash();
  api = await service.start();
  const follow = (head, question) =>
    questionCommand(api, [
      "chat",
      thread,
      question,
      JSON.stringify({
        chatModel: "second-model",
        followUp: { head, continue: true },
      }),
    ]);
  const second = await follow(result.id, "Which language was that?");
  assert.equal(second.subject, "Ewa");
  assert.equal(second.subject_confirmed, true);
  assert.equal(second.citations[0].source_id, id);
  await assert.rejects(
    follow(result.id, "And her language?"),
    /conversation changed/,
  );
  const third = await follow(second.id, "What does she speak?");
  assert.equal(third.subject, "Ewa");
  assert.equal((await history(api)).turns.at(-1).model, "second-model");
  const { confirm } = await api("/forget", key);
  await api("/forget", { ...key, confirm });
  assert.equal((await history(api)).total, 0);
  await assert.rejects(chat(thread, choice), /conversation changed/);
  await assert.rejects(
    follow(third.id, "What does she speak?"),
    /conversation changed/,
  );
  assert.deepEqual(
    requests.map((r) => r.question ?? r.latest),
    [
      q,
      "Ewa: " + q,
      "Ewa: " + q,
      "Ewa: Which language was that?",
      "Ewa: Which language was that?",
      "Ewa: What does she speak?",
      "Ewa: What does she speak?",
    ],
  );
});

test("only an exact confirmed subject on the immediate head can be carried forward", async (t) => {
  const api = await archive(t).start();
  const head = await prior(api, "Where is the Cedar ferry?");
  const turn = {
    thread,
    head,
    question: "When does it leave?",
    subject: "Cedar ferry",
    model: "local",
    status: "insufficient",
    answer: "No evidence.",
    inputs: [],
    citations: [],
  };
  for (const subject_confirmed of ["true", 1, null, []])
    await append(api, { ...turn, subject_confirmed }, 400);
  await append(
    api,
    { ...turn, subject: undefined, subject_confirmed: true },
    400,
  );
  const automatic = await append(api, turn);
  assert.equal((await history(api)).turns.at(-1).subject_confirmed, false);
  const confirmed = { ...turn, subject_confirmed: true };
  await append(api, { ...confirmed, head: automatic.id }, 400);
  const continueAt = (head) =>
    questionCommand(api, [
      "chat",
      thread,
      "Is it open?",
      JSON.stringify({
        chatModel: "local",
        followUp: { head, continue: true },
      }),
    ]);
  await assert.rejects(continueAt(automatic.id), /No confirmed subject/);
  const next = await prior(api, "Where is the Cedar ferry?");
  const owner = await append(api, { ...confirmed, head: next });
  await append(api, { ...turn, head: owner.id }, 400);
  for (const subject of ["ferry", "cedar ferry", "No evidence."])
    await append(api, { ...confirmed, head: owner.id, subject }, 400);
  const changed = await prior(api, "Where is the shuttle?");
  await append(api, { ...confirmed, head: changed }, 400);
  await assert.rejects(continueAt(changed), /No confirmed subject/);
  assert.equal((await history(api)).head, changed);
});

test("a v5 upgrade preserves existing turns without inventing a subject", async (t) => {
  const service = archive(t);
  const api = await service.start();
  await prior(api, "Where is the Cedar ferry?");
  const original = await history(api);
  await service.crash();
  const db = new DatabaseSync(service.file);
  try {
    db.exec(
      "DROP TRIGGER mark_event_review; DROP TRIGGER cancel_event_reminders; DROP TABLE reminders; ALTER TABLE turns DROP COLUMN subject_confirmed; ALTER TABLE turns DROP COLUMN subject",
    );
    service.refuse();
    db.exec("PRAGMA user_version=5");
  } finally {
    db.close();
  }
  const upgraded = await service.start();
  assert.deepEqual(await history(upgraded), original);
});

test("subject requires a bounded exact span in the same thread's latest question", async (t) => {
  const api = await archive(t).start();
  await prior(api, "Elm shuttle", "elsewhere");
  const limit = "ü".repeat(64);
  const oversized = limit + "x";
  const head = await prior(
    api,
    "Cedar ferry Cedar\nPier Elm\u0085Pier\u00a0quay " + oversized,
  );
  const turn = {
    thread,
    head,
    question: "When does it leave?",
    model: "local",
    status: "insufficient",
    answer: "No evidence.",
    inputs: [],
    citations: [],
  };
  for (const subject of [
    "Elm shuttle",
    "cedar ferry",
    "Cedar Pier",
    "",
    " Cedar",
    "ferry ",
    "Cedar\nPier",
    "Elm\u0085Pier",
    "\u00a0quay",
    oversized,
    42,
    [],
    null,
  ])
    await append(api, { ...turn, subject }, 400);
  await append(api, { ...turn, subject: "Cedar", model: null }, 400);
  await append(
    api,
    { ...turn, subject: "Cedar", question: "x".repeat(4000) },
    400,
  );
  await append(
    api,
    { ...turn, subject: "Cedar", thread: "empty", head: 0 },
    400,
  );
  await append(api, { ...turn, subject: limit });
  assert.equal((await history(api)).total, 2);
});

test("paired runner uses one clarified question for search, generation, review and append", async (t) => {
  const { compare } = await import("../scripts/bench-followups.mjs");
  const { cases } = await import("./followup-fixture.mjs");
  const item = cases[0];
  const calls = [];
  const original = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const body = JSON.parse(init.body);
    if (url !== "http://127.0.0.1:11434/api/chat") {
      assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\//);
      if (url.endsWith("/search")) calls.push(["search", body.q]);
      if (url.endsWith("/threads/append") && body.subject)
        calls.push(["append", body.question, body.subject]);
      return original(url, init);
    }
    assert.equal(body.think, false);
    const input = JSON.parse(body.messages.at(-1).content);
    let reply;
    if (input.previous) {
      calls.push(["resolve", input.previous, input.latest]);
      reply = { subject: "valley coach" };
    } else if (input.support) {
      calls.push(["review", input.question]);
      reply = { supported: true };
    } else {
      calls.push(["propose", input.question]);
      const note = input.evidence.find((h) => h.body.includes("11:25"));
      reply = note
        ? {
            answer: "11:25",
            support: [{ number: note.number, quote: "11:25" }],
          }
        : {};
    }
    return Response.json({ message: { content: JSON.stringify(reply) } });
  });
  const row = await compare(item, true);
  assert.equal(row.candidate.outcome, "correct");
  assert.equal(row.baseline.outcome, "withheld");
  const resolved = "valley coach: " + item.q;
  assert.deepEqual(calls, [
    ["search", item.prior[0]],
    ["resolve", item.prior[0], item.q],
    ["search", resolved],
    ["propose", resolved],
    ["review", resolved],
    ["append", item.q, "valley coach"],
    ["search", item.q],
    ["propose", item.q],
  ]);
});
