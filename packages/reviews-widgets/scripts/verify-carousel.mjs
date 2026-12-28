// The theme asset and public reads stay local. Only the initial product request is permitted.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { widgetTrustLabels } from "../src/index.ts";
import { createMockApi } from "../src/elements/mock-api.ts";

const { chromium } = createRequire(import.meta.url)(
  process.env.PLAYWRIGHT_CORE_PATH || "playwright-core",
);
const root = join(import.meta.dirname, "../../../extensions/theme-app-extension");
const origin = "http://127.0.0.1:18889";
const tag = "archway-reviews-carousel";
const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  for (const [locale, width, theme, media, headless, missingDisclosure = false] of [
    ["ar", 320, "dark", false, false],
    ["he", 390, "light", true, true],
    ["fr", 1440, "light", true, false],
    ["en", 1440, "dark", false, true],
    ["zh-Hant-TW", 390, "dark", true, true],
    ["zh-TW", 1440, "light", false, true],
    ["ar", 390, "light", false, false, true],
    ["fr", 390, "dark", false, true, true],
  ]) {
    const rtl = locale === "ar" || locale === "he";
    const heading = media ? "Fieldwork Goods" : "";
    const labels = headless
      ? widgetTrustLabels(locale)
      : JSON.parse(readFileSync(join(root, "locales", locale + ".json"), "utf8")).archway_reviews
          .widget;
    if (locale.startsWith("zh-")) assert.equal(labels.carousel_next, "下一組評價");
    const html = `<!doctype html><html lang="${locale}" dir="${rtl ? "rtl" : "ltr"}"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="${theme}">
    <body style="font-family:sans-serif"><script type="application/json" data-archway-i18n>${JSON.stringify(labels).replaceAll("<", "\\u003c")}</script>
    <${tag} api-origin="${origin}" public-key="demo" product-id="hat" locale="${locale}" theme="${theme}"
     media-only="${media}" heading="${heading}" limit="${missingDisclosure ? 6 : 5}" telemetry="false"></${tag}>
    <script src="/archway-reviews.js"></script>`;
    const api = createMockApi({
      publicKey: "demo",
      reviews: Array.from({ length: missingDisclosure ? 6 : 7 }, (_, i) => ({
        id: "r" + i,
        productId: "hat",
        subjectKind: "product",
        title: null,
        body: "The hat sits a little high.",
        authorName: "Sam",
        submittedAt: `2026-01-${20 - i}`,
        rating: i === 0 ? 1 : 5,
        verifiedBuyer: true,
        incentiveDisclosed: true,
        replies: [],
        media: media ? [{ id: "m" + i, kind: "image", url: "/sample.svg" }] : [],
      })),
    });
    const page = await browser.newPage({
      viewport: { width, height: 840 },
      serviceWorkers: "block",
      colorScheme: theme,
      reducedMotion: "no-preference",
    });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const reads = [];
    await page.route("**/*", async (route) => {
      const req = route.request(),
        url = new URL(req.url());
      if (url.origin !== origin || req.method() !== "GET") {
        errors.push("Unexpected request");
        return route.abort();
      }
      if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: html });
      if (url.pathname === "/archway-reviews.js")
        return route.fulfill({
          path: join(root, "assets", url.pathname),
          contentType: "application/javascript",
        });
      if (url.pathname === "/sample.svg")
        return route.fulfill({
          contentType: "image/svg+xml",
          body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80"><rect width="80" height="80" fill="#dbded4"/><path d="M16 49q1-26 24-26t24 26z" fill="#687960"/><ellipse cx="40" cy="50" rx="35" ry="6" fill="#455940"/></svg>',
        });
      reads.push(url);
      const response = await api.fetch(url.href);
      const data = await response.json();
      if (missingDisclosure) {
        assert.equal(data.nextCursor, null);
        assert.equal(data.summary.count, 6);
        delete data.reviews[2].incentiveDisclosed;
        data.reviews[2].body = "Missing disclosure";
        delete data.filteredCount;
        if (rtl) delete data.summary;
        else data.summary.count = 5; // A stale count matches the five valid reviews.
      }
      return route.fulfill({
        status: response.status,
        json: data,
      });
    });
    await page.goto(origin);
    const host = page.locator(tag);
    const track = host.locator("[part=track]");
    const next = host.locator("[part=next]"),
      prev = host.locator("[part=prev]");
    await track.waitFor();
    assert.equal(await host.locator(".ar-card").first().getAttribute("data-rating"), "1");
    assert.equal(await host.locator("[part=slide]").count(), 5);
    if (missingDisclosure) assert.equal(await host.getByText("Missing disclosure").count(), 0);
    assert.equal(await track.evaluate((el) => getComputedStyle(el).scrollBehavior), "smooth");
    if (heading) assert.equal(await host.locator("h2").textContent(), heading);
    else assert.equal(await host.locator("h2").count(), 0);
    const region = host.getByRole("region", {
      name: heading || labels.carousel_label,
      exact: true,
    });
    assert.equal(await region.getAttribute("aria-roledescription"), labels.carousel_role);
    for (const key of ["carousel_previous", "carousel_next"]) {
      assert.equal(await region.getByRole("button", { name: labels[key], exact: true }).count(), 1);
    }
    assert.equal(await prev.getAttribute("aria-label"), labels.carousel_previous);
    assert.equal(await next.getAttribute("aria-label"), labels.carousel_next);
    for (let i = 1; i <= 5; i++) {
      const name = labels.carousel_position.replace("{index}", String(i)).replace("{total}", "5");
      const slide = region.getByRole("group", { name, exact: true });
      assert.equal(await slide.getAttribute("aria-roledescription"), labels.carousel_slide);
    }
    const step = await track.evaluate(
      (el) => el.children[1].offsetLeft - el.children[0].offsetLeft,
    );
    assert.equal(step < 0, rtl);
    const last = 5 - (width < 600 ? 1 : 3);
    const at = (index) =>
      page.waitForFunction(
        ({ selector, target }) => {
          const el = document.querySelector(selector);
          const row = el.shadowRoot.querySelector("[part=track]");
          return (
            el.index === target &&
            Math.abs(
              row.scrollLeft - (row.children[target].offsetLeft - row.children[0].offsetLeft),
            ) <= 2
          );
        },
        { selector: tag, target: index },
      );
    await track.hover();
    await page.mouse.wheel(step, 0);
    await at(1);
    assert.ok(await prev.isEnabled());
    assert.equal(
      await host.locator("[part=selection]").textContent(),
      media ? labels.recent_media : labels.recent_reviews,
    );
    // Time the scroll handler and forced layout only, after a real wheel scroll.
    const syncMs = await host.evaluate((el) => {
      const row = el.shadowRoot.querySelector("[part=track]");
      const samples = [];
      for (let i = 0; i < 110; i++) {
        const index = i % 2;
        row.scrollTo({
          left: row.children[index].offsetLeft - row.children[0].offsetLeft,
          behavior: "instant",
        });
        const start = performance.now();
        row.dispatchEvent(new Event("scroll"));
        row.getBoundingClientRect();
        if (i >= 10) samples.push(Math.round((performance.now() - start) * 100) / 100);
        if (el.index !== index) throw new Error("Unexpected scroll index");
      }
      samples.sort((a, b) => a - b);
      return { p50: samples[49], p95: samples[94], p99: samples[98] };
    });
    await next.focus();
    await page.keyboard.press(rtl ? "ArrowLeft" : "ArrowRight");
    await at(2);
    await page.keyboard.press(rtl ? "ArrowRight" : "ArrowLeft");
    await at(1);
    await prev.click();
    await at(0);
    assert.ok(await prev.isDisabled());
    assert.ok(await next.evaluate((el) => el.matches(":focus")));
    for (let i = 1; i <= last; i++) await page.keyboard.press(rtl ? "ArrowLeft" : "ArrowRight");
    await at(last);
    assert.ok(await next.isDisabled());
    assert.ok(await prev.evaluate((el) => el.matches(":focus")));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (out) await host.screenshot({ path: join(out, `${locale}-${width}.png`) });
    // A live preference change must affect the very next navigation, without an animation frame.
    await page.emulateMedia({ reducedMotion: "reduce" });
    const reduced = await prev.evaluate((button, target) => {
      const row = button.getRootNode().querySelector("[part=track]");
      const expected = row.children[target].offsetLeft - row.children[0].offsetLeft;
      const behavior = getComputedStyle(row).scrollBehavior;
      button.click();
      return { behavior, expected, actual: row.scrollLeft };
    }, last - 1);
    assert.equal(reduced.behavior, "auto");
    assert.ok(Math.abs(reduced.actual - reduced.expected) <= 2);
    await at(last - 1);
    // Interrupt Next in the same task. The final scroll event arrives inside the navigation hold.
    await next.evaluate((button) => {
      const row = button.getRootNode().querySelector("[part=track]");
      button.click();
      row.scrollTo({ left: 0, behavior: "instant" });
      row.dispatchEvent(new Event("scroll"));
    });
    await at(0);
    assert.ok(await prev.isDisabled());
    assert.ok(await next.isEnabled());
    assert.ok(await next.evaluate((el) => el.matches(":focus")));
    assert.equal(reads.length, 1);
    assert.equal(reads[0].pathname, "/v1/demo/products/hat/reviews");
    assert.equal(reads[0].searchParams.get("sort"), "most_recent");
    assert.equal(reads[0].searchParams.get("withMedia") === "true", media);
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({
        locale,
        width,
        theme,
        media,
        headless,
        missingDisclosure,
        reduced,
        step,
        last,
        syncMs,
        requests: reads.length,
        browser: browser.version(),
      }),
    );
    await page.close();
  }
} finally {
  await browser.close();
}
