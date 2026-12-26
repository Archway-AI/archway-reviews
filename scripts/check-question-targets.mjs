import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { once } from "node:events";
import { createReviewsStudioHandler } from "../apps/admin/src/studio/server.ts";

// Run against the locally built Studio with the in-memory store. No upstream or sign-in.
const { chromium } = createRequire(import.meta.url)("playwright-core");
const studio = createReviewsStudioHandler({
  env: {},
  fetchImpl: async () => {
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
  browser = await chromium.launch({ headless: true });
  for (const width of [1440, 768, 390, 320])
    for (const colorScheme of ["light", "dark"]) {
      const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme });
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.route("**/*", (route) =>
        new URL(route.request().url()).origin === origin && route.request().method() === "GET"
          ? route.continue()
          : route.abort(),
      );
      await page.goto(origin + "/collect?tab=questions");
      const row = page.locator('[data-question-id="cq-1"]');
      const edit = row.getByRole("button", { name: "Edit", exact: true });
      const field = (name) => page.getByLabel(name, { exact: true });
      const product = field("Product ID");
      const variants = field("Variant IDs");
      await edit.press("Enter");
      await field("Where it shows").selectOption("variants");
      await field("Where it shows").press("Tab");
      assert(await product.evaluate((el) => el === document.activeElement));
      await product.fill("boots");
      await product.press("Tab");
      assert(await variants.evaluate((el) => el === document.activeElement));
      await variants.fill("small, medium");
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      const box = await variants.boundingBox();
      assert(box && box.x >= 0 && box.x + box.width <= width + 1);
      await page.getByRole("button", { name: "Save question", exact: true }).press("Enter");
      await row.getByText(/2 purchased variants/).waitFor();
      await edit.press("Enter");
      assert.equal(await product.inputValue(), "boots");
      assert.equal(await variants.inputValue(), "small\nmedium");
      assert.deepEqual(errors, []);
      console.log(JSON.stringify({ width, colorScheme, keyboard: true, edit: true }));
      await page.close();
    }
} finally {
  await browser?.close();
  server.close();
}
