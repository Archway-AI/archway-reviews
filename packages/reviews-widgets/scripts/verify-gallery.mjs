// Exercise the committed storefront bundle with local Shopify and headless host configurations.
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
const origin = "http://127.0.0.1:18896";
const tag = "archway-ugc-gallery";
const focused = (locator) => locator.evaluate((el) => el.getRootNode().activeElement === el);
const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  for (const host of ["shopify", "commerce"]) {
    const themeBlock = host === "shopify";
    const locale = themeBlock ? "fr" : "es-MX";
    const labels = themeBlock
      ? JSON.parse(readFileSync(join(root, "locales/fr.json"), "utf8")).archway_reviews.widget
      : widgetTrustLabels(locale);
    const config = JSON.stringify({ publicKey: "demo", apiOrigin: origin });
    const setup = themeBlock
      ? `<script type="application/json" id="archway-reviews-config">${config}</script>`
      : `<script>window.ArchwayReviewsConfig=${config}</script>`;
    for (const width of [320, 390, 1440]) {
      for (const theme of ["light", "dark"]) {
        const layout = width === 390 ? "masonry" : "grid";
        const html = `<!doctype html><html lang="${locale}"><meta charset="utf-8">
          <meta name="viewport" content="width=device-width,initial-scale=1">
          <meta name="color-scheme" content="${theme}">
          <body style="font-family:sans-serif;background:${theme === "dark" ? "#09090b" : "#f8f7f5"}">
          ${setup}<script type="application/json" data-archway-i18n>${JSON.stringify(labels).replaceAll("<", "\\u003c")}</script>
          <${tag} product-id="hat" layout="${layout}" heading="Fieldwork Goods" theme="${theme}" limit="2"></${tag}>
          <button id="after">Next section</button>
          <${tag} product-id="socks" theme="${theme}"></${tag}>
          <archway-all-reviews product-id="socks" theme="${theme}"></archway-all-reviews>
          <script src="/archway-reviews.js"></script>`;
        const api = createMockApi({
          publicKey: "demo",
          reviews: [1, 2, 3].map((i) => ({
            id: "r" + i,
            subjectKind: "product",
            productId: "hat",
            body: "A little snug.",
            rating: i === 3 ? 1 : 5,
            authorName: "Sam " + i,
            submittedAt: `2026-01-0${4 - i}`,
            verifiedBuyer: true,
            incentiveDisclosed: true,
            replies: [],
            media: [{ id: "photo" + i, kind: "image", url: "/hat.svg" }],
          })),
        });
        const page = await browser.newPage({
          viewport: { width, height: 844 },
          colorScheme: theme,
          serviceWorkers: "block",
        });
        page.setDefaultTimeout(5000);
        const errors = [];
        const cursors = [];
        page.on("pageerror", (error) => errors.push(error.message));
        const pending = Promise.withResolvers();
        await page.route("**/*", async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          if (url.origin !== origin || req.method() !== "GET") {
            errors.push("Unexpected request");
            return route.abort();
          }
          if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: html });
          if (url.pathname === "/archway-reviews.js")
            return route.fulfill({
              contentType: "application/javascript",
              path: join(root, "assets", url.pathname),
            });
          if (url.pathname === "/hat.svg")
            return route.fulfill({
              contentType: "image/svg+xml",
              body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80"><rect width="80" height="80" fill="#dbded4"/><path d="M16 49q1-26 24-26t24 26z" fill="#687960"/><ellipse cx="40" cy="50" rx="35" ry="6" fill="#455940"/></svg>',
            });
          if (url.pathname.endsWith("/hat/reviews")) {
            const cursor = url.searchParams.get("cursor");
            cursors.push(cursor);
            if (cursor) await pending.promise;
          }
          const response = await api.fetch(url.href);
          if (!response.ok) errors.push(url.pathname);
          return route.fulfill({
            status: response.status,
            contentType: "application/json",
            body: await response.text(),
          });
        });
        await page.goto(origin);
        const gallery = page.locator(tag).first();
        const tiles = gallery.locator("[part=tile]");
        const more = gallery.locator("[part=load-more]");
        const empty = page.locator("archway-all-reviews .ar-empty").and(page.getByRole("status"));
        assert.equal(
          await empty.textContent(),
          themeBlock ? "Aucun avis pour le moment" : "Aún no hay reseñas",
        );
        await page.locator(tag + "[hidden]").waitFor({ state: "attached" });
        assert.equal(await page.locator(tag).last().isVisible(), false);
        assert.equal(
          await more.textContent(),
          themeBlock ? "Voir plus d’avis" : "Cargar más reseñas",
        );
        const list = page.locator("archway-all-reviews");
        assert.equal(await list.locator("h2").textContent(), labels.customer_reviews);
        assert.equal(await list.locator("[part=chip]").textContent(), labels.with_media);
        const order = list.getByRole("combobox", { name: labels.sort_reviews, exact: true });
        assert.equal(await order.locator("option:checked").textContent(), labels.sort_most_recent);
        const rating = list.getByRole("combobox", { name: labels.rating_breakdown, exact: true });
        assert.equal(await rating.inputValue(), "");
        assert.equal(await tiles.count(), 2);
        await page.keyboard.press("Tab");
        assert(await focused(tiles.first()));
        await page.keyboard.press("Tab");
        await page.keyboard.press("Tab");
        assert(await focused(more));
        await page.keyboard.press("Enter");
        await page.keyboard.press("Space");
        assert(await focused(more));
        assert.equal(await more.getAttribute("aria-disabled"), "true");
        pending.resolve();
        await tiles.nth(2).waitFor();
        assert(await focused(tiles.nth(2)));
        assert.equal(await more.isVisible(), false);
        assert.deepEqual(cursors, [null, "2"]);
        assert((await tiles.nth(2).textContent()).includes(labels.free_product));
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        if (out)
          await page.screenshot({
            path: join(out, `${host}-${width}-${theme}.png`),
            fullPage: true,
          });
        await page.keyboard.press("Enter");
        const dialog = page.getByRole("dialog");
        const close = dialog.getByRole("button", { name: "Close" });
        assert(await focused(close));
        assert.equal(await page.locator("archway-media-lightbox").getAttribute("theme"), theme);
        const count = dialog.locator("[aria-live=polite]");
        assert.equal(await count.textContent(), "Photo from Sam 3 · 3 of 3");
        await page.keyboard.press("ArrowRight");
        assert.equal(await count.textContent(), "Photo from Sam 1 · 1 of 3");
        await page.keyboard.press("ArrowLeft");
        assert.equal(await count.textContent(), "Photo from Sam 3 · 3 of 3");
        assert((await dialog.textContent()).includes("Sam 3"));
        assert((await dialog.textContent()).includes(labels.free_product));
        assert(await dialog.getByText(labels.free_product, { exact: true }).isVisible());
        await page.keyboard.press("Tab");
        assert(await focused(dialog.getByRole("button", { name: "Previous" })));
        await page.keyboard.press("Shift+Tab");
        assert(await focused(dialog.getByRole("button", { name: "Close" })));
        await page.keyboard.press("ArrowLeft");
        assert.equal(await count.textContent(), "Photo from Sam 2 · 2 of 3");
        assert(await focused(dialog.getByRole("button", { name: "Close" })));
        await page.keyboard.press("Tab");
        assert(await focused(dialog.getByRole("button", { name: "Previous" })));
        await page.keyboard.press("Escape");
        assert(await focused(tiles.nth(2)));
        await page.keyboard.press("Tab");
        assert(await focused(page.locator("#after")));
        assert.equal(api.calls.length, 4);
        assert.deepEqual(errors, []);
        console.log(
          JSON.stringify({ host, width, theme, locale, layout, cursors, reads: api.calls.length }),
        );
        await page.close();
      }
    }
  }
} finally {
  await browser.close();
}
