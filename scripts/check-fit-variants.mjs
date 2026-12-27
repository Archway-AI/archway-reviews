import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  compareFit,
  FIT_PERIOD,
  fitWindow,
  merchantFitReport,
} from "../src/domain/fit-evidence.ts";

// Exercise the Studio panel and its JSON decoder in isolation. No host or credentials.
const admin = createRequire(new URL("../apps/admin/package.json", import.meta.url));
const { createServer } = await import(admin.resolve("vite"));
const variantId = "gid://shopify/ProductVariant/100";
const end = Date.parse("2026-10-28T00:00:00Z");
const variant = (row) => row.variantId === variantId;
function reports(language, narrowText, standardText, count) {
  const sample = (period, narrow) =>
    Array.from({ length: 12 }, (_, i) => ({
      id: period + "-" + i,
      revision: 1,
      variantId: i < 10 ? variantId : "other",
      body: i < narrow ? narrowText : standardText,
    }));
  const recent = sample("recent", count);
  const previous = sample("previous", count - 1);
  return {
    product: merchantFitReport(recent, previous, end, language),
    focused: compareFit(
      fitWindow(recent.filter(variant), end, language),
      fitWindow(previous.filter(variant), end - FIT_PERIOD, language),
      language,
    ),
  };
}
const english = reports("en", "Runs narrow.", "The width was perfect.", 4);
const spanish = reports("es", "La puntera es muy estrecha.", "El ancho es normal.", 5);

const html = `<!doctype html>
<html lang="en" data-ds-theme="archway" data-ds-surface="app" data-ds-preset="teal">
<meta name="viewport" content="width=device-width, initial-scale=1" />
<main id="root" class="mx-auto max-w-xl p-4"></main>
<script type="module">
 import "/src/studio/styles.css";
 import {createElement} from "react";
 import {createRoot} from "react-dom/client";
 import {flushSync} from "react-dom";
 import {FitPanel} from "/src/studio/views/reviews/FitPanel.tsx";
 import {createReviewsAdminClient} from "/src/client.ts";
 const scheme = matchMedia("(prefers-color-scheme: dark)");
 const theme = () => document.documentElement.dataset.dsMode = scheme.matches ? "dark":"light";
 scheme.onchange = theme;
 theme();
 const client = createReviewsAdminClient({baseUrl:location.origin});
 const root = createRoot(document.querySelector("#root"));
 flushSync(()=>root.render(createElement(FitPanel,{client,productId:"boots",onClaim:()=>{document.querySelector("#root").dataset.claimed="yes"}})));
 const params = new URLSearchParams(location.search);
 if(params.has("show")) {
   if(params.get("show")==="es"){
     const selector = document.querySelector("select");
     selector.value="es";
     flushSync(()=>selector.dispatchEvent(new Event("change", {bubbles:true})));
   }
   document.querySelector("button").click();
 }
</script></html>`;
const app = await createServer({
  root: fileURLToPath(new URL("../apps/admin/", import.meta.url)),
  server: { host: "127.0.0.1", port: 0, hmr: false },
  plugins: [
    {
      name: "synthetic-fit",
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          const url = new URL(req.url, "http://localhost");
          if (url.pathname === "/fit-check") {
            res.setHeader("Content-Type", "text/html");
            void server
              .transformIndexHtml("/fit-check.html", html)
              .then((document) => res.end(document))
              .catch(next);
            return;
          }
          if (url.pathname === "/v1/admin/ai/products/boots/fit-evidence" && req.method === "GET") {
            const id = url.searchParams.get("variantId");
            if (id !== null && id !== variantId) return res.writeHead(404).end();
            const language = url.searchParams.get("language");
            if (language !== null && language !== "es") return res.writeHead(400).end();
            const { focused, product } = language === "es" ? spanish : english;
            res.setHeader("Content-Type", "application/json");
            return res.end(JSON.stringify(id ? focused : product));
          }
          return next();
        });
      },
    },
  ],
});
let browser;
try {
  await app.listen();
  const origin = new URL(app.resolvedUrls.local[0]).origin;
  const url = origin + "/fit-check";
  if (process.argv.includes("--serve")) {
    console.log(url + "?show");
    await new Promise((resolve) => process.once("SIGINT", resolve));
  } else {
    const { chromium } = createRequire(import.meta.url)("playwright-core");
    browser = await chromium.launch({ headless: true });
    for (const width of [1440, 390, 320]) {
      for (const colorScheme of ["light", "dark"]) {
        const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme });
        page.setDefaultTimeout(12000);
        const errors = [];
        page.on("pageerror", (e) => errors.push(e.message));
        const claims = [];
        await page.route("**/*", (route) => {
          const request = route.request();
          const address = new URL(request.url());
          if (address.origin !== origin) return route.abort();
          if (
            address.pathname === "/v1/admin/reviews/recent-0/follow-up" &&
            ["GET", "POST"].includes(request.method())
          ) {
            const mine = request.method() === "POST";
            if (mine) claims.push(request.postDataJSON());
            return route.fulfill({
              json: {
                reviewId: "recent-0",
                version: mine ? 2 : 1,
                owner: mine ? "analyst" : null,
                mine,
                canRelease: mine,
                note: "Internal team detail",
                tags: [],
                escalated: true,
                history: [],
              },
            });
          }
          return request.method() === "GET" ? route.continue() : route.abort();
        });
        await page.goto(url);
        const press = async (name) => {
          const target = page.getByRole("button", { name, exact: true });
          await target.focus();
          await page.keyboard.press("Enter");
        };
        const checkLayout = async () => {
          assert(
            await page.evaluate(() =>
              [...document.querySelectorAll("section,li,button,blockquote,select")].every(
                (el) => el.scrollWidth <= el.clientWidth + 1,
              ),
            ),
          );
        };
        const selector = page.getByRole("combobox", { name: "Review language" });
        const checks = [];
        page.on("request", (r) => {
          const path = new URL(r.url());
          if (path.pathname.endsWith("/fit-evidence")) checks.push(path.searchParams.toString());
        });
        await page.evaluate(() => document.fonts.ready);
        assert.equal(await page.locator("html").getAttribute("data-ds-mode"), colorScheme);
        const results = [];
        for (const [language, count] of [
          ["en", 4],
          ["es", 5],
        ]) {
          if (language === "es") {
            await page.keyboard.press("Tab");
            assert.equal(await selector.evaluate((node) => node === document.activeElement), true);
            await page.keyboard.press("s");
            assert.equal(await selector.inputValue(), "es");
            assert.equal(await page.locator("summary").count(), 0);
          }
          assert.equal(await selector.inputValue(), language);
          const start = performance.now();
          await press("Check published reviews");
          await page.getByText(count + " of 12 recent reviews", { exact: false }).waitFor();
          const productMs = performance.now() - start;
          await checkLayout();
          const open = performance.now();
          await press("View variant evidence for " + variantId);
          await page.getByText(count + " of 10 recent reviews", { exact: false }).waitFor();
          const variantMs = performance.now() - open;
          assert.equal(await page.locator("h3:focus").count(), 1);
          await page.keyboard.press("Tab");
          assert.equal(await selector.evaluate((node) => node === document.activeElement), true);
          await page.keyboard.press("Tab");
          await page.keyboard.press("Tab");
          assert.equal(await page.locator("button:focus").textContent(), "All variants");
          const refreshed = page.waitForResponse(
            (response) => new URL(response.url()).searchParams.get("variantId") === variantId,
          );
          await press("Refresh evidence");
          assert.equal((await refreshed).status(), 200);
          await page.getByText("Reviewers describe different fits.").waitFor();
          for (const summary of await page.locator("summary").all()) {
            await summary.focus();
            await page.keyboard.press("Enter");
          }
          const quotes = page.locator("blockquote:visible span[lang=" + language + "]");
          assert.equal(await quotes.count(), 12);
          const quote = language === "es" ? "La puntera es muy estrecha." : "Runs narrow.";
          assert((await quotes.allTextContents()).includes("“" + quote + "”"));
          await checkLayout();
          const claimStart = performance.now();
          const countBefore = claims.length;
          const check = page.getByRole("button", { name: "Check follow-up", exact: true }).first();
          await check.focus();
          await page.keyboard.press("Enter");
          const assign = page.getByRole("button", { name: "Assign to me", exact: true });
          await assign.waitFor();
          assert(await assign.evaluate((el) => el === document.activeElement));
          assert.equal(claims.length, countBefore);
          await page.keyboard.press("Enter");
          await page.getByText("Assigned to you.", { exact: true }).waitFor();
          const claimMs = performance.now() - claimStart;
          assert.equal(claims.length, countBefore + 1);
          assert.deepEqual(claims.at(-1), {
            assignment: "claim",
            version: 1,
            citation: { productId: "boots", variantId, revision: 1 },
          });
          assert.equal(await page.getByText("Internal team detail", { exact: false }).count(), 0);
          assert.equal(await page.locator("#root").getAttribute("data-claimed"), "yes");
          await page.locator("#root").evaluate((el) => delete el.dataset.claimed);
          await checkLayout();
          await press("All variants");
          await page.getByText(count + " of 12 recent reviews", { exact: false }).waitFor();
          assert.equal(await page.locator("h3:focus").count(), 1);
          results.push({ language, productMs, variantMs, claimMs });
        }
        const focusedQuery = new URLSearchParams({ variantId }).toString();
        assert.deepEqual(checks, [
          "",
          focusedQuery,
          focusedQuery,
          "",
          "language=es",
          focusedQuery + "&language=es",
          focusedQuery + "&language=es",
          "language=es",
        ]);
        await page.evaluate(() => document.fonts.ready);
        const fonts = await page.evaluate(() =>
          [...document.fonts].filter((face) => face.status === "loaded").map((face) => face.family),
        );
        assert.deepEqual(errors, []);
        console.log(
          JSON.stringify({ width, colorScheme, keyboard: true, excerpts: 12, results, fonts }),
        );
        await page.close();
      }
    }
  }
} finally {
  await browser?.close();
  await app.close();
}
