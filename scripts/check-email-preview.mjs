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
        errors.push("Unexpected request in the in-memory editor");
        return route.abort();
      });
      await page.goto(origin + "/collect?tab=email");
      const button = (label) => page.getByRole("button", { name: label, exact: true });
      const select = page.locator("select[data-preview-language]");
      const subject = page.locator("[data-email-subject]");
      const frame = page.locator('iframe[title="Email preview"]');
      const doc = page.frameLocator('iframe[title="Email preview"]');
      const content = async (lang, dir) => {
        await doc.locator(`html[lang="${lang}"][dir="${dir}"]`).waitFor({ state: "attached" });
        assert.equal(await frame.getAttribute("sandbox"), "");
        assert.equal(await subject.getAttribute("lang"), lang);
      };
      await select.waitFor();
      const html = page.locator("html");
      if (theme === "dark" && (await html.getAttribute("data-ds-mode")) !== "dark")
        await button("Switch to dark mode").click();
      assert.equal((await html.getAttribute("data-ds-mode")) ?? "light", theme);
      assert.equal(await select.locator("option").count(), 19);
      assert.equal(await select.inputValue(), "");
      await content("en", "ltr");
      assert.equal(
        await frame.getAttribute("data-preview-device"),
        width < 640 ? "mobile" : "desktop",
      );
      const initial = await subject.innerText();
      await page.getByLabel("Heading", { exact: true }).fill("A custom message");
      await select.focus();
      await page.keyboard.press("t");
      assert.equal(await select.inputValue(), "tr");
      await content("tr", "ltr");
      await select.selectOption("ar");
      await content("ar", "rtl");
      await doc.getByText("A custom message", { exact: true }).waitFor();
      await button("Reminder").press("Enter");
      await doc.getByText("A custom message", { exact: true }).waitFor();
      assert.match(await subject.innerText(), /^تذكير سريع/);
      await button("Last reminder").press("Space");
      assert.match(await subject.innerText(), /^تذكير أخير/);
      await button("Desktop").click();
      assert.equal(await frame.evaluate((el) => el.clientWidth), 600);
      await button("Mobile").click();
      const title = await subject.innerText();
      assert.equal(await doc.locator("title").textContent(), title);
      const links = await doc
        .locator("a[href]")
        .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("href")));
      const pages = links.filter((link) => link.includes("/v1/collect/"));
      assert(pages.length >= 11);
      assert(
        pages.every(
          (link) =>
            new URL(link).pathname === "/v1/collect/preview" &&
            new URL(link).searchParams.get("lang") === "ar",
        ),
      );
      assert(!links.some((link) => link.includes("/v1/unsubscribe/")));
      assert.equal(await frame.getAttribute("data-preview-device"), "mobile");
      await content("ar", "rtl");
      assert.equal(await page.locator("[data-test-send-result]").count(), 0);
      assert(await button("Send test email").isDisabled());
      await select.scrollIntoViewIfNeeded();
      const frameWidth = await frame.evaluate((el) => el.clientWidth);
      const frameOverflow = await frame.evaluate(
        (el) => el.parentElement.scrollWidth - el.parentElement.clientWidth,
      );
      const bodyOverflow = await doc
        .locator("html")
        .evaluate((el) => el.scrollWidth - el.clientWidth);
      assert(
        frameWidth <= 375 && frameOverflow <= 1 && bodyOverflow <= 1,
        JSON.stringify({ frameWidth, frameOverflow, bodyOverflow, width, theme }),
      );
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      assert(overflow <= 1, `Page overflow at ${width}: ${overflow}`);
      if (out) await page.screenshot({ path: join(out, [width, theme].join("-") + ".png") });
      // The local sample client can only capture this. All network writes are blocked.
      await page.getByLabel("Send to", { exact: true }).fill("preview@example.org");
      await button("Send test email").press("Enter");
      const result = page.locator("[data-test-send-result]");
      await result.waitFor();
      assert.match(await result.innerText(), /Arabic.*Test mode captured/);
      await select.focus();
      await select.selectOption("");
      await content("en", "ltr");
      await button("First email").press("Enter");
      assert.equal(await subject.innerText(), initial);
      await doc.getByText("A custom message", { exact: true }).waitFor();
      assert.match(await result.innerText(), /Arabic.*Test mode captured/);
      assert.equal(upstream, 0);
      assert.deepEqual(errors, []);
      console.log(
        JSON.stringify({
          width,
          theme,
          overflow,
          frameWidth,
          frameOverflow,
          bodyOverflow,
          keyboard: true,
          mouse: true,
          localizedLinks: pages.length,
          override: "ar",
          restored: "en",
          step: "reminder_2",
          capture: true,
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
