// Exercise the shipped all-reviews widget with large inherited type on a narrow storefront.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const { chromium } = createRequire(import.meta.url)(
  process.env.PLAYWRIGHT_CORE_PATH || "playwright-core",
);
const root = join(import.meta.dirname, "../../../extensions/theme-app-extension");
const origin = "http://127.0.0.1:18891";
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  const files = readdirSync(join(root, "locales")).filter(
    (file) => file.endsWith(".json") && !file.endsWith(".schema.json"),
  );
  assert.equal(files.length, 20);
  for (const file of files) {
    const locale = file.split(".")[0];
    const words = JSON.parse(readFileSync(join(root, "locales", file), "utf8")).archway_reviews
      .widget;
    const page = await browser.newPage({
      viewport: { width: 320, height: 900 },
      serviceWorkers: "block",
    });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const html = `<!doctype html><html lang="${locale}"><meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <body style="margin:16px;font:24px sans-serif">
      <script type="application/json" data-archway-i18n>${JSON.stringify(words).replaceAll("<", "\\u003c")}</script>
      <archway-all-reviews public-key="demo" api-origin="${origin}" telemetry="false"></archway-all-reviews>
      <script src="/archway-reviews.js"></script>`;
    await page.route("**/*", (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin === origin && request.method() === "GET") {
        if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: html });
        if (url.pathname === "/archway-reviews.js")
          return route.fulfill({
            path: join(root, "assets", "archway-reviews.js"),
            contentType: "application/javascript",
          });
        if (url.pathname === "/v1/demo/reviews")
          return route.fulfill({ json: { reviews: [], summary: { count: 0, average: 0 } } });
      }
      errors.push("Unexpected request");
      return route.abort();
    });
    await page.goto(origin);
    const order = page.getByRole("combobox", { name: words.sort_reviews, exact: true });
    await order.waitFor();
    await page.getByRole("list", { name: words.rating_breakdown, exact: true }).waitFor();
    assert.equal(
      await page.locator("[part=stars]").getAttribute("aria-label"),
      words.stars_label.replace("{rating}", "0"),
    );
    assert.deepEqual(
      await page.locator("[part=histogram] li > span:first-child").allTextContents(),
      [words.star_five, words.star_four, words.star_three, words.star_two, words.star_one],
    );
    const layout = await order.evaluate((select) => {
      const { left, right } = select.getBoundingClientRect();
      return {
        left,
        right,
        direction: getComputedStyle(select).direction,
        width: document.documentElement.scrollWidth,
      };
    });
    console.log(JSON.stringify({ browser: browser.version(), locale, ...layout }));
    assert.equal(layout.width, 320);
    assert.ok(layout.left >= 16 && layout.right <= 304);
    assert.equal(layout.direction, ["ar", "he"].includes(locale) ? "rtl" : "ltr");
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  await browser.close();
}
