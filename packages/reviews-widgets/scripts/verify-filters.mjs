// Runs the committed storefront scripts against synthetic responses in Chromium. Every request is intercepted.
import assert from "node:assert/strict";
import { readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { createMockApi } from "../src/elements/mock-api.ts";
import { parseReviewQuery } from "../../../src/domain/review-query.ts";

const { chromium } = createRequire(import.meta.url)(
  process.env.PLAYWRIGHT_CORE_PATH || "playwright-core",
);
const root = join(import.meta.dirname, "../../../extensions/theme-app-extension");
const origin = "http://127.0.0.1:18889";
const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  for (const [width, theme, locale] of [
    [1440, "light", "en.default"],
    [390, "dark", "fr"],
    [320, "dark", "ar"],
  ]) {
    const page = await browser.newPage({
      viewport: { width, height: 900 },
      serviceWorkers: "block",
    });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const words = JSON.parse(readFileSync(join(root, "locales", locale + ".json"), "utf8"))
      .archway_reviews.widget;
    const html = `<!doctype html><html lang="${locale.split(".")[0]}"><meta name="viewport" content="width=device-width,initial-scale=1">
      <meta charset="UTF-8"><body style="font-family:sans-serif;background:${theme === "dark" ? "#09090b" : "#f8f7f5"}">
      <script type="application/json" data-archway-i18n>${JSON.stringify(words)}</script>
      <archway-reviews product-id="hat" public-key="demo" api-origin="${origin}" theme="${theme}" telemetry="false" jsonld
       product-name="Hat" product-url="/hat" show-qa="false" show-media-strip="false" show-ai-summary="false">
       <template data-review-variants="hat"><option value="blue">Blue</option><option value="red">Red</option></template>
      </archway-reviews><script src="/archway-reviews.js"></script>`;
    const attributes = [
      { key: "fit", label: "Fit", valueText: "Large" },
      { key: "style", label: "Style", valueText: "A & B" },
    ];
    const api = createMockApi({
      publicKey: "demo",
      reviews: ["blue", "red"].map((variantId, i) => ({
        id: "review-" + i,
        subjectKind: "product",
        productId: "hat",
        variantId,
        attributes,
        title: variantId,
        body: "Great hat",
        rating: 1 + i * 4,
        authorName: "Sam",
        submittedAt: "2026-01-01",
        verifiedBuyer: true,
        incentiveDisclosed: false,
        topics: ["fit"],
        replies: [],
        media: [{ id: "photo", kind: "image", url: null }],
      })),
      topics: { hat: [{ slug: "fit", label: "Fit", sentiment: "positive", mentionCount: 2 }] },
      attributeRollups: {
        hat: attributes.map((a) => ({
          attributeKey: a.key,
          label: a.label,
          kind: "single_choice",
          totalResponses: 2,
          optionCounts: [{ option: a.valueText, count: 2 }],
        })),
      },
    });
    let forms = 0;
    await page.route("**/*", async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== origin || req.method() !== "GET") {
        errors.push("Unexpected request");
        return route.abort();
      }
      if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: html });
      if (url.pathname === "/archway-reviews-forms.js" && ++forms === 1) return route.abort();
      if (["/archway-reviews.js", "/archway-reviews-forms.js"].includes(url.pathname)) {
        return route.fulfill({
          path: join(root, "assets", url.pathname),
          contentType: "application/javascript",
        });
      }
      const response = await api.fetch(url.href);
      return route.fulfill({
        status: response.status,
        contentType: "application/json",
        body: await response.text(),
      });
    });
    await page.goto(origin);
    const variants = page.getByRole("combobox", { name: words.all_variants });
    await variants.waitFor();
    const order = page.getByRole("combobox", { name: words.sort_reviews });
    assert.equal(await order.inputValue(), "most_recent");
    assert.equal(await order.locator('[value="with_media"]').textContent(), words.sort_with_media);
    assert.notEqual(words.sort_with_media, words.with_media);
    await page.getByRole("group", { name: words.filter_reviews, exact: true }).waitFor();
    await page.getByRole("region", { name: words.customer_reviews, exact: true }).waitFor();
    const jsonLd = page.locator("script[data-archway-jsonld]").first();
    const before = await jsonLd.textContent();
    assert.equal(JSON.parse(before).aggregateRating.ratingCount, 2);
    const progress = page.locator(".ar-hub [aria-live=polite].ar-muted");
    const shown = (n) =>
      words.review_progress.replace("{shown}", String(n)).replace("{total}", String(n));
    await page.locator("#review-review-1").waitFor();
    assert.equal(await progress.textContent(), shown(2));
    const stars = page.locator(".ar-head .ar-stars");
    assert.equal(
      await stars.getAttribute("aria-label"),
      words.stars_label.replace("{rating}", "3"),
    );
    assert.equal(
      await page.locator("[data-k=h1]").getAttribute("aria-label"),
      `${words.star_one} · ${words.reviews} · 1`,
    );
    // A long review count beneath the stars must never stretch a 3/5 rating to four icons.
    assert.equal(
      await stars.evaluate((row) => {
        const fill = row.querySelector(".ar-stars-fill").getBoundingClientRect();
        const [first, , third] = row.querySelectorAll(".ar-stars-empty svg");
        return (
          fill.left === first.getBoundingClientRect().left &&
          fill.right === third.getBoundingClientRect().right
        );
      }),
      true,
    );
    assert.equal(
      await page.locator(".ar-hub[role=region]").evaluate((el) => getComputedStyle(el).direction),
      locale === "ar" ? "rtl" : "ltr",
    );
    await variants.focus();
    await page.keyboard.press("b");
    await page.locator("#review-review-1").waitFor({ state: "hidden" });
    assert.equal(await variants.inputValue(), "blue");
    const selected = ["a:fit:Large", "a:style:A & B", "verified", "media", "tp:fit"];
    for (const key of selected) {
      const button = page.locator(`[data-k="${key}"]`);
      await button.press("Space");
      await page.locator("#review-review-0").waitFor();
      assert.equal(await button.getAttribute("aria-pressed"), "true");
      assert.equal(await button.evaluate((el) => el.matches(":focus")), true);
    }
    assert.equal(await page.locator(".ar-card").count(), 1);
    const announcement = await progress.textContent();
    assert.equal(announcement, shown(1));
    assert(await progress.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    assert.ok(
      await page
        .locator(".ar-orow .ar-bar")
        .first()
        .evaluate((bar) => bar.clientWidth > 0),
    );
    const query = api.calls.filter((c) => c.path.endsWith("/reviews")).at(-1).search;
    assert.deepEqual(parseReviewQuery(query).filters, {
      variantId: "blue",
      attribute: { key: "fit", value: "Large" },
      attributes: [{ key: "style", value: "A & B" }],
      verifiedOnly: true,
      withMedia: true,
    });
    assert.equal(query.get("topic"), "fit");
    assert.equal(await jsonLd.textContent(), before);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    if (out)
      await page.screenshot({ path: join(out, `filters-${width}-${theme}.png`), fullPage: true });
    await page.locator("[data-k='x-attr-fit']").press("Enter");
    await page.locator("#review-review-0").waitFor();
    assert.equal(await page.locator("[data-k=all]").evaluate((el) => el.matches(":focus")), true);
    await page.keyboard.press("Enter");
    await page.locator("#review-review-1").waitFor();
    assert.equal(await variants.inputValue(), "");
    // Dispatch through DOM update, including Playwright interception. One request per switch.
    const samples = await variants.evaluate(async (picker) => {
      const list = picker.getRootNode().querySelector("[part=list]");
      const durations = [];
      for (let i = 0; i < 110; i++) {
        const value = i % 2 === 0 ? "blue" : "red";
        const elapsed = await new Promise((resolve, reject) => {
          const observer = new MutationObserver(() => {
            if (list.querySelector("[part=review-title]")?.textContent !== value) return;
            observer.disconnect();
            clearTimeout(timeout);
            resolve(performance.now() - start);
          });
          const timeout = setTimeout(() => {
            observer.disconnect();
            reject(new Error("Wrong variant or late response"));
          }, 5000);
          observer.observe(list, { childList: true });
          picker.value = value;
          const start = performance.now();
          picker.dispatchEvent(new Event("change"));
        });
        if (i >= 10) durations.push(elapsed);
      }
      return durations;
    });
    const sorted = samples.toSorted((a, b) => a - b);
    const listRequests = api.calls.filter((c) => c.path.endsWith("/reviews")).length;
    assert.equal(listRequests, 119);
    assert.equal(await jsonLd.textContent(), before);
    // Keep sort and search interactions out of the variant latency samples.
    const search = page.getByRole("searchbox", { name: words.search_placeholder });
    await search.fill("!!");
    await page.getByText(words.search_hint, { exact: true }).waitFor();
    assert.equal(api.calls.filter((c) => c.path.endsWith("/reviews")).length, listRequests);
    await page.locator("[data-k=all]").press("Enter");
    await page.locator("#review-review-0").waitFor();
    await variants.press("Tab");
    assert.equal(await order.evaluate((el) => el.matches(":focus")), true);
    await order.selectOption({ label: words.sort_highest_rating });
    await page.locator(".ar-card[data-rating='5']:first-child").waitFor();
    assert.equal(await page.locator(".ar-card").count(), 2);
    await order.selectOption({ label: words.sort_lowest_rating });
    await page.locator(".ar-card[data-rating='1']:first-child").waitFor();
    assert.equal(await page.locator(".ar-card").count(), 2);
    const afterSort = api.calls.filter((c) => c.path.endsWith("/reviews"));
    assert.equal(afterSort.length, listRequests + 3);
    assert.deepEqual(
      afterSort.slice(-3).map((c) => c.search.get("sort")),
      ["most_recent", "highest_rating", "lowest_rating"],
    );
    await search.fill("RED hat");
    await page.locator("#review-review-0").waitFor({ state: "hidden" });
    await page.locator("#review-review-1").waitFor();
    assert.equal(await search.evaluate((el) => el.matches(":focus")), true);
    assert.equal(await page.locator(".ar-card").count(), 1);
    assert.equal(await page.locator("#review-review-0").count(), 0);
    await search.fill("");
    await page.locator("#review-review-0").waitFor();
    assert.equal(await search.evaluate((el) => el.matches(":focus")), true);
    assert.equal(await page.locator(".ar-card").count(), 2);
    assert.equal(await order.inputValue(), "lowest_rating");
    const afterSearch = api.calls.filter((c) => c.path.endsWith("/reviews"));
    assert.equal(afterSearch.length, afterSort.length + 2);
    assert.deepEqual(
      afterSearch.slice(-2).map((call) => [call.search.get("q"), call.search.get("sort")]),
      [
        ["RED hat", "lowest_rating"],
        [null, "lowest_rating"],
      ],
    );
    assert.equal(await jsonLd.textContent(), before);
    assert.equal(forms, 0);
    const report = page.locator("[part=report]").first();
    await report.press("Enter");
    await page.getByText(words.report_load_error).waitFor();
    assert.equal(await report.evaluate((el) => el.matches(":focus")), true);
    await page.keyboard.press("Enter");
    const reason = page.locator(".ar-report select");
    await reason.waitFor();
    assert.equal(await reason.getAttribute("aria-label"), words.report_prompt);
    assert.equal(
      await reason.locator('[value="personal_info"]').textContent(),
      words.report_personal_info,
    );
    assert.equal(await page.locator('[part="report-submit"]').textContent(), words.report_submit);
    assert.equal(await reason.evaluate((el) => el.matches(":focus")), true);
    assert.equal(forms, 2);
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({
        browser: browser.version(),
        width,
        theme,
        locale,
        announcement,
        listRequests,
        totalListRequests: afterSearch.length,
        searchCleared: true,
        filterMs: { p50: sorted[49], p95: sorted[94], p99: sorted[98], samples },
        forms,
        errors,
      }),
    );
    await page.close();
  }
} finally {
  await browser.close();
}
