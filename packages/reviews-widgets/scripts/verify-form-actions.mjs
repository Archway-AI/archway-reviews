// Exercise the compiled storefront API and its sibling forms chunk without a server or live shop.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";

const { chromium } = createRequire(import.meta.url)(
  process.env.PLAYWRIGHT_CORE_PATH || "playwright-core",
);
const assets = join(import.meta.dirname, "../../../extensions/theme-app-extension/assets");
const origin = "https://forms.example.test";
const core = "archway-reviews.js";
const chunk = "archway-reviews-forms.js";
const html = `<!doctype html><archway-star-badge public-key="pk_forms" api-origin="${origin}/"
  rating="4" count="20"></archway-star-badge><script src="/assets/${core}"></script>`;
const review = {
  productId: "hat/blue",
  rating: 2,
  title: null,
  body: "The fit was loose.",
  authorDisplayName: "Sam",
  email: "sam@example.test",
  website: "",
  customAnswers: { size: "M" },
};
const question = {
  submissionId: "2dc515e8-56a9-4a84-a3c1-1fdb66bb2361",
  body: "Is it washable?",
  website: "",
};
const receipt = { state: "pending", reviewId: "r-1", uploadToken: "fixture-only" };
const field = {
  attributeKey: "size",
  label: "Size",
  required: true,
  kind: "single_choice",
  options: ["S", "M"],
};
const product = origin + "/v1/public/pk_forms/products/hat%2Fblue";
const submit = origin + "/v1/pk_forms/reviews";
const upload = submit + "/r-1/media";
const bytes = [255, 216, 0, 255, 217];

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  for (const first of ["current", "missing", "older", "failed", "throwing"]) {
    const page = await browser.newPage({ serviceWorkers: "block" });
    page.setDefaultTimeout(5000);
    const errors = [];
    const calls = [];
    let loads = 0;
    let malformed = false;
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", async (route) => {
      const req = route.request();
      const url = req.url();
      const script = (file) =>
        route.fulfill({ contentType: "application/javascript", path: join(assets, file) });
      if (req.method() === "GET") {
        if (url === origin + "/") return route.fulfill({ contentType: "text/html", body: html });
        if (url === origin + "/assets/" + core) return script(core);
        if (url === origin + "/assets/" + chunk) {
          if (++loads === 1) {
            if (first === "missing") return route.fulfill({ status: 404 });
            if (first === "failed") return route.abort();
            if (first === "throwing")
              return route.fulfill({
                contentType: "application/javascript",
                body: 'window.ArchwayReviewsForms={formActions(){throw new Error("unavailable")}}',
              });
            if (first === "older")
              return route.fulfill({
                contentType: "application/javascript",
                body: "window.ArchwayReviewsForms={openWriteReview(){},openAskQuestion(){},openReport(){}}",
              });
          }
          return script(chunk);
        }
      }
      calls.push(req);
      if (url === product + "/custom-questions")
        return route.fulfill({ json: { questions: [field, { kind: "unknown" }] } });
      if (url === submit) return route.fulfill({ status: 201, json: receipt });
      if (url === product + "/questions")
        return route.fulfill({
          status: 201,
          json: malformed ? {} : { id: "q-1", state: "pending" },
        });
      if (url === upload) return route.fulfill({ status: 201, json: {} });
      errors.push(url);
      return route.abort();
    });
    await page.goto(origin);
    assert.equal(loads, 0);
    const exercise = (blocked) =>
      page.locator("archway-star-badge").evaluate(
        async (el, fixture) => {
          // Chromium's network events can omit Blob bodies. Read a copy without replacing the upload.
          const original = window.fetch;
          let photo;
          window.fetch = (url, init) => {
            if (init?.body instanceof Blob) photo = init.body.arrayBuffer();
            return original.call(window, url, init);
          };
          try {
            const api = el.api;
            const file = new Blob([new Uint8Array(fixture.bytes)], { type: "image/jpeg" });
            const sendPhoto = (r) => api.uploadReviewMedia(r.reviewId, file, r.uploadToken);
            const saved = api.submitReview(fixture.review);
            const results = await Promise.allSettled([
              saved,
              api.customQuestions(fixture.review.productId),
              api.askQuestion(fixture.review.productId, {
                ...fixture.question,
                authorDisplayName: "",
                email: "",
              }),
              fixture.blocked ? sendPhoto(fixture.receipt) : saved.then(sendPhoto),
            ]);
            return {
              states: results.map((r) => r.status),
              receipt: results[0].value,
              fields: results[1].value,
              bytes: photo && Array.from(new Uint8Array(await photo)),
            };
          } finally {
            window.fetch = original;
          }
        },
        { blocked, review, question, receipt, bytes },
      );
    if (first !== "current") {
      const blocked = await Promise.race([
        exercise(true),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error(first + " did not settle")), 5000).unref(),
        ),
      ]);
      assert.deepEqual(blocked.states, Array(4).fill("rejected"));
      assert.equal(loads, 1);
      assert.equal(calls.length, 0);
      if (first === "throwing") await page.evaluate(() => delete window.ArchwayReviewsForms);
    }
    const result = await exercise(false);
    assert.deepEqual(result.states, Array(4).fill("fulfilled"));
    assert.deepEqual(result.receipt, receipt);
    assert.deepEqual(result.fields, [{ ...field, helpText: null }]);
    assert.deepEqual(result.bytes, bytes);
    assert.equal(loads, first === "current" ? 1 : 2);
    assert.equal(calls.length, 4);
    for (const [url, body] of [
      [submit, review],
      [product + "/questions", question],
      [product + "/custom-questions", null],
      [upload, bytes],
    ]) {
      const matches = calls.filter((req) => req.url() === url);
      assert.equal(matches.length, 1, url);
      const req = matches[0];
      const headers = req.headers();
      assert.equal(req.method(), body ? "POST" : "GET");
      assert.equal(headers.accept, "application/json");
      assert.equal(headers["x-upload-token"], url === upload ? receipt.uploadToken : undefined);
      if (url === upload) assert.equal(headers["content-type"], "image/jpeg");
      else if (body) {
        assert.equal(headers["content-type"], "application/json");
        assert.deepEqual(req.postDataJSON(), body);
      } else assert.equal(req.postData(), null);
    }
    if (first === "current") {
      // A second, explicit question with an invalid receipt must fail without a replay.
      malformed = true;
      const status = await page.locator("archway-star-badge").evaluate(
        async (el, payload) => {
          try {
            await el.api.askQuestion("hat/blue", { ...payload, authorDisplayName: "", email: "" });
          } catch (error) {
            return error.status;
          }
        },
        { ...question, submissionId: "84d11236-a255-42ea-bc46-4bdd0c9ec9be" },
      );
      assert.equal(status, 502);
      assert.equal(calls.length, 5);
      assert.equal(loads, 1);
    }
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({ first, loads, requests: calls.length, browser: browser.version() }),
    );
    await page.close();
  }
} finally {
  await browser.close();
}
