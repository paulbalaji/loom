import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { convertV4MiniflareOptions } from "miniflare";
import { createTestWorker, owner, reader } from "./worker.mjs";
let api;
const requests = [];
let mf, db, options;
let offline = false;

before(async () => {
  ({ mf, db, api, options } = await createTestWorker({
    outboundService: async (req) => {
      const body = await req.json();
      requests.push({ url: req.url, body });
      if (offline) return new Response("unavailable", { status: 503 });
      if (req.url.endsWith("/embed"))
        return Response.json({
          embeddings: body.input.map((text) =>
            /bicycle|cycling/i.test(text) ? [1, 0] : [0, 1],
          ),
        });
      if (req.url.endsWith("/chat") || req.url.includes("anthropic")) {
        const prompt = JSON.parse(body.messages.at(-1).content);
        const ollama = req.url.endsWith("/chat");
        const content = JSON.stringify(
          prompt.support
            ? { supported: true }
            : {
                answer: "Bring head protection.",
                support: [
                  {
                    number: prompt.evidence.find((h) =>
                      h.body.includes("Pack a bicycle"),
                    ).number,
                    quote: "Pack a bicycle helmet.",
                  },
                ],
              },
        );
        return Response.json(
          ollama
            ? { message: { content } }
            : { content: [{ type: "text", text: content }] },
        );
      }
      if (req.url.includes("graph.facebook"))
        return Response.json({ messages: [{ id: "test" }] });
      return new Response("unexpected", { status: 400 });
    },
  }));
});
after(async () => mf?.dispose());

const add = (source) => api("/sources", source);
const find = async (data) => (await api("/search", data)).hits;
const note = {
  kind: "note",
  key: "logistics",
  title: "Logistics",
  raw: "Meet at Cedar Pier.",
  at: "2025-01-01T12:00:00Z",
};

test("owner, search-only token and malformed input", async () => {
  await api("/search", {}, 401, "wrong");
  await api("/sources", note, 401, reader);
  await api("/search", {}, 200, reader);
  await api("/sources", { ...note, raw: " " }, 400);
  await api("/sources", { ...note, until: note.at }, 422);
  await api("/search", { q: "***" }, 400);
  await api("/chat", { message: "test", provider: "ollama" }, 409);
  assert.equal(requests.length, 0);
});

test("immutable sources, replay, replacement and historical visibility", async () => {
  const first = await add(note);
  assert.ok(first.inserted);
  const source = await api("/sources/" + first.id);
  assert.equal(source.original.raw, note.raw);
  await api("/sources/" + first.id, undefined, 401, reader);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const second = await add({ ...note, raw: "Meet at Willow Wharf." });
  assert.notEqual(second.id, first.id);
  assert.equal((await add(note)).inserted, false);
  assert.deepEqual(await find({ q: "Cedar" }), []);
  assert.equal(
    (await find({ q: "Cedar", asOf: source.recorded_at }))[0].source_id,
    first.id,
  );
  assert.equal(
    (await find({ q: "Where do we meet?" }))[0].source_id,
    second.id,
  );
  assert.equal((await find({ q: '" OR () Willow *' })).length, 1);
});

test("overlapping chunks keep a phrase at the boundary", async () => {
  const raw = "a ".repeat(590) + "quartz pebble marker " + "z".repeat(200);
  const file = await add({ kind: "document", key: "log", raw });
  assert.equal(file.passages, 2);
  assert.ok(
    (await find({ q: "pebble marker" })).some((hit) =>
      hit.body.includes("quartz pebble marker"),
    ),
  );
});

test("email and WhatsApp use explicit aliases across identities", async () => {
  const raw =
    "From: Ada <ada@example.test>\r\nTo: Pat <pat@example.test>\r\nDate: Fri, 14 Feb 2025 12:00:00 +0100\r\nSubject: Expedition\r\n\r\nBring boots.";
  await add({ kind: "email", key: "m1", raw });
  const chat = {
    kind: "whatsapp",
    key: "messages",
    raw: "[14/02/2025, 1:30:12 PM] Ada: Bring gloves\nand a hat\n14/02/2025, 14:00 - Pat: OK",
  };
  await api("/sources", chat, 422);
  await add({ ...chat, offset: "+01:00", dateOrder: "DMY" });
  assert.equal((await find({ entity: "ada" })).length, 1);
  await api("/identity", { entity: "ada@example.test", aliases: ["Ada"] });
  const hits = await find({ entity: "ADA" });
  assert.equal(hits.length, 2);
  assert.equal(hits[0].starts, "2025-02-14T12:30:12.000Z");
  assert.match(hits[0].body, /and a hat/);
  assert.equal(hits[1].starts, "2025-02-14T11:00:00.000Z");
});

test("calendar intervals intersect half-open windows", async () => {
  const raw =
    "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:a\r\nDTSTART:20250503T090000Z\r\nDTEND:20250503T100000Z\r\nSUMMARY:Breakfast\r\nLOCATION:Harbour\r\nEND:VEVENT\r\nEND:VCALENDAR";
  await add({ kind: "calendar", key: "c1", raw });
  assert.equal(
    (await find({ kind: "calendar", from: "2025-05-03T09:59:59Z" })).length,
    1,
  );
  assert.equal(
    (await find({ kind: "calendar", from: "2025-05-03T10:00:00Z" })).length,
    0,
  );
  await api(
    "/sources",
    {
      kind: "calendar",
      key: "bad",
      raw: raw.replace("SUMMARY", "RRULE:FREQ=WEEKLY\r\nSUMMARY"),
    },
    422,
  );
});

test("extractive answers link back to memory, reminders survive repeated scheduled runs", async () => {
  await add({ ...note, raw: "Meet at Willow Wharf." });
  const result = await api("/chat", { message: "Where is Willow?" });
  assert.match(result.answer, /Willow Wharf/);
  const repeated = await api("/chat", {
    message: "Where is Willow?",
    thread: "other",
  });
  assert.equal(repeated.answer, result.answer);
  assert.ok(result.citations[0].source_id);
  const { id } = await api("/reminders", {
    due: note.at,
    body: "Check the pier",
  });
  await api("/reminders", { due: "2099-01-01T00:00:00Z", body: "Later" });
  const worker = await mf.getWorker();
  await worker.scheduled();
  assert.equal(
    (
      await db
        .prepare("SELECT count(*) n FROM reminders WHERE ready_at IS NOT NULL")
        .first()
    ).n,
    1,
  );
  await api("/tick", {});
  assert.equal((await api("/inbox")).reminders.length, 1);
  await api("/ack", { id });
  assert.equal((await api("/inbox")).reminders.length, 0);
  assert.equal(requests.length, 0);
});
async function configure(vars) {
  await mf.setOptions(
    convertV4MiniflareOptions({
      ...options,
      bindings: { ...options.bindings, ...vars },
    }),
  );
  db = await mf.getD1Database("DB");
}

test("semantic matches with no keywords, offline fallback and provider changes", async () => {
  await configure({
    OLLAMA_EMBED_MODEL: "fake",
    OLLAMA_CHAT_MODEL: "local",
    ANTHROPIC_API_KEY: "mock",
    ANTHROPIC_MODEL: "test",
  });
  await add({ kind: "document", key: "sports", raw: "Pack a bicycle helmet." });
  assert.equal((await find({ q: "cycling", kind: "document" })).length, 0);
  assert.ok((await api("/tick", {})).indexed > 0);
  const results = await find({ q: "cycling", kind: "document" });
  assert.equal(results[0].body, "Pack a bicycle helmet.");
  assert.equal(results[0].embedding, undefined);
  assert.deepEqual(await find({ q: "cycling", kind: "calendar" }), []);
  offline = true;
  const fallback = await api("/search", { q: "helmet" });
  assert.equal(fallback.semantic, "unavailable");
  assert.equal(fallback.hits.length, 1);
  offline = false;
  const first = await api("/chat", {
    message: "What gear for cycling?",
    provider: "ollama",
    thread: "travel",
  });
  assert.equal(first.status, "answered");
  assert.equal(first.citations[0].quote, "Pack a bicycle helmet.");
  assert.ok(!requests.some((r) => r.url.includes("anthropic")));
  const second = await api("/chat", {
    message: "Which bicycle helmet?",
    provider: "anthropic",
    thread: "travel",
  });
  assert.equal(second.status, "answered");
  assert.equal(second.provider, "anthropic");
  const context = JSON.parse(requests.at(-2).body.messages[0].content);
  assert.equal(context.history[0].answer, first.answer);
  assert.equal(
    (
      await db
        .prepare(
          "SELECT count(*) n FROM fulltext WHERE fulltext MATCH '\"Bring head protection\"'",
        )
        .first()
    ).n,
    0,
  );
});

const wa = {
  WA_OWNER: "111111",
  WA_PHONE_ID: "1234",
  WA_GRAPH_VERSION: "v99.0",
  WA_ACCESS_TOKEN: "test",
  WA_VERIFY_TOKEN: "mock",
  WA_APP_SECRET: "mock",
};
async function deliver(
  id,
  from = wa.WA_OWNER,
  key = wa.WA_APP_SECRET,
  seconds = Math.floor(Date.now() / 1000),
) {
  const message = {
    type: "text",
    id,
    from,
    text: { body: "Willow" },
    timestamp: String(seconds),
  };
  const value = {
    metadata: { phone_number_id: wa.WA_PHONE_ID },
    messages: [message],
  };
  const body = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value }] }],
  });
  const signature = createHmac("sha256", key).update(body).digest("hex");
  const response = await mf.dispatchFetch("http://localhost/whatsapp", {
    method: "POST",
    body,
    headers: { "x-hub-signature-256": "sha256=" + signature },
  });
  await response.text();
  return response.status;
}

test("WhatsApp verifies owner, deduplicates and atomically claims approved replies", async () => {
  await configure(wa);
  requests.length = 0;
  await add({ ...note, raw: "Meet at Willow Wharf." });
  assert.equal(await deliver("a", wa.WA_OWNER, "invalid"), 403);
  assert.equal(await deliver("a", "222222"), 200);
  assert.deepEqual((await api("/inbox")).replies, []);
  const sent = Math.floor(Date.now() / 1000) - 10;
  const replay = (id, seconds) =>
    deliver(id, wa.WA_OWNER, wa.WA_APP_SECRET, seconds);
  assert.equal(await replay("a", sent), 200);
  assert.equal(await replay("a", sent), 200);
  assert.equal(await replay("a", sent + 1), 200);
  const drafts = (await api("/inbox")).replies;
  assert.equal(drafts.length, 1);
  const oldId = drafts[0].id;
  await api("/approve", { id: oldId }, 401, reader);
  // The same signed inbound message can return after a source was forgotten.
  const target = { kind: "note", key: note.key };
  const { confirm } = await api("/forget", target);
  await api("/forget", { ...target, confirm });
  assert.deepEqual((await api("/inbox")).replies, []);
  await add({ ...note, raw: "Willow moved to West Pier." });
  assert.equal(await replay("a", sent), 200);
  const [replacement] = (await api("/inbox")).replies;
  const { id } = replacement;
  assert.notEqual(id, oldId);
  assert.notEqual(replacement.body, drafts[0].body);
  await api("/approve", { id: oldId }, 409);
  assert.deepEqual(requests, []);
  const responses = await Promise.all(
    [1, 2].map(() =>
      mf.dispatchFetch("http://localhost/approve", {
        method: "POST",
        body: JSON.stringify({ id }),
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + owner,
        },
      }),
    ),
  );
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 409]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.to, wa.WA_OWNER);
  assert.equal(requests[0].body.text.body, replacement.body);
  assert.equal(await replay("a", sent + 2), 200);
  assert.deepEqual((await api("/inbox")).replies, []);
  assert.deepEqual(
    await Promise.all([replay("b", sent), replay("b", sent + 1)]),
    [200, 200],
  );
  assert.equal((await api("/inbox")).replies.length, 1);
  const turns = await db
    .prepare(
      "SELECT count(*) n FROM turns t JOIN sources s ON s.id=t.source_id WHERE t.thread=? AND s.source_key=?",
    )
    .bind("wa:" + wa.WA_OWNER, "b")
    .first();
  assert.equal(turns.n, 1);
  const [failed] = (await api("/inbox")).replies;
  offline = true;
  assert.equal((await api("/approve", { id: failed.id })).state, "unknown");
  await api("/approve", { id: failed.id }, 409);
  assert.equal(requests.length, 2);
  offline = false;
});
