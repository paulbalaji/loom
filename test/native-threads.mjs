import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { archive, note, owner, reader, target } from "./service-fixture.mjs";

const thread = "travel";
const history = (api, name = thread) =>
  api("/threads/history", { thread: name });
const append = (api, turn, status) => api("/threads/append", turn, status);
const evidence = (api, turnId, status) =>
  api("/threads/evidence", { thread, turnId }, status);

// Simulate the interval between retrieving passages and returning a model answer.
async function draft(api, name = thread, question = "Where is Cedar?") {
  const { head } = await history(api, name);
  const { hits } = await api("/search", { q: question, limit: 5 });
  const { source_id, ordinal } = hits.find((h) => h.source_key === note.key);
  return {
    thread: name,
    head,
    question,
    model: "model-a",
    status: "answered",
    answer: "Rendezvous at Cedar Pier.",
    citations: [{ source_id, ordinal, quote: "Cedar Pier" }],
    inputs: hits.map((h) => h.id),
  };
}

test("only the owner can read, save or delete a thread", async (t) => {
  const manager = "manage".repeat(7);
  const api = await archive(t).start({
    LOOM_WORKSPACE: "1",
    LOOM_MANAGE_TOKEN: manager,
  });
  for (const path of [
    "/threads/list",
    "/threads/history",
    "/threads/evidence",
    "/threads/append",
    "/threads/forget",
  ]) {
    const body =
      path === "/threads/evidence" ? { thread, turnId: 1 } : { thread };
    await api(path, body, 401, reader);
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
  for (const invalid of ["", " trip", "../trip", "a".repeat(65)]) {
    await api("/threads/history", { thread: invalid }, 400);
    await api("/threads/evidence", { thread: invalid, turnId: 1 }, 400);
    await api("/threads/list", { after: invalid }, 400);
  }
  for (const beforeId of [0, -1, "2"])
    await api("/threads/history", { thread, beforeId }, 400);
  for (const turnId of [
    undefined,
    null,
    0,
    -1,
    1.5,
    "1",
    Number.MAX_SAFE_INTEGER + 1,
  ])
    await evidence(api, turnId, 400);
  await evidence(api, Number.MAX_SAFE_INTEGER, 404);
});

test("turn evidence preserves input order and groups quotes by passage after restart", async (t) => {
  const service = archive(t);
  const api = await service.start();
  const first = "Cedar trail.".padEnd(1200, ".");
  const second = "Meet at Cedar Pier. Cedar Pier is open.";
  const { id: source_id } = await api("/sources", {
    ...note,
    raw: first + second,
  });
  const { recorded_at } = await api("/sources/" + source_id);
  const turn = await draft(api);
  // The second passage ranks first. Both quotes refer to its ordinal.
  assert.equal(turn.inputs.length, 2);
  assert.ok(turn.inputs[0] > turn.inputs[1]);
  turn.citations.push({ source_id, ordinal: 1, quote: "is open" });
  const { id } = await append(api, turn);
  await append(api, await draft(api, "work"));
  const source = {
    source_id,
    recorded_at,
    title: note.title,
    kind: note.kind,
    source_key: note.key,
  };
  const expected = {
    thread,
    id,
    passages: [
      {
        ...source,
        id: turn.inputs[0],
        ordinal: 1,
        body: first.slice(-100) + second,
        citations: turn.citations,
      },
      { ...source, id: turn.inputs[1], ordinal: 0, body: first, citations: [] },
    ],
  };
  assert.deepEqual(await evidence(api, id), expected);
  await api("/threads/evidence", { thread: "work", turnId: id }, 404);
  // Fresh search results must never replace a recorded turn's inputs.
  await api("/sources", { kind: "note", key: "new", raw: "Cedar Pier." });
  await service.crash();
  const restarted = await service.start();
  assert.deepEqual(await evidence(restarted, id), expected);
  await restarted("/threads/forget", { thread, head: id });
  await evidence(restarted, id, 404);
});

test("thread listings page by name even after removal of the cursor thread", async (t) => {
  const api = await archive(t).start();
  const list = (after) => api("/threads/list", { after });
  assert.deepEqual(await list(), { threads: [], next: null });
  await api("/sources", note);
  const expected = [];
  for (const name of "kjihgfedcbA") {
    const { id } = await append(api, await draft(api, name));
    expected.unshift({ thread: name, head: id, total: 1 });
  }
  const { id } = await append(api, await draft(api, "k"));
  expected[10] = { thread: "k", head: id, total: 2 };
  const first = await list();
  assert.deepEqual(first, { threads: expected.slice(0, 10), next: "j" });
  await api("/threads/forget", { thread: first.next, head: expected[9].head });
  assert.deepEqual(await list(first.next), {
    threads: expected.slice(10),
    next: null,
  });
  expected.splice(9, 1);
  assert.deepEqual(await list(), { threads: expected, next: null });
});

test("history pages exclude the cursor but report the current head and total", async (t) => {
  const api = await archive(t).start();
  await api("/sources", note);
  const turn = await draft(api);
  const ids = [];
  for (let i = 0; i < 20; i++) {
    const { id } = await append(api, turn);
    ids.push(id);
    turn.head = id;
  }
  const first = await history(api);
  assert.equal(first.head, ids[19]);
  assert.equal(first.total, 20);
  assert.deepEqual(
    first.turns.map((row) => row.id),
    ids.slice(10),
  );
  assert.equal(first.next, ids[10]);
  const latest = await append(api, turn);
  const older = await api("/threads/history", { thread, beforeId: first.next });
  assert.equal(older.head, latest.id);
  assert.equal(older.total, 21);
  assert.deepEqual(
    older.turns.map((row) => row.id),
    ids.slice(0, 10),
  );
  assert.equal(older.next, null);
  await api("/threads/forget", { thread, head: latest.id });
  assert.deepEqual(
    await api("/threads/history", { thread, beforeId: first.next }),
    {
      head: 0,
      total: 0,
      turns: [],
      next: null,
    },
  );
});

test("restart and model changes preserve ordered turns outside the evidence index", async (t) => {
  const service = archive(t);
  const api = await service.start();
  await api("/sources", note);
  const first = await draft(api);
  const { id } = await append(api, first);
  await append(api, first, 409);
  await api("/threads/forget", { thread, head: 0 }, 409);
  const second = { ...first, head: id, model: "model-b" };
  const last = await append(api, second);
  await service.crash();
  const restarted = await service.start();
  const { head, turns } = await history(restarted);
  assert.equal(head, last.id);
  assert.deepEqual(
    turns.map((turn) => turn.id),
    [id, last.id],
  );
  assert.deepEqual(
    turns.map((turn) => turn.model),
    [first.model, second.model],
  );
  assert.equal(turns[0].question, first.question);
  assert.equal(turns[0].answer, first.answer);
  assert.equal(turns[0].status, first.status);
  assert.deepEqual(turns[0].citations, first.citations);
  assert.deepEqual(turns[0].inputs, first.inputs);
  assert.deepEqual((await restarted("/search", { q: "Rendezvous" })).hits, []);
  assert.deepEqual((await history(restarted, "work")).turns, []);
  await restarted("/threads/forget", { thread, head: id }, 409);
  assert.equal(
    (await restarted("/threads/forget", { thread, head })).deleted,
    2,
  );
  assert.equal((await history(restarted)).head, 0);
  await append(restarted, { ...first, head }, 409);
});

test("editing a source invalidates a pending draft and removes saved replies", async (t) => {
  const api = await archive(t).start();
  await api("/sources", note);
  const first = await draft(api);
  await append(
    api,
    { ...first, citations: [{ ...first.citations[0], quote: "Lost Pier" }] },
    400,
  );
  const { id } = await append(api, first);
  await api("/sources", { ...note, raw: "Meet at Cedar Grove." });
  assert.deepEqual((await history(api)).turns, []);
  await evidence(api, id, 404);
  await append(api, first, 409);
});

test("deferral rejects a first draft and removal retires dependent saved turns", async (t) => {
  const api = await archive(t).start();
  await api("/sources", note);
  const calendar = { provider: "calendar", account: "synthetic@example.test" };
  const event = { key: "trip", raw: "Cedar departure.", at: note.at };
  const first = await api("/sync/page", { ...calendar, items: [event] });
  const unsaved = await draft(api, "new");
  assert.equal(unsaved.inputs.length, 2);
  await append(api, await draft(api, thread, "Pier"));
  const prefix = await history(api);
  await append(api, await draft(api));
  await append(api, await draft(api, thread, "Pier"));
  const paused = await api("/sync/page", {
    ...calendar,
    expected: first.checkpoint,
    items: [],
    deferred: [{ key: event.key, reason: "oversize" }],
  });
  await append(api, unsaved, 409);
  assert.equal((await history(api, "new")).total, 0);
  assert.equal((await history(api)).calendar_pending, true);
  await api("/sync/retry", {
    ...calendar,
    expected: paused.checkpoint,
    items: [],
    removed: [event.key],
  });
  assert.deepEqual(await history(api), prefix);
});

test("a deferred calendar input pauses its thread even outside the latest history page", async (t) => {
  const api = await archive(t).start();
  await api("/sources", note);
  const calendar = { provider: "calendar", account: "synthetic@example.test" };
  const event = { key: "ferry", raw: "Cedar ferry.", at: note.at };
  const first = await api("/sync/page", { ...calendar, items: [event] });
  const defer = (expected) =>
    api("/sync/page", {
      ...calendar,
      expected,
      items: [],
      deferred: [{ key: event.key, reason: "unreadable" }],
    });

  const pier = await draft(api, thread, "Pier");
  assert.equal(pier.inputs.length, 1);
  await api("/sync/page", {
    provider: "gmail",
    account: calendar.account,
    items: [],
    deferred: [{ key: event.key, reason: "oversize" }],
  });
  await append(api, pier);
  const prefix = await history(api);
  const saved = await append(api, await draft(api));
  const original = await evidence(api, saved.id);
  assert.deepEqual(
    original.passages.find((p) => p.body === event.raw).citations,
    [],
  );

  let head = saved.id;
  for (let i = 0; i < 10; i++) head = (await append(api, { ...pier, head })).id;
  const latest = await history(api);
  assert.ok(!Object.hasOwn(latest, "calendar_pending"));
  assert.ok(latest.turns.every((turn) => turn.id > saved.id));
  const paused = await defer(first.checkpoint);
  assert.deepEqual(await history(api), { ...latest, calendar_pending: true });
  const earlier = await api("/threads/history", {
    thread,
    beforeId: latest.next,
  });
  assert.equal(earlier.calendar_pending, true);
  assert.equal(earlier.turns.at(-1).id, saved.id);
  assert.deepEqual(await evidence(api, saved.id), original);
  await append(api, { ...pier, head }, 409);
  const other = await append(api, { ...pier, thread: "work" });
  assert.ok(!Object.hasOwn(await history(api, "work"), "calendar_pending"));

  await api("/sync/retry", {
    ...calendar,
    expected: paused.checkpoint,
    items: [event],
  });
  assert.deepEqual(await history(api), latest);
  const resumed = await append(api, { ...pier, head });

  const again = await defer(paused.checkpoint);
  assert.equal((await history(api)).calendar_pending, true);
  await api("/sync/retry", {
    ...calendar,
    expected: again.checkpoint,
    items: [{ ...event, raw: "Willow ferry." }],
  });
  assert.deepEqual(await history(api), prefix);
  await evidence(api, saved.id, 404);
  await evidence(api, resumed.id, 404);
  assert.equal((await history(api, "work")).head, other.id);
});

test("forgetting an uncited input removes its thread suffix and reimport cannot revive an old draft", async (t) => {
  const api = await archive(t).start();
  await api("/sources", note);
  const { id } = await append(api, await draft(api));
  const other = await append(api, await draft(api, "work"));
  const extra = { kind: "note", key: "map", raw: "Cedar trail map." };
  await api("/sources", extra);
  const pending = await draft(api);
  assert.equal(pending.inputs.length, 2);
  assert.equal(pending.citations.length, 1);
  await append(api, { ...pending, inputs: pending.inputs.slice(0, 1) }, 409);
  const saved = await append(api, pending);
  assert.deepEqual((await history(api)).turns.at(-1).inputs, pending.inputs);
  const key = { kind: extra.kind, key: extra.key };
  const preview = await api("/forget", key);
  assert.equal(preview.turns, 1);
  // Even after the direct input leaves the history window, the follow-ups
  // could depend on it through earlier exchanges.
  let head = saved.id;
  const followups = [];
  for (let i = 0; i < 10; i++) {
    const turn = await append(api, {
      thread,
      head,
      question: "Umbrella?",
      status: "insufficient",
      model: "model-b",
      answer: "No evidence.",
      citations: [],
      inputs: [],
    });
    head = turn.id;
    followups.push(head);
  }
  assert.deepEqual(
    (await history(api)).turns.map((turn) => turn.id),
    followups,
  );
  assert.deepEqual(await evidence(api, head), {
    thread,
    id: head,
    passages: [],
  });
  const { passages } = await evidence(api, saved.id);
  assert.deepEqual(
    passages.map((p) => p.id),
    pending.inputs,
  );
  assert.deepEqual(
    passages.find((p) => p.source_key === extra.key).citations,
    [],
  );
  assert.deepEqual(
    passages.find((p) => p.source_key === note.key).citations,
    pending.citations,
  );
  await api("/forget", { ...key, confirm: preview.confirm }, 409);
  const { turns, confirm } = await api("/forget", key);
  assert.equal(turns, 11);
  await api("/forget", { ...key, confirm });
  assert.deepEqual(
    (await history(api)).turns.map((turn) => turn.id),
    [id],
  );
  assert.equal((await history(api, "work")).head, other.id);
  await api("/sources", extra);
  await evidence(api, saved.id, 404);
  await evidence(api, head, 404);
  assert.equal((await evidence(api, id)).passages.length, 1);
  await append(api, pending, 409);
  await append(api, await draft(api));
});

test("offline CLI chat saves only on request and forgetting needs confirmation", async (t) => {
  const service = archive(t);
  const api = await service.start();
  await api("/sources", note);
  writeFileSync(join(service.cwd, "owner.token"), owner, { mode: 0o600 });
  const cli = (...args) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        ["scripts/loom.mjs", "--native", ...args],
        {
          env: {
            LOOM_NATIVE_DIR: service.cwd,
            LOOM_NATIVE_PORT: new URL(api.url).port,
          },
          encoding: "utf8",
          stdio: "pipe",
          timeout: 5000,
        },
      ),
    );
  const result = cli("chat", thread, "Cedar");
  assert.equal(result.status, "excerpts");
  assert.equal(result.thread, thread);
  assert.throws(() => cli("forget-thread", thread));
  const saved = cli("history", thread);
  assert.equal(saved.head, result.id);
  assert.equal(saved.turns[0].model, null);
  assert.equal(saved.turns[0].answer, result.answer);
  const details = cli("evidence", thread, String(saved.head));
  assert.deepEqual(details, await evidence(api, saved.head));
  assert.equal(details.passages[0].body, note.raw);
  assert.deepEqual(details.passages[0].citations, result.citations);
  assert.throws(() => cli("evidence", thread));
  assert.throws(() => cli("evidence", thread, "0"));
  assert.throws(() => cli("evidence", thread, String(saved.head), "extra"));
  assert.deepEqual(cli("threads").threads, [
    { thread, head: saved.head, total: 1 },
  ]);
  assert.deepEqual(cli("threads", thread).threads, []);
  assert.throws(() => cli("forget-thread", thread, "--confirm"));
  const later = await append(api, await draft(api));
  assert.throws(
    () => cli("forget-thread", thread, String(saved.head)),
    /Conflict/,
  );
  const earlier = cli("history", thread, String(later.id));
  assert.equal(earlier.head, later.id);
  assert.deepEqual(earlier.turns, saved.turns);
  assert.equal(cli("forget-thread", thread, String(earlier.head)).deleted, 2);
  assert.deepEqual((await history(api)).turns, []);
  assert.equal((await api("/forget", target)).versions, 1);
});

test("semantic append replays the same vector and rejects newly ranked passages", async (t) => {
  const api = await archive(t).start();
  const { id } = await api("/sources", note);
  const second = await api("/sources", {
    kind: "note",
    key: "other",
    raw: "Walk to the park.",
  });
  const embedding = { model: "local", vector: [1, 0] };
  await api("/embeddings", { source_id: id, ordinal: 0, ...embedding });
  const question = "Rendezvous";
  assert.equal((await api("/search", { q: question })).hits.length, 0);
  const { hits } = await api("/search", { q: question, limit: 5, embedding });
  assert.equal(hits.length, 1);
  const turn = {
    thread,
    head: 0,
    question,
    model: null,
    status: "excerpts",
    answer: note.raw,
    citations: [{ source_id: id, ordinal: 0 }],
    inputs: [hits[0].id],
    embedding,
  };
  const saved = await append(api, turn);
  await api("/embeddings", { source_id: second.id, ordinal: 0, ...embedding });
  await append(api, { ...turn, head: saved.id }, 409);
  assert.equal((await history(api)).head, saved.id);
});

test("an excerpt ending at a supplementary character saves valid UTF-8", async (t) => {
  const { questionCommand } = await import("../scripts/native-ask.mjs");
  const api = await archive(t).start();
  await api("/sources", {
    ...note,
    raw: "Cedar".padEnd(449, "x") + "🌲 trail",
    title: "Cedar",
  });
  const saved = await questionCommand(api, ["chat", thread, "Cedar"]);
  assert.ok(saved.answer.endsWith("🌲"));
  assert.equal((await history(api)).turns[0].answer, saved.answer);
});

test("a saved reply can resume after restart but a source edit during review prevents its successor", async (t) => {
  const { questionCommand } = await import("../scripts/native-ask.mjs");
  const service = archive(t);
  let api = await service.start();
  await api("/sources", note);
  const realFetch = globalThis.fetch;
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.startsWith(api.url + "/")) return realFetch(url, init);
    assert.equal(url, "http://127.0.0.1:11434/api/chat");
    const { model, messages } = JSON.parse(init.body);
    const input = JSON.parse(messages.at(-1).content);
    requests.push({ model, input });
    const review = Object.hasOwn(input, "support");
    if (review && model === "local-b")
      await api("/sources", { ...note, raw: "Meet at Elm Pier." });
    const reply = review
      ? { supported: true }
      : {
          answer: "Cedar Pier.",
          support: [{ number: 1, quote: "Cedar Pier" }],
        };
    return Response.json({ message: { content: JSON.stringify(reply) } });
  });
  const ask = (client, chatModel) =>
    questionCommand(client, [
      "chat",
      thread,
      "Where is Cedar?",
      JSON.stringify({ chatModel }),
    ]);
  const first = await ask(api, "local-a");
  assert.equal(first.status, "answered");
  await service.crash();
  api = await service.start();
  const client = async (path, data) => {
    if (path !== "/threads/append") return api(path, data);
    await api(path, data, 409);
    throw new Error("stale turn");
  };
  await assert.rejects(ask(client, "local-b"), /stale turn/);
  assert.deepEqual(
    requests.map((r) => r.model),
    ["local-a", "local-a", "local-b", "local-b"],
  );
  assert.deepEqual(requests[2].input.history, [
    { question: "Where is Cedar?", answer: first.answer },
  ]);
  assert.deepEqual((await history(api)).turns, []);
});
