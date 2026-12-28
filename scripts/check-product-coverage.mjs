import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createSampleReviewsAdminClient } from "../apps/admin/src/studio/sample-data.ts";
import { createReviewsStudioHandler } from "../apps/admin/src/studio/server.ts";
import { setupStatus } from "../apps/admin/test/setup-fixture.ts";

const { chromium } = createRequire(import.meta.url)(
  process.env.PLAYWRIGHT_CORE_PATH || "playwright-core",
);
const screenshots = process.argv[2];
if (screenshots) await mkdir(screenshots);

// Use the built Studio and its wire decoder. No listening socket or provider is needed.
const origin = "http://127.0.0.1:18891";
let upstream = 0;
const studio = createReviewsStudioHandler({
  env: { REVIEWS_API_URL: "https://reviews.invalid" },
  fetchImpl: async () => {
    upstream++;
    throw new Error("Unexpected upstream request");
  },
});
const through = "2026-03-30T23:45:00.000Z";
const sample = createSampleReviewsAdminClient({ now: () => new Date(through) });

const tray = ["Walnut serving tray", "sku-walnut-tray", 2];
const mug = ["Ceramic mug, 12 oz", "sku-ceramic-mug-12oz", 3];
const kettle = ["Pour-over kettle", "sku-pour-over-kettle", 3];
const longId = "item" + "7".repeat(124);

async function check(page, host, width, colorScheme) {
  page.setDefaultTimeout(8000);
  let analytics = 0;
  let setupReads = 0;
  const reads = [];
  const errors = [];
  page.on("download", () => errors.push("Unexpected download"));
  page.on("pageerror", (error) => errors.push(error.message));
  await page.context().route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() !== "GET" || url.origin !== origin) {
      errors.push("Unexpected write or external request");
      return route.abort();
    }
    if (url.pathname === "/api/v1/admin/setup") {
      setupReads++;
      const setup = setupStatus(
        host === "commerce" ? { host: { kind: host, shopDomain: null } } : {},
      );
      return route.fulfill({ json: setup });
    }
    if (url.pathname === "/api/v1/admin/analytics") {
      analytics++;
      return route.fulfill({ json: await sample.getAnalytics(url.searchParams.get("range")) });
    }
    if (url.pathname === "/api/v1/admin/products") {
      const below = Number(url.searchParams.get("below"));
      if (url.search !== "?below=" + below + "&limit=20") errors.push("Unexpected product query");
      reads.push(below);
      if (below === 2) return route.fulfill({ json: { items: [] } }); // Older server
      if (below === 4)
        return route.fulfill({
          json: {
            items: [{ productId: longId + "\txy\u202e", name: null, reviewCount: 0 }],
            coverage: { below, known: 6, belowThreshold: 1, zero: 1 },
          },
        });
      if (below === 6)
        return route.fulfill({
          json: {
            items: [],
            coverage: { below, known: 0, belowThreshold: 0, zero: 0 },
          },
        });
      return route.fulfill({ json: await sample.getProductCoverage(below) });
    }
    if (url.pathname.startsWith("/api/")) {
      errors.push("Unexpected API read");
      return route.abort();
    }
    const response = await studio(new Request(request.url(), { headers: request.headers() }));
    return route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    });
  });

  await page.goto(origin + "/analytics");

  const threshold = page.getByRole("spinbutton", { name: "Fewer than", exact: true });
  const button = page.getByRole("button", { name: "Find products", exact: true });
  const table = page.getByRole("table", { name: "Products below threshold" });
  await threshold.waitFor();
  const html = page.locator("html");
  if (colorScheme === "dark" && (await html.getAttribute("data-ds-mode")) !== "dark") {
    await page.locator("button.aui-frame__person").press("Enter");
    await page.getByRole("menuitem", { name: "Use dark mode" }).press("Enter");
    await page.locator("button.aui-frame__person:focus").waitFor();
  }
  assert.equal(await html.getAttribute("data-ds-mode"), colorScheme);
  assert.equal(await page.evaluate(() => innerWidth), width);

  assert.equal(await threshold.inputValue(), "5");
  assert.deepEqual(reads, []);
  assert.equal(await table.count(), 0);
  async function submit(value) {
    await threshold.focus();
    if (value !== 5) {
      await threshold.press("ControlOrMeta+a");
      await threshold.press("Backspace");
      assert.equal(await threshold.inputValue(), "");
      await page.keyboard.type(String(value));
      assert.equal(await table.count(), 0);
    }
    assert.equal(await threshold.inputValue(), String(value));
    await page.keyboard.press("Tab");
    assert(await button.evaluate((el) => el.matches(":focus-visible")));
    await page.keyboard.press("Enter");
  }
  async function rows(expected, summary) {
    await table.waitFor();
    const data = table.locator("tbody tr");
    assert.equal(await data.count(), expected.length);
    for (const [i, [name, id, count]] of expected.entries()) {
      const row = data.nth(i);
      assert.equal(await row.locator("th code").innerText(), id);
      if (name) assert.equal(await row.locator("th span").first().innerText(), name);
      assert.equal(await row.locator("td").innerText(), String(count));
    }
    const labels = ["Known products", "No published reviews", "Below threshold"];
    for (const [i, label] of labels.entries()) {
      const field = page
        .locator("dl > div")
        .filter({ has: page.getByText(label, { exact: true }) });
      assert.equal(await field.locator("dd").innerText(), String(summary[i]));
    }
    assert(
      await table.evaluate(
        (node) =>
          document.documentElement.scrollWidth <= innerWidth + 1 &&
          [...node.querySelectorAll("th, td")].every(
            (cell) => cell.scrollWidth <= cell.clientWidth + 1,
          ),
      ),
    );
  }
  const start = performance.now();
  await submit(5);
  await rows([tray, mug, kettle], [3, 0, 3]);
  const renderedMs = performance.now() - start;
  if (screenshots) {
    await table.evaluate((node) => node.scrollIntoView({ block: "center" }));
    await page.screenshot({
      path: join(screenshots, `coverage-${host}-${width}-${colorScheme}.png`),
    });
  }
  await submit(3);
  await rows([tray], [3, 0, 1]);
  await submit(1);
  await page.getByText("Every known product meets this threshold.", { exact: true }).waitFor();
  await submit(4);
  await rows([[null, longId + "\\u{9}xy\\u{202e}", 0]], [6, 1, 1]);
  await submit(6);
  await page.getByText("Reviews has no known products yet.", { exact: true }).waitFor();
  await submit(2);
  await page.getByText("Product coverage needs a newer Reviews server.", { exact: true }).waitFor();
  assert.equal(await table.count(), 0);
  assert.equal(analytics, 1);
  assert.deepEqual(reads, [5, 3, 1, 4, 6, 2]);
  assert(setupReads > 0);
  assert.equal(upstream, 0);
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      host,
      width,
      colorScheme,
      keyboard: true,
      renderedMs,
      reads,
      olderServer: true,
      upstream,
    }),
  );
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  for (const host of ["shopify", "commerce"])
    for (const width of [1440, 768, 390, 320])
      for (const colorScheme of ["light", "dark"]) {
        const page = await browser.newPage({
          viewport: { width, height: 900 },
          colorScheme,
          timezoneId: "Asia/Tokyo",
          serviceWorkers: "block",
          acceptDownloads: true,
        });
        await check(page, host, width, colorScheme);
        await page.close();
      }
} finally {
  await browser.close();
}
