// Run against the built theme asset with synthetic stores. Every request is intercepted in Chromium.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { widgetTrustLabels } from "../src/index.ts";

const { chromium } = createRequire(import.meta.url)(
  process.env.PLAYWRIGHT_CORE_PATH || "playwright-core",
);
const root = join(import.meta.dirname, "../../../extensions/theme-app-extension");
const origin = "https://reviews.example.test";
const tag = "archway-featured-reviews";
const endpoint = (key) => `${origin}/v1/${key}/featured-reviews`;
const focused = (locator) => locator.evaluate((el) => el.getRootNode().activeElement === el);
const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });

const reviews = Array.from({ length: 12 }, (_, i) => ({
  id: `pick-${i}`,
  subjectKind: i % 2 ? "store" : "product",
  productId: i % 2 ? null : "hat",
  submittedAt: `2026-01-${28 - i}T10:00:00.000Z`,
  authorName: `Buyer ${i + 1}`,
  body: i ? `Selection ${i + 1}` : "The hat sits too high.",
  rating: 1 + (i % 5),
  verifiedBuyer: true,
  insiderLabel: "Employee of this brand",
  incentiveDisclosed: true,
  incentiveDisclosure: "Received free product in exchange for an honest review",
  replies: [],
  media: i < 2 ? [{ id: `photo-${i}`, kind: "image", url: `${origin}/hat.svg` }] : [],
}));
const config = { showPhotos: true, showVerifiedBadge: true, pageSize: 10 };
const selected = { selection: "merchant", reviews, config };
const incomplete = { ...reviews[0], incentiveDisclosed: undefined, body: "Missing disclosure" };
const invalid = [
  ["absent", { reviews, config }],
  ["wrong", { ...selected, selection: "recent" }],
  ["malformed", { ...selected, reviews: {} }],
  ["unconfigured", { selection: "merchant", reviews }],
  ["empty", { ...selected, reviews: [] }],
  ["oversized", { ...selected, reviews: [...reviews, incomplete] }],
  ["undisclosed", { ...selected, reviews: [incomplete] }],
  ["inactive", { error: "not_found" }, 404],
  ["unavailable", { error: "service_unavailable" }, 503],
];
const rating = JSON.stringify({
  "@context": "https://schema.org",
  "@type": "Product",
  aggregateRating: { "@type": "AggregateRating", ratingValue: 4.3, reviewCount: 137 },
});

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  const legacy = await browser.newPage({ serviceWorkers: "block" });
  await legacy.route("**/*", (route) => route.abort());
  await legacy.evaluate(() => {
    customElements.define("archway-media-lightbox", class extends HTMLElement {});
    window.ArchwayReviews = { configure() {} };
  });
  await legacy.addScriptTag({ path: join(root, "assets/archway-reviews.js") });
  assert.equal(await legacy.evaluate((name) => !!customElements.get(name), tag), false);
  await legacy.close();
  for (const [store, locale, width, theme, disclosure] of [
    ["shopify", "ar", 320, "dark", "مراجعات اختارها المتجر"],
    ["shopify", "fr", 1440, "light", "Avis sélectionnés par la boutique"],
    ["commerce", "he", 390, "light", "ביקורות שנבחרו על ידי החנות"],
    ["commerce", "en", 1440, "dark", "Selected by the store"],
  ]) {
    const rtl = locale === "ar" || locale === "he";
    const shopify = store === "shopify";
    const labels = shopify
      ? JSON.parse(readFileSync(join(root, "locales", locale + ".json"), "utf8")).archway_reviews
          .widget
      : widgetTrustLabels(locale);
    assert.equal(labels.selected_by_store, disclosure);
    // Exercise the built-in English fallback as well as both hosts' locale dictionaries.
    const dictionary = locale === "en" ? { ...labels, selected_by_store: undefined } : labels;
    const key = "pk_" + store;
    const settings = JSON.stringify({ publicKey: key, apiOrigin: origin, theme });
    const setup = shopify
      ? `<script type="application/json" id="archway-reviews-config">${settings}</script>`
      : `<script>window.ArchwayReviewsConfig=${settings}</script>`;
    const html = `<!doctype html><html lang="${locale}" dir="${rtl ? "rtl" : "ltr"}">
      <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <meta name="color-scheme" content="${theme}">
      <body style="font-family:sans-serif;background:${theme === "dark" ? "#09090b" : "#f8f7f5"}">
      ${setup}<script type="application/json" data-archway-i18n>${JSON.stringify(dictionary).replaceAll("<", "\\u003c")}</script>
      <script type="application/ld+json">${rating}</script>
      <${tag} theme="${theme}" locale="${locale}" per-view="3">
        <span id="pre-rendered">Unapproved fallback</span>
      </${tag}>
      <script src="/archway-reviews.js"></script>`;

    const page = await browser.newPage({
      viewport: { width, height: 844 },
      colorScheme: theme,
      reducedMotion: "reduce",
      serviceWorkers: "block",
    });
    page.setDefaultTimeout(5000);
    const errors = [];
    const reads = [];
    const expected = [];
    const late = Promise.withResolvers();
    const fixtures = new Map([
      [endpoint(key), { json: selected }],
      [endpoint("pk_late"), { json: selected }],
      ...invalid.map(([name, json, status = 200]) => [endpoint("pk_" + name), { json, status }]),
      [
        endpoint("pk_partial"),
        {
          json: {
            ...selected,
            reviews: [
              reviews[0],
              incomplete,
              { ...reviews[1], verifiedBuyer: undefined },
              { ...reviews[2], isTranslated: true },
              reviews[3],
            ],
          },
        },
      ],
    ]);
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", async (route) => {
      const request = route.request();
      const url = request.url();
      if (request.method() === "GET") {
        if (url === origin + "/") return route.fulfill({ contentType: "text/html", body: html });
        if (url === origin + "/archway-reviews.js")
          return route.fulfill({
            contentType: "application/javascript",
            path: join(root, "assets/archway-reviews.js"),
          });
        if (url === origin + "/hat.svg")
          return route.fulfill({
            contentType: "image/svg+xml",
            body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80"><rect width="80" height="80" fill="#dbded4"/><path d="M16 49q1-26 24-26t24 26z" fill="#687960"/><ellipse cx="40" cy="50" rx="35" ry="6" fill="#455940"/></svg>',
          });
        if (fixtures.has(url)) {
          reads.push(url);
          if (url === endpoint("pk_late")) await late.promise;
          return route.fulfill({ ...fixtures.get(url), headers: { "cache-control": "no-store" } });
        }
      }
      errors.push(`${request.method()} ${url}`);
      return route.abort();
    });

    const host = page.locator(tag);
    const cards = host.locator("[part=review-card]");
    const label = host.locator("[part=selection]");
    const start = async (publicKey) => {
      const url = endpoint(publicKey);
      expected.push(url);
      const [request] = await Promise.all([
        page.waitForRequest(url),
        publicKey === key
          ? page.goto(origin)
          : host.evaluate((el, value) => el.setAttribute("public-key", value), publicKey),
      ]);
      return request;
    };
    const rendered = async (request) => {
      const response = await request.response();
      assert.ok(response, request.url());
      assert.ifError(await response.finished());
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );
    };
    const hidden = async () => {
      assert.equal(await host.isVisible(), false);
      assert.equal(await cards.count(), 0);
      assert.equal(await host.locator("slot").count(), 0);
      assert.equal(await page.locator("#pre-rendered").isVisible(), false);
    };

    await rendered(await start(key));
    await label.waitFor();
    assert.equal(await label.textContent(), disclosure);
    assert.equal(await host.locator("slot").count(), 0);
    assert.equal(await page.locator("#pre-rendered").isVisible(), false);
    assert.deepEqual(
      await cards.evaluateAll((nodes) => nodes.map((el) => [el.id, Number(el.dataset.rating)])),
      reviews.map((r) => ["review-" + r.id, r.rating]),
    );
    assert.equal(
      await cards.first().evaluate((el) => getComputedStyle(el).backgroundColor),
      theme === "dark" ? "rgb(22, 22, 26)" : "rgb(255, 255, 255)",
    );
    const checkBadges = async (container) => {
      for (const [badge, text] of [
        ["verified", labels.verified_buyer],
        ["insider", labels.employee],
        ["incentive", labels.sample],
      ]) {
        const badgeLabel = container.locator(`[part~=badge-${badge}]`);
        assert.ok(await badgeLabel.isVisible());
        assert.equal(await badgeLabel.textContent(), text);
      }
    };
    await checkBadges(cards.first());
    const next = host.getByRole("button", { name: labels.carousel_next, exact: true });
    const prev = host.getByRole("button", { name: labels.carousel_previous, exact: true });
    assert.ok(await prev.isDisabled());
    await page.keyboard.press("Tab");
    assert.ok(await focused(next));
    const at = (target) =>
      page.waitForFunction(
        ({ tag: name, target: index }) => {
          const el = document.querySelector(name);
          const row = el.shadowRoot.querySelector("[part=track]");
          return (
            el.index === index &&
            Math.abs(
              row.scrollLeft - (row.children[index].offsetLeft - row.children[0].offsetLeft),
            ) <= 2
          );
        },
        { tag, target },
      );
    const forward = rtl ? "ArrowLeft" : "ArrowRight";
    await page.keyboard.press(forward);
    await at(1);
    await page.keyboard.press(rtl ? "ArrowRight" : "ArrowLeft");
    await at(0);
    assert.ok(await focused(next));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const name = `${store}-${locale}-${width}-${theme}`;
    if (out) await host.screenshot({ path: join(out, name + ".png") });

    const thumb = cards.first().locator("[part=media-thumb]");
    await thumb.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    for (const index of [0, 1]) {
      if (index) await page.keyboard.press("ArrowRight");
      await dialog.getByText(reviews[index].body, { exact: true }).waitFor();
      const notice = dialog.locator("[part=selection]");
      await notice.waitFor();
      assert.equal(await notice.textContent(), disclosure);
      await checkBadges(dialog);
    }
    if (out) await page.screenshot({ path: join(out, name + "-lightbox.png") });
    await page.keyboard.press("Escape");
    assert.ok(await focused(thumb));
    const last = reviews.length - (width < 600 ? 1 : 3);
    await next.focus();
    for (let i = 0; i < last; i++) await page.keyboard.press(forward);
    await at(last);
    assert.ok(await next.isDisabled());
    assert.ok(await focused(prev));
    assert.deepEqual(reads, [endpoint(key)]);

    // Switch stores while a valid response for the previous store is still in flight.
    await thumb.focus();
    await page.keyboard.press("Enter");
    await dialog.waitFor();
    const delayed = await start("pk_late");
    await hidden();
    await dialog.waitFor({ state: "detached" });
    for (const [reason] of invalid) {
      await rendered(await start("pk_" + reason));
      await hidden();
    }
    late.resolve();
    await rendered(delayed);
    await hidden();
    await rendered(await start("pk_partial"));
    await label.waitFor();
    assert.equal(await label.textContent(), disclosure);
    assert.deepEqual(await cards.evaluateAll((nodes) => nodes.map((el) => el.id)), [
      "review-pick-0",
      "review-pick-3",
    ]);
    assert.deepEqual(await page.locator('script[type="application/ld+json"]').allTextContents(), [
      rating,
    ]);
    assert.deepEqual(errors, []);
    assert.deepEqual(reads, expected);
    console.log(
      JSON.stringify({
        store,
        locale,
        width,
        theme,
        rtl,
        keyboard: true,
        lightbox: true,
        last,
        hiddenCases: invalid.map(([reason]) => reason),
        staleIgnored: true,
        retained: 2,
        requests: reads.length,
        browser: browser.version(),
      }),
    );
    await page.close();
  }
} finally {
  await browser.close();
}
