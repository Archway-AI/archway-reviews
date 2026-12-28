import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { isDeepStrictEqual } from "node:util";
import { createReviewsStudioHandler } from "../apps/admin/src/studio/server.ts";

const { chromium } = createRequire(import.meta.url)(
  process.env.PLAYWRIGHT_CORE_PATH || "playwright-core",
);
const screenshots = process.argv[2];
if (screenshots) await mkdir(screenshots);

// Fulfill every local GET from the built Studio without opening a port or a provider connection.
const origin = "http://127.0.0.1:18889";
let upstream = 0;
const studio = createReviewsStudioHandler({
  env: {},
  fetchImpl: async () => {
    upstream++;
    throw new Error("Unexpected upstream request");
  },
});

const now = new Date("2026-03-04T12:00:00.000Z");
const ago = (hours) => new Date(now.getTime() - hours * 3_600_000).toISOString();

// Compare the entire document, including nulls and the tie between the two delivered rows.
// No ID, URL, provider message or other free text is part of the allowed shape.
const deliveries = [
  {
    connectorKind: "klaviyo",
    action: "klaviyo.event",
    status: "pending",
    attempts: 2,
    lastStatusCode: 429,
    createdAt: ago(2),
    deliveredAt: null,
    retryAt: ago(1),
  },
  ...["klaviyo.profile", "klaviyo.event"].map((action) => ({
    connectorKind: "klaviyo",
    action,
    status: "delivered",
    attempts: 1,
    lastStatusCode: 202,
    createdAt: ago(4),
    deliveredAt: ago(3),
    retryAt: null,
  })),
  {
    connectorKind: "klaviyo",
    action: "klaviyo.profile",
    status: "skipped",
    attempts: 0,
    lastStatusCode: null,
    createdAt: ago(31),
    deliveredAt: null,
    retryAt: null,
  },
  {
    connectorKind: "klaviyo",
    action: "klaviyo.event",
    status: "dead_letter",
    attempts: 6,
    lastStatusCode: 401,
    createdAt: ago(201),
    deliveredAt: null,
    retryAt: null,
  },
];

async function download(page, kind) {
  const start = performance.now();
  const [file] = await Promise.all([page.waitForEvent("download"), page.keyboard.press("Enter")]);
  const contents = await text(await file.createReadStream());
  const downloadMs = performance.now() - start;
  assert.equal(file.suggestedFilename(), "connector-deliveries-" + (kind ?? "all") + ".json");
  const expected = { schemaVersion: 1, kind, limit: 200, truncated: false, deliveries };
  const snapshot = JSON.parse(contents);
  assert(isDeepStrictEqual(snapshot, expected), "Unexpected delivery fields, values or order");
  assert(contents === JSON.stringify(snapshot), "Unexpected bytes or duplicate JSON keys");
  await page.getByText("Prepared 5 deliveries.", { exact: true }).waitFor();
  return { rows: snapshot.deliveries.length, downloadMs };
}

async function check(page, width, colorScheme) {
  page.setDefaultTimeout(7000);
  await page.clock.setFixedTime(now);
  let downloads = 0;
  let blocked = 0;
  let errors = 0;
  page.on("download", () => downloads++);
  page.on("pageerror", () => errors++);
  await page.context().route("**/*", async (route) => {
    const request = route.request();
    if (request.method() !== "GET" || new URL(request.url()).origin !== origin) {
      blocked++;
      return route.abort();
    }
    const response = await studio(new Request(request.url(), { headers: request.headers() }));
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    });
  });
  await page.goto(origin + "/settings?tab=integrations");
  const select = page.getByRole("combobox", { name: "Connector", exact: true });
  const region = page.getByRole("region", { name: "Connector deliveries" });
  const button = page.getByRole("button", { name: "Export deliveries", exact: true });
  await button.waitFor();
  const html = page.locator("html");
  if (colorScheme === "dark" && (await html.getAttribute("data-ds-mode")) !== "dark") {
    await page.locator("button.aui-frame__person").press("Enter");
    await page.getByRole("menuitem", { name: "Use dark mode" }).press("Enter");
    await page.locator("button.aui-frame__person:focus").waitFor();
  }
  assert.equal(await html.getAttribute("data-ds-mode"), colorScheme);
  assert.equal(await page.evaluate(() => innerWidth), width);

  async function tabToExport(kind) {
    await select.focus();
    if (kind) await page.keyboard.press(kind[0]);
    assert.equal(await select.inputValue(), kind);
    if (kind === "gorgias") {
      await page.getByText("No deliveries yet for this selection.", { exact: true }).waitFor();
    } else {
      await region.waitFor();
      assert.equal(await region.locator("tbody tr").count(), 5);
      await page.keyboard.press("Tab");
      assert(await region.evaluate((el) => el.matches(":focus")));
    }
    await page.keyboard.press("Tab");
    assert(await button.evaluate((el) => el.matches(":focus")));
  }

  await tabToExport("");
  assert.equal(downloads, 0);
  const all = await download(page, null);
  await tabToExport("gorgias");
  await page.keyboard.press("Enter");
  await page.getByText("No deliveries for this selection.", { exact: true }).waitFor();
  assert.equal(downloads, 1);
  await tabToExport("klaviyo");
  const filtered = await download(page, "klaviyo");
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const box = await button.boundingBox();
  assert(box && box.x >= 0 && box.x + box.width <= width + 1);
  if (screenshots) {
    await button.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await page.screenshot({ path: join(screenshots, width + "-" + colorScheme + ".png") });
  }
  assert.equal(downloads, 2);
  assert.equal(blocked, 0);
  assert.equal(upstream, 0);
  assert.equal(errors, 0);
  console.log(
    JSON.stringify({
      width,
      colorScheme,
      keyboard: true,
      downloads,
      allRows: all.rows,
      allDownloadMs: all.downloadMs,
      gorgiasRows: 0,
      klaviyoRows: filtered.rows,
      downloadMs: filtered.downloadMs,
      upstream,
    }),
  );
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  for (const width of [1440, 768, 390, 320])
    for (const colorScheme of ["light", "dark"]) {
      const page = await browser.newPage({
        viewport: { width, height: 900 },
        colorScheme,
        timezoneId: "Asia/Tokyo",
        serviceWorkers: "block",
        acceptDownloads: true,
      });
      await check(page, width, colorScheme);
      await page.close();
    }
} finally {
  await browser.close();
}
