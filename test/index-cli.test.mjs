import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

function mockIndex(responses) {
  let calls = 0;
  let busy = false;
  globalThis.fetch = async (url, init) => {
    const body = responses[calls++];
    assert.equal(busy, false);
    const request = new Request(url, init);
    assert.equal(request.url, "http://127.0.0.1:8787/index");
    assert.equal(request.method, "POST");
    assert.equal(
      request.headers.get("authorization"),
      "Bearer synthetic-owner",
    );
    busy = true;
    assert.deepEqual(await request.json(), {});
    busy = false;
    return body ? Response.json(body) : new Response(null, { status: 503 });
  };
  process.once("exit", () => assert.equal(calls, responses.length));
}

function run(args, responses, expected) {
  const preload = `import assert from "node:assert/strict"; (${mockIndex})(${JSON.stringify(responses)})`;
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [
      "--import",
      "data:text/javascript," + encodeURIComponent(preload),
      "scripts/loom.mjs",
      "index-batches",
      ...args,
    ],
    { encoding: "utf8", env: { LOOM_TOKEN: "synthetic-owner" }, timeout: 5000 },
  );
  assert.equal(status, expected ? 0 : 1, stderr);
  if (expected) {
    assert.equal(stderr, "");
    assert.deepEqual(JSON.parse(stdout), expected);
  } else {
    assert.equal(stdout, "");
    assert.match(
      stderr,
      responses.length ? /^Request failed\n$/ : /^Use index-batches .*\n$/,
    );
  }
}

const full = { indexed: 16, more: true };

test("index-batches stops at the cap or when the queue drains", () => {
  run(["2"], [full, full], { indexed: 32, batches: 2, more: true });
  run(["5"], [full, { indexed: 2, more: false }], {
    indexed: 18,
    batches: 2,
    more: false,
  });
  run(["1"], [{ indexed: 0, more: false }], {
    indexed: 0,
    batches: 1,
    more: false,
  });
});

test("index-batches stops at the first failed request", () => {
  run(["5"], [full, null]);
});

test("index-batches requires exactly one positive safe integer before fetching", () => {
  for (const args of [
    [],
    ["0"],
    ["-1"],
    ["1.5"],
    ["2x"],
    ["9007199254740992"],
    ["2", "extra"],
  ])
    run(args, []);
});
