import assert from "node:assert/strict";
import test from "node:test";
import { chromium, webkit } from "playwright";
import { archive, note, reader, owner } from "./service-fixture.mjs";
const manager = "manage".repeat(7);
const sizes = [
  [1920, 1080],
  [1280, 600],
  [1024, 768],
  [844, 390],
  [768, 1024],
  [640, 360],
  [568, 320],
  [390, 844],
  [320, 568],
  [280, 500],
];

async function openWorkspace(t, engine, url) {
  const browser = await engine.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (r) => {
    if (
      new URL(r.url()).origin !== url ||
      [owner, reader, manager].some((token) => r.url().includes(token))
    )
      errors.push("Unexpected network request");
  });
  t.after(() => assert.deepEqual(errors, []));
  const response = await page.goto(url);
  assert.equal(response.status(), 200);
  assert.ok(
    response
      .headers()
      ["content-security-policy"].includes("connect-src 'self'"),
  );
  return page;
}

async function lock(page) {
  await page.locator("#lock").click();
  assert.equal(await page.locator("#token").inputValue(), "");
  assert.equal(await page.locator("#results li").count(), 0);
  assert.deepEqual(
    await page.evaluate(() => [
      localStorage.length,
      sessionStorage.length,
      document.cookie,
    ]),
    [0, 0, ""],
  );
}

async function resize(page, state) {
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    const issues = await page.evaluate(() => {
      const issues = [];
      if (document.documentElement.scrollWidth > innerWidth)
        issues.push("document");
      for (const el of document.querySelectorAll(
        "input,button,select,h1,h2,code,summary,dd,article",
      )) {
        if (!el.offsetWidth) continue;
        const box = el.getBoundingClientRect();
        if (box.left < 0 || box.right > innerWidth + 0.5)
          issues.push(el.id || el.tagName);
      }
      return issues;
    });
    assert.deepEqual(issues, [], state + " width " + width + " " + issues);
  }
}

for (const engine of [chromium, webkit]) {
  test(
    engine.name() +
      " workspace keeps credentials in memory and reflows through search and lock",
    async (t) => {
      const api = await archive(t).start({ LOOM_WORKSPACE: "1" });
      const { id } = await api("/sources", note);
      await api("/sources", {
        kind: "document",
        key: "catalog",
        title: "Station guide",
        raw: "Cedar tree inventory. " + "x".repeat(340),
      });
      const page = await openWorkspace(t, engine, api.url);
      await resize(page, "locked");
      await page.locator("#token").fill(owner);
      await page.locator("#unlock").click();
      await page.waitForFunction(() =>
        document.querySelector("#notice").textContent.includes("rejected"),
      );
      await page.locator("#token").fill(reader);
      await page.locator("#unlock").click();
      await page.locator("#results li").nth(1).waitFor();
      assert.equal(await page.locator("#views").isVisible(), false);
      assert.equal(await page.locator(".inspect:visible").count(), 0);
      await page.locator("summary").first().click();
      await resize(page, "open");
      await page.locator("#q").fill("Cedar");
      await page.locator("#kind").selectOption("note");
      await page.locator("#submit").click();
      await page.waitForFunction(
        () => document.querySelectorAll("#results li").length === 1,
      );
      assert.equal(await page.locator("#results code").textContent(), id);
      const chat = await api("/sources", {
        kind: "whatsapp",
        key: "plans",
        raw: "[14/02/25, 13:00] Ada: Cedar Pier\n[14/02/25, 13:05] Lee: Which entrance?",
        dateOrder: "DMY",
        offset: "+01:00",
      });
      await page.locator("#kind").selectOption("whatsapp");
      await page.locator("#submit").click();
      await page
        .locator("#results .excerpt")
        .filter({ hasText: "Ada: Cedar Pier" })
        .waitFor();
      assert.equal(await page.locator("#results code").textContent(), chat.id);
      assert.equal(
        await page.locator("#results .starts").textContent(),
        "2025-02-14T12:00:00.000Z",
      );
      await lock(page);
    },
  );
  test(
    engine.name() +
      " management inspects history and only deletes the versions explicitly reviewed",
    async (t) => {
      const api = await archive(t).start({
        LOOM_WORKSPACE: "1",
        LOOM_MANAGE_TOKEN: manager,
      });
      const first = await api("/sources", note);
      const second = await api("/sources", {
        ...note,
        title: "Changed itinerary",
        raw: "Meet at Willow Wharf.",
      });
      await api("/relationships", {
        source_id: second.id,
        ordinal: 0,
        subject_id: "person:ada",
        subject: "Ada",
        relation: "attending",
        object_id: "event:willow",
        object: "Willow Wharf meeting",
        valid_from: note.at,
      });
      const other = await api("/sources", {
        kind: "document",
        key: note.key,
        title: "Station guide",
        raw: "Cedar tree inventory.",
      });
      const page = await openWorkspace(t, engine, api.url);
      await page.setViewportSize({ width: 320, height: 568 });
      await page.locator("#token").fill(manager);
      await page.locator("#unlock").click();
      await page.locator("#activity").click();
      const rows = page.locator("#results li");
      await rows.nth(2).waitFor();
      await resize(page, "activity");
      const previous = rows.filter({
        has: page.getByRole("heading", { name: note.title, exact: true }),
      });
      await previous.locator(".inspect").click();
      await page.locator("#original").waitFor();
      assert.equal(await page.locator("#source-id").textContent(), first.id);
      assert.equal(await page.locator("#source-key").textContent(), note.key);
      assert.equal(await page.locator("#original").textContent(), note.raw);

      const preview = async (count) => {
        await page.locator("#forget").click();
        await page.locator("#preview").waitFor();
        assert.match(
          await page.locator("#impact").textContent(),
          new RegExp(`\\b${count} versions?\\b`),
        );
      };
      await preview(2);
      assert.match(
        await page.locator("#impact").textContent(),
        /1 relationship\./,
      );
      await resize(page, "deletion preview");
      await page.locator("#cancel").click();
      assert.equal(await page.locator("#preview").isVisible(), false);
      await preview(2);
      // Another writer changes the set of versions after the preview.
      const third = await api("/sources", {
        ...note,
        raw: "Meet at Elm Pier.",
      });
      await page.locator("#confirm").click();
      await page
        .locator("#detail-status")
        .filter({ hasText: /changed/i })
        .waitFor();
      assert.equal(await page.locator("#preview").isVisible(), false);
      await preview(3);
      await page.locator("#confirm").click();
      await page
        .locator("#status")
        .filter({ hasText: /deleted/i })
        .waitFor();
      assert.equal(await rows.count(), 1);
      for (const { id } of [first, second, third])
        await api("/sources/" + id, undefined, 404);

      await page.locator("#find").click();
      await rows.locator(".inspect").click();
      await page.locator("#original").waitFor();
      assert.equal(await page.locator("#source-id").textContent(), other.id);
      await preview(1);
      await lock(page);
      for (const selector of [
        "#original",
        "#source-id",
        "#source-key",
        "#impact",
      ])
        assert.equal(await page.locator(selector).textContent(), "");
      await page.locator("#token").fill(reader);
      await page.locator("#unlock").click();
      await rows.first().waitFor();
      assert.equal(await page.locator("#views").isVisible(), false);
      assert.equal(
        await page.locator(".inspect:visible, #confirm:visible").count(),
        0,
      );
    },
  );
}
