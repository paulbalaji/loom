import assert from "node:assert/strict";
import test from "node:test";
import { archive } from "./service-fixture.mjs";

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
  const api = await archive(t).start();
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
  const saved = (await history(api)).turns.at(-1);
  assert.equal(saved.question, question);
  assert.deepEqual(saved.inputs, turn.inputs);
  await append(api, turn, 409);
  await append(api, { ...turn, head: id }, 400);
  // Editing the uncited train removes only the second turn. The previous
  // head is current again, but replay must still reject the obsolete IDs.
  await api("/sources", { ...train, raw: "The train will leave at noon." });
  assert.equal((await history(api)).head, head);
  await append(api, turn, 409);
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
