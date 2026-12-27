import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

// Exercise the real Studio queue with a synthetic lost response and a changing first page.
const admin = createRequire(new URL("../apps/admin/package.json", import.meta.url));
const { createServer } = await import(admin.resolve("vite"));
const { chromium } = createRequire(import.meta.url)("playwright-core");
const html = `<!doctype html>
<html lang="en" data-ds-theme="archway" data-ds-surface="app" data-ds-preset="teal">
<meta name="viewport" content="width=device-width, initial-scale=1" />
<div id="root"></div>
<script type="module">
 import "/src/studio/styles.css";
 import {createElement} from "react";
 import {createRoot} from "react-dom/client";
 import {StudioApp} from "/src/studio/StudioApp.tsx";
 import {STUDIO_VIEWS} from "/src/studio/views.ts";
 import {sampleStudioSession} from "/src/studio/session.ts";
 import {createSampleReviewsAdminClient} from "/src/studio/sample-data.ts";
 const query = new URLSearchParams(location.search);
 const session = sampleStudioSession({embedded:query.get("shell")==="embedded"});
 const sample = createSampleReviewsAdminClient();
 const [item] = await sample.getModerationQueue();
 const rows = Array.from({length: Number(query.get("count"))}, (_, index) => ({
   ...item, review: {...item.review, id: index === 1 ? item.review.id : crypto.randomUUID(), authorDisplayName: "Buyer " + (index+1)}
 }));
 const calls = window.calls = {writes:[],reads:[],receipts:[]};
 const client = {...sample,
   async getModerationQueue(){return calls.writes.length ? rows.slice(1) : rows},
   async getModerationItem(id){
     calls.reads.push(id);
     const found = rows.find(row => row.review.id === id);
     const kind = query.get("attachment");
     if (!kind) return found;
     return {...found, review:{...found.review,media:[{id:"late", kind, status:"pending", width:null, height:null}]}};
   },
   async getReviewTimeline(id, options){
     calls.receipts.push({id,batchId:options?.batchId});
     return sample.getReviewTimeline(id, options);
   },
   async bulkDecide(input){
     calls.writes.push(input);
     if (calls.writes.length === 1) {
       if (input.items[1]) await sample.bulkDecide({...input,items:[input.items[1]]});
       throw new Error("Synthetic lost response");
     }
     return {succeeded:[{reviewId:rows[0].review.id,decision:{action:"publish"}}],failed:[]};
   }
 };
 createRoot(document.querySelector("#root")).render(createElement(StudioApp, {session,client,views:STUDIO_VIEWS}));
</script></html>`;
const app = await createServer({
  root: fileURLToPath(new URL("../apps/admin/", import.meta.url)),
  server: { host: "127.0.0.1", port: 0, hmr: false },
  plugins: [
    {
      name: "synthetic-offpage",
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (new URL(req.url, "http://localhost").pathname !== "/reviews") return next();
          res.setHeader("Content-Type", "text/html");
          void server
            .transformIndexHtml("/reviews.html", html)
            .then((document) => res.end(document))
            .catch(next);
        });
      },
    },
  ],
});
let browser;
try {
  await app.listen();
  const origin = new URL(app.resolvedUrls.local[0]).origin;
  browser = await chromium.launch({ headless: true });
  for (const [shell, attachment] of [
    ["standalone", "image"],
    ["embedded", "video"],
  ])
    await verifyQueue(browser, origin, {
      width: 320,
      colorScheme: "dark",
      count: 1,
      shell,
      attachment,
    });
  for (const width of [1440, 390, 320])
    for (const colorScheme of ["light", "dark"])
      for (const count of [1, 50])
        for (const shell of ["standalone", "embedded"])
          await verifyQueue(browser, origin, { width, colorScheme, count, shell });
} finally {
  await browser?.close();
  await app.close();
}

async function verifyQueue(driver, origin, { width, colorScheme, count, shell, attachment }) {
  const page = await driver.newPage({ viewport: { width, height: 900 }, colorScheme });
  page.setDefaultTimeout(7500);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin && route.request().method() === "GET"
      ? route.continue()
      : route.abort(),
  );
  const query = new URLSearchParams({ tab: "queue", count: String(count), shell });
  if (attachment) query.set("attachment", attachment);
  await page.goto(origin + "/reviews?" + query);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const byKey = async (locator, key = "Enter") => {
    await locator.focus();
    await page.keyboard.press(key);
  };
  const all = page.getByRole("checkbox", { name: "Select all on page", exact: true });
  await all.waitFor();
  const root = page.locator("html");
  if (colorScheme === "dark" && (await root.getAttribute("data-ds-mode")) !== "dark") {
    if (shell === "embedded") await byKey(button("Switch to dark mode"));
    else {
      await byKey(page.locator("button.aui-frame__person"));
      await byKey(page.getByRole("menuitem", { name: "Use dark mode" }));
      // The account menu restores focus asynchronously after a keyboard choice.
      await page.locator("button.aui-frame__person:focus").waitFor();
    }
  }
  assert.equal((await root.getAttribute("data-ds-mode")) ?? "light", colorScheme);
  await all.press("Space");
  assert(await all.isChecked(), "Space selects the current page before opening moderation");
  await byKey(button("Publish selected (" + count + ")"));
  const check = page.getByRole("button", { name: /^Check review for Buyer 1 ·/ });
  const retry = button("Retry publishing this review");
  await check.waitFor();
  const calls = () => page.evaluate(() => window.calls);
  assert.deepEqual((await calls()).reads, []);
  if (attachment) {
    await byKey(check);
    const open = button("Review attachments in queue");
    await open.waitFor();
    assert.equal(await retry.count(), 0);
    assert(await page.getByRole("dialog").evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    if (process.env.REVIEWS_SCREENSHOTS)
      await page.screenshot({ path: join(process.env.REVIEWS_SCREENSHOTS, attachment + ".png") });
    await byKey(open);
    await page.locator("[data-highlighted=true] [data-media-id=late]").waitFor();
    await button("Preview media").waitFor();
    assert.equal((await calls()).writes.length, 1);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ shell, width, colorScheme, count, attachment, replayed: 0 }));
    await page.close();
    return;
  }
  const elapsed = [];
  for (const confirm of [false, true]) {
    const start = performance.now();
    await byKey(check);
    await retry.waitFor();
    elapsed.push(Math.round(performance.now() - start));
    assert.equal((await calls()).writes.length, 1);
    assert(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth <= innerWidth + 1 &&
          [...document.querySelectorAll("[role=dialog], [role=dialog] button")].every(
            (el) => el.scrollWidth <= el.clientWidth + 1,
          ),
      ),
    );
    if (confirm) {
      if (process.env.REVIEWS_SCREENSHOTS)
        await page.screenshot({
          path: join(
            process.env.REVIEWS_SCREENSHOTS,
            [shell, width, colorScheme, count].join("-") + ".png",
          ),
        });
      await byKey(retry);
    } else {
      await page.keyboard.press("Escape");
      await retry.waitFor({ state: "hidden" });
      await page.locator("[data-check-decision]:focus").waitFor();
    }
  }
  await page
    .getByText(count === 1 ? "1 published" : "1 published, 49 unconfirmed", { exact: true })
    .waitFor();
  const { writes, reads } = await calls();
  assert.equal(writes.length, 2);
  assert.equal(writes[0].items.length, count);
  const target = writes[0].items[0];
  assert.deepEqual(reads, [target.reviewId, target.reviewId]);
  assert.deepEqual(writes[1], { ...writes[0], requireNoPendingMedia: true, items: [target] });
  assert.deepEqual((await calls()).receipts, []);
  let receiptMs;
  if (count === 50) {
    const locate = page.getByRole("button", { name: /^Find receipt for Buyer 2 ·/ });
    const start = performance.now();
    await byKey(locate);
    const dialog = page.getByRole("dialog");
    await dialog.getByText("Published", { exact: true }).waitFor();
    receiptMs = Math.round(performance.now() - start);
    assert(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    await byKey(button("Done"));
    await page.getByText("2 published, 48 unconfirmed", { exact: true }).waitFor();
    await page.locator("[data-bulk-outcome]:focus").waitFor();
    await button("Retry publishing (48)").waitFor();
    assert.deepEqual(await calls(), {
      writes,
      reads,
      receipts: [{ id: writes[0].items[1].reviewId, batchId: writes[0].commandId }],
    });
  }
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      shell,
      width,
      colorScheme,
      count,
      reads: reads.length,
      replayed: writes[1].items.length,
      dialogMs: elapsed,
      receiptMs,
    }),
  );
  await page.close();
}
