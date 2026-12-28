// Exercise the built theme asset and Chromium's actual decoder. No request leaves the fixture.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { widgetTrustLabels } from "../src/index.ts";

const { chromium } = createRequire(import.meta.url)(
  process.env.PLAYWRIGHT_CORE_PATH || "playwright-core",
);
const root = join(import.meta.dirname, "../../../extensions/theme-app-extension");
const clip = readFileSync(join(import.meta.dirname, "../test/fixtures/selection.mp4"));
const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const origin = "https://reviews.example.test";
const manifest = origin + "/stream.m3u8";
const mp4 = origin + "/selection.mp4";
const posterUrl = origin + "/poster.svg";
const review = {
  id: "pick-1",
  subjectKind: "product",
  productId: "hat",
  submittedAt: "2026-01-28T10:00:00.000Z",
  authorName: "Sam",
  body: "The brim folds in the wind.",
  rating: 2,
  verifiedBuyer: true,
  insiderLabel: "Employee of this brand",
  incentiveDisclosed: true,
  incentiveDisclosure: "Received free product in exchange for an honest review",
  replies: [],
  media: [
    { id: "stream", kind: "video", url: manifest, playbackUrl: manifest, posterUrl },
    { id: "clip", kind: "video", url: mp4, posterUrl },
  ],
};
const config = { showPhotos: true, showVerifiedBadge: true, pageSize: 10 };

// Chromium can request just a byte range for metadata or seeking.
function serveClip(route) {
  const range = route.request().headers().range;
  const match = range?.match(/^bytes=(\d+)-(\d*)$/);
  const start = Number(match?.[1] || 0);
  const end = Math.min(Number(match?.[2] || clip.length - 1), clip.length - 1);
  if (range && (!match || start > end)) return route.fulfill({ status: 416 });
  const headers = { "accept-ranges": "bytes" };
  if (range) headers["content-range"] = `bytes ${start}-${end}/${clip.length}`;
  return route.fulfill({
    status: range ? 206 : 200,
    headers,
    contentType: "video/mp4",
    body: clip.subarray(start, end + 1),
  });
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  for (const [store, width, theme] of [
    ["shopify", 320, "dark"],
    ["commerce", 1440, "light"],
  ]) {
    const shopify = store === "shopify";
    const labels = shopify
      ? JSON.parse(readFileSync(join(root, "locales/en.default.json"), "utf8")).archway_reviews
          .widget
      : widgetTrustLabels("en");
    const key = "pk_" + store;
    const settings = JSON.stringify({ publicKey: key, apiOrigin: origin, theme });
    const setup = shopify
      ? `<script type="application/json" id="archway-reviews-config">${settings}</script>`
      : `<script>window.ArchwayReviewsConfig=${settings}</script>`;
    const html = `<!doctype html><html lang="en">
      <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <meta name="color-scheme" content="${theme}">
      <body style="font-family:sans-serif;background:${theme === "dark" ? "#09090b" : "#f8f7f5"}">
      ${setup}<script type="application/json" data-archway-i18n>${JSON.stringify(labels).replaceAll("<", "\\u003c")}</script>
      <archway-featured-reviews theme="${theme}" locale="en"></archway-featured-reviews>
      <script src="/archway-reviews.js"></script>`;

    const page = await browser.newPage({
      viewport: { width, height: 844 },
      colorScheme: theme,
      reducedMotion: "reduce",
      serviceWorkers: "block",
    });
    page.setDefaultTimeout(6000);
    // Exercise the unsupported branch on one fixture. The other uses the real browser
    // capability and, if advertised, a controlled 404. Never patch the MP4 decoder.
    const hlsSupport = await page.evaluate(() =>
      document.createElement("video").canPlayType("application/vnd.apple.mpegurl"),
    );
    if (shopify)
      await page.addInitScript(() => {
        const native = HTMLMediaElement.prototype.canPlayType;
        HTMLMediaElement.prototype.canPlayType = function (mime) {
          return mime === "application/vnd.apple.mpegurl" ? "" : native.call(this, mime);
        };
      });
    let manifestRequests = 0;
    let reads = 0;
    let clipRequests = 0;
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", (route) => {
      const request = route.request();
      const url = request.url();
      if (request.method() === "GET") {
        if (url === origin + "/") return route.fulfill({ contentType: "text/html", body: html });
        if (url === origin + "/archway-reviews.js")
          return route.fulfill({
            contentType: "application/javascript",
            path: join(root, "assets/archway-reviews.js"),
          });
        if (url === `${origin}/v1/${key}/featured-reviews`) {
          reads++;
          return route.fulfill({ json: { selection: "merchant", reviews: [review], config } });
        }
        if (url === posterUrl)
          return route.fulfill({
            contentType: "image/svg+xml",
            body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80"><rect width="80" height="80" fill="#455940"/></svg>',
          });
        if (url === manifest) {
          manifestRequests++;
          return route.fulfill({ status: 404 });
        }
        if (url === mp4) {
          clipRequests++;
          return serveClip(route);
        }
      }
      errors.push(`${request.method()} ${url}`);
      return route.abort();
    });

    await page.goto(origin);

    const thumb = page.locator("archway-featured-reviews [part=media-thumb]").first();
    const dialog = page.getByRole("dialog");
    const checkControls = async (solo = false) => {
      const targets = await dialog
        .locator(
          solo ? "button, video, [part=selection]" : "button, video, [part=media-unavailable]",
        )
        .evaluateAll((els) =>
          els.map((el) => {
            const { left, right, top, bottom } = el.getBoundingClientRect();
            return {
              name: el.getAttribute("aria-label") || el.localName,
              button: el.localName === "button",
              left,
              right,
              top,
              bottom,
            };
          }),
        );
      assert.equal(targets.length, solo ? 3 : 4);
      for (const [index, a] of targets.entries()) {
        const minimum = a.button ? 40 : 1;
        assert.ok(a.right - a.left >= minimum && a.bottom - a.top >= minimum, a.name);
        assert.ok(
          a.left >= 0 && a.top >= 0 && a.right <= page.viewportSize().width && a.bottom <= 844,
        );
        for (const b of targets.slice(index + 1)) {
          assert.ok(
            a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top,
            a.name + " overlaps " + b.name + " at " + page.viewportSize().width + "px",
          );
        }
      }
    };
    const unavailable = dialog.locator("[part=media-unavailable][role=status]");
    const checkDisclosure = async () => {
      for (const [selector, text] of [
        ["[part=selection]", "Selected by the store"],
        ["[part~=badge-insider]", review.insiderLabel],
        ["[part~=badge-incentive]", review.incentiveDisclosure],
        ["[part~=badge-verified]", labels.verified_buyer],
      ]) {
        const label = dialog.locator(selector);
        assert.ok(await label.isVisible(), selector);
        assert.equal(await label.textContent(), text);
      }
    };
    await thumb.focus();
    await page.keyboard.press("Enter");
    await unavailable.waitFor();
    assert.ok(await unavailable.evaluate((el) => el.scrollWidth <= el.clientWidth));
    assert.equal(
      await dialog.evaluate((el) => getComputedStyle(el).backgroundColor),
      theme === "dark" ? "rgb(22, 22, 26)" : "rgb(255, 255, 255)",
    );
    assert.equal(await unavailable.textContent(), "This video is unavailable in this browser.");
    assert.equal(await dialog.locator("video, source").count(), 0);
    await checkDisclosure();
    await checkControls();
    if (out) await page.screenshot({ path: join(out, store + "-unavailable.png") });
    assert.equal(clipRequests, 0);
    assert.equal(manifestRequests > 0, Boolean(!shopify && hlsSupport));
    assert.deepEqual(errors, []);

    await page.keyboard.press("ArrowRight");
    const player = await dialog.locator("video[controls]").elementHandle();
    await page.waitForFunction((v) => v.readyState >= 1 || v.error, player);
    assert.equal(await unavailable.count(), 0);
    assert.equal(await player.evaluate((v) => v.currentSrc), mp4);
    assert.ok(
      await player.evaluate((v) => !v.error && v.paused && !v.autoplay && !v.played.length),
    );
    await player.focus();
    await player.evaluate((v) => {
      const frame = (_, info) => {
        v.dataset.first ??= String(info.mediaTime);
        v.dataset.latest = String(info.mediaTime);
        v.dataset.frames = String(info.presentedFrames);
        if (info.mediaTime - Number(v.dataset.first) < 0.1) v.requestVideoFrameCallback(frame);
      };
      v.requestVideoFrameCallback(frame);
    });
    await page.keyboard.press("Space");
    await page.waitForFunction(
      (v) => !v.paused && Number(v.dataset.latest) - Number(v.dataset.first) >= 0.1,
      player,
    );
    await checkDisclosure();
    await checkControls();
    if (out) await page.screenshot({ path: join(out, store + "-video.png") });
    // Stretch the same clip to exercise a wide source without a second binary fixture.
    const initialWidth = await player.evaluate((v) => v.clientWidth);
    await player.evaluate((v) => (v.width = 1280));
    assert.ok(await player.evaluate((v, w) => v.clientWidth > w, initialWidth));
    await checkControls();
    await page.evaluate(() => (document.documentElement.style.fontSize = "32px"));
    await checkControls();
    await page.evaluate(() => document.documentElement.style.removeProperty("font-size"));
    await player.evaluate((v) => v.removeAttribute("width"));
    // Freeze the media clock so that elapsed playback cannot be counted as seeking.
    await page.keyboard.press("Space");
    await page.waitForFunction((v) => v.paused && !v.seeking, player);
    const before = await player.evaluate((v) => {
      v.addEventListener("seeked", () => (v.dataset.seeked = String(v.currentTime)));
      return v.currentTime;
    });
    // Native controls choose the step. Seek at least one second without assuming a five-second jump.
    let presses = 0;
    let seekSeconds = 0;
    while (presses < 100 && seekSeconds < 1) {
      await page.keyboard.press("ArrowRight");
      presses++;
      const pausedAt = await player.evaluate((v) => {
        if (!v.paused || !v.isConnected) throw new Error("Left the paused clip");
        return v.currentTime;
      });
      seekSeconds = pausedAt - before;
    }
    await page.waitForFunction(
      ({ v, start }) => !v.seeking && Number(v.dataset.seeked) >= start + 1,
      { v: player, start: before },
    );
    const { first, latest, frames, seeked } = await player.evaluate((v) => ({ ...v.dataset }));
    assert.ok(Number(frames) >= 2 && Number(seeked) >= before + 1);
    await page.keyboard.press("Space");
    await page.waitForFunction((v) => !v.paused, player);
    assert.ok(
      await player.evaluate(
        (v) => v.isConnected && !v.paused && v.getRootNode().activeElement === v,
      ),
    );
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    await page.waitForFunction((v) => !v.isConnected && v.paused, player);
    assert.ok(await thumb.evaluate((el) => el.getRootNode().activeElement === el));
    // Inject a terminal error after playback on a freshly opened, focused video.
    const clipThumb = page.locator("archway-featured-reviews [part=media-thumb]").nth(1);
    await clipThumb.focus();
    await page.keyboard.press("Enter");
    const reopened = dialog.locator("video");
    await reopened.focus();
    await reopened.dispatchEvent("error");
    await unavailable.waitFor();
    const close = dialog.getByRole("button", { name: "Close", exact: true });
    assert.ok(await close.evaluate((el) => el.getRootNode().activeElement === el));
    await checkDisclosure();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    assert.ok(await clipThumb.evaluate((el) => el.getRootNode().activeElement === el));
    // A single item has no counter above the selection label. Keep it clear of Close
    // in the narrowest desktop sidebar, including a mirrored layout.
    await page.setViewportSize({ width: 761, height: 844 });
    await page.evaluate(
      ({ review: item, dir }) => {
        document.documentElement.dir = dir;
        window.ArchwayReviews.openLightbox([{ review: item, media: item.media[1] }], 0, {
          selection:
            dir === "rtl"
              ? "اختيارات المتجر من مراجعات العملاء"
              : "Reviews selected by the store team",
        });
      },
      {
        review: { ...review, reviewerAttributes: [], incentiveText: review.incentiveDisclosure },
        dir: shopify ? "rtl" : "ltr",
      },
    );
    await dialog.locator("video").waitFor();
    await checkControls(true);
    if (out) await page.screenshot({ path: join(out, store + "-solo.png") });
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    assert.equal(reads, 1);
    assert.ok(clipRequests > 0);
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({
        store,
        width,
        theme,
        browser: browser.version(),
        reads,
        clipRequests,
        manifestRequests,
        hlsSupport,
        simulateNoHls: shopify,
        frames: Number(frames),
        progress: Number(latest) - Number(first),
        presses,
        seekSeconds: Number(seeked) - before,
        unavailable: true,
        disclosures: true,
        keyboard: true,
        pausedOnClose: true,
        errorFocus: true,
        separateControls: true,
        soloDirection: shopify ? "rtl" : "ltr",
        focusReturned: true,
      }),
    );
    await page.close();
  }
} finally {
  await browser.close();
}
