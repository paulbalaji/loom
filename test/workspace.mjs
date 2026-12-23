import assert from "node:assert/strict";
import test from "node:test";
import { chromium, webkit } from "playwright";
import { archive, note, reader, owner } from "./service-fixture.mjs";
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
      const browser = await engine.launch();
      t.after(() => browser.close());
      const page = await browser.newPage();
      page.setDefaultTimeout(8000);
      const errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("request", (r) => {
        if (new URL(r.url()).origin !== api.url || r.url().includes(reader))
          errors.push("Unexpected network request");
      });
      const response = await page.goto(api.url);
      assert.equal(response.status(), 200);
      assert.ok(
        response
          .headers()
          ["content-security-policy"].includes("connect-src 'self'"),
      );
      async function resize(state) {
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
          assert.deepEqual(
            issues,
            [],
            state + " width " + width + " " + issues,
          );
        }
      }
      await resize("locked");
      await page.locator("#token").fill(owner);
      await page.locator("#unlock").click();
      await page.waitForFunction(() =>
        document.querySelector("#notice").textContent.includes("rejected"),
      );
      await page.locator("#token").fill(reader);
      await page.locator("#unlock").click();
      await page.locator("#results li").nth(1).waitFor();
      await page.locator("summary").first().click();
      await resize("open");
      await page.locator("#q").fill("Cedar");
      await page.locator("#kind").selectOption("note");
      await page.locator("#submit").click();
      await page.waitForFunction(
        () => document.querySelectorAll("#results li").length === 1,
      );
      assert.equal(await page.locator("#results code").textContent(), id);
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
      assert.deepEqual(errors, []);
    },
  );
}
