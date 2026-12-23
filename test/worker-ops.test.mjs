import assert from "node:assert/strict";
import test from "node:test";
import { deliver, wa, waitForReplies } from "./whatsapp-fixture.mjs";
import { createTestWorker, reader } from "./worker.mjs";

test("only the owner can read aggregate Worker status", async (t) => {
  const { mf, api } = await createTestWorker();
  t.after(() => mf.dispose());
  await api("/ops", undefined, 401, reader);
  await api("/ops", undefined, 401, "invalid");
  await api("/ops", {}, 404);
  assert.deepEqual(await api("/ops"), {
    queued: 0,
    exhausted: 0,
    oldestDueSeconds: 0,
    oldestExpiredSeconds: 0,
    uncertain: 0,
  });
});

test("Worker status measures all configurations without processing private data", async (t) => {
  let outbound = 0;
  const { mf, db, api } = await createTestWorker({
    outboundService: () => {
      outbound++;
      return new Response(null, { status: 503 });
    },
  });
  t.after(() => mf.dispose());

  const now = Math.floor(Date.now() / 1000);
  const insert = db.prepare(
    `INSERT INTO whatsapp_jobs(message,account,id,body,available,expires,attempts,owner)
     VALUES ('digest-' || ?1,?2,?1,'private message',?3,?4,?5,?6)`,
  );
  await db.batch([
    ...Array.from({ length: 101 }, (_, i) =>
      insert.bind("scheduled-" + i, "current", now + 60, now + 600, 0, null),
    ),
    insert.bind("live", "current", now + 60, now + 600, 5, "lease"),
    insert.bind("failed", "current", now + 60, now + 600, 5, null),
    insert.bind("lapsed", "current", now - 300, now + 600, 5, "lease"),
  ]);
  assert.equal((await api("/ops")).oldestDueSeconds, 0);
  await db.batch([
    insert.bind("waiting", "current", now - 30, now + 600, 0, null),
    insert.bind("missed", "previous", now - 120, now + 700, 4, "lease"),
    insert.bind("expired", "current", now - 500, now - 240, 0, null),
    insert.bind("older", "previous", now - 800, now - 480, 5, null),
  ]);

  for (const state of ["unknown", "sending", "pending"]) {
    const { id } = await api("/chat", { message: "Private question " + state });
    await db
      .prepare(
        `INSERT INTO replies(id,recipient,body,expires,state)
         VALUES (?, 'recipient', 'private reply', '2000-01-01', ?)`,
      )
      .bind(id, state)
      .run();
  }
  await api("/reminders", {
    due: "2000-01-01T00:00:00Z",
    body: "Private reminder",
  });

  const snapshot = () =>
    Promise.all(
      ["whatsapp_jobs", "replies", "reminders"].map((table) =>
        db.prepare("SELECT * FROM " + table + " ORDER BY rowid").raw(),
      ),
    );
  const before = await snapshot();
  const { oldestDueSeconds, oldestExpiredSeconds, ...counts } =
    await api("/ops");
  const elapsed = Math.floor(Date.now() / 1000) - now;
  assert.deepEqual(counts, { queued: 106, exhausted: 2, uncertain: 2 });
  assert.ok(Number.isInteger(oldestDueSeconds));
  assert.ok(oldestDueSeconds >= 120 && oldestDueSeconds <= 120 + elapsed);
  assert.equal(oldestExpiredSeconds - oldestDueSeconds, 480 - 120);
  assert.deepEqual(await snapshot(), before);
  assert.equal(outbound, 0);
});

test("an interrupted approval alerts after a minute without resending", async (t) => {
  let sends = 0;
  const { mf, db, api } = await createTestWorker({
    bindings: wa,
    outboundService: () => {
      sends++;
      return Response.json({});
    },
  });
  t.after(() => mf.dispose());
  assert.equal(await deliver(mf, "interrupted"), 200);
  const [{ id }] = await waitForReplies(api);
  await db
    .prepare(
      "CREATE TRIGGER interrupt BEFORE UPDATE ON replies WHEN old.state='sending' BEGIN SELECT raise(ABORT,'test'); END",
    )
    .run();
  await api("/approve", { id }, 500);
  assert.equal(sends, 1);
  assert.equal((await api("/ops")).uncertain, 0);
  await db.prepare("DROP TRIGGER interrupt").run();
  await db.prepare("UPDATE replies SET sending_at=unixepoch()-60").run();
  assert.equal((await api("/ops")).uncertain, 1);
  await api("/tick", {});
  await api("/approve", { id }, 409);
  assert.equal((await api("/ops")).uncertain, 1);
  assert.equal(sends, 1);
});
