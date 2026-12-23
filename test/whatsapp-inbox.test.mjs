import assert from "node:assert/strict";
import test from "node:test";
import { createTestWorker, reader } from "./worker.mjs";

test("owner inbox counts all unexpired WhatsApp jobs and lists exhausted jobs first", async (t) => {
  const { mf, db, api } = await createTestWorker();
  t.after(() => mf.dispose());
  const empty = await api("/inbox");
  assert.deepEqual(empty.queue, { total: 0, exhausted: 0 });
  assert.deepEqual(empty.queued, []);

  const now = Math.floor(Date.now() / 1000);
  const idle = Array.from({ length: 101 }, (_, i) => ({
    id: "idle-" + i,
    attempts: 0,
    available: now,
    expires: now + 1000 + i,
  }));
  const live = {
    id: "live",
    attempts: 5,
    available: now + 300,
    expires: now + 900,
  };
  const lapsed = {
    ...live,
    id: "lapsed",
    available: now - 300,
    expires: now + 2000,
  };
  const failed = { ...live, id: "failed", expires: now + 3000 };
  const expired = { ...failed, id: "expired", expires: now - 300 };
  const insert = db.prepare(
    `INSERT INTO whatsapp_jobs(message,account,id,body,staged,attempts,available,expires,owner)
     VALUES ('digest-' || ?1,'account',?1,'private text','private draft',?2,?3,?4,?5)`,
  );
  const row = ({ id, attempts, available, expires }, owner = null) =>
    insert.bind(id, attempts, available, expires, owner);
  await db.batch([
    ...idle.toReversed().map((job) => row(job)),
    row(expired),
    row(failed),
    row(live, "live lease"),
    row(lapsed, "lapsed lease"),
  ]);

  await api("/inbox", undefined, 401, reader);
  const { queue, queued } = await api("/inbox");
  assert.deepEqual(queue, { total: 104, exhausted: 2 });
  assert.deepEqual(queued, [lapsed, failed, live, ...idle.slice(0, 97)]);
});
