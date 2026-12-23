import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { archive, note } from "../test/service-fixture.mjs";

const service = archive();
const calendar = { provider: "calendar", account: "bench@example.test" };
const event = { key: "event", raw: "Cedar", at: note.at };
try {
  let api = await service.start();
  const { checkpoint } = await api("/sync/page", {
    ...calendar,
    items: [event],
  });
  await api("/sources", { ...note, kind: "document" });
  await service.crash();

  // Link the event only to the oldest turn, outside the page being timed.
  const db = new DatabaseSync(service.file);
  try {
    db.exec(`
      BEGIN;
      WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM seq WHERE x<10010)
      INSERT INTO turns(thread,question,answer,status,citations,created_at)
      SELECT CASE WHEN x<=10 THEN 'short' ELSE 'long' END,
        'Where?','Cedar','excerpts','[]','2025-04-02T00:00:00.000Z' FROM seq;
      INSERT INTO turn_inputs SELECT id,CASE WHEN id=11 THEN 1 ELSE 2 END,0 FROM turns;
      COMMIT;
    `);
  } finally {
    db.close();
  }

  api = await service.start();
  async function sample(queue, thread = "long") {
    const short = thread === "short";
    const head = short ? 10 : 10010;
    const ms = [];
    const expected = {
      head,
      total: short ? 10 : 10000,
      next: short ? null : head - 9,
      ...(queue === "blocked" ? { calendar_pending: true } : {}),
      turns: Array.from({ length: 10 }, (_, j) => ({
        id: head - 9 + j,
        created_at: "2025-04-02T00:00:00.000Z",
        question: "Where?",
        subject: null,
        answer: "Cedar",
        subject_confirmed: false,
        status: "excerpts",
        model: null,
        citations: [],
        inputs: [2],
      })),
    };
    for (let i = -10; i < 50; i++) {
      const start = performance.now();
      const page = await api("/threads/history", { thread });
      const elapsed = performance.now() - start;
      assert.deepEqual(page, expected);
      if (i >= 0) ms.push(Number(elapsed.toFixed(6)));
    }
    console.log(JSON.stringify({ queue, thread, ms }));
  }
  await sample("empty");
  await api("/sync/page", {
    ...calendar,
    provider: "gmail",
    items: [],
    deferred: [{ key: event.key, reason: "oversize" }],
  });
  await sample("gmail", "short");
  await sample("gmail");
  async function defer(expected, key) {
    return api("/sync/page", {
      ...calendar,
      expected,
      items: [],
      deferred: [{ key, reason: "unreadable" }],
    });
  }
  const other = await defer(checkpoint, "unrelated");
  await sample("unrelated");
  await defer(other.checkpoint, event.key);
  await sample("blocked");
} finally {
  await service.close();
}
