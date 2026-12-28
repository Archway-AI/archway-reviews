import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createReviewsStudioHandler } from "../apps/admin/src/studio/server.ts";
import { setupStatus } from "../apps/admin/test/setup-fixture.ts";
import { buildHelpdeskTicket } from "../src/service/helpdesk-routing.ts";

// Use the built Studio and its real API decoder. Only synthetic GETs may leave the page.
const { chromium } = createRequire(import.meta.url)("playwright-core");
const screenshots = process.argv[2];
if (screenshots) await mkdir(screenshots);
const id = "2baf9462-e84d-4451-bf60-8d0360a11640";
const other = "0f8fad5b-d9cb-469f-a165-70867728950e";
const detail = "/api/v1/admin/reviews/" + id;
const title = "Seam finish";
const body = "The stitching held through four washes.";
const note = "Check the seam photos with the product team.";
const review = {
  id,
  state: "published",
  revision: { n: 1, title, body, rating: 4 },
  decision: {
    id: "decision-1",
    reviewId: id,
    revisionN: 1,
    scope: "review",
    action: "publish",
    reason: null,
    evidence: null,
    actor: { kind: "person", id: "lead", role: "lead", rule: null, policyVersion: null },
    stateBefore: "pending",
    stateAfter: "published",
    revertsDecisionId: null,
    commandId: "cmd-1",
    at: "2026-03-04T18:00:00.000Z",
  },
  flags: [],
  replyCount: 0,
};
let upstream = 0;
const studio = createReviewsStudioHandler({
  env: { REVIEWS_API_URL: "https://reviews.invalid" },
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
  const { studioUrl } = buildHelpdeskTicket({
    type: "review_follow_up",
    reviewId: id,
    orderId: null,
    productId: "shirt",
    rating: 4,
    text: body,
    studioBaseUrl: origin,
    requesterEmail: null,
  });
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
  for (const width of [1440, 768, 390, 320]) {
    for (const colorScheme of ["light", "dark"]) {
      await verify(studioUrl, width, colorScheme, "valid");
    }
  }
  for (const scenario of [
    "malformed",
    "duplicate",
    "bad-store",
    "duplicate-store",
    "mismatch",
    "missing",
    "forbidden",
  ]) {
    await verify(studioUrl, 320, "light", scenario);
  }
} finally {
  await browser?.close();
  server.close();
}

async function verify(link, width, colorScheme, scenario) {
  const page = await browser.newPage({
    viewport: { width, height: 900 },
    colorScheme,
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(8000);
  const errors = [];
  const reads = [];
  const host = width === 390 || width === 768 ? "commerce" : "shopify";
  let listReads = 0;
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/*", (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (url.origin !== origin || request.method() !== "GET") {
      errors.push("Unexpected write or external request");
      return route.abort();
    }
    if (!path.startsWith("/api/v1/")) return route.continue();
    if (path === "/api/v1/admin/setup") {
      const setup = setupStatus(
        host === "commerce" ? { host: { kind: host, shopDomain: null } } : {},
      );
      return route.fulfill({ json: setup });
    }
    if (path === "/api/v1/admin/review-views")
      return route.fulfill({ json: { version: 0, views: [], shared: [] } });
    if (path === "/api/v1/admin/reviews") {
      listReads++;
      return route.fulfill({ json: { items: [], total: 0, limit: 25, offset: 0 } });
    }
    reads.push(path + url.search);
    if (path === detail) {
      if (scenario === "missing" || scenario === "forbidden")
        return route.fulfill({
          status: scenario === "missing" ? 404 : 403,
          json: { error: { code: "not_found", message: "Private error detail" } },
        });
      const decision =
        scenario === "mismatch" ? { ...review.decision, reviewId: other } : review.decision;
      return route.fulfill({ json: { ...review, decision } });
    }
    if (path === detail + "/follow-up")
      return route.fulfill({
        json: {
          reviewId: id,
          version: 1,
          owner: null,
          mine: false,
          canRelease: false,
          note,
          tags: [],
          escalated: true,
          history: [],
        },
      });
    errors.push("Unexpected API read");
    return route.abort();
  });
  const url = new URL(link);
  if (scenario === "malformed") url.searchParams.set("review", "bad-key");
  if (scenario === "duplicate") url.searchParams.append("review", other);
  if (scenario === "bad-store") url.searchParams.set("store_id", "bad");
  if (scenario === "duplicate-store") {
    url.searchParams.append("store_id", other);
    url.searchParams.append("store_id", id);
  }
  const started = performance.now();
  let lookupMs;
  await page.goto(url.href);
  const region = page.getByRole("region", { name: "Linked review" });
  const open = region.getByRole("button", { name: "Open team follow-up" });
  const back = region.getByRole("button", { name: "Back to all reviews" });
  const list = page.getByText("No reviews match", { exact: true });
  if (["malformed", "duplicate", "bad-store", "duplicate-store"].includes(scenario)) {
    await list.waitFor();
    await page.getByRole("button", { name: "Unassigned escalations" }).waitFor();
    assert.equal(await region.count(), 0);
    assert.deepEqual(reads, []);
  } else if (scenario !== "valid") {
    await region.getByText("This review is unavailable.").waitFor();
    assert.doesNotMatch(await region.innerText(), /Seam finish|Private error detail/);
    assert.equal(await open.count(), 0);
    assert.deepEqual(reads, [detail]);
  } else {
    await open.waitFor();
    lookupMs = performance.now() - started;
    const html = page.locator("html");
    if (colorScheme === "dark" && (await html.getAttribute("data-ds-mode")) !== "dark") {
      await page.locator("button.aui-frame__person").press("Enter");
      await page.getByRole("menuitem", { name: "Use dark mode" }).press("Enter");
      await page.locator("button.aui-frame__person:focus").waitFor();
    }
    assert.equal((await html.getAttribute("data-ds-mode")) ?? "light", colorScheme);
    const text = await region.innerText();
    assert(text.includes(title) && text.includes(body));
    const field = region.getByRole("textbox", { name: "Private team note" });
    assert.equal(await field.count(), 0);
    assert.equal(listReads, 0);
    assert.deepEqual(reads, [detail]);
    await back.focus();
    await page.keyboard.press("Tab");
    assert(await open.evaluate((el) => el === document.activeElement));
    await page.keyboard.press("Enter");
    await field.waitFor();
    assert.equal(await field.inputValue(), note);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    const box = await field.boundingBox();
    assert(box && box.x >= 0 && box.x + box.width <= width + 1);
    if (screenshots) {
      await field.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(screenshots, `review-${width}-${colorScheme}.png`) });
    }
    await back.press("Enter");
    await list.waitFor();
    assert.equal(await region.count(), 0);
    const after = new URL(page.url());
    assert.equal(after.searchParams.get("tab"), "published");
    assert(!after.searchParams.has("review"));
    assert.deepEqual(reads, [detail, detail + "/follow-up"]);
  }
  await page.close();
  assert.deepEqual(errors, []);
  assert.equal(upstream, 0);
  console.log(
    JSON.stringify({
      width,
      colorScheme,
      host,
      scenario,
      reviewRequests: reads.length,
      lookupMs,
      keyboard: scenario === "valid",
      upstream,
    }),
  );
}
