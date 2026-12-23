import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { archive, owner, reader } from "./service-fixture.mjs";

const account = "fixture@example.test";
const marker = "privateCanary";
async function provider(t, binding) {
  const service = archive(t);
  const api = await service.start();
  const file = join(service.cwd, "page.json");
  writeFileSync(join(service.cwd, "owner.token"), owner, { mode: 0o600 });
  const env = {
    LOOM_NATIVE_DIR: service.cwd,
    LOOM_NATIVE_PORT: new URL(api.url).port,
  };
  function cli(...args) {
    const output = execFileSync(
      process.execPath,
      ["scripts/loom.mjs", "--native", ...args],
      {
        env,
        encoding: "utf8",
        timeout: 10000,
        stdio: "pipe",
      },
    );
    assert.ok(!output.includes(marker) && !output.includes(account));
    return JSON.parse(output);
  }
  let expected;
  function page(...items) {
    writeFileSync(
      file,
      JSON.stringify({ account, ...binding, expected, items }),
      { mode: 0o600 },
    );
    const result = cli("provider-page", file);
    assert.match(result.checkpoint, /^[a-f0-9]{64}$/);
    expected = result.checkpoint;
    return result;
  }
  return { api, service, page, cli };
}

async function hits(api, q, asOf) {
  const result = await api("/search", { q, asOf }, 200, reader);
  assert.ok(!JSON.stringify(result).includes(marker));
  assert.deepEqual(
    (await api("/search", { q: marker, asOf }, 200, reader)).hits,
    [],
  );
  return result.hits;
}

async function cite(api, hit, item) {
  assert.equal(hit.ordinal, 0);
  assert.equal(hit.kind, "document");
  assert.ok(!JSON.stringify(hit).includes(item.raw));
  const path = "/sources/" + hit.source_id;
  await api(path, undefined, 401, reader);
  const { original } = await api(path);
  assert.equal(original.provider_raw, item.raw);
}

function mail(place, lastByte = 254) {
  const bytes = Buffer.concat([
    Buffer.from(
      [
        "Subject: Itinerary",
        "From: ada@example.test",
        "X-Private: " + marker,
        "MIME-Version: 1.0",
        'Content-Type: multipart/mixed; boundary="demo"',
        "",
        "--demo",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Meet at " + place,
        "--demo",
        "Content-Type: application/octet-stream",
        "Content-Transfer-Encoding: binary",
        'Content-Disposition: attachment; filename="sample.bin"',
        "",
        "",
      ].join("\r\n"),
    ),
    Buffer.from([0, 255, 128, lastByte]),
    Buffer.from(marker + "\r\n--demo--\r\n"),
  ]);
  return {
    key: "letter",
    raw: bytes.toString("base64url"),
    internalDate: "1735689600000",
  };
}

test("a binary-only correction gets a new citation and exports exact bytes to a new private file", async (t) => {
  const { api, service, page, cli } = await provider(t, { provider: "gmail" });
  const first = mail("Cedar");
  const changed = mail("Cedar", 253);
  page(first);
  const [before] = await hits(api, "Cedar");
  assert.equal(page(changed).inserted, 1);
  assert.equal(page(changed).inserted, 0);
  const [after] = await hits(api, "Cedar");
  assert.equal(after.body, before.body);
  assert.notEqual(after.source_id, before.source_id);
  await cite(api, before, first);
  await cite(api, after, changed);
  const path = join(service.cwd, "original.eml");
  const bytes = Buffer.from(changed.raw, "base64url");
  assert.deepEqual(cli("provider-export", after.source_id, path), {
    id: after.source_id,
    bytes: bytes.length,
  });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.throws(() => cli("provider-export", before.source_id, path));
  assert.deepEqual(readFileSync(path), bytes);
});

test("Gmail citations recover exact binary MIME across corrections, removal and encrypted restore", async (t) => {
  const { api, service, page } = await provider(t, { provider: "gmail" });
  const first = mail("Cedar");
  const second = mail("Willow");
  assert.equal(page(first).inserted, 1);
  const [old] = await hits(api, "Cedar");
  assert.equal(old.title, "Itinerary");
  assert.equal(old.starts, "2025-01-01T00:00:00.000Z");
  await cite(api, old, first);
  assert.equal(page(second).inserted, 1);
  assert.deepEqual(await hits(api, "Cedar"), []);
  const [current] = await hits(api, "Willow");
  assert.notEqual(current.source_id, old.source_id);
  page({ key: first.key, removed: true });
  assert.deepEqual(await hits(api, "Willow"), []);
  await service.crash();

  const key = join(service.cwd, "backup.key");
  const file = join(service.cwd, "memory.loom");
  const restored = join(service.cwd, "restored");
  writeFileSync(key, randomBytes(32), { mode: 0o600 });
  for (const [action, dir] of [
    ["create", service.cwd],
    ["restore", restored],
  ])
    execFileSync(
      process.execPath,
      ["scripts/native-backup.mjs", action, file],
      {
        env: { LOOM_NATIVE_DIR: dir, LOOM_BACKUP_KEY_FILE: key },
        timeout: 10000,
      },
    );
  const recovered = await service.start({
    LOOM_DB: join(restored, "archive.sqlite"),
  });
  assert.deepEqual(await hits(recovered, ""), []);
  for (const [q, hit, item] of [
    ["Cedar", old, first],
    ["Willow", current, second],
  ]) {
    assert.deepEqual(await hits(recovered, q, hit.recorded_at), [hit]);
    await cite(recovered, hit, item);
  }
});

test("calendar preserves event bytes and DST boundaries, retires cancelled and moved events, and honors erasure", async (t) => {
  const { api, page } = await provider(t, {
    provider: "calendar",
    timeZone: "Europe/London",
    from: "2026-03-29T00:00:00Z",
    until: "2026-03-29T23:00:00Z",
  });
  const event = (key, fields) => ({
    key,
    raw: Buffer.from(
      JSON.stringify({ id: key, ...fields }, null, 2) + "\n",
    ).toString("base64url"),
  });
  const day = {
    start: { date: "2026-03-29" },
    end: { date: "2026-03-30" },
    extendedProperties: { private: { memo: marker } },
  };
  const original = event("day", { ...day, summary: "Recital" });
  const other = event("other", { ...day, summary: "Lecture" });
  assert.equal(page(original, other).inserted, 2);
  const [hit] = await hits(api, "Recital");
  assert.equal(hit.starts, "2026-03-29T00:00:00.000Z");
  assert.equal(hit.ends, "2026-03-29T23:00:00.000Z");
  await cite(api, hit, original);
  page(
    event(original.key, { status: "cancelled" }),
    event(other.key, {
      summary: "Lecture",
      start: { date: "2026-03-30" },
      end: { date: "2026-03-31" },
    }),
  );
  assert.deepEqual(await hits(api, ""), []);
  assert.deepEqual(await hits(api, "Recital", hit.recorded_at), [hit]);
  const target = { kind: hit.kind, key: hit.source_key };
  const versions = () => api("/sources/versions", target);
  const {
    versions: [retired],
  } = await versions();
  assert.equal(retired.source_id, hit.source_id);
  assert.ok(retired.recorded_at < retired.superseded_at);
  assert.equal(page(original).inserted, 1);
  const [back] = await hits(api, "Recital");
  assert.notEqual(back.source_id, hit.source_id);
  assert.ok(retired.superseded_at < back.recorded_at);
  assert.deepEqual(await hits(api, "Recital", retired.superseded_at), []);
  assert.deepEqual((await versions()).versions, [
    {
      source_id: back.source_id,
      recorded_at: back.recorded_at,
      superseded_at: null,
    },
    retired,
  ]);
  const { confirm } = await api("/forget", target);
  await api("/forget", { ...target, confirm });
  assert.equal(page(original).excluded, 1);
  assert.deepEqual(await versions(), { versions: [], next: null });
  assert.deepEqual(await hits(api, "Recital", hit.recorded_at), []);
  assert.deepEqual(await hits(api, "Recital"), []);
  for (const id of [hit.source_id, back.source_id])
    await api("/sources/" + id, undefined, 404);
});
