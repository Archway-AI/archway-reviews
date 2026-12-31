// Verify the published script and its lazy form against local, intercepted responses.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createMockApi } from "../src/elements/mock-api.ts";

const { chromium } = createRequire(import.meta.url)(
  process.env.PLAYWRIGHT_CORE_PATH || "playwright-core",
);
const assets = join(import.meta.dirname, "../../../extensions/theme-app-extension/assets");
const origin = "http://127.0.0.1:18899";
const focused = (control) => control.evaluate((el) => el.getRootNode().activeElement === el);

export async function verifyQuestionForms(out, shops) {
  if (out) mkdirSync(out, { recursive: true });
  const receiptIds = new Map();
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    for (const host of ["shopify", "commerce"]) {
      const shop = shops?.get(host);
      const ids = new Set();
      receiptIds.set(host, ids);
      const publicKey = shop?.publicKey ?? "demo";
      const config = JSON.stringify({ publicKey, apiOrigin: origin });
      const setup =
        host === "shopify"
          ? '<script type="application/json" id="archway-reviews-config">' + config + "</script>"
          : "<script>window.ArchwayReviewsConfig=" + config + "</script>";
      for (const width of [320, 390, 1440]) {
        for (const theme of ["light", "dark"]) {
          const page = await browser.newPage({
            viewport: { width, height: 840 },
            colorScheme: theme,
            serviceWorkers: "block",
          });
          page.setDefaultTimeout(8000);
          const api = createMockApi({ publicKey, reviews: [] });
          const receipts = [];
          const html = `<!doctype html><html lang="en"><meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <meta name="color-scheme" content="${theme}">
          <body style="font-family:sans-serif">
          ${setup}
          <archway-reviews product-id="hat" theme="${theme}" show-qa="true" show-ai-summary="false" show-attributes="false" show-group="false" show-topics="false" telemetry="false"></archway-reviews>
          <button id="after">Next section</button><script src="/archway-reviews.js"></script>`;
          const errors = [];
          const attempts = [];
          const reject = Promise.withResolvers();
          const approve = Promise.withResolvers();
          let forms = 0;
          page.on("pageerror", (err) => errors.push(err.message));
          await page.route("**/*", async (route) => {
            const req = route.request();
            const url = new URL(req.url());
            const path = url.pathname;
            if (url.origin === origin && req.method() === "GET") {
              if (path === "/") return route.fulfill({ contentType: "text/html", body: html });
              if (["/archway-reviews.js", "/archway-reviews-forms.js"].includes(path)) {
                if (path.endsWith("-forms.js")) forms++;
                return route.fulfill({
                  contentType: "application/javascript",
                  path: join(assets, path),
                });
              }
              const res = await api.fetch(url.href);
              if (res.ok)
                return route.fulfill({
                  status: res.status,
                  contentType: "application/json",
                  body: await res.text(),
                });
            }
            if (
              url.origin === origin &&
              req.method() === "POST" &&
              path === "/v1/public/" + publicKey + "/products/hat/questions"
            ) {
              attempts.push(req.postDataJSON());
              if (attempts.length === 1) {
                await reject.promise;
                return route.fulfill({ status: 422, json: { error: "invalid_content" } });
              }
              if (shop || attempts.length === 2) {
                try {
                  const init = {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: req.postData(),
                  };
                  const res = shop
                    ? await shop.handle(new Request(url, init))
                    : await api.fetch(url.href, init);
                  assert.equal(res.status, 201);
                  const receipt = await res.json();
                  assert.equal(receipt.state, "pending");
                  assert(receipt.id);
                  if (receipts.length) assert.deepEqual(receipt, receipts[0]);
                  receipts.push(receipt);
                } catch (error) {
                  errors.push(error.message);
                  return route.fulfill({ status: 500, json: { error: "verification_failed" } });
                }
              }
              // Lose one response and truncate the next one after the write commits.
              if (attempts.length === 2) return route.abort("connectionreset");
              if (attempts.length === 3) {
                return route.fulfill({ status: 201, json: { state: "pending" } });
              }
              if (attempts.length === 4) {
                await approve.promise;
                return route.fulfill({ status: 201, json: receipts.at(-1) });
              }
            }
            errors.push(req.method() + " " + path);
            return route.abort();
          });
          await page.goto(origin);
          const review = page.locator("archway-reviews");
          await review.evaluate((el) => {
            window.questions = [];
            el.addEventListener("archway:question-submitted", (event) =>
              window.questions.push(event.detail),
            );
          });
          await review.locator(".ar-hub[role=region] > .ar-box").waitFor();
          await review.locator("#ar-panel-qa[role=region]").waitFor();
          const toggle = review.getByRole("button", { name: "Ask a question", exact: true });
          await toggle.waitFor();
          assert.equal(forms, 0);
          await toggle.press("Enter");
          const form = review.getByRole("form", { name: "Ask a question" });
          const question = form.getByRole("textbox", { name: /your question/i });
          const submit = form.getByRole("button", { name: "Submit question" });
          const cancel = form.getByRole("button", { name: "Cancel" });
          await question.waitFor();
          assert(await focused(question));
          await question.fill("Fits?");
          await submit.press("Enter");
          assert(await focused(question));
          assert.equal(await question.getAttribute("aria-invalid"), "true");
          assert.equal(attempts.length, 0);
          const draft = "Can it go in a dryer?";
          await question.fill(draft);
          const post = () =>
            page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith("/questions"));
          const refused = post();
          await submit.press("Enter");
          await refused;
          assert(await cancel.isDisabled());
          assert(await toggle.isDisabled());
          assert(await submit.isDisabled());
          assert.equal(await question.isEditable(), false);
          await page.keyboard.press("Enter");
          reject.resolve();
          await form.getByRole("alert").waitFor();
          assert.equal(await question.inputValue(), draft);
          assert(await question.isEditable());
          assert.equal(attempts.length, 1);
          assert.deepEqual(await page.evaluate(() => window.questions), []);
          const body = "Can it go in a tumble dryer?";
          await question.fill(body);
          if (out)
            await page.screenshot({
              path: join(out, [host, width, theme].join("-") + ".png"),
              fullPage: true,
            });
          const lost = post();
          await submit.press("Enter");
          await lost;
          await form.getByRole("alert").waitFor();
          assert.equal(await question.inputValue(), body);
          assert.deepEqual(await page.evaluate(() => window.questions), []);
          const incomplete = post();
          await submit.press("Enter");
          await incomplete;
          await form.getByRole("alert").waitFor();
          assert.equal(await question.inputValue(), body);
          assert.deepEqual(await page.evaluate(() => window.questions), []);
          const accepted = post();
          await submit.press("Enter");
          await accepted;
          if (width === 390) await page.locator("#after").focus();
          approve.resolve();
          await review
            .getByRole("status")
            .filter({ hasText: "Question received. The store checks it before it can appear." })
            .waitFor();
          assert(await focused(width === 390 ? page.locator("#after") : toggle));
          const { submissionId } = attempts[0];
          assert.match(submissionId, /^[a-f0-9-]{36}$/);
          assert.deepEqual(attempts, [
            { body: draft, website: "", submissionId },
            { body, website: "", submissionId },
            { body, website: "", submissionId },
            { body, website: "", submissionId },
          ]);
          assert.equal(receipts.length, shop ? 3 : 1);
          ids.add(receipts[0].id);
          if (!shop)
            assert.deepEqual(api.submittedQuestions, [
              { productId: "hat", body, website: "", submissionId },
            ]);
          assert.deepEqual(await page.evaluate(() => window.questions), [{ productId: "hat" }]);
          assert.equal(await review.getByText(body, { exact: true }).count(), 0);
          await toggle.press("Enter");
          await question.waitFor();
          assert.equal(await question.inputValue(), "");
          assert(await focused(question));
          await cancel.press("Enter");
          assert(await focused(toggle));
          assert.equal(forms, 1);
          assert.deepEqual(errors, []);
          assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
          console.log(
            JSON.stringify({
              host,
              width,
              theme,
              forms,
              attempts: attempts.length,
              accepted: new Set(receipts.map((r) => r.id)).size,
              verifiedResponses: receipts.length,
              focus: width === 390 ? "outside" : "toggle",
            }),
          );
          await page.close();
        }
      }
    }
  } finally {
    await browser.close();
  }
  return receiptIds;
}

if (import.meta.main) await verifyQuestionForms(process.argv[2]);
