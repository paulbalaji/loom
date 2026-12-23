import { test } from "node:test";
import assert from "node:assert/strict";
import { convertV4MiniflareOptions } from "miniflare";
import { createTestWorker, reader } from "./worker.mjs";

const source = { kind: "note", key: "observatory" };

test("forget requires owner confirmation of current versions and affected turns", async (t) => {
  const { mf, db, api } = await createTestWorker();
  t.after(() => mf.dispose());
  const bucket = await mf.getR2Bucket("ORIGINALS");
  const first = await api("/sources", { ...source, raw: "Alpine observatory" });
  await api("/forget", source, 401, reader);
  await api("/forget", { ...source, confirm: true }, 400);
  const original = await api("/forget", source);
  assert.equal(original.versions, 1);
  const second = await api("/sources", { ...source, raw: "New observatory" });
  await api("/forget", { ...source, confirm: original.confirm }, 409);
  const revised = await api("/forget", source);
  const answer = await api("/chat", { message: "Where is the observatory?" });
  assert.equal(answer.citations[0].source_id, second.id);
  await api("/forget", { ...source, confirm: revised.confirm }, 409);
  await db
    .prepare(
      "INSERT INTO replies(id,recipient,body,expires,state) VALUES(?, 'owner', 'New observatory', '2099-01-01', 'pending')",
    )
    .bind(answer.id)
    .run();
  await db
    .prepare(
      "UPDATE passages SET embedding='[1,0]',model='test' WHERE source_id=?",
    )
    .bind(second.id)
    .run();
  const other = await api("/sources", {
    kind: "document",
    key: source.key,
    raw: "Nebula",
  });
  const safe = await api("/chat", { message: "Nebula", thread: "independent" });
  const preview = await api("/forget", source);
  assert.equal(preview.versions, 2);
  assert.equal(preview.turns, 1);
  assert.equal(preview.replies, 1);
  const confirm = { ...source, confirm: preview.confirm };
  await api("/forget", confirm, 401, reader);
  await api("/forget", { ...confirm, kind: "document" }, 409);
  assert.ok(await bucket.head(first.id));
  assert.ok(await bucket.head(second.id));
  assert.deepEqual(await api("/forget", confirm), {
    deleted: true,
    versions: 2,
  });
  for (const { id } of [first, second]) {
    await api("/sources/" + id, undefined, 404);
    assert.equal(await bucket.head(id), null);
    assert.equal(
      await db
        .prepare("SELECT 1 FROM passages WHERE source_id=?")
        .bind(id)
        .first(),
      null,
    );
  }
  assert.equal(
    await db
      .prepare("SELECT 1 FROM fulltext WHERE fulltext MATCH 'Alpine OR New'")
      .first(),
    null,
  );
  assert.deepEqual((await api("/inbox")).replies, []);
  assert.deepEqual(
    (await db.prepare("SELECT source_id FROM turns").all()).results,
    [{ source_id: safe.id }],
  );
  for (const { id } of [other, answer, safe])
    assert.ok((await api("/sources/" + id)).original);
  // A model call started before deletion cannot put stale evidence back into history.
  await assert.rejects(
    db
      .prepare(
        "INSERT INTO turns VALUES(?, 'thread', 'question', 'answer', 'test', ?, 'now', '[]')",
      )
      .bind(answer.id, JSON.stringify(answer.citations))
      .run(),
    /Source unavailable/,
  );
  await api("/forget", confirm, 404);
});

test("a failed original deletion hides D1 data and resumes with the same confirmation", async (t) => {
  const { mf, api, options } = await createTestWorker();
  t.after(() => mf.dispose());
  const { id } = await api("/sources", { ...source, raw: "Prism" });
  const { confirm } = await api("/forget", source);
  await mf.setOptions(convertV4MiniflareOptions({ ...options, r2Buckets: [] }));
  await api("/forget", { ...source, confirm }, 503);
  await api("/sources/" + id, undefined, 404);
  assert.deepEqual((await api("/search", { q: "prism" })).hits, []);
  assert.deepEqual(await api("/forget", source), {
    ...source,
    confirm,
    pending: true,
    versions: 1,
  });
  await mf.setOptions(convertV4MiniflareOptions(options));
  const bucket = await mf.getR2Bucket("ORIGINALS");
  assert.ok(await bucket.head(id));
  await api("/sources", { ...source, raw: "Prism" }, 409);
  const db = await mf.getD1Database("DB");
  await db
    .prepare("UPDATE pending_erases SET claimed_until=unixepoch()+300")
    .run();
  await api("/forget", { ...source, confirm }, 409);
  assert.ok(await bucket.head(id));
  await db
    .prepare("UPDATE pending_erases SET claimed_until=unixepoch()-1")
    .run();
  await api("/forget", { ...source, confirm: "0".repeat(64) }, 409);
  assert.deepEqual(await api("/forget", { ...source, confirm }), {
    deleted: true,
    versions: 1,
  });
  assert.equal(await bucket.head(id), null);
  await api("/sources", { ...source, raw: "Prism" });
  await api("/forget", { ...source, confirm }, 409);
  assert.ok(await bucket.head(id));
});

test("forget follows model history even after the initial turn leaves the context window", async (t) => {
  const { mf, api, db } = await createTestWorker({
    bindings: { OLLAMA_CHAT_MODEL: "local" },
    outboundService: () =>
      Response.json({ message: { content: "Synthetic follow-up" } }),
  });
  t.after(() => mf.dispose());
  await api("/sources", { ...source, raw: "Cobalt" });
  const initial = await api("/chat", { message: "Cobalt" });
  // Each follow-up has unrelated evidence so its only link to Cobalt is history.
  await api("/sources", {
    kind: "note",
    key: "other",
    raw: "Question0 Question1 Question2 Question3 Question4 Question5",
  });
  const unrelated = await api("/chat", {
    message: "Separate",
    thread: "elsewhere",
    provider: "ollama",
  });
  for (let i = 0; i < 6; i++) {
    const follow = await api("/chat", {
      message: "Question" + i,
      provider: "ollama",
    });
    assert.deepEqual(follow.citations, []);
  }
  const preview = await api("/forget", source);
  assert.equal(preview.turns, 7);
  await api("/forget", { ...source, confirm: preview.confirm });
  assert.deepEqual(
    (await db.prepare("SELECT source_id FROM turns").all()).results,
    [{ source_id: unrelated.id }],
  );
  await assert.rejects(
    db
      .prepare(
        "INSERT INTO turns VALUES(?, 'thread', 'question', 'answer', 'test','[]', 'now', ?)",
      )
      .bind(initial.id, JSON.stringify([initial.id]))
      .run(),
    /History unavailable/,
  );
});
