import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { createSampleReviewsAdminClient } from "../apps/admin/src/studio/sample-data.ts";
import { createReviewsStudioHandler } from "../apps/admin/src/studio/server.ts";
import { setupStatus } from "../apps/admin/test/setup-fixture.ts";

const { chromium } = createRequire(import.meta.url)(
  process.env.PLAYWRIGHT_CORE_PATH || "playwright-core",
);
const screenshots = process.argv[2];
if (screenshots) await mkdir(screenshots);

// Use the built Studio and its wire decoder. No listening socket or provider is needed.
const origin = "http://127.0.0.1:18890";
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
const title = "Products in first requests";
const longKey =
  "fieldwork-goods/home/kitchen-and-dining/barware/espresso-cups/stoneware/sea-foam/hand-glazed-ceramic-espresso-cup-and-saucer-set";
const columns = ["Invited", "Submitted", "Published"];
const header =
  "period,first_send_from_utc,through_utc,sent,covered_orders,unknown_orders,product_key,invited,submitted,published";

// Independent expectations for the two downloadable periods in the Studio sample.
const reports = {
  "30d": {
    start: "2026-03-01T00:00:00.000Z",
    sent: 78,
    covered: 70,
    routes: [
      ["Email", "email", 72, 16, 14],
      ["Klaviyo event", "klaviyo_event", 4, 1, 0],
      ["Unclassified", "unclassified", 2, 0, 0],
    ],
    rows: [
      ["sku-pour-over-kettle", 39, 6, 5],
      ["sku-ceramic-mug-12oz", 31, 5, 4],
      ["sku-walnut-tray", 19, 3, 2],
      [longKey, 15, 0, 0],
    ],
  },
  all: {
    start: "",
    sent: 1340,
    covered: 1206,
    routes: [
      ["Email", "email", 1220, 294, 249],
      ["Klaviyo event", "klaviyo_event", 80, 19, 16],
      ["Unclassified", "unclassified", 40, 9, 8],
    ],
    rows: [
      ["sku-pour-over-kettle", 670, 128, 109],
      ["sku-ceramic-mug-12oz", 536, 96, 81],
      ["sku-walnut-tray", 335, 64, 54],
      [longKey, 268, 0, 0],
    ],
  },
};

async function check(page, host, width, colorScheme) {
  page.setDefaultTimeout(8000);
  let downloads = 0;
  let setupReads = 0;
  const reads = [];
  const errors = [];
  page.on("download", () => downloads++);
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
      const range = url.searchParams.get("range");
      reads.push(range);
      const report = await sample.getAnalytics(range);
      // Two independent server states must clear the previous selection and download.
      if (range === "90d") report.requestCohort.invitations = { coveredOrders: 0, products: [] };
      if (range === "12m") {
        delete report.requestCohort.invitations;
        delete report.requestCohort.routes;
      }
      return route.fulfill({ json: report });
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
  const link = page.getByRole("link", { name: "Download request invitations", exact: true });
  const table = page.getByRole("table", { name: title, exact: true });
  const broader = page.getByRole("link", { name: "Download request products", exact: true });
  const routesLink = page.getByRole("link", { name: "Download request routes", exact: true });
  const routesTable = page.getByRole("table", { name: "First request routes", exact: true });
  await link.waitFor();
  const html = page.locator("html");
  if (colorScheme === "dark" && (await html.getAttribute("data-ds-mode")) !== "dark") {
    await page.locator("button.aui-frame__person").press("Enter");
    await page.getByRole("menuitem", { name: "Use dark mode" }).press("Enter");
    await page.locator("button.aui-frame__person:focus").waitFor();
  }
  assert.equal(await html.getAttribute("data-ds-mode"), colorScheme);
  assert.equal(await page.evaluate(() => innerWidth), width);

  async function period(label, range) {
    await page.getByRole("combobox", { name: "Period" }).press("Enter");
    const choice = page.getByRole("option", { name: label, exact: true });
    await choice.press("Enter");
    await choice.waitFor({ state: "hidden" });
    await page.locator('[role="combobox"]:focus').waitFor();
    await page.locator(`a[download="request-products-${range}.csv"]`).waitFor();
  }

  async function reportFor(range) {
    const { start, sent, covered, rows } = reports[range];
    const unknown = sent - covered;
    const coverage = `Selection known for ${covered.toLocaleString("en-US")} of ${sent.toLocaleString("en-US")} sent orders. ${unknown} excluded.`;
    await page.getByText(coverage, { exact: true }).waitFor();
    await table.waitFor();
    assert.deepEqual(await table.getByRole("columnheader").allTextContents(), [
      "Product ID",
      ...columns,
    ]);
    const body = table.locator("tbody tr");
    assert.equal(await body.count(), rows.length);
    for (const [i, [key, invited, submitted, published]] of rows.entries()) {
      const row = body.nth(i);
      assert.equal(await row.getByRole("rowheader").innerText(), key);
      const share = (n) => `${n}(${Math.round((n / invited) * 100)}%)`;
      const cells = await row.locator("td > span:last-child").allTextContents();
      assert.deepEqual(
        cells.map((value) => value.replace(/\s+/g, "")),
        [String(invited), share(submitted), share(published)],
      );
      assert.deepEqual(
        await row.locator("td > span[aria-hidden=true]:visible").allTextContents(),
        width < 640 ? columns : [],
      );
    }
    const lines = rows.map(([key, ...counts]) =>
      [range, start, through, sent, covered, unknown, "product:" + key, ...counts].join(","),
    );
    return download(range, "invitations", table, broader, link, [header, ...lines]);
  }

  async function download(range, kind, grid, previous, action, expected) {
    assert(
      await grid.evaluate(
        (node) =>
          document.documentElement.scrollWidth <= innerWidth + 1 &&
          [...node.querySelectorAll("tbody th, tbody td")].every(
            (cell) => cell.scrollWidth <= cell.clientWidth + 1,
          ),
      ),
    );
    await previous.focus();
    await page.keyboard.press("Tab");
    assert(await action.evaluate((el) => el.matches(":focus-visible")));
    const box = await action.boundingBox();
    assert(box && box.x >= 0 && box.x + box.width <= width + 1);
    if (screenshots && range === "30d") {
      await grid.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await page.screenshot({
        path: join(screenshots, `${kind}-${host}-${width}-${colorScheme}.png`),
      });
    }
    const begin = performance.now();
    const [csv] = await Promise.all([page.waitForEvent("download"), page.keyboard.press("Enter")]);
    const content = await text(await csv.createReadStream());
    const elapsed = performance.now() - begin;
    assert.equal(csv.suggestedFilename(), `request-${kind}-${range}.csv`);
    assert.equal(content, [...expected, ""].join("\r\n"));
    return elapsed;
  }

  async function routesFor(range) {
    const { routes, start } = reports[range];
    const labels = ["Sent", "Submitted", "Published"];
    await routesTable.waitFor();
    assert.deepEqual(await routesTable.getByRole("columnheader").allTextContents(), [
      "Route",
      ...labels,
    ]);
    const rows = routesTable.locator("tbody tr");
    assert.equal(await rows.count(), routes.length);
    const expected = ["period,first_send_from_utc,through_utc,route,sent,submitted,published"];
    for (const [i, [label, key, ...counts]] of routes.entries()) {
      const row = rows.nth(i);
      assert.equal(await row.getByRole("rowheader").innerText(), label);
      assert.deepEqual(
        await row.locator("td > span:last-child").allTextContents(),
        counts.map((n) => n.toLocaleString("en-US")),
      );
      assert.deepEqual(
        await row.locator("td > span[aria-hidden=true]:visible").allTextContents(),
        width < 640 ? labels : [],
      );
      expected.push([range, start, through, key, ...counts].join(","));
    }
    return download(range, "routes", routesTable, link, routesLink, expected);
  }

  const downloadMs = await reportFor("30d");
  const routesMs = await routesFor("30d");
  await period("Last 90 days", "90d");
  await page
    .getByText("Selection known for 0 of 214 sent orders. 214 excluded.", { exact: true })
    .waitFor();
  assert.equal(await table.count(), 0);
  assert.equal(await link.count(), 0);
  await routesTable.waitFor();
  assert.equal(await routesLink.getAttribute("download"), "request-routes-90d.csv");
  await period("Last 12 months", "12m");
  assert.equal(await page.getByText(title, { exact: true }).count(), 0);
  assert.equal(await table.count(), 0);
  assert.equal(await link.count(), 0);
  assert.equal(await routesTable.count(), 0);
  assert.equal(await routesLink.count(), 0);
  assert.equal(downloads, 2);
  await period("All time", "all");
  const allDownloadMs = await reportFor("all");
  const allRoutesMs = await routesFor("all");
  assert.equal(downloads, 4);
  assert.deepEqual(reads, ["30d", "90d", "12m", "all"]);
  assert(setupReads > 0);
  assert.equal(upstream, 0);
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      host,
      width,
      colorScheme,
      keyboard: true,
      downloads,
      downloadMs,
      allDownloadMs,
      routesMs,
      allRoutesMs,
      ranges: reads,
      coveredOrders: reports["30d"].covered,
      unavailable: true,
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
