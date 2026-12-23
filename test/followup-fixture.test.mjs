import assert from "node:assert/strict";
import test from "node:test";
import { cases } from "./followup-fixture.mjs";

test("follow-up controls change one question or passage per supported thread", () => {
  assert.equal(cases.length, 22);
  assert.equal(new Set(cases.map((item) => item.id)).size, cases.length);
  for (let i = 0; i < cases.length; i += 2) {
    const item = cases[i];
    const control = cases[i + 1];
    assert.equal(control.id, item.id.replace(/-supported$/, "-withhold"));
    assert.equal(control.expected, null);
    assert.deepEqual(control.edit, item.edit);
    assert.equal(control.switchModel, item.switchModel);
    assert.deepEqual(
      control.notes.map((n) => n.key),
      item.notes.map((n) => n.key),
    );
    assert.equal(control.prior.length, item.prior.length);
    const fields = ({ notes, prior, q }) => [
      ...notes.map((n) => n.raw),
      ...prior,
      q,
    ];
    const other = fields(control);
    assert.equal(
      fields(item).filter((field, j) => field !== other[j]).length,
      1,
      item.id,
    );
  }
});

test("each reference value occurs in exactly one current source and an edit replaces an existing key", () => {
  for (const item of cases) {
    const sources = new Map(item.notes.map(({ key, raw }) => [key, raw]));
    assert.equal(sources.size, item.notes.length);
    if (item.edit) {
      assert.ok(sources.has(item.edit.key));
      assert.notEqual(sources.get(item.edit.key), item.edit.raw);
      sources.set(item.edit.key, item.edit.raw);
    }
    if (!item.expected) continue;
    const { key, value } = item.expected;
    const matching = [...sources].filter(([, raw]) => value.test(raw));
    assert.deepEqual(
      matching.map(([name]) => name),
      [key],
      item.id,
    );
  }
});

test("a scored answer needs the target fact in both answer and citation without competing values", async () => {
  const { score } = await import("../scripts/bench-followups.mjs");
  const { expected } = cases[0];
  const citations = [{ key: "coach", quote: "at 11:25" }];
  assert.equal(score(expected, "11:25", citations), "correct");
  assert.equal(score(expected, "11:25 or 16:45", citations), "wrong");
  assert.equal(score(expected, "16:45", citations), "wrong");
  assert.equal(
    score(expected, "11:25", [{ key: "flight", quote: "11:25" }]),
    "wrong",
  );
  assert.equal(
    score(expected, "11:25", [{ key: "coach", quote: "departs" }]),
    "wrong",
  );
  assert.equal(score(null, "11:25", citations), "unsupported");
});
