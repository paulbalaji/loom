import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createTestWorker } from "./worker.mjs";

export async function waitFor(check) {
  const deadline = performance.now() + 5000;
  do {
    const result = await check();
    if (result) return result;
    await delay(10);
  } while (performance.now() < deadline);
  assert.fail("Timed out waiting for WhatsApp processing");
}

export async function waitForReplies(api, count = 1) {
  return waitFor(async () => {
    const { replies } = await api("/inbox");
    return replies.length === count && replies;
  });
}

export const wa = {
  WA_OWNER: "111111",
  WA_PHONE_ID: "1234",
  WA_GRAPH_VERSION: "v99.0",
  WA_ACCESS_TOKEN: "test",
  WA_VERIFY_TOKEN: "mock",
  WA_APP_SECRET: "mock",
};

export async function deliver(
  mf,
  id,
  seconds = Math.floor(Date.now() / 1000),
  from = wa.WA_OWNER,
  key = wa.WA_APP_SECRET,
) {
  const messages = [id].flat().map((key) => ({
    type: "text",
    id: key,
    from,
    text: { body: "Willow" },
    timestamp: String(seconds),
  }));
  const value = {
    metadata: { phone_number_id: wa.WA_PHONE_ID },
    messages,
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

export async function modelWorker(t, review, beforeProposal) {
  const worker = await createTestWorker({
    bindings: { ...wa, OLLAMA_CHAT_MODEL: "mock" },
    outboundService: async (request) => {
      assert.equal(request.url, "http://127.0.0.1:11434/api/chat");
      const { messages } = await request.json();
      const input = JSON.parse(messages.at(-1).content);
      if (input.support) return review();
      await beforeProposal?.();
      const proposal = {
        answer: "Willow Wharf",
        support: [{ number: 1, quote: "Willow Wharf" }],
      };
      return Response.json({ message: { content: JSON.stringify(proposal) } });
    },
  });
  t.after(() => worker.mf.dispose());
  await worker.api("/sources", {
    kind: "note",
    key: "route",
    raw: "Meet at Willow Wharf.",
  });
  return worker;
}

export function accepted() {
  return Response.json({ message: { content: '{"supported":true}' } });
}
