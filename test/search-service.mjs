// Private loopback harness for the synthetic benchmark. No production listener.
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { embedder, model, outbound } from "./search-fixture.mjs";

export async function serve(mode, dir, dimensions) {
  const token = randomBytes(32).toString("hex");
  const authorization = "Bearer " + token;
  let url, close;
  if (mode === "worker") {
    const { createTestWorker } = await import("./worker.mjs");
    const { mf } = await createTestWorker(
      {
        host: "127.0.0.1",
        resourcePersistencePath: join(dir, "worker"),
        bindings: {
          OLLAMA_EMBED_MODEL: model,
          LOOM_TOKEN: randomBytes(32).toString("hex"),
          LOOM_READ_TOKEN: token,
        },
        outboundService: outbound(dimensions),
      },
      { migrate: false },
    );
    url = new URL("/search", await mf.ready);
    close = () => mf.dispose();
  } else {
    const { openSearch } = await import("../scripts/sqlite-search.mjs");
    const engine = openSearch(join(dir, "search.sqlite"), {
      model,
      embed: embedder(dimensions),
      control: mode === "typescript",
    });
    const server = createServer(async (req, res) => {
      res.setHeader("cache-control", "no-store");
      if (req.headers.authorization !== authorization)
        return res.writeHead(401).end();
      if (req.method !== "POST" || req.url !== "/search")
        return res.writeHead(404).end();
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 1048576) return res.writeHead(413).end();
          chunks.push(chunk);
        }
        const result = engine.search(
          JSON.parse(Buffer.concat(chunks).toString()),
        );
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(result));
      } catch (error) {
        res.writeHead(error.status ?? 400).end();
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    url = new URL("http://127.0.0.1:" + server.address().port + "/search");
    close = async () => {
      server.close();
      await once(server, "close");
      engine.close();
    };
  }
  async function search(query) {
    const res = await fetch(url, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify(query),
      redirect: "error",
    });
    if (!res.ok) throw new Error("Search returned " + res.status);
    return res.json();
  }
  return { search, close };
}
