import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

const healthy = {
  queued: 1,
  exhausted: 0,
  oldestDueSeconds: 0,
  oldestExpiredSeconds: 0,
  uncertain: 0,
  tickAgeSeconds: 0,
  cronAgeSeconds: null,
  tickFailure: null,
  reminderFailures: 2,
  whatsappFailures: 3,
  indexingFailures: 5,
};

// Loaded in the CLI process. Check the request outside fetch so the monitor's
// transport error handler cannot swallow an assertion failure.
function mockFetch({ status = 200, body, failure }) {
  const timeout = AbortSignal.timeout;
  let deadline;
  AbortSignal.timeout = (ms) => {
    const signal = timeout(ms);
    if (ms === 10000) deadline = signal;
    return signal;
  };
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    if (failure) throw new DOMException("private-transport", failure);
    return new Response(body, { status });
  };
  process.once("exit", () => {
    assert.equal(calls.length, 1);
    const [{ url, init }] = calls;
    const request = new Request(url, init);
    assert.equal(request.url, "http://127.0.0.1:8787/ops");
    assert.equal(request.method, "GET");
    assert.equal(request.redirect, "error");
    assert.equal(
      request.headers.get("authorization"),
      "Bearer synthetic-owner",
    );
    assert.ok(deadline);
    assert.equal(init.signal, deadline);
  });
}

function monitor(response, errors = [], metrics, args = ["--once"]) {
  const preload = `import assert from "node:assert/strict"; (${mockFetch})(${JSON.stringify(response)})`;
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [
      "--import",
      "data:text/javascript," + encodeURIComponent(preload),
      "scripts/monitor.mjs",
      ...args,
    ],
    { encoding: "utf8", env: { LOOM_TOKEN: "synthetic-owner" }, timeout: 5000 },
  );
  assert.equal(stderr, "");
  assert.equal(status, errors.length ? 1 : 0);
  assert.doesNotMatch(stdout, /synthetic-owner|private-body|private-transport/);
  const report = JSON.parse(stdout);
  assert.equal(stdout, JSON.stringify(report) + "\n");
  assert.ok(Number.isFinite(Date.parse(report.at)));
  assert.equal(report.route, "/ops");
  assert.ok(Number.isFinite(report.durationMs) && report.durationMs >= 0);
  assert.equal(report.state, errors.length ? "alert" : "ok");
  assert.deepEqual(report.errors, errors);
  assert.deepEqual(report.metrics, metrics);
  assert.equal(report.failuresSinceLastCheck, undefined);
}

test("monitor --once reads owner-only counters and prints one compact report", () => {
  monitor(
    { body: JSON.stringify({ ...healthy, extra: "private-body" }) },
    [],
    healthy,
  );
  const backlog = { ...healthy, exhausted: 1 };
  monitor({ body: JSON.stringify(backlog) }, ["exhausted"], backlog);
});

test("monitor --once classifies HTTP errors independently of their body", () => {
  monitor({ status: 401, body: "private-body" }, ["auth"]);
  monitor({ status: 403, body: JSON.stringify({ error: "private-body" }) }, [
    "auth",
  ]);
  monitor({ status: 500, body: "private-body" }, ["http"]);
});

test("monitor --once classifies failures without printing private details", () => {
  monitor({ failure: "TimeoutError" }, ["timeout"]);
  monitor({ failure: "NetworkError" }, ["unreachable"]);
  monitor({ body: "private-body" }, ["invalid"]);
  for (const queued of [undefined, -1, 0.5, "private-body"]) {
    monitor({ body: JSON.stringify({ ...healthy, queued }) }, ["invalid"]);
  }
});

test("monitor --cron checks scheduled completions in either flag order", () => {
  for (const args of [
    ["--cron", "--once"],
    ["--once", "--cron"],
  ]) {
    monitor({ body: JSON.stringify(healthy) }, ["cron"], healthy, args);
  }
});

test("monitor rejects unknown and repeated flags", () => {
  for (const args of [
    ["--other"],
    ["--once", "--once"],
    ["--cron", "--cron"],
  ]) {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      ["scripts/monitor.mjs", ...args],
      { encoding: "utf8", env: { LOOM_TOKEN: "" }, timeout: 5000 },
    );
    assert.equal(status, 2);
    assert.equal(stdout, "");
    assert.equal(stderr, "Usage: node scripts/monitor.mjs [--once] [--cron]\n");
  }
});

test("monitor rejects malformed or missing tick metrics without leaking details", () => {
  for (const invalid of [
    { tickFailure: "private-body" },
    { tickFailure: undefined },
    { tickAgeSeconds: undefined },
    { cronAgeSeconds: undefined },
    { tickAgeSeconds: -1 },
    { cronAgeSeconds: 0.5 },
    { reminderFailures: undefined },
    { whatsappFailures: undefined },
    { indexingFailures: undefined },
    { reminderFailures: -1 },
    { whatsappFailures: 0.5 },
    { indexingFailures: "private-body" },
  ]) {
    monitor({ body: JSON.stringify({ ...healthy, ...invalid }) }, ["invalid"]);
  }
});
