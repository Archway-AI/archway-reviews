import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { once } from "node:events";
import { createReviewsStudioHandler } from "../apps/admin/src/studio/server.ts";

// Run against the locally built Studio with the in-memory store. No upstream or sign-in.
const { chromium } = createRequire(import.meta.url)("playwright-core");
let upstream = 0;
const studio = createReviewsStudioHandler({
  env: { REVIEWS_STORE_TIMEZONE: "America/Chicago" },
  fetchImpl: async () => {
    upstream++;
    throw new Error("Unexpected upstream request");
  },
});
const server = createServer(async (req, res) => {
  if (req.method !== "GET") return res.writeHead(405).end();
  const response = await studio(new Request(new URL(req.url, origin), { headers: req.headers }));
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = "http://127.0.0.1:" + server.address().port;
const screenshots = process.argv[2];
let browser;
try {
  if (screenshots) await mkdir(screenshots);
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
  for (const width of [1440, 768, 390, 320])
    for (const colorScheme of ["light", "dark"]) {
      const page = await browser.newPage({
        viewport: { width, height: 900 },
        colorScheme,
        timezoneId: "Asia/Tokyo",
        serviceWorkers: "block",
      });
      page.setDefaultTimeout(7000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.route("**/*", (route) => {
        const request = route.request();
        if (request.method() === "GET" && new URL(request.url()).origin === origin)
          return route.continue();
        errors.push("Unexpected write or external request");
        return route.abort();
      });
      await page.goto(origin + "/settings?tab=integrations");
      const region = page.getByRole("region", { name: "Connector deliveries" });
      const webhook = page.getByRole("region", { name: "Webhook deliveries" });
      const row = region.getByRole("row").filter({ hasText: "Klaviyo asked us to slow down" });
      await row.waitFor();
      const html = page.locator("html");
      if (colorScheme === "dark" && (await html.getAttribute("data-ds-mode")) !== "dark") {
        await page.locator("button.aui-frame__person").press("Enter");
        await page.getByRole("menuitem", { name: "Use dark mode" }).press("Enter");
        await page.locator("button.aui-frame__person:focus").waitFor();
      }
      assert.equal(await html.getAttribute("data-ds-mode"), colorScheme);
      const times = row.locator("time");
      assert.equal(await times.count(), 2);
      const retryAt = await times.nth(1).getAttribute("datetime");
      const localTime = new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Chicago",
        dateStyle: "medium",
        timeStyle: "long",
      }).format(new Date(retryAt));
      assert.equal(await times.nth(1).textContent(), localTime);
      assert.match(await row.innerText(), /Eligible to retry from/);
      assert.match(await row.innerText(), /Pending/);
      assert.equal(await region.getByText(/Eligible to retry from/).count(), 1);
      assert.equal(await webhook.getByText(/Eligible to retry from/).count(), 0);
      await webhook.getByText("Pending", { exact: true }).waitFor();
      const select = page.getByRole("combobox", { name: "Connector", exact: true });
      await select.selectOption("gorgias");
      await page.getByText("No deliveries yet for this selection.").waitFor();
      const start = performance.now();
      await select.selectOption("klaviyo");
      await row.waitFor();
      const filterMs = performance.now() - start;
      await select.press("Tab");
      assert(await region.evaluate((el) => el === document.activeElement));
      const overflow = await region.evaluate((el) => el.scrollWidth - el.clientWidth);
      for (let i = 0; i < Math.ceil(overflow / 32); i++) await region.press("ArrowRight");
      if (overflow > 0)
        await page.waitForFunction(
          (el) => el.scrollLeft + el.clientWidth >= el.scrollWidth - 1,
          await region.elementHandle(),
        );
      const box = await times.nth(1).boundingBox();
      assert(box && box.x >= 0 && box.x + box.width <= width + 1);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if (screenshots)
        await region.screenshot({ path: join(screenshots, width + "-" + colorScheme + ".png") });
      await select.selectOption("");
      await row.waitFor();
      assert.deepEqual(errors, []);
      assert.equal(upstream, 0);
      console.log(
        JSON.stringify({ width, colorScheme, keyboard: true, storeTime: true, filterMs, upstream }),
      );
      await page.close();
    }
} finally {
  await browser?.close();
  server.close();
}
