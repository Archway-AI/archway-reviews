// Verify the public all-reviews element using only local assets and synthetic read responses.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createMockApi } from "../src/elements/mock-api.ts";

const { chromium } = createRequire(import.meta.url)(
  process.env.PLAYWRIGHT_CORE_PATH || "playwright-core",
);
const root = join(import.meta.dirname, "../../../extensions/theme-app-extension");
const origin = "http://127.0.0.1:18889";
const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
function timings(values) {
  const sorted = values.toSorted((a, b) => a - b);
  return { p50: sorted[49], p95: sorted[94], p99: sorted[98], samples: values };
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  for (const [width, theme, locale, scope] of [
    [1440, "light", "en.default", "all"],
    [390, "dark", "fr", "store"],
    [320, "dark", "ar", "product"],
  ]) {
    const page = await browser.newPage({
      viewport: { width, height: 900 },
      colorScheme: theme,
      serviceWorkers: "block",
    });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const words = JSON.parse(readFileSync(join(root, "locales", locale + ".json"), "utf8"))
      .archway_reviews.widget;
    const html = `<!doctype html><html lang="${locale.split(".")[0]}"><meta charset="UTF-8">
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <body style="margin:16px;font:18px sans-serif;background:${theme === "dark" ? "#09090b" : "#fff"}">
      <script type="application/json" data-archway-i18n>${JSON.stringify(words).replaceAll("<", "\\u003c")}</script>
      <archway-all-reviews public-key="demo" api-origin="${origin}" theme="${theme}" telemetry="false"
        scope="${scope}" ${scope === "product" ? 'product-id="hat"' : ""} page-size="1"></archway-all-reviews>
      <script src="/archway-reviews.js"></script>`;
    const api = createMockApi({
      publicKey: "demo",
      reviews: [1, 5].map((rating) => ({
        id: String(rating),
        subjectKind: scope === "store" ? "store" : "product",
        productId: scope === "store" ? null : "hat",
        title: rating === 1 ? "Too small" : "Perfect fit",
        body: "I ordered the medium.",
        rating,
        authorName: "Sam",
        submittedAt: `2026-01-0${rating}`,
        verifiedBuyer: true,
        incentiveDisclosed: false,
        replies: [],
        media: [],
      })),
    });
    await page.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin === origin && request.method() === "GET") {
        if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: html });
        if (url.pathname === "/archway-reviews.js")
          return route.fulfill({
            path: join(root, "assets", "archway-reviews.js"),
            contentType: "application/javascript",
          });
        if (
          url.pathname ===
          (scope === "product" ? "/v1/demo/products/hat/reviews" : "/v1/demo/reviews")
        ) {
          const response = await api.fetch(url.href);
          return route.fulfill({ status: response.status, json: await response.json() });
        }
      }
      errors.push("Unexpected request");
      return route.abort();
    });
    await page.goto(origin);
    const order = page.getByRole("combobox", { name: words.sort_reviews });
    const media = page.getByRole("button", { name: words.with_media, exact: true });
    const clearButton = page.getByRole("button", { name: words.clear_filters, exact: true });
    const low = page.getByText("Too small", { exact: true });
    await page.getByText("Perfect fit", { exact: true }).waitFor();
    await order.selectOption({ label: words.sort_lowest_rating });
    await low.waitFor();
    await media.press("Space");
    await page.getByRole("status").filter({ hasText: words.no_matches }).waitFor();
    assert.equal(await media.getAttribute("aria-pressed"), "true");
    assert.equal(await page.getByText(words.no_reviews, { exact: true }).count(), 0);
    await page.keyboard.press("Shift+Tab");
    assert.ok(await order.evaluate((el) => el.matches(":focus")));
    await page.keyboard.press("Shift+Tab");
    const rating = page.getByRole("combobox", { name: words.rating_breakdown, exact: true });
    assert.ok(await rating.evaluate((el) => el.matches(":focus-visible")));
    await page.keyboard.press("Tab");
    assert.ok(await order.evaluate((el) => el.matches(":focus-visible")));
    await page.keyboard.press("Tab");
    assert.ok(await media.evaluate((el) => el.matches(":focus-visible")));
    await page.keyboard.press("Tab");
    assert.ok(await clearButton.evaluate((el) => el.matches(":focus-visible")));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    if (out) await page.screenshot({ path: join(out, `clear-${width}.png`), fullPage: true });
    await page.keyboard.press("Enter");
    await low.waitFor();
    assert.ok(await media.evaluate((el) => el.matches(":focus-visible")));
    assert.equal(await media.getAttribute("aria-pressed"), "false");
    assert.equal(await order.inputValue(), "lowest_rating");
    assert.equal(await clearButton.count(), 0);
    const keyboardReads = api.calls.length;
    assert.equal(keyboardReads, 4);
    assert.equal(api.calls[2].search.get("withMedia"), "true");
    assert.equal(api.calls[3].search.toString(), api.calls[1].search.toString());

    // Time each action through its DOM response, excluding the keyboard checks above.
    const samples = await media.evaluate(async (chip) => {
      const list = chip.getRootNode().querySelector("[part=list]");
      function click(button, target) {
        return new Promise((resolve, reject) => {
          const observer = new MutationObserver(() => {
            if (!list.querySelector(target)) return;
            observer.disconnect();
            clearTimeout(timeout);
            resolve(performance.now() - start);
          });
          const timeout = setTimeout(() => {
            observer.disconnect();
            reject(new Error("Missing " + target));
          }, 5000);
          observer.observe(list, { childList: true });
          const start = performance.now();
          button.click();
        });
      }
      const apply = [],
        clear = [];
      for (let i = 0; i < 110; i++) {
        const empty = await click(chip, ".ar-empty button");
        const restored = await click(
          list.querySelector(".ar-empty button"),
          '.ar-card[data-rating="1"]',
        );
        if (i >= 10) {
          apply.push(empty);
          clear.push(restored);
        }
      }
      return { apply, clear };
    });
    assert.equal(api.calls.length - keyboardReads, 220);
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({
        browser: browser.version(),
        scope,
        width,
        theme,
        locale,
        keyboardReads,
        totalReads: api.calls.length,
        applyMs: timings(samples.apply),
        clearMs: timings(samples.clear),
      }),
    );
    await page.close();
  }
} finally {
  await browser.close();
}
