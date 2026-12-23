import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdtempSync,
  statSync,
  readFileSync,
  rmSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("isolated startup, native CLI, DST briefing and read-only MCP", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "loom-cli-"));
  const env = { LOOM_NATIVE_DIR: dir, LOOM_NATIVE_PORT: "0" };
  const child = spawn(process.execPath, ["scripts/start-service.mjs"], { env });
  const closed = once(child, "close");
  t.after(async () => {
    child.kill();
    await closed;
    rmSync(dir, { recursive: true, force: true });
  });
  const signal = Promise.withResolvers();
  let log = "";
  child.stderr.on("data", (data) => {
    log += data;
    const port = log.match(/Listening on http:\/\/127\.0\.0\.1:(\d+)/)?.[1];
    if (port) signal.resolve(port);
  });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
  env.LOOM_NATIVE_PORT = await Promise.race([
    signal.promise,
    closed.then(() => null),
  ]).finally(() => clearTimeout(timeout));
  assert.ok(env.LOOM_NATIVE_PORT, "startup failed");
  const token = (name) => readFileSync(join(dir, name + ".token"), "utf8");
  assert.notEqual(token("owner"), token("search"));
  for (const name of ["owner", "search"]) {
    assert.ok(!log.includes(token(name).trim()));
    assert.equal(statSync(join(dir, name + ".token")).mode & 0o077, 0);
  }
  const cli = (...args) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        ["scripts/loom.mjs", "--native", ...args],
        { env, encoding: "utf8", timeout: 5000, stdio: "pipe" },
      ),
    );
  assert.throws(() => cli("identity", "Ada"), /Bad Request/);
  cli("identity", "Ada", "A. Reed");
  cli("remember", "meeting", "Lunch", '{"entities":["A. Reed"]}');
  assert.equal(cli("search", "Lunch", '{"entity":"Ada"}').hits.length, 1);
  assert.throws(() => cli("watch"), /Native commands/);
  const file = join(dir, "route.md");
  writeFileSync(file, "Museum visit at the observatory.");
  const event = (at) =>
    cli("import", "document", file, JSON.stringify({ at, key: at }));
  const included = event("2026-03-29T22:59:59Z");
  event("2026-03-29T23:00:00Z");
  const brief = cli("briefing", "2026-03-29", "Europe/London");
  assert.deepEqual(
    brief.items.map((i) => i.source_id),
    [included.id],
  );
  const { id } = cli("remember", "locker", "The telescope is in locker 42.");
  assert.equal(cli("source", id).original.key, "locker");
  assert.equal(cli("search", "telescope").hits[0].source_id, id);
  const input = join(dir, "request.json");
  const send = (operation, data) => {
    writeFileSync(input, JSON.stringify(data));
    return cli(operation, input);
  };
  const binding = { provider: "calendar", account: "example" };
  const page = send("sync-page", {
    ...binding,
    items: [{ key: "appointment", raw: "Meet at noon." }],
  });
  assert.equal(page.inserted, 1);
  assert.equal(send("sync-state", binding).checkpoint, page.checkpoint);
  const embedding = { model: "fixture", vector: [0, 1] };
  assert.ok(
    send("embedding", { source_id: id, ordinal: 0, ...embedding }).indexed,
  );
  assert.equal(
    cli("search", "", JSON.stringify({ embedding })).hits[0].source_id,
    id,
  );
  // The MCP process needs only the search credential.
  renameSync(join(dir, "owner.token"), join(dir, "unavailable"));
  const client = new Client({ name: "loom-test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve("scripts/mcp.mjs"), "--native"],
    env,
  });
  try {
    await client.connect(transport);
    assert.deepEqual(
      (await client.listTools()).tools.map((tool) => tool.name),
      ["search_memory"],
    );
    const result = await client.callTool({
      name: "search_memory",
      arguments: { q: "telescope" },
    });
    assert.equal(JSON.parse(result.content[0].text).hits[0].source_id, id);
  } finally {
    await client.close();
  }
});
