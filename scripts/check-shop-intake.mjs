import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createReviewsStudioHandler } from "../apps/admin/src/studio/server.ts";

// Run against the locally built Studio with the in-memory store. No upstream or sign-in.
const { chromium } = createRequire(import.meta.url)("playwright-core");
let upstream = 0;
const studio = createReviewsStudioHandler({
  env: {},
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
let browser;
try {
  const out = process.argv[2];
  if (out) await mkdir(out, { recursive: true });
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
  for (const width of [1440, 768, 390, 320]) {
    for (const theme of ["light", "dark"]) {
      const page = await browser.newPage({
        viewport: { width, height: 900 },
        colorScheme: theme,
        serviceWorkers: "block",
      });
      page.setDefaultTimeout(12000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.route("**/*", (route) => {
        const request = route.request();
        if (request.method() === "GET" && new URL(request.url()).origin === origin)
          return route.continue();
        errors.push("Unexpected request in the Shop history preview");
        return route.abort();
      });
      await page.goto(origin + "/catalog?tab=syndication");
      const button = (name) => page.getByRole("button", { name, exact: true });
      const view = button("View Shop batches");
      await view.focus();
      await page.keyboard.press("Enter");
      const history = page.getByRole("list", { name: "Recent Shop batches" });
      await history.waitFor();
      const states = history.getByRole("listitem");
      assert.equal(await states.count(), 3);
      for (const [i, status] of ["Running", "Completed", "Failed"].entries()) {
        assert.match(await states.nth(i).innerText(), new RegExp(status));
      }
      assert.deepEqual(await history.locator("dd").allTextContents(), [
        "8",
        "8",
        "2",
        "1",
        "0",
        "0",
      ]);
      await page.getByText(/Some reviews may have been saved before the failure/).waitFor();
      assert.equal(await button("Ingest Shop reviews").count(), 0);
      const refresh = button("Refresh Shop batches");
      await refresh.click();
      await history.waitFor();
      assert.equal(await states.count(), 3);
      await refresh.focus();
      await history.evaluate((node) =>
        node.scrollIntoView({ block: "center", behavior: "instant" }),
      );
      if (out) await page.screenshot({ path: join(out, [width, theme].join("-") + ".png") });
      const trigger = button("Review product sync");
      assert(await trigger.isDisabled());
      const input = page.getByRole("combobox", { name: "Product ID", exact: true });
      await input.fill("sku-pour-over-kettle");
      await trigger.focus();
      await page.keyboard.press("Enter");
      await page.getByText(/Simulate a sync without writing to Shopify/).waitFor();
      const confirm = button("Confirm product sync");
      await confirm.waitFor();
      await page.keyboard.press("Tab");
      assert(await button("Cancel").evaluate((b) => b === document.activeElement));
      await page.keyboard.press("Space");
      await confirm.waitFor({ state: "hidden" });
      assert(await trigger.evaluate((b) => b === document.activeElement));
      await page.keyboard.press("Enter");
      await confirm.waitFor();
      await input.fill("sku-ceramic-mug-12oz");
      await confirm.waitFor({ state: "hidden" });
      assert.equal(await page.getByText(/Sample sync complete/).count(), 0);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      assert(
        await history.evaluate((node) =>
          Array.from(node.querySelectorAll("li,dt,dd")).every(
            (el) => el.scrollWidth <= el.clientWidth + 1,
          ),
        ),
      );
      assert.deepEqual(errors, []);
      assert.equal(upstream, 0);
      console.log(
        JSON.stringify({
          width,
          theme,
          batches: 3,
          keyboard: true,
          refresh: true,
          cancel: true,
          editCleared: true,
          upstream,
        }),
      );
      await page.close();
    }
  }
} finally {
  await browser?.close();
  server.close();
}
