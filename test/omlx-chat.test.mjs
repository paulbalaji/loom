import assert from "node:assert/strict";
import test from "node:test";
import { ask, questionCommand } from "../scripts/native-ask.mjs";
import { resolveSubject } from "../scripts/native-reference.mjs";
import { chatInput } from "../src/types.ts";

const chatModel = "omlx+Qwen-4B";
const previous = "Where is Willow Hall?";
const latest = "When does it open?";
const hit = {
  id: 1,
  source_id: "a".repeat(64),
  ordinal: 0,
  title: "Willow Hall",
  body: "Willow Hall opens at noon.",
};
const draft = { answer: "At noon.", support: [{ number: 1, quote: hit.body }] };
const search = { hits: [hit], semantic: "off" };

function fixture(t, replies) {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push(url);
    assert.equal(url, "http://127.0.0.1:8000/v1/chat/completions");
    assert.equal(init.redirect, "manual");
    assert.ok(init.signal instanceof AbortSignal);
    const body = JSON.parse(init.body);
    assert.equal(body.model, "Qwen-4B");
    assert.equal(body.stream, false);
    assert.equal(body.max_tokens, 800);
    assert.deepEqual(body.response_format, { type: "json_object" });
    assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
    const reply = replies.shift();
    if (reply instanceof Response) return reply;
    return Response.json({
      choices: [
        { message: { content: JSON.stringify(reply) }, finish_reason: "stop" },
      ],
    });
  });
  return requests;
}

test("native oMLX resolves both follow-up prompts, proposes, reviews and saves the qualified model", async (t) => {
  const requests = fixture(t, [
    { subject: hit.title },
    { subjects: [hit.title] },
    draft,
    { supported: true },
  ]);
  assert.equal(await resolveSubject(chatModel, previous, latest), hit.title);
  let receipt;
  const api = async (path, data) => {
    if (path === "/threads/history")
      return { head: 1, turns: [{ question: previous }] };
    if (path === "/search") {
      assert.equal(data.q, hit.title + ": " + latest);
      return search;
    }
    assert.equal(path, "/threads/append");
    receipt = data;
    return { id: 2 };
  };
  const result = await questionCommand(api, [
    "chat",
    "hall",
    latest,
    JSON.stringify({ chatModel, followUp: true }),
  ]);
  assert.equal(result.status, "answered");
  assert.equal(receipt.model, chatModel);
  assert.equal(receipt.subject, hit.title);
  assert.equal(receipt.citations[0].quote, hit.body);
  assert.equal(requests.length, 4);
});

test("native oMLX ask still requires literal quotes and a strict verdict", async (t) => {
  fixture(t, [
    { ...draft, support: [{ number: 1, quote: "At midnight." }] },
    draft,
    { supported: true, extra: true },
  ]);
  for (const reason of ["invalid_quote", "invalid_verdict"]) {
    const result = await ask(async () => search, latest, { chatModel });
    assert.equal(result.reason, reason);
    assert.deepEqual(result.citations, []);
  }
});

test("oMLX errors are private and never trigger a provider fallback", async (t) => {
  const replies = [
    new Response("private", {
      status: 307,
      headers: { location: "https://example.com" },
    }),
    new Response("private"),
    Response.json({ message: { content: "private" } }),
    Response.json({
      choices: [
        {
          message: { content: JSON.stringify(draft) },
          finish_reason: "length",
        },
      ],
    }),
    Response.json({
      choices: [
        { message: { content: "x".repeat(16001) }, finish_reason: "stop" },
      ],
    }),
  ];
  const count = replies.length;
  const requests = fixture(t, replies);
  for (let i = 0; i < count; i++)
    await assert.rejects(
      ask(async () => search, latest, { chatModel }),
      {
        message: "Local chat model unavailable",
      },
    );
  assert.deepEqual(
    requests,
    Array(count).fill("http://127.0.0.1:8000/v1/chat/completions"),
  );
  assert.equal(replies.length, 0);
});

test("oMLX is native only and requires a valid local model", async () => {
  assert.equal(
    chatInput.safeParse({ provider: "omlx", message: latest }).success,
    false,
  );
  for (const model of ["omlx+", "omlx+remote:cloud", "omlx+omlx+local"])
    await assert.rejects(
      ask(assert.fail, latest, { chatModel: model }),
      /Expected local model options/,
    );
});
