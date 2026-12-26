// SSR and hydration use the same headless module. Serve stripped local sources and mock reads only.
import assert from "node:assert/strict";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderReviewsWidgetSectionHtml } from "../src/index.ts";

const { chromium } = createRequire(import.meta.url)(
  process.env.PLAYWRIGHT_CORE_PATH || "playwright-core",
);
const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const origin = "http://127.0.0.1:18889";
const scripts = new Map(
  ["index.ts", "locales.ts"].map((file) => [
    "/" + file,
    stripTypeScriptTypes(readFileSync(new URL("../src/" + file, import.meta.url), "utf8")),
  ]),
);
const topics = [
  { slug: "wear", label: '磨損 <A> & "B"', sentiment: "negative", mentionCount: 1 },
  { slug: "fit", label: "尺寸", sentiment: "mixed", mentionCount: 2 },
  { slug: "style", label: "外形", sentiment: "positive", mentionCount: 30 },
];
const summary = { count: 1, average: 1, histogram: { 1: 1, 2: 0, 3: 0, 4: 0, 5: 0 } };
const reviews = [
  {
    id: "r",
    subjectKind: "product",
    productId: "hat",
    title: null,
    body: "尺寸不合。",
    authorName: "Sam",
    rating: 1,
    verifiedBuyer: true,
    insiderLabel: null,
    incentiveDisclosed: false,
    language: "zh",
    submittedAt: "2026-01-01",
    media: [],
    replies: [],
  },
];
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  for (const [locale, nav, negative, all, empty] of [
    ["zh-TW", "依主題篩選評價", "多數為負評", "全部評價", "尚無評價提及此主題。"],
    ["zh-Hans-TW", "按话题筛选评价", "多数为差评", "全部评价", "暂无评价提及此话题。"],
  ]) {
    const section = renderReviewsWidgetSectionHtml({
      subjectKind: "product",
      locale,
      config: { locale, publicKey: "demo", productId: "hat" },
      summary,
      reviews,
      topics,
    });
    for (const [width, theme] of [
      [320, "dark"],
      [390, "light"],
      [1440, "light"],
    ]) {
      const page = await browser.newPage({
        viewport: { width, height: 800 },
        colorScheme: theme,
        serviceWorkers: "block",
      });
      page.setDefaultTimeout(3000);
      const errors = [],
        queries = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.route("**/*", (route) => {
        const req = route.request(),
          url = new URL(req.url());
        if (url.origin === origin && req.method() === "GET") {
          if (url.pathname === "/")
            return route.fulfill({
              contentType: "text/html",
              body: `<!doctype html><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="${theme}"><main>${section}</main>`,
            });
          if (scripts.has(url.pathname))
            return route.fulfill({
              contentType: "application/javascript",
              body: scripts.get(url.pathname),
            });
          if (url.pathname === "/v1/public/demo/products/hat/topics")
            return route.fulfill({ json: { topics } });
          if (url.pathname === "/v1/demo/products/hat/reviews") {
            queries.push(url.search);
            return route.fulfill({
              json: { reviews: url.search ? [] : reviews, summary, nextCursor: null },
            });
          }
        }
        errors.push("unexpected request");
        return route.abort();
      });
      await page.goto(origin);
      const chips = page.getByRole("navigation", { name: nav, exact: true });
      const first = chips.getByRole("button", {
        name: negative + '：磨損 <A> & "B"，提及 1 次',
        exact: true,
      });
      const slugs = () =>
        chips.locator("button").evaluateAll((nodes) => nodes.map((n) => n.dataset.topicSlug));
      assert.deepEqual(await slugs(), ["wear", "fit", "style"]);
      assert.equal(await first.getAttribute("aria-pressed"), "false");
      assert.equal(await first.getAttribute("aria-description"), null);
      assert.equal(
        await page.evaluate(async () => {
          const { hydrateReviewsWidgets } = await import("/index.ts");
          return hydrateReviewsWidgets({
            root: document,
            apiOrigin: location.origin,
            telemetry: false,
            cartAttribution: false,
          });
        }),
        1,
      );
      await page.keyboard.press("Tab");
      assert.ok(await first.evaluate((el) => document.activeElement === el));
      await page.keyboard.press("Enter");
      await page.getByText(empty, { exact: true }).waitFor();
      assert.deepEqual(await slugs(), ["", "wear", "fit", "style"]);
      assert.equal(await first.getAttribute("aria-pressed"), "true");
      assert.equal(await first.getAttribute("aria-description"), empty);
      assert.equal(await page.getByRole("status").textContent(), empty);
      assert.ok(await first.evaluate((el) => document.activeElement === el));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.equal(await chips.locator("a").count(), 0);
      if (out) await page.locator("main").screenshot({ path: join(out, `${locale}-${width}.png`) });
      await page.keyboard.press("Shift+Tab");
      assert.ok(
        await chips
          .getByRole("button", { name: all, exact: true })
          .evaluate((el) => document.activeElement === el),
      );
      await page.keyboard.press("Space");
      await page.locator("#review-r").waitFor();
      assert.deepEqual(await slugs(), ["wear", "fit", "style"]);
      assert.equal(await first.getAttribute("aria-pressed"), "false");
      assert.equal(await first.getAttribute("aria-description"), null);
      assert.ok(await first.evaluate((el) => document.activeElement === el));
      // Measure rendering the three chips and forcing layout, excluding network and hydration.
      const layoutMs = await page.evaluate(
        async (fixture) => {
          const { renderTopicChipsHtml } = await import("/index.ts");
          const host = document.querySelector("main");
          const samples = [];
          for (let i = 0; i < 110; i++) {
            const start = performance.now();
            host.innerHTML = renderTopicChipsHtml(
              fixture.topics,
              i % 2 ? "wear" : null,
              fixture.locale,
            );
            host.getBoundingClientRect();
            if (i >= 10) samples.push(Math.round((performance.now() - start) * 10) / 10);
          }
          samples.sort((a, b) => a - b);
          return { p50: samples[49], p95: samples[94], p99: samples[98] };
        },
        { topics, locale },
      );
      assert.deepEqual(queries, ["", "?topic=wear", ""]);
      assert.deepEqual(errors, []);
      console.log(
        JSON.stringify({
          locale,
          width,
          theme,
          queries,
          layoutMs,
          keyboard: true,
          browser: browser.version(),
        }),
      );
      await page.close();
    }
  }
} finally {
  await browser.close();
}
