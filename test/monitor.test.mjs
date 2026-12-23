import assert from "node:assert/strict";
import test from "node:test";
import { monitor } from "../scripts/monitor.mjs";

test("monitor suppresses repeats and clears only on a valid healthy sample", async (t) => {
  const original = process.env.LOOM_TOKEN;
  t.after(() => {
    if (original === undefined) delete process.env.LOOM_TOKEN;
    else process.env.LOOM_TOKEN = original;
  });
  process.env.LOOM_TOKEN = "";
  const poll = monitor();
  assert.deepEqual((await poll()).errors, ["config"]);
  process.env.LOOM_TOKEN = "test";
  const healthy = {
    queued: 2,
    exhausted: 0,
    uncertain: 0,
    oldestDueSeconds: 299,
    oldestExpiredSeconds: 299,
  };
  let data = healthy;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  assert.equal((await poll()).state, "cleared");
  assert.equal(await poll(), undefined);
  data = { ...healthy, oldestDueSeconds: 300, oldestExpiredSeconds: 300 };
  const alert = await poll();
  assert.equal(alert.state, "alert");
  assert.deepEqual(alert.errors, ["overdue", "cleanup"]);
  data.oldestDueSeconds++;
  assert.equal(await poll(), undefined);
  data = { ...healthy, exhausted: 1, uncertain: 1 };
  assert.deepEqual((await poll()).errors, ["exhausted", "uncertain"]);
  data.uncertain++;
  assert.equal((await poll()).metrics.uncertain, 2);
  data.exhausted++;
  assert.equal((await poll()).metrics.exhausted, 2);
  assert.equal(await poll(), undefined);
  data.exhausted = 3;
  const invalid = await poll();
  assert.equal(invalid.state, "alert");
  assert.deepEqual(invalid.errors, ["invalid"]);
  assert.equal(await poll(), undefined);
  data = healthy;
  assert.equal((await poll()).state, "cleared");
  assert.equal(await poll(), undefined);
  data = { ...healthy, uncertain: 1 };
  assert.equal((await poll()).state, "alert");
});
