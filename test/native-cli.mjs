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
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { dailyWindow } from "../scripts/native-briefing.mjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("scheduled times follow the local clock through both London clock changes", () => {
  assert.deepEqual(dailyWindow("2026-03-29", "Europe/London", "01:30"), {
    from: "2026-03-29T00:00:00.000Z",
    at: "2026-03-29T01:30:00.000Z",
    until: "2026-03-29T23:00:00.000Z",
  });
  assert.deepEqual(dailyWindow("2026-10-25", "Europe/London", "01:30"), {
    from: "2026-10-24T23:00:00.000Z",
    at: "2026-10-25T00:30:00.000Z",
    until: "2026-10-26T00:00:00.000Z",
  });
  for (const invalid of ["10:60", "24:00", "8:44", "01:30:00", "09:30Z"]) {
    assert.throws(
      () => dailyWindow("2026-10-25", "Europe/London", invalid),
      /HH:MM/,
    );
  }
});

test("isolated startup, native CLI, DST briefing and read-only MCP", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "loom-cli-"));
  const env = { LOOM_NATIVE_DIR: dir, LOOM_NATIVE_PORT: "0" };
  const child = spawn(
    process.execPath,
    ["scripts/start-service.mjs", "--manage"],
    { env },
  );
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
  const names = ["owner", "search", "manage"];
  assert.equal(new Set(names.map(token)).size, 3);
  for (const name of names) {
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
  const original = cli("remember", "locker", "The telescope is in locker 17.");
  const asOf = cli("source", original.id).recorded_at;
  const { id } = cli("remember", "locker", "The telescope is in locker 42.");
  const { versions, next } = cli("versions", "note", "locker");
  assert.equal(next, null);
  assert.deepEqual(
    versions.map((v) => v.source_id),
    [id, original.id],
  );
  assert.equal(versions[1].recorded_at, asOf);
  assert.equal(versions[1].superseded_at, versions[0].recorded_at);
  assert.deepEqual(
    cli("versions", "note", "locker", versions[0].recorded_at).versions,
    [versions[1]],
  );
  assert.throws(() => cli("versions", "note"));
  assert.throws(() => cli("versions", "note", "locker", asOf, "extra"));
  assert.equal(cli("source", id).original.key, "locker");
  assert.equal(cli("search", "telescope").hits[0].source_id, id);
  const input = join(dir, "request.json");
  const exportPath = join(dir, "chat.txt");
  const exportText =
    "\uFEFF[28/03/26, 10:00] Ada: Bring the tripod.\r\nSee you soon.\r\n";
  writeFileSync(exportPath, exportText);
  const chat = cli(
    "import",
    "whatsapp",
    exportPath,
    '{"dateOrder":"DMY","offset":"+00:00"}',
  );
  assert.equal(cli("source", chat.id).original.raw, exportText);
  assert.equal(
    cli("search", "tripod", '{"kind":"whatsapp"}').hits[0].source_id,
    chat.id,
  );
  const send = (operation, data) => {
    writeFileSync(input, JSON.stringify(data));
    return cli(operation, input);
  };
  const meeting = cli(
    "remember",
    "visit",
    "Ada Reed attended the spring meetup.",
  );
  const proposal = send("relationship-propose", {
    source_id: meeting.id,
    ordinal: 0,
    subject_id: "person:ada-reed",
    subject: "Ada Reed",
    relation: "attended",
    object_id: "event:spring-meetup",
    object: "Spring meetup",
    valid_from: "2026-03-29T10:00:00Z",
    valid_until: "2026-03-29T11:00:00Z",
  });
  assert.equal(proposal.status, "pending");
  assert.deepEqual(send("relationships", {}).relationships, []);
  send("relationship-review", {
    id: proposal.id,
    revision: proposal.revision,
    action: "approve",
  });
  const links = send("relationships", {
    entity: "person:ada-reed",
    at: "2026-03-29T10:30:00Z",
  });
  assert.equal(links.relationships[0].source_id, meeting.id);
  const history = send("relationship-history", { id: proposal.id });
  assert.deepEqual(
    history.relationships.map((r) => r.status),
    ["approved", "pending"],
  );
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
  assert.throws(() => cli("briefing-due", "25:99", "UTC"), /HH:MM/);
  // Keep today's window away from midnight, even on a UTC day boundary.
  const hour = new Date().getUTCHours();
  const zone = hour < 6 || hour > 17 ? "+12:00" : "UTC";
  const watch = spawn(
    process.execPath,
    ["scripts/loom.mjs", "--native", "watch-briefing", "00:00", zone],
    { env },
  );
  const finished = once(watch, "close");
  const line = Promise.withResolvers();
  let text = "";
  watch.stdout.on("data", (data) => {
    text += data;
    if (text.includes("\n")) line.resolve(JSON.parse(text));
  });
  const deadline = setTimeout(() => watch.kill("SIGKILL"), 5000);
  try {
    const daily = await Promise.race([line.promise, finished.then(() => null)]);
    assert.ok(daily?.items.some((row) => row.source_id === id));
    assert.deepEqual(cli("briefing-due", "00:00", zone), { ready: false });
  } finally {
    clearTimeout(deadline);
    watch.kill();
    await finished;
  }
  // Neither ask nor MCP needs the owner or management credential.
  renameSync(join(dir, "owner.token"), join(dir, "unavailable"));
  renameSync(join(dir, "manage.token"), join(dir, "manage-unavailable"));
  await t.test("ask returns cited excerpts without storing questions", () => {
    const db = new DatabaseSync(join(dir, "archive.sqlite"), {
      readOnly: true,
    });
    try {
      // Observe commits from other connections throughout these questions.
      const version = db.prepare("PRAGMA data_version");
      const before = version.get();
      const result = cli("ask", "Where is the telescope?");
      assert.equal(result.status, "excerpts");
      assert.equal(result.semantic, "off");
      assert.match(result.answer, /The telescope is in locker 42\./);
      assert.deepEqual(result.citations, [{ source_id: id, ordinal: 0 }]);
      const old = cli(
        "ask",
        "Where is the telescope?",
        JSON.stringify({ asOf }),
      );
      assert.equal(old.asOf, asOf);
      assert.match(old.answer, /locker 17/);
      assert.doesNotMatch(old.answer, /locker 42/);
      assert.deepEqual(old.citations, [{ source_id: original.id, ordinal: 0 }]);

      const empty = cli("ask", "Aurora?", "{}");
      assert.equal(empty.status, "insufficient");
      assert.equal(empty.reason, "no_hits");
      assert.deepEqual(empty.citations, []);
      assert.throws(() => cli("ask", "Telescope?", '{"unknown":true}'));
      assert.deepEqual(version.get(), before);
    } finally {
      db.close();
    }
  });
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
