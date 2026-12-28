// Synthetic shopper activity only. Intercept all traffic before loading the actual theme asset.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { renderReviewListHtml, widgetTrustLabels } from "../src/index.ts";
import { createMockApi } from "../src/elements/mock-api.ts";

const { chromium } = createRequire(import.meta.url)(
  process.env.PLAYWRIGHT_CORE_PATH || "playwright-core",
);
const themeRoot = join(import.meta.dirname, "../../../extensions/theme-app-extension");
const origin = "http://127.0.0.1:18889";
const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });

const reviews = [
  {
    id: "linked",
    verifiedBuyer: true,
    insiderLabel: "Employee of this brand",
    incentiveDisclosure: "Received free product in exchange for an honest review",
  },
  { id: "plain", title: "A tall hat.", body: "القبعة مرتفعة قليلاً." },
  { id: "related", insiderLabel: "Affiliated with this brand", incentiveDisclosed: true },
  { id: "custom", incentiveDisclosure: "Voucher <special> & sample" },
].map((props, index) => ({
  productId: "hat",
  subjectKind: "product",
  rating: index === 0 ? 1 : 5,
  title: null,
  authorName: "Sam",
  body: "The hat sits a little high.",
  submittedAt: "2026-01-01",
  media: [],
  replies: [],
  verifiedBuyer: false,
  incentiveDisclosed: false,
  ...props,
}));

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });

// Measure the actual punctuation position. The widget direction must not pull a trailing
// full stop to the opposite end of a buyer's sentence.
async function endsOnRight(locator) {
  return locator.evaluate((el) => {
    const text = el.firstChild;
    const range = document.createRange();
    const x = (index) => {
      range.setStart(text, index);
      range.setEnd(text, index + 1);
      return range.getBoundingClientRect().x;
    };
    return x(text.length - 1) > x(0);
  });
}

try {
  for (const [width, theme, locale, host, showVerifiedBadge] of [
    [320, "dark", "ar", "theme", true],
    [320, "dark", "ar", "headless", true],
    [1440, "light", "en.default", "theme", true],
    [390, "dark", "fr", "theme", true],
    [390, "light", "de", "headless", false],
    [1440, "dark", "en", "headless", true],
    [320, "dark", "zh-TW", "headless", true],
    [1440, "light", "zh-Hant", "headless", true],
  ]) {
    const language = locale.split(".")[0];
    const words =
      host === "theme"
        ? JSON.parse(readFileSync(join(themeRoot, "locales", locale + ".json"), "utf8"))
            .archway_reviews.widget
        : widgetTrustLabels(language);
    if (language.startsWith("zh-")) assert.equal(words.verified_buyer, "已驗證買家");
    const page = await browser.newPage({
      viewport: { width, height: 900 },
      colorScheme: theme,
      serviceWorkers: "block",
    });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const api = createMockApi({
      publicKey: "demo",
      reviews,
      config: { showVerifiedBadge, showPhotos: true, pageSize: 5 },
      attributeRollups: { hat: [] },
      topics: { hat: [] },
    });
    const galleryApi = createMockApi({
      publicKey: "demo",
      reviews: [
        {
          ...reviews[0],
          productId: "gallery",
          productTitle: "A tall hat.",
          title: "A tall hat.",
          media: [
            { id: "photo", kind: "image", url: "/photo.svg" },
            { id: "another", kind: "image", url: "/photo.svg?second" },
          ],
        },
      ],
      config: { showVerifiedBadge, showPhotos: true },
    });
    const originals =
      host === "headless" && language === "ar"
        ? renderReviewListHtml(
            [
              {
                ...reviews[1],
                id: "translated",
                isTranslated: true,
                translatedFrom: "en",
                translatedTo: "ar",
                title: null,
                originalTitle: "A tall hat.",
                originalBody: "Fits well.",
              },
              {
                ...reviews[1],
                id: "persian",
                isTranslated: true,
                translatedFrom: "fa",
                translatedTo: "ar",
                title: null,
                originalTitle: "A tall hat.",
                originalBody: "کلاه خوبی است.",
              },
            ],
            { locale, showVerifiedBadge },
          )
        : "";
    const html = `<!doctype html><html lang="${language}" dir="${language === "ar" ? "rtl" : "ltr"}"><meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <body style="font-family:sans-serif;color-scheme:${theme};background:Canvas;color:CanvasText">
  <script type="application/json" data-archway-i18n>${JSON.stringify(words).replaceAll("<", "\\u003c")}</script>
  <archway-reviews product-id="hat" public-key="demo" api-origin="${origin}" theme="${theme}" telemetry="false"
    show-qa="false" show-media-strip="false" show-group="false" show-ai-summary="false" star-style="${language === "fr" ? "heart" : "star"}">
  </archway-reviews><script src="/archway-reviews.js"></script>
  ${host === "headless" ? renderReviewListHtml(reviews, { locale, showVerifiedBadge }) : ""}${originals}`;
    const requests = [];
    await page.route("**/*", async (route) => {
      const req = route.request(),
        url = new URL(req.url());
      if (url.origin !== origin || req.method() !== "GET") {
        errors.push("Unexpected request");
        return route.abort();
      }
      requests.push(url.pathname);
      if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: html });
      if (url.pathname === "/archway-reviews.js")
        return route.fulfill({
          contentType: "application/javascript",
          path: join(themeRoot, "assets", url.pathname),
        });
      if (url.pathname === "/photo.svg")
        return route.fulfill({
          contentType: "image/svg+xml",
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300"><rect width="300" height="300" fill="teal"/></svg>',
        });
      const response = await (url.pathname.includes("/gallery/") ? galleryApi : api).fetch(
        url.href,
      );
      if (!response.ok) errors.push(`HTTP ${response.status} ${url.pathname}`);
      return route.fulfill({
        status: response.status,
        contentType: "application/json",
        body: await response.text(),
      });
    });
    await page.goto(origin);
    const widget = page.locator("archway-reviews");
    const card = widget.locator("#review-linked");
    const summary = card.locator(".ar-badges");
    await summary.waitFor();
    const firstLayoutMs = await card.evaluate((el) => {
      el.getBoundingClientRect();
      return Math.round(performance.now() * 10) / 10;
    });
    const count = requests.length;
    const check = card.locator(".ar-badge-verified");
    if (showVerifiedBadge) {
      const bounds = await check.boundingBox();
      assert.ok(bounds && bounds.width > 0 && bounds.height === 18, "Verified label height");
      assert.equal(await check.evaluate((el) => getComputedStyle(el).fontSize), "13px");
    } else {
      assert.equal(await check.count(), 0);
    }
    if (host === "headless" && language === "ar") {
      const original = page.locator("#review-translated .archway-review-original");
      await original.locator("summary").focus();
      await page.keyboard.press("Enter");
      await original.locator("div").waitFor();
      assert.ok(await endsOnRight(original.locator("h3")), "English original title inherited RTL");
      assert.ok(await endsOnRight(original.locator("p")), "English original body inherited RTL");
      await page.keyboard.press("Enter");
      const persian = page.locator("#review-persian .archway-review-original");
      await persian.locator("summary").focus();
      await page.keyboard.press("Enter");
      await persian.locator("div").waitFor();
      assert.ok(await endsOnRight(persian.locator("h3")), "Latin title inherited RTL");
      assert.ok(!(await endsOnRight(persian.locator("p"))), "Persian body inherited LTR");
      await page.keyboard.press("Enter");
      const plain = page.locator(".archway-reviews-list #review-plain");
      assert.ok(await endsOnRight(plain.locator("h3")));
      assert.ok(!(await endsOnRight(plain.locator("p"))));
      assert.ok(await endsOnRight(page.locator(".archway-reviews-list #review-linked > p")));
    }
    const labels = [
      ...(showVerifiedBadge ? [words.verified_buyer] : []),
      words.employee,
      words.sample,
    ];
    const notes = [
      ...(showVerifiedBadge ? [words.note_verified] : []),
      words.note_insider,
      words.note_incentive,
    ];
    for (const scope of host === "headless"
      ? [widget, page.locator(".archway-reviews-list")]
      : [widget]) {
      if (scope === widget) {
        const badges = card.locator(".ar-badge");
        assert.deepEqual(await badges.allTextContents(), labels);
        assert.deepEqual(await badges.evaluateAll((nodes) => nodes.map((el) => el.title)), notes);
        for (const badge of await badges.all()) assert(await badge.isVisible());
        assert.equal(await widget.locator("#review-plain .ar-badge").count(), 0);
        assert.deepEqual(await widget.locator("#review-related .ar-badge").allTextContents(), [
          words.affiliate,
          words.free_product,
        ]);
        assert.equal(
          await widget.locator("#review-custom .ar-badge").textContent(),
          reviews[3].incentiveDisclosure,
        );
        assert.equal(await widget.locator("special").count(), 0);
        if (out)
          await card.screenshot({ path: join(out, `${host}-${language}-${width}-widget.png`) });
        continue;
      }
      const control = scope.locator("#review-linked summary");
      const details = scope.locator("#review-linked details");
      const badges = scope.locator("#review-linked summary span:not(:has(span))");
      assert.deepEqual(await badges.allTextContents(), labels);
      assert.equal(await scope.locator("#review-plain details").count(), 0);
      assert.deepEqual(
        await scope.locator("#review-related summary span:not(:has(span))").allTextContents(),
        [words.affiliate, words.free_product],
      );
      assert.equal(
        await scope.locator("#review-custom summary").textContent(),
        reviews[3].incentiveDisclosure,
      );
      assert.equal(await scope.locator("special").count(), 0);
      assert.equal(await details.locator("p").first().isVisible(), false);
      await control.focus();
      await page.keyboard.press("Enter");
      assert.equal(await details.locator("p").first().isVisible(), true);
      assert.deepEqual(await details.locator("p").allTextContents(), notes);
      assert.ok(
        await control.evaluate(
          (el) => el.matches(":focus-visible") && getComputedStyle(el).outlineStyle !== "none",
        ),
      );
      if (out)
        await scope.locator("#review-linked").screenshot({
          path: join(
            out,
            `${host}-${language}-${width}-${scope === widget ? "widget" : "ssr"}.png`,
          ),
        });
      await page.keyboard.press("Space");
      assert.equal(await details.locator("p").first().isVisible(), false);
      assert.equal(await control.evaluate((el) => el.matches(":focus")), true);
    }
    const layout = await summary.evaluate((el) => {
      const article = el.closest("article"),
        times = [];
      const height = () => Math.round(article.getBoundingClientRect().height);
      const closed = height();
      let opened = 0,
        overflow = 0;
      for (let i = 0; i < 110; i++) {
        const start = performance.now();
        el.getBoundingClientRect();
        const h = height();
        const elapsed = Math.round((performance.now() - start) * 100) / 100;
        if (i >= 10) times.push(elapsed);
        opened = Math.max(opened, h);
        overflow = Math.max(
          overflow,
          document.documentElement.scrollWidth - innerWidth,
          article.scrollWidth - article.clientWidth,
        );
      }
      times.sort((a, b) => a - b);
      return { closed, opened, overflow, p50: times[49], p95: times[94], p99: times[98] };
    });
    assert.equal(layout.overflow, 0);
    assert.ok(layout.closed > 0 && layout.opened === layout.closed);
    assert.equal(requests.length, count);
    assert.deepEqual(errors, []);
    // Repeat the product route with the core already loaded. Include API round trips and
    // force layout as soon as the card is present, without Playwright polling in the timing.
    const routeMs = await widget.evaluate(async (current) => {
      const times = [];
      for (let i = 0; i < 110; i++) {
        const next = current.cloneNode(false);
        const start = performance.now();
        current.replaceWith(next);
        current = next;
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("Review did not render")), 5000);
          const observer = new MutationObserver(() => {
            const review = next.shadowRoot.querySelector("#review-linked .ar-badges");
            if (!review) return;
            review.getBoundingClientRect();
            if (i >= 10) times.push(Math.round((performance.now() - start) * 100) / 100);
            clearTimeout(timer);
            observer.disconnect();
            resolve();
          });
          observer.observe(next.shadowRoot, { childList: true, subtree: true });
        });
      }
      times.sort((a, b) => a - b);
      return { p50: times[49], p95: times[94], p99: times[98] };
    });
    const requestsPerMount = (requests.length - count) / 110;
    assert.equal(requestsPerMount, count - 2);
    await page.evaluate(() => {
      const gallery = document.createElement("archway-ugc-gallery");
      const source = document.querySelector("archway-reviews");
      for (const key of ["public-key", "api-origin", "theme", "telemetry"])
        gallery.setAttribute(key, source.getAttribute(key));
      gallery.setAttribute("product-id", "gallery");
      document.body.append(gallery);
    });
    const tile = page.locator("archway-ugc-gallery .ar-tile").first();
    await tile.waitFor();
    assert.equal(await tile.locator("details").count(), 0);
    if (width === 1440) {
      const rect = await tile.boundingBox();
      assert.ok(
        Math.abs(rect.width - rect.height) <= 1,
        "The tile should stay square when the badges fit",
      );
    }
    assert.deepEqual(await tile.locator(".ar-badge").allTextContents(), labels);
    await tile.locator("img").evaluate((img) => img.decode());
    if (out) await tile.screenshot({ path: join(out, `${host}-${language}-${width}-tile.png`) });
    const photoHeight = await tile.evaluate((el) => {
      const photo = el.querySelector("img").getBoundingClientRect();
      const overlay = el.querySelector(".ar-ov").getBoundingClientRect();
      return Math.round(overlay.top - photo.top);
    });
    const textDirections = [
      await endsOnRight(card.locator(".ar-card-body")),
      await endsOnRight(widget.locator("#review-plain .ar-card-title")),
      await endsOnRight(widget.locator("#review-plain .ar-card-body")),
    ];
    assert.deepEqual(
      { photoVisible: photoHeight >= 80, textDirections },
      { photoVisible: true, textDirections: [true, true, false] },
    );
    assert.ok(
      await tile.evaluate((el) => {
        const { top, bottom, left, right } = el.getBoundingClientRect();
        return [...el.querySelectorAll(".ar-badge,.ar-stars,.ar-who")].every((node) => {
          const rect = node.getBoundingClientRect();
          return (
            rect.top >= top && rect.left >= left && rect.bottom <= bottom && rect.right <= right
          );
        });
      }),
      "Clipped tile disclosure",
    );
    await tile.focus();
    await page.keyboard.press("Enter");
    const lightbox = page.locator("archway-media-lightbox");
    await lightbox.locator(".ar-badge").first().waitFor();
    const product = lightbox.locator(".ar-lb-c strong");
    assert.equal(await product.textContent(), "A tall hat.");
    assert.ok(await endsOnRight(product), "Product name inherited RTL");
    assert.ok(await endsOnRight(lightbox.locator(".ar-lb-count")), "Photo count inherited RTL");
    assert.deepEqual(await lightbox.locator(".ar-badge").allTextContents(), labels);
    for (const badge of await lightbox.locator(".ar-badge").all()) assert(await badge.isVisible());
    await page.keyboard.press("Tab");
    assert.ok(await lightbox.locator(".ar-lb-next").evaluate((el) => el.matches(":focus")));
    await page.keyboard.press("ArrowRight");
    assert.equal(await lightbox.locator(".ar-lb-count").textContent(), "Photo from Sam · 2 of 2");
    assert.ok(await lightbox.locator(".ar-lb-next").evaluate((el) => el.matches(":focus")));
    await page.keyboard.press("Shift+Tab");
    assert.ok(await lightbox.locator(".ar-lb-prev").evaluate((el) => el.matches(":focus")));
    await page.keyboard.press("ArrowLeft");
    assert.equal(await lightbox.locator(".ar-lb-count").textContent(), "Photo from Sam · 1 of 2");
    assert.ok(await lightbox.locator(".ar-lb-next").evaluate((el) => el.matches(":focus")));
    await page.keyboard.press("Escape");
    assert.ok(await tile.evaluate((el) => el.matches(":focus")));
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({
        browser: browser.version(),
        width,
        theme,
        locale,
        host,
        showVerifiedBadge,
        firstLayoutMs,
        routeMs,
        requestsPerMount,
        photoHeight,
        requests: requests.slice(0, count),
        layout,
      }),
    );
    await page.close();
  }
} finally {
  await browser.close();
}
