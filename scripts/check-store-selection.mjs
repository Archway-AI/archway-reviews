// Launched by test/api/selection-browser.test.ts against its disposable local server.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

const { chromium } = createRequire(import.meta.url)("playwright-core");
const [origin, host] = process.argv.slice(2);
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) && ["shopify", "commerce"].includes(host));
const out = process.env.REVIEWS_FEATURE_SCREENS;
if (out && host === "shopify") await mkdir(out);
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROMIUM_PATH,
});
try {
  for (const width of [1440, 768, 390, 320])
    for (const colorScheme of ["light", "dark"]) await verify(width, colorScheme);
} finally {
  await browser.close();
}

async function verify(width, colorScheme) {
  const page = await browser.newPage({
    viewport: { width, height: 900 },
    colorScheme,
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(6000);
  const errors = [];
  const calls = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/*", (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const feature = url.pathname.endsWith("/feature");
    if (
      url.origin !== origin ||
      !(req.method() === "GET" || (feature && req.method() === "POST"))
    ) {
      errors.push("unexpected request");
      return route.abort();
    }
    if (feature) calls.push(req.method());
    return route.continue();
  });
  const button = (name) => page.getByRole("button", { name, exact: true });
  let tabs = 0;
  async function enter(locator) {
    await locator.waitFor();
    for (let i = 0; i < 100; i++) {
      if (await locator.evaluate((node) => node.matches(":focus"))) {
        await page.keyboard.press("Enter");
        return;
      }
      await page.keyboard.press("Tab");
      tabs++;
    }
    assert.fail("Tab did not reach " + locator);
  }
  try {
    await page.goto(origin + "/reviews");
    const open = page.getByRole("button", { name: /^Open the review by/ });
    await open.first().waitFor();
    const html = page.locator("html");
    if (colorScheme === "dark" && (await html.getAttribute("data-ds-mode")) !== "dark")
      await enter(button("Switch to dark mode"));
    assert.equal((await html.getAttribute("data-ds-mode")) ?? "light", colorScheme);
    await enter(open.first());
    const area = page.getByRole("region", { name: "Store selection" });
    await area.waitFor();
    assert.deepEqual(calls, []);
    const start = performance.now();
    await enter(button("Check selection"));
    await area.getByText("Published revision 1").waitFor();
    await area.getByText("The handle came loose on the first day.").waitFor();
    const readMs = performance.now() - start;
    const startSave = performance.now();
    await enter(button("Feature this review"));
    await area.getByText("Selected by the store.", { exact: true }).waitFor();
    const saveMs = performance.now() - startSave;
    await area.evaluate((node) => node.scrollIntoView({ block: "center" }));
    assert(
      await area.evaluate(
        (node) =>
          document.documentElement.scrollWidth <= innerWidth + 1 &&
          node.scrollWidth <= node.clientWidth + 1 &&
          node.getBoundingClientRect().right <= innerWidth + 1,
      ),
    );
    if (out)
      await page.screenshot({ path: join(out, `selection-${host}-${width}-${colorScheme}.png`) });
    await enter(button("Remove from selection"));
    await area.getByText("Not selected by the store.", { exact: true }).waitFor();
    assert.deepEqual(calls, ["GET", "POST", "POST"]);
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({ host, width, colorScheme, keyboard: true, tabs, readMs, saveMs, calls }),
    );
  } catch (error) {
    console.error({
      host,
      width,
      colorScheme,
      calls,
      errors,
      buttons: (await page.getByRole("button").allTextContents()).slice(-12),
    });
    throw error;
  } finally {
    await page.close();
  }
}
