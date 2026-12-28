import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createReviewsStudioHandler } from "../apps/admin/src/studio/server.ts";

// Run against the locally built Studio with the in-memory store. No upstream or sign-in.
const { chromium } = createRequire(import.meta.url)("playwright-core");
const screenshots = process.argv[2];
if (screenshots) await mkdir(screenshots);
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
  browser = await chromium.launch({ headless: true });
  for (const width of [1440, 768, 390, 320])
    for (const colorScheme of ["light", "dark"]) {
      const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme });
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.route("**/*", (route) => {
        if (new URL(route.request().url()).origin === origin && route.request().method() === "GET")
          return route.continue();
        errors.push("Unexpected network request");
        return route.abort();
      });
      await page.goto(origin + "/collect?tab=questions");
      const row = page.locator('[data-question-id="cq-1"]');
      const edit = row.getByRole("button", { name: "Edit", exact: true });
      await edit.waitFor();
      const html = page.locator("html");
      if (colorScheme === "dark" && (await html.getAttribute("data-ds-mode")) !== "dark") {
        await page.locator("button.aui-frame__person").press("Enter");
        await page.getByRole("menuitem", { name: "Use dark mode" }).press("Enter");
        await page.locator("button.aui-frame__person:focus").waitFor();
      }
      assert.equal((await html.getAttribute("data-ds-mode")) ?? "light", colorScheme);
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
      const saved = page.getByText("Question saved", { exact: true });
      await saved.waitFor();
      await page.getByRole("button", { name: "Dismiss", exact: true }).press("Enter");
      await saved.waitFor({ state: "hidden" });
      await edit.press("Enter");
      assert.equal(await product.inputValue(), "boots");
      assert.equal(await variants.inputValue(), "small\nmedium");

      const products = field("Product IDs");
      const group = field("Product group");
      const button = (name) => page.getByRole("button", { name, exact: true });
      const choose = button("Choose product group");
      const add = button("Add products to draft");
      const manual = "manual, sku-ceramic-mug-12oz";
      const kettle = "sku-pour-over-kettle";
      assert.equal(await choose.count(), 0);
      const draftMs = [];
      for (const save of [false, true]) {
        await field("Where it shows").selectOption("products");
        await products.fill(manual);
        await products.press("Tab");
        assert(await choose.evaluate((el) => el === document.activeElement));
        await choose.press("Enter");
        await group.waitFor();
        await choose.press("Tab");
        assert(await group.evaluate((el) => el === document.activeElement));
        const started = performance.now();
        await group.selectOption("grp-brew-set");
        assert.equal(await group.locator('option[value^="grp-nw-"]').count(), 0);
        await group.press("Tab");
        assert(await add.evaluate((el) => el === document.activeElement));
        assert.equal(await products.inputValue(), manual);
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        for (const control of [group, add]) {
          const bounds = await control.boundingBox();
          assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 1);
        }
        await add.press("Enter");
        assert.equal(await products.inputValue(), manual + "\n" + kettle);
        draftMs.push(performance.now() - started);
        if (save && screenshots) {
          assert.equal((await html.getAttribute("data-ds-mode")) ?? "light", colorScheme);
          await products.scrollIntoViewIfNeeded();
          await page.screenshot({
            path: join(screenshots, `products-${width}-${colorScheme}.png`),
          });
        }
        await button(save ? "Save question" : "Cancel").press("Enter");
        await row.getByText(save ? /3 products/ : /2 purchased variants/).waitFor();
        await edit.press("Enter");
        if (save) {
          assert.equal(await products.inputValue(), "manual\nsku-ceramic-mug-12oz\n" + kettle);
          assert.equal(await variants.count(), 0);
        } else {
          assert.equal(await product.inputValue(), "boots");
          assert.equal(await variants.inputValue(), "small\nmedium");
        }
      }
      assert.deepEqual(errors, []);
      assert.equal(upstream, 0);
      console.log(
        JSON.stringify({
          width,
          colorScheme,
          keyboard: true,
          edit: true,
          group: true,
          draftMs,
          upstream,
        }),
      );
      await page.close();
    }
} finally {
  await browser?.close();
  server.close();
}
