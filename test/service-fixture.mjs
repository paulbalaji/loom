import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const binary = resolve("dist/loomd");
const owner = "owner".repeat(8);
const reader = "reader".repeat(7);
const target = { kind: "note", key: "private-route" };
const note = {
  ...target,
  title: "Private itinerary",
  raw: "Meet at Cedar Pier.",
  entities: ["ada@example.test"],
  at: "2025-04-01T12:00:00Z",
  until: "2025-04-01T13:00:00.123Z",
};
const identity = { entity: note.entities[0], aliases: ["Ada"] };
const sensitive = [
  owner,
  reader,
  target.key,
  note.title,
  "Cedar",
  identity.entity,
];

function checkLogs(log) {
  for (const value of sensitive)
    assert.ok(!log.includes(value), "service logged private data");
}

function archive(t) {
  const cwd = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "loomd-")));
  const file = join(cwd, "archive.sqlite");
  const env = {
    LOOM_DB: file,
    LOOM_TOKEN: owner,
    LOOM_READ_TOKEN: reader,
    LOOM_PORT: "0",
  };
  let stop;
  async function close() {
    try {
      await stop?.();
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }
  t?.after(close);

  function refuse(overrides = {}) {
    const result = spawnSync(binary, {
      cwd,
      env: { ...env, ...overrides },
      timeout: 5000,
      killSignal: "SIGKILL",
    });
    assert.ifError(result.error);
    assert.ok(result.status > 0, "must reject unsafe startup");
    checkLogs(result.stdout + result.stderr);
  }

  async function start(overrides = {}) {
    const child = spawn(binary, { cwd, env: { ...env, ...overrides } });
    const closed = once(child, "close");
    let stdout = "",
      stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    const ready = Promise.withResolvers();
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
      const match = /Listening on (http:\/\/127\.0\.0\.1:\d+)\r?\n/.exec(
        stderr,
      );
      if (match) ready.resolve(match[1]);
    });
    stop = async () => {
      stop = undefined;
      child.kill("SIGKILL");
      const [, signal] = await closed;
      checkLogs(stdout + stderr);
      assert.equal(signal, "SIGKILL", "service exited unexpectedly");
    };
    const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
    const url = await Promise.race([
      ready.promise,
      closed.then(() => null),
    ]).finally(() => clearTimeout(timeout));
    assert.ok(url, "loomd exited before listening");
    const api = async (path, data, status = 200, token = owner) => {
      const headers = {
        "content-type": "application/json",
        connection: "close",
      };
      if (token) headers.authorization = "Bearer " + token;
      const response = await fetch(url + path, {
        method: data === undefined ? "GET" : "POST",
        headers,
        body: typeof data === "string" ? data : JSON.stringify(data),
        signal: AbortSignal.timeout(5000),
        redirect: "error",
      });
      assert.equal(response.status, status, path);
      assert.equal(response.headers.get("cache-control"), "no-store");
      return response.json();
    };
    return Object.assign(api, { url });
  }
  return { cwd, file, refuse, start, close, crash: () => stop() };
}

export { archive, owner, reader, note, target, identity };
