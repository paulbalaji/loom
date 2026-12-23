import { randomUUID } from "node:crypto";
import timers from "node:timers/promises";

// Synthetic benchmark only. Never accept an existing index or send documents.
export async function withVectorizeIndex(dimensions, run) {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } =
    process.env;
  if (!/^[a-f0-9]{32}$/i.test(account) || !token?.trim())
    throw new Error("Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN");
  if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > 1536)
    throw new Error("Invalid Vectorize dimensions");

  const name = "loom-eval-" + randomUUID();
  const base = `https://api.cloudflare.com/client/v4/accounts/${account}/vectorize/v2/indexes`;
  const path = "/" + name;
  async function request(method, suffix, data) {
    const ndjson = typeof data === "string";
    let response;
    try {
      response = await fetch(base + suffix, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": ndjson ? "application/x-ndjson" : "application/json",
        },
        body: ndjson ? data : JSON.stringify(data),
      });
      // DELETE can succeed with no result. Confirm removal via a separate
      // GET, which can report Gone while Cloudflare retains the tombstone.
      if (
        suffix === path &&
        ((method === "DELETE" && response.ok) ||
          (method === "GET" && [404, 410].includes(response.status)))
      ) {
        await response.body?.cancel();
        return null;
      }
      const reply = await response.json();
      if (response.ok && reply?.success === true && reply.result != null)
        return reply.result;
    } catch {
      // Network errors and response bodies can contain sensitive data.
    }
    const status = response?.status ?? "network";
    throw new Error(`Vectorize ${method} failed for ${name} (${status})`);
  }

  async function poll(check, attempts, failure) {
    const deadline = performance.now() + attempts * 1000;
    for (let i = 0; i < attempts; i++) {
      if (i) await timers.setTimeout(1000);
      if (performance.now() >= deadline) break;
      if (await check()) return;
    }
    throw new Error(failure + name);
  }

  function vector(values) {
    if (values?.length !== dimensions || !values.every(Number.isFinite))
      throw new Error("Invalid synthetic vector");
    return Array.from(values);
  }

  async function upsert(rows) {
    if (!rows.length || rows.length > 5000)
      throw new Error("Invalid Vectorize batch size");
    const lines = rows.map(({ id, values }) => {
      if (typeof id !== "string" || !id || Buffer.byteLength(id) > 64)
        throw new Error("Invalid synthetic vector ID");
      return JSON.stringify({ id, values: vector(values) });
    });
    const { mutationId } = await request(
      "POST",
      path + "/upsert",
      lines.join("\n") + "\n",
    );
    if (typeof mutationId !== "string" || !mutationId)
      throw new Error("Missing Vectorize mutation ID");
    // This disposable index has a single writer. Await each batch in sequence.
    let info;
    await poll(
      async () => {
        info = await request("GET", path + "/info");
        return info.processedUpToMutation === mutationId;
      },
      180,
      "Timed out waiting for Vectorize mutation on ",
    );
    return info.vectorCount;
  }

  async function query(values, topK) {
    if (!Number.isInteger(topK) || topK < 1 || topK > 100)
      throw new Error("Invalid Vectorize topK");
    const { matches } = await request("POST", path + "/query", {
      vector: vector(values),
      topK,
      returnMetadata: "none",
      returnValues: false,
    });
    if (
      !Array.isArray(matches) ||
      matches.some(
        (m) => typeof m?.id !== "string" || !Number.isFinite(m.score),
      )
    )
      throw new Error("Invalid Vectorize matches");
    return matches.map(({ id, score }) => ({ id, score }));
  }

  const created = await request("POST", "", {
    name,
    config: { dimensions, metric: "cosine" },
  });
  if (created.name !== name)
    throw new Error("Could not confirm creation of " + name);
  try {
    return await run({ upsert, query });
  } finally {
    await request("DELETE", path);
    await poll(
      async () => (await request("GET", path)) === null,
      10,
      "Could not verify deletion of ",
    );
  }
}
