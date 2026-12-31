// Exercise the shipped scripts, theme dictionaries and the headless configuration offline.
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createMockApi } from "../src/elements/mock-api.ts";

const { chromium } = createRequire(import.meta.url)(
  process.env.PLAYWRIGHT_CORE_PATH || "playwright-core",
);
const extension = join(import.meta.dirname, "../../../extensions/theme-app-extension");
const origin = "http://127.0.0.1:18899";
const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const publicKey = "demo";
const email = "private@example.org";
const name = "$&<b>Ada</b>";
const submittedAt = "2025-04-22T01:12:00Z";
const questions = [
  {
    id: "unnamed",
    body: "Which colours?",
    authorDisplayName: null,
    submittedAt,
    answers: [
      { body: "Green", authorKind: "merchant" },
      { body: "Blue", authorKind: "verified_buyer", authorDisplayName: " " },
    ],
  },
  { id: "named", body: "Is it cotton?", authorDisplayName: name, answers: [] },
];
const focused = (locator) => locator.evaluate((el) => el.getRootNode().activeElement === el);
async function descriptions(control, expected) {
  const actual = await control.evaluate((el) =>
    el
      .getAttribute("aria-describedby")
      ?.split(" ")
      .map((id) => el.getRootNode().getElementById(id)?.textContent),
  );
  assert.deepEqual(actual, expected);
}

async function verify(page, host, locale, strings, width, theme) {
  const api = createMockApi({ publicKey, reviews: [], questions: { hat: questions } });
  const config = JSON.stringify({ publicKey, apiOrigin: origin });
  const setup =
    host === "shopify"
      ? '<script type="application/json" id="archway-reviews-config">' + config + "</script>"
      : "<script>window.ArchwayReviewsConfig=" + config + "</script>";
  const direction = ["ar", "he"].includes(locale) ? "rtl" : "ltr";
  const html = `<!doctype html><html lang="${host === "commerce" ? "en-US" : locale}" dir="${direction}"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="${theme}">
    <body style="font-family:sans-serif">${setup}
    <script type="application/json" data-archway-i18n>${JSON.stringify(strings).replaceAll("<", "\\u003c")}</script>
    <archway-reviews locale="${host === "commerce" ? locale.replace("-", "_") : ""}" product-id="hat" theme="${theme}" show-qa="true" show-ai-summary="false" show-attributes="false" show-group="false" show-topics="false" telemetry="false"></archway-reviews>
    <script src="/archway-reviews.js"></script>`;
  const errors = [];
  const attempts = [];
  page.on("pageerror", (error) => errors.push(error.message));
  let forms = 0;
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (url.origin === origin && request.method() === "GET") {
      if (path === "/") return route.fulfill({ contentType: "text/html", body: html });
      if (["/archway-reviews.js", "/archway-reviews-forms.js"].includes(path)) {
        if (path.endsWith("-forms.js")) forms++;
        return route.fulfill({
          contentType: "application/javascript",
          path: join(extension, "assets", path),
        });
      }
      const res = await api.fetch(url.href);
      if (res.ok) return route.fulfill({ contentType: "application/json", body: await res.text() });
    }
    if (
      url.origin === origin &&
      request.method() === "POST" &&
      path === "/v1/public/demo/products/hat/questions"
    ) {
      attempts.push(request.postDataJSON());
      if (attempts.length === 1)
        return route.fulfill({ status: 422, json: { error: "invalid_content" } });
      if (attempts.length === 2)
        return route.fulfill({ status: 503, json: { error: "unavailable" } });
      const res = await api.fetch(url.href, { method: "POST", body: request.postData() });
      return route.fulfill({ status: res.status, json: await res.json() });
    }
    errors.push(request.method() + " " + path);
    return route.abort();
  });
  await page.goto(origin);
  const widget = page.locator("archway-reviews");
  await widget.evaluate((el) => {
    window.events = [];
    el.addEventListener("archway:question-submitted", (e) => window.events.push(e.detail));
  });
  await widget.locator(".ar-hub[role=region] > .ar-box").waitFor();
  await widget.locator("#ar-panel-qa[role=region]").waitFor();
  const panel = widget.locator("#ar-panel-qa");
  const first = panel.locator("#question-unnamed");
  await first.waitFor();
  assert.equal(await first.locator("h3").evaluate((el) => getComputedStyle(el).direction), "ltr");
  assert.equal(await panel.evaluate((el) => getComputedStyle(el).direction), direction);
  const date = await page.evaluate(
    ([iso, lang]) =>
      new Date(iso).toLocaleDateString(lang, {
        dateStyle: "medium",
        timeZone: "UTC",
      }),
    [submittedAt, locale],
  );
  assert.equal(
    await first.locator(":scope > p").textContent(),
    strings.qa_asked.replace("{name}", strings.qa_anonymous) +
      " " +
      strings.qa_date.replace("{date}", date),
  );
  assert.deepEqual(await first.locator("strong").allTextContents(), [
    strings.qa_store,
    strings.qa_anonymous,
  ]);
  const named = panel.locator("#question-named");
  assert.equal(await named.locator("b").count(), 0);
  assert.equal(await named.locator("bdi").textContent(), name);
  assert.equal(
    await first
      .locator(".ar-ans")
      .first()
      .evaluate((el) => getComputedStyle(el).paddingInlineStart),
    "16px",
  );
  assert.deepEqual(await named.locator("p").allTextContents(), [
    strings.qa_asked.replace("{name}", () => name),
    strings.qa_unanswered,
  ]);
  const toggle = panel.getByRole("button", { name: strings.ask_question, exact: true });
  assert.equal(forms, 0);
  await toggle.press("Enter");
  const form = panel.getByRole("form", { name: strings.ask_question });
  const field = (label) => form.getByRole("textbox", { name: label, exact: true });
  const question = field(strings.qa_body);
  const display = field(strings.qa_name);
  const address = field(strings.qa_email);
  const send = form.getByRole("button", { name: strings.qa_submit });
  await question.waitFor();
  assert.equal(forms, 1);
  assert(await focused(question));
  await descriptions(question, [strings.qa_public_hint]);
  await descriptions(display, [strings.qa_name_hint]);
  await descriptions(address, [strings.qa_email_hint]);
  await send.press("Enter");
  assert(await focused(question));
  await descriptions(question, [strings.qa_required, strings.qa_public_hint]);
  await question.fill("Short");
  await page.keyboard.press("Tab");
  assert(await focused(display));
  await page.keyboard.press("Tab");
  assert(await focused(address));
  await address.fill("invalid");
  await page.keyboard.press("Enter");
  await descriptions(question, [strings.qa_short.replace("{min}", "8"), strings.qa_public_hint]);
  await descriptions(address, [strings.qa_email_error, strings.qa_email_hint]);
  const body = "Is the fabric waterproof?";
  const draft = "Is the fabric\nwaterproof?";
  await question.fill(draft);
  await send.press("Enter");
  await descriptions(question, [strings.qa_public_hint]);
  assert(await focused(address));
  assert.equal(attempts.length, 0);
  assert.equal(await display.getAttribute("maxlength"), "100");
  await display.fill(email);
  await address.fill(email);
  await page.keyboard.press("Enter");
  await form.getByRole("alert").filter({ hasText: strings.qa_invalid }).waitFor();
  assert.equal(await question.inputValue(), draft);
  assert.deepEqual(await page.evaluate(() => window.events), []);
  await display.fill("");
  await send.press("Enter");
  await form.getByRole("alert").filter({ hasText: strings.qa_retry }).waitFor();
  await descriptions(address, [strings.qa_email_hint]);
  assert.equal(await address.inputValue(), email);
  assert.equal(await display.inputValue(), "");
  assert.deepEqual(await page.evaluate(() => window.events), []);
  assert.equal(
    await panel.evaluate(
      (el) =>
        el.scrollWidth <= el.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth,
    ),
    true,
    "Q&A must fit the page",
  );
  if (out)
    await page.screenshot({
      path: join(out, [host, locale, width, theme].join("-") + ".png"),
      fullPage: true,
    });
  await send.press("Enter");
  await panel.getByRole("status").filter({ hasText: strings.qa_received }).waitFor();
  assert(await focused(toggle));
  const submissionId = attempts[0].submissionId;
  assert.match(submissionId, /^[a-f0-9-]{36}$/);
  const payload = { body, email, submissionId, website: "" };
  assert.deepEqual(attempts, [{ ...payload, authorDisplayName: email }, payload, payload]);
  assert.deepEqual(api.submittedQuestions, [{ ...payload, productId: "hat" }]);
  assert.deepEqual(await page.evaluate(() => window.events), [{ productId: "hat" }]);
  const text = await panel.innerText();
  for (const value of [body, submissionId, email]) assert(!text.includes(value));
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      host,
      locale,
      width,
      theme,
      direction,
      forms,
      attempts: attempts.length,
      pending: 1,
      keyboard: true,
    }),
  );
}

const locales = join(extension, "locales");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  for (const file of readdirSync(locales)
    .filter((entry) => entry.endsWith(".json") && !entry.endsWith(".schema.json"))
    .toSorted()) {
    const locale = file.split(".")[0];
    const strings = JSON.parse(readFileSync(join(locales, file), "utf8")).archway_reviews.widget;
    for (const host of ["shopify", "commerce"]) {
      const cases = [
        [320, "dark"],
        [1440, "light"],
      ];
      if (["ar", "en", "es"].includes(locale))
        cases.push([390, "dark"], [390, "light"], [320, "light"], [1440, "dark"]);
      for (const [width, theme] of cases) {
        const page = await browser.newPage({
          viewport: { width, height: 840 },
          colorScheme: theme,
          serviceWorkers: "block",
        });
        page.setDefaultTimeout(8000);
        try {
          await verify(page, host, locale, strings, width, theme);
        } catch (error) {
          console.error({ host, locale, width, theme });
          throw error;
        } finally {
          await page.close();
        }
      }
    }
  }
} finally {
  await browser.close();
}
