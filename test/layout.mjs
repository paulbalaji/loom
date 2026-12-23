import assert from "node:assert/strict";
import { chromium, webkit } from "playwright";

// Include both sides of layout changes and the effective CSS viewport of a
// 1280 x 720 window at 200% and 400% zoom. Short views may scroll vertically.
const sizes = [
  [1920, 1080],
  [1440, 720],
  [1280, 600],
  [1080, 600],
  [1079, 768],
  [921, 690],
  [920, 690],
  [844, 390],
  [768, 1024],
  [741, 580],
  [740, 530],
  [667, 375],
  [640, 360],
  [621, 380],
  [620, 720],
  [620, 320],
  [568, 320],
  [560, 320],
  [559, 320],
  [540, 840],
  [390, 844],
  [366, 668],
  [365, 660],
  [320, 568],
  [320, 180],
  [280, 500],
];
const url =
  process.argv[2] ||
  new URL("../website/public/index.html", import.meta.url).href;
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage();
    await page.goto(url);
    await page.locator("summary").click();
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height });
      const errors = await page.evaluate(() => {
        scrollTo(0, 0);
        const issues = [];
        const rect = (s) => document.querySelector(s).getBoundingClientRect();
        if (document.documentElement.scrollWidth > innerWidth)
          issues.push("horizontal scroll");
        for (const el of document.querySelectorAll(
          "a, h1, h2, h3, p, img, summary, pre",
        )) {
          const box = el.getBoundingClientRect();
          if (
            !box.width ||
            !box.height ||
            box.left < 0 ||
            box.right > innerWidth + 0.5 ||
            el.scrollWidth > el.clientWidth + 1
          )
            issues.push(el.outerHTML.slice(0, 65));
        }
        for (const parent of [
          "header",
          ".hero",
          ".actions",
          "ol",
          ".sample",
          ".phase",
          ".start",
          "footer",
        ]) {
          const children = Array.from(
            document.querySelector(parent).children,
            (c) => c.getBoundingClientRect(),
          );
          for (const [i, a] of children.entries())
            for (const b of children.slice(i + 1))
              if (
                Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
                Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1
              )
                issues.push("overlap in " + parent);
        }
        if (rect(".weave").bottom > rect("#how").top + 1)
          issues.push("artwork outside hero");
        if (innerHeight >= 560 || (innerWidth >= 560 && innerHeight >= 320)) {
          if (rect(".actions").bottom > innerHeight)
            issues.push("primary actions below fold");
        }
        if (!document.querySelector("details").open)
          issues.push("closed example");
        return issues;
      });
      assert.deepEqual(
        errors,
        [],
        engine.name() + " " + width + "x" + height + " " + errors.join(", "),
      );
    }
    for (const target of ["#roadmap", "#how", "#example"]) {
      await page
        .locator('a[href="' + target + '"]')
        .first()
        .click();
      await page.waitForFunction(
        (id) =>
          Math.abs(document.querySelector(id).getBoundingClientRect().top) < 2,
        target,
        { timeout: 3000 },
      );
    }
    console.log(
      engine.name(),
      sizes.length,
      "resizes and all section links passed",
    );
  } finally {
    await browser.close();
  }
}
