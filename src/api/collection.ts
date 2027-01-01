import { unavailableReviewLink } from "./unavailable-review-link.ts";
import { createHash } from "node:crypto";
import { allowsCapability, type GetEntitlements } from "../domain/billing.ts";
import { ReviewError } from "../domain/errors.ts";
import {
  isRatingGatedCopy,
  safeIncentiveDisclosureForReward,
} from "../domain/incentive-disclosure.ts";
import { hasControlChars } from "../domain/content.ts";
import {
  FORM_STRINGS,
  formatMessage,
  formatPlural,
  localeDirection,
  negotiateLocale,
  normalizeLanguageTag,
  type FormStrings,
  type Locale,
} from "../domain/locales.ts";
import { serializeSafeJsonLd } from "../domain/rich-snippets.ts";
import {
  DEFAULT_EMAIL_TEMPLATE,
  PREVIEW_COLLECT_PATH,
  SAMPLE_EMAIL_ITEMS,
  contrastText,
  escapeHtml,
  isEmailAccentColor,
  safeHttpsUrl,
} from "../domain/email-template.ts";
import {
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_REVIEW,
  MAX_VIDEO_BYTES,
  MAX_VIDEOS_PER_REVIEW,
  detectMediaKind,
  type AllowedImageMime,
  type AllowedVideoMime,
} from "../domain/media-upload.ts";
import { isRecord } from "../domain/policy.ts";
import type {
  CollectionFormQuestion,
  CollectionFormView,
  CollectionService,
  OnsiteVerificationOutcome,
} from "../service/collection.ts";
import type { QaAndAiService } from "../service/qa-and-ai.ts";
import type { RequestService } from "../service/requests.ts";
import { decodePathSegment } from "./admin-moderation.ts";
import { isUuid } from "../domain/uuid.ts";
import { isPublicKeySyntax } from "./path.ts";
import {
  clientIpFromRequest,
  keyedRateLimiter,
  keyedRateLimiterAll,
  publicWriteIpLimiter,
  rateLimitedResponse,
  rateLimiterFor,
  type SharedRateLimit,
} from "./rate-limit.ts";

export interface CollectionHandlerDeps {
  readonly collection: CollectionService;
  readonly requests: Pick<RequestService, "handleOneClickUnsubscribe">;
  readonly qaAndAi?: Pick<QaAndAiService, "answerQuestion">;
  /** Max public on-site review posts per IP+shop per 60s window. Default 10. */
  readonly publicRateLimitPerMinute?: number;
  /** Max public on-site review posts per IP per 60s window, counted first. Default 30. 0 disables. */
  readonly publicIpRateLimitPerMinute?: number;
  /** Looks up an active tenant, so the per-shop budget is keyed on a real tenant id. */
  readonly resolveActiveTenant?: (
    publicKey: string,
  ) => Promise<{ readonly id: string } | undefined>;
  /** Holds the public review limit across worker processes. Default: this process only. */
  readonly sharedRateLimit?: SharedRateLimit;
  /** Max media uploads per client IP per minute. Default 30. 0 disables. */
  readonly mediaUploadPerIpPerMinute?: number;
  /** Max media uploads per collection link per minute. Default 20. 0 disables. */
  readonly mediaUploadPerLinkPerMinute?: number;
  readonly onHoneypotHit?: (meta: { readonly publicKey: string; readonly ip: string }) => void;
  readonly canUploadVideo?: (tenantId: string) => Promise<boolean>;
  readonly getEntitlements?: GetEntitlements;
}

const NO_REFERRER_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
} as const;

function respond(status: number, body: unknown, commandId?: string): Response {
  const headers = commandId
    ? { ...NO_REFERRER_HEADERS, "idempotency-key": commandId }
    : NO_REFERRER_HEADERS;
  return new Response(JSON.stringify(body), { status, headers });
}

const HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
} as const;

interface HtmlPage {
  readonly html: string;
  readonly csp: string;
}

function htmlResponse(status: number, page: HtmlPage): Response {
  return new Response(page.html, {
    status,
    headers: { ...HTML_HEADERS, "content-security-policy": page.csp },
  });
}

/** A browser navigation or form post, not an API caller asking for JSON. */
function wantsHtml(request: Request): boolean {
  const accept = request.headers.get("accept") ?? "";
  return /\btext\/html\b/i.test(accept) && !/^\s*application\/json\b/i.test(accept);
}

function cspHash(source: string): string {
  return `'sha256-${createHash("sha256").update(source, "utf8").digest("base64")}'`;
}

const IMAGE_TYPES: readonly AllowedImageMime[] = ["image/jpeg", "image/png", "image/webp"];
const VIDEO_TYPES: readonly AllowedVideoMime[] = ["video/mp4", "video/webm", "video/quicktime"];
const STAR_COUNT = 5;
const PAGE_FONT = `-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif`;

/** Fills stars 1..n for the value the script writes to `data-show` (hover, else the checked one). */
const STAR_FILL_RULES = Array.from(
  { length: STAR_COUNT },
  (_, i) => `.stars[data-show="${i + 1}"] .star-row label:nth-of-type(-n+${i + 1})`,
).join(",");

/** Static. Each response prepends a `:root` rule with the merchant accent, then hashes the whole. */
const FORM_STYLE = `
*,*::before,*::after{box-sizing:border-box}
[hidden]{display:none!important}
:root{--ink:#1C1917;--body:#44403C;--muted:#69635F;--line:#E7E5E4;--canvas:#F5F5F4;--surface:#FFFFFF;--subtle:#FAFAF9;--edge:#88827E;--selection:var(--selection-light);--star:var(--ink);--danger:#B91C1C;--ok:#15803D;color-scheme:light}
@media (prefers-color-scheme:dark){
  :root{color-scheme:dark;--ink:#FAFAF9;--body:#D4D4D8;--muted:#A1A1AA;--line:rgb(250 250 249 / .1);--canvas:#09090B;--surface:#16161A;--subtle:#1C1C21;--edge:#70707A;--selection:var(--selection-dark);--star:var(--ink);--danger:#FCA5A5;--ok:#86EFAC}
}
body{margin:0;background:var(--surface);color:var(--ink);font:14px/1.43 "Instrument Sans",${PAGE_FONT};-webkit-text-size-adjust:100%}
.wrap{max-width:592px;margin:0 auto;padding:16px 16px 48px}
.brand{display:flex;align-items:center;gap:20px;min-height:64px;padding:12px 6%;border-bottom:1px solid var(--line);background:var(--surface)}
.brand>:first-child{margin-inline-end:auto;overflow-wrap:anywhere;min-width:0}
.brand a,.brand button{color:var(--body);font:inherit;text-decoration:none;border:0;background:none;cursor:pointer;padding:4px 0}
.brand a:hover,.brand button:hover{text-decoration:underline}
#review-help{inset:70px 5% auto auto;margin:0;width:min(340px,90%);padding:16px;border-radius:10px;border:1px solid var(--line);background:var(--surface);color:var(--ink);font-size:14px}
#review-help p{margin:4px 0}
.brand img{display:block;height:40px;width:auto;max-width:min(200px,45vw);object-fit:contain}
.brand span{font-size:14px;font-weight:600}
.panel{min-width:0}
h1,h2{font-size:24px;font-weight:600;letter-spacing:-.025em;line-height:1.25;margin:0 0 4px}
.lede{margin:0 0 20px;color:var(--body)}
.banner strong{font-weight:600;color:var(--ink)}
.banner svg{flex:none;margin-top:2px;color:light-dark(#92400E,#FBBF24)}
.banner{display:flex;gap:8px;line-height:18px;margin:24px 0;padding:9px 12px;border:1px solid var(--line);border-radius:6px;background:var(--subtle);color:var(--body);font-size:13px}
fieldset{min-width:0;margin:0 0 20px;padding:0;border:0}
legend,.label{display:block;margin:0 0 8px;padding:0;font-size:13px;font-weight:500}
.opt{font-weight:400;color:var(--muted)}
.vh{position:absolute!important;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
.products{display:grid;gap:8px}
.product:not(:has(input:checked)){display:none}
.pbox{display:flex;align-items:center;gap:12px;padding:8px 12px;border:1px solid var(--line);border-radius:8px}
.products select{width:100%;height:auto;padding:0 10px;border:1px solid var(--edge);border-radius:6px;background:var(--surface);color:inherit;font:inherit}
.products option{padding:6px 0}
.products label{margin-top:12px;font-size:13px;font-weight:500}
.thumb{flex:none;width:40px;height:40px;border-radius:8px;object-fit:cover;background:var(--canvas)}
.thumb-empty{display:flex;align-items:center;justify-content:center;color:var(--muted);font-size:20px;font-weight:600}
.ptitle{flex:1;min-width:0;font-weight:600;overflow-wrap:anywhere}
.done{flex:none;color:var(--ok);font-size:13px;font-weight:600;white-space:nowrap}
.star-row{display:flex;gap:2px}
.star-row label{display:grid;place-items:center;width:44px;height:44px;color:var(--muted);cursor:pointer;user-select:none;-webkit-user-select:none;transition:transform .1s}
.star-row label:hover{transform:scale(1.08)}
.star-row svg{fill:var(--star-fill,none);stroke:currentColor;stroke-linejoin:round;stroke-width:1.5}
.star-row input:focus-visible+label{outline:2px solid var(--ink);outline-offset:2px;border-radius:6px}
${STAR_FILL_RULES}{color:var(--star);--star-fill:currentColor}
.caption{min-height:1.5em;margin:4px 0 0;color:var(--body);font-size:13px}
.field{margin:0 0 20px}
.field input[type=text],.field textarea{display:block;width:100%;padding:7px 10px;border:1px solid var(--edge);border-radius:6px;background:var(--surface);color:inherit;font:inherit}
.field input[type=text]:focus,.field textarea:focus{border-color:var(--selection);outline:2px solid var(--ink);outline-offset:2px}
.field textarea{min-height:80px;resize:vertical}
.field textarea::placeholder{color:var(--muted);opacity:1}
.writing-tools{display:flex;gap:8px;align-items:center;justify-content:space-between}
#writing-toggle{min-height:44px;padding:6px 0;border:0;background:none;color:var(--ink);font:inherit;font-size:14px;font-weight:600;text-align:start;text-decoration:underline;text-underline-offset:3px;cursor:pointer}
#writing-toggle:focus-visible{outline:2px solid var(--ink);outline-offset:2px}
#writing-prompt{margin:0;padding:10px 12px;border-inline-start:3px solid var(--selection);background:var(--subtle);color:var(--body);font-size:15px;overflow-wrap:anywhere}
#writing-prompt bdi{display:block;text-align:match-parent;font-weight:600}
.count{display:block;white-space:nowrap;color:var(--muted);font-size:13px;direction:ltr;text-align:right}
[dir=rtl] .count{text-align:left}
.cq .hint{margin:0 0 8px}
.scale{display:flex;gap:6px}
.scale label{flex:1;min-width:44px;padding:10px 0;border:1.5px solid var(--edge);border-radius:10px;background:var(--surface);text-align:center;font-weight:600;cursor:pointer}
.scale input:checked+label{border-color:var(--selection);box-shadow:0 0 0 1px var(--selection)}
.scale input:focus-visible+label{outline:2px solid var(--ink);outline-offset:2px}
.scale-ends{display:flex;justify-content:space-between;gap:8px;margin-top:4px;color:var(--muted);font-size:13px}
.choices{display:grid;gap:8px}
.choice{display:flex;align-items:center;gap:10px;min-height:44px;padding:8px 12px;border:1.5px solid var(--edge);border-radius:10px;background:var(--surface);cursor:pointer;overflow-wrap:anywhere}
.choice input{flex:none;width:20px;height:20px;margin:0;accent-color:var(--selection)}
.choice input:disabled+span{color:var(--muted)}
.drop{padding:20px 16px;border:1px solid var(--edge);border-radius:8px;background:var(--surface);color:var(--ink);text-align:center}
.drop[data-over="1"]{border-color:var(--selection);background:var(--surface)}
.drop p{margin:0}
.pick{display:inline-block;margin-top:10px;padding:10px 18px;border:1px solid var(--line);border-radius:6px;background:var(--surface);color:var(--ink);font-size:13px;font-weight:500;cursor:pointer}
#media-input:focus-visible+.pick{outline:2px solid var(--ink);outline-offset:2px}
.hint{margin:8px 0 0;color:var(--muted);font-size:13px}
.err{margin:8px 0 0;color:var(--danger);font-size:14px}
.media-list{display:grid;grid-template-columns:repeat(auto-fill,minmax(96px,1fr));gap:8px;margin:12px 0 0;padding:0;list-style:none}
.media-list:empty{display:none}
.media-list li{position:relative;min-width:0;overflow:hidden;border:1px solid var(--line);border-radius:10px;background:var(--canvas)}
.media-list img,.media-list video{display:block;width:100%;aspect-ratio:1;object-fit:cover}
.media-list li span{display:block;padding:4px;font-size:13px;line-height:18px;overflow-wrap:anywhere}
.media-list li span::before{content:"✓";color:var(--ok);margin-inline-end:4px}
.rm{position:absolute;inset-block-start:4px;inset-inline-end:4px;width:28px;height:28px;padding:0;border:0;border-radius:50%;background:rgba(0,0,0,.65);color:#FFFFFF;font-size:18px;line-height:28px;cursor:pointer}
.rm:focus-visible{outline:2px solid var(--ink);outline-offset:1px}
.reward{margin:0 0 16px;padding:12px 14px;border:1px solid var(--line);border-radius:12px;background:var(--subtle);color:var(--body);font-size:13px}
.reward strong{display:block;font-weight:500;color:var(--ink)}
.reward p{margin:4px 0 0}
.submit{display:block;width:100%;padding:10px 16px;border:0;border-radius:6px;background:var(--accent);color:var(--accent-ink);font:inherit;font-size:13px;font-weight:500;cursor:pointer}
#retry-btn{background:var(--ink);color:var(--surface)}
#retry-btn:not([hidden]) + #check-btn{margin-top:8px;background:var(--surface);color:var(--ink);border:1px solid var(--line)}
.submit:disabled{opacity:.55;cursor:not-allowed}
.submit:focus-visible{outline:2px solid var(--ink);outline-offset:2px}
#status.banner::before{content:"⚠";color:var(--danger);align-self:center}
.status:empty{margin:0;min-height:0}
.status{min-height:1.5em;margin:12px 0 0;font-size:15px}
[data-tone="error"]:not(.banner){color:var(--danger)}
[data-tone="ok"]{color:var(--ok)}
.done-view{text-align:center;margin:8vh auto 0;max-width:420px}
.done-view .lede{margin-bottom:8px}
.done-view:focus{outline:none}
#all-done::before{content:"";display:inline-block;width:8px;height:8px;margin-inline-end:8px;border-radius:50%;background:var(--ok)}
#uploads .failed{padding:12px;border:1px solid var(--line);background:var(--subtle);border-radius:8px}
.failed [data-tone=error]{color:var(--body);order:-1}
.failed [data-tone=error]::before{content:"⚠";color:var(--danger);margin-inline-end:8px;font-weight:700}
.uploads{margin:10px 0;padding:0;list-style:none;text-align:start}
.uploads li{display:grid;gap:4px;padding:6px 0;border-top:1px solid var(--line);font-size:13px;line-height:18px;overflow-wrap:anywhere}
.uploads progress+span:not([data-tone]){color:var(--muted)}
.uploads progress{width:100%;height:8px;accent-color:var(--selection)}
.note{margin:8px 0 0;color:var(--body);font-size:14px}
.done-view .submit{margin:12px auto 0;width:auto;max-width:100%}
@media (min-width:600px){.wrap{padding-top:48px}}
#review-form[data-preview="1"] .submit:disabled{border:1px solid var(--line);background:var(--surface);color:var(--ink);opacity:.55}
.phone-pick{display:none}
.products select:focus-visible{outline:2px solid var(--ink);outline-offset:2px}
@media (max-width:640px){
  .field,fieldset{margin-bottom:12px}
  .field textarea{height:88px}
  .products option{padding:6px 0}
.products label{margin-top:0}
  input,.field input[type=text],.field textarea,.products select{font-size:16px}
  button,.pick,.scale label,.products select{min-height:44px}
  .rm{width:44px}
}
@media (max-width:420px){
  .drop{padding:0;border:0;background:none}
  .drop>p:first-child,.desktop-pick{display:none}
  .phone-pick{display:inline}
  .pick{display:block;width:100%;margin:0 0 6px;border:1px solid var(--line);border-radius:6px}
  h1,h2{font-size:18px}
}
@media (prefers-reduced-motion:reduce){.star-row label{transition:none}}
`;

/**
 * Static, so its hash is fixed. Per-page values come from `data-` attributes only. Sends the review,
 * then uploads each picked file in order; a failed upload never hides that the review was sent.
 */
const FORM_SCRIPT = `(function () {
  "use strict";
  var form = document.getElementById("review-form");
  if (!form) return;
  function byId(id) { return document.getElementById(id); }
  function each(list, fn) { Array.prototype.forEach.call(list, fn); }
  var cfg = form.dataset;
  var stars = byId("stars");
  var caption = byId("rating-caption");
  var starLabels = stars.querySelectorAll("label");
  var ratings = form.querySelectorAll('input[name="rating"]');
  var products = Array.prototype.slice.call(form.querySelectorAll('input[name="productId"]'));
  var headline = byId("headline");
  var body = byId("body");
  var count = byId("body-count");
  var displayName = byId("display-name");
  var status = byId("status");
  var retryBtn = byId("retry-btn");
  var fileInput = byId("media-input");
  var drop = byId("drop");
  var mediaList = byId("media-list");
  var mediaError = byId("media-error");
  var formView = byId("form-view");
  var doneView = byId("done-view");
  var uploads = byId("uploads");
  var filesOnly = byId("files-only");
  var attachBtn = byId("attach-btn");
  var laterUploads = byId("later-uploads");
  var nextBtn = byId("next-btn");
  var checkBtn = byId("check-btn");
  var nextTitle = byId("next-title");
  var allDone = byId("all-done");
  var rewardBanner = form.querySelector(".reward");
  var rewardMediaNote = byId("reward-media-note");
  var rewardSentNote = byId("reward-sent-note");
  var accepted = fileInput.accept.split(",");
  var limits = {
    image: { count: Number(cfg.maxImages), bytes: Number(cfg.maxImageBytes) },
    video: { count: Number(cfg.maxVideos), bytes: Number(cfg.maxVideoBytes) }
  };
  // Every shopper-facing message comes from the page's JSON blob, in the page language.
  var msg = JSON.parse(byId("form-i18n").textContent);
  var SUBMIT_ERRORS = msg.submitErrors;
  var UPLOAD_ERRORS = msg.uploadErrors;
  var ANSWER_ERRORS = msg.answerErrors;
  var questions = Array.prototype.slice.call(form.querySelectorAll(".cq"));
  function fmt(text, values) {
    Object.keys(values).forEach(function (key) { text = text.split("{" + key + "}").join(values[key]); });
    return text;
  }
  var picked = [];
  var reviewed = Object.create(null);
  // Persist only an opaque scope and command ID in this navigation entry, before dispatch.
  // A reload may race the commit. Missing confirmation must never trigger a second POST.
  var unconfirmed = new Map();
  function saveAttempt(product, id) {
    var state = Object.assign({}, history.state);
    var attempts = Object.assign({}, state.reviewAttempts);
    if (id) attempts[product.dataset.scope] = id;
    else delete attempts[product.dataset.scope];
    state.reviewAttempts = attempts;
    history.replaceState(state, "");
  }
  function clearAttempt(product) {
    unconfirmed.delete(product);
    // A blocked history update can only leave a stale, read-only check on reload.
    try { saveAttempt(product, null); } catch {}
  }
  var drafts = new Map();
  var currentProduct = selectedProduct();
  var menu = byId("other-items");
  if (menu) menu.addEventListener("change", function () {
    var product = products[menu.selectedIndex];
    if (product && product !== currentProduct) product.click();
  });
  var busy = false;
  products.forEach(function (p) { if (p.dataset.reviewed === "1") reviewed[p.value] = true; });

  function say(text, tone) {
    status.dataset.tone = tone || "";
    status.className = tone === "error" ? "banner" : "status";
    status.textContent = text;
    if (text === SUBMIT_ERRORS[0]) {
      var lead = document.createElement("strong");
      var message = document.createElement("span");
      var end = text.search(/[.。！？!?]/);
      lead.textContent = end < 0 ? text : text.slice(0, end + 1);
      message.append(lead, text.slice(lead.textContent.length));
      status.replaceChildren(message);
    }
  }
  function checked(list) {
    for (var i = 0; i < list.length; i++) if (list[i].checked) return list[i];
    return null;
  }
  function rating() { var r = checked(ratings); return r ? Number(r.value) : 0; }
  function showStars(n) {
    stars.dataset.show = n ? String(n) : "";
    caption.textContent = n ? starLabels[n - 1].dataset.caption : caption.dataset.empty;
  }
  each(ratings, function (input) {
    input.addEventListener("change", function () { showStars(rating()); });
  });
  each(starLabels, function (label, i) {
    label.addEventListener("mouseenter", function () { showStars(i + 1); });
  });
  byId("star-row").addEventListener("mouseleave", function () { showStars(rating()); });
  showStars(rating());

  function updateCount() { count.textContent = body.value.length + " / " + body.maxLength; }
  body.addEventListener("input", updateCount);
  updateCount();

  // Offer one question on request. Keep it stable as the shopper writes.
  var writingButton = byId("writing-toggle");
  var writingPrompt = byId("writing-prompt");
  var writingIdea = "";
  function showIdea(idea) {
    writingIdea = idea;
    writingButton.hidden = body.readOnly || !currentProduct;
    var question = writingButton.hidden ? "" : idea;
    writingButton.textContent = question ? msg.writing.skip : msg.writing.show;
    writingButton.setAttribute("aria-expanded", String(Boolean(question)));
    writingPrompt.hidden = !question;
    byId("writing-product").textContent = question ? currentProduct.dataset.title : "";
    byId("writing-question").textContent = question;
    body.setAttribute("aria-describedby", question ? "body-count writing-prompt" : "body-count");
  }
  writingButton.addEventListener("click", function () {
    if (!writingPrompt.hidden) {
      showIdea("");
      body.focus();
      return;
    }
    var draft = (headline.value + " " + body.value).toLocaleLowerCase(document.documentElement.lang);
    var mentionsTime = msg.writing.durationTerms.some(function (term) { return draft.includes(term); });
    showIdea(draft.trim() && !mentionsTime ? msg.writing.duration : msg.writing.feature);
  });
  showIdea("");

  function megabytes(bytes) { return Math.round(bytes / 1048576) + " MB"; }
  function kindOf(file) {
    if (file.type.indexOf("video/") === 0) return "video";
    if (file.type.indexOf("image/") === 0) return "image";
    return null;
  }
  function countOf(kind) {
    return picked.filter(function (m) { return m.kind === kind; }).length;
  }
  function addFiles(list) {
    if (fileInput.disabled) return;
    var problems = [];
    function note(text) { if (problems.indexOf(text) < 0) problems.push(text); }
    each(list, function (file) {
      var kind = kindOf(file);
      var limit = kind ? limits[kind] : null;
      if (kind === "video" && limit.count === 0) note(msg.photosOnly);
      else if (!limit || accepted.indexOf(file.type) < 0) note(fmt(msg.unsupportedType, { name: file.name }));
      else if (file.size > limit.bytes) note(fmt(msg.tooLarge, { name: file.name, size: megabytes(limit.bytes) }));
      else if (countOf(kind) >= limit.count) note(kind === "video" ? msg.limitVideos : msg.limitPhotos);
      else picked.push({ file: file, kind: kind, url: URL.createObjectURL(file) });
    });
    mediaError.textContent = problems.join(" ");
    mediaError.hidden = problems.length === 0;
    renderMedia();
  }
  function renderMedia() {
    attachBtn.disabled = busy || picked.length === 0;
    mediaList.textContent = "";
    picked.forEach(function (m, i) {
      var li = document.createElement("li");
      var preview = document.createElement(m.kind === "video" ? "video" : "img");
      preview.src = m.url;
      if (m.kind === "video") {
        preview.muted = true;
        preview.playsInline = true;
        preview.preload = "metadata";
        preview.controls = true;
      } else {
        preview.alt = "";
      }
      var remove = document.createElement("button");
      remove.type = "button";
      remove.className = "rm";
      remove.textContent = "\\u00d7";
      remove.setAttribute("aria-label", fmt(msg.removeFile, { name: m.file.name }));
      remove.addEventListener("click", function () {
        if (fileInput.disabled) return;
        URL.revokeObjectURL(m.url);
        picked.splice(i, 1);
        renderMedia();
        fileInput.focus();
      });
      li.appendChild(preview);
      var caption = document.createElement("span");
      caption.textContent = m.file.name;
      li.appendChild(caption);
      li.appendChild(remove);
      mediaList.appendChild(li);
    });
  }
  fileInput.addEventListener("change", function () {
    addFiles(fileInput.files);
    fileInput.value = "";
  });
  ["dragenter", "dragover"].forEach(function (type) {
    drop.addEventListener(type, function (e) { e.preventDefault(); drop.dataset.over = "1"; });
  });
  ["dragleave", "drop"].forEach(function (type) {
    drop.addEventListener(type, function () { drop.dataset.over = ""; });
  });
  drop.addEventListener("drop", function (e) {
    e.preventDefault();
    if (e.dataTransfer) addFiles(e.dataTransfer.files);
  });
  window.addEventListener("dragover", function (e) { e.preventDefault(); });
  window.addEventListener("drop", function (e) { e.preventDefault(); });

  function selectedProduct() { return checked(products) || products[0] || null; }

  function inputsOf(q) { return q.querySelectorAll("input"); }
  function setAnswerError(q, text) {
    var el = byId(q.id + "-error");
    el.textContent = text;
    el.hidden = !text;
  }
  function showQuestions() {
    var product = selectedProduct();
    questions.forEach(function (q) {
      q.hidden = !product || JSON.parse(q.dataset.products).indexOf(product.value) < 0;
    });
  }
  function limitChoices(q) {
    var max = Number(q.dataset.max);
    if (!max) return;
    var boxes = inputsOf(q);
    var n = 0;
    each(boxes, function (b) { if (b.checked) n++; });
    each(boxes, function (b) { b.disabled = !b.checked && n >= max; });
  }
  questions.forEach(function (q) {
    q.addEventListener("change", function () {
      setAnswerError(q, "");
      limitChoices(q);
    });
  });
  products.forEach(function (p) {
    p.addEventListener("change", function () {
      if (!p.checked || p === currentProduct) return;
      drafts.set(currentProduct, {
        rating: rating(), headline: headline.value, body: body.value, displayName: displayName.value,
        answers: form.querySelectorAll(".cq input:checked"), media: picked, idea: writingIdea, filesOnly: filesOnly.checked
      });
      restoreProduct(p);
    });
  });
  function answerOf(q) {
    var picked = [];
    each(inputsOf(q), function (i) { if (i.checked) picked.push(i.value); });
    if (!picked.length) return undefined;
    if (q.dataset.kind === "multi_choice") return picked;
    if (q.dataset.kind === "scale_1_5") return Number(picked[0]);
    return picked[0];
  }
  function collectAnswers() {
    var answers = {};
    var missing = null;
    questions.forEach(function (q) {
      setAnswerError(q, "");
      if (q.hidden) return;
      var answer = answerOf(q);
      if (answer !== undefined) answers[q.dataset.key] = answer;
      else if (q.dataset.required === "1") {
        setAnswerError(q, ANSWER_ERRORS.required_answer_missing);
        missing = missing || q;
      }
    });
    return { answers: answers, missing: missing };
  }
  function showAnswerIssues(issues) {
    var first = null;
    (issues || []).forEach(function (issue) {
      var q = questions.filter(function (x) { return !x.hidden && x.dataset.key === issue.attributeKey; })[0];
      if (!q) return;
      setAnswerError(q, Object.prototype.hasOwnProperty.call(ANSWER_ERRORS, issue.code)
        ? ANSWER_ERRORS[issue.code]
        : ANSWER_ERRORS.other);
      first = first || q;
    });
    return first;
  }
  function focusQuestion(q) { var i = inputsOf(q)[0]; if (i) i.focus(); }
  function restoreProduct(product) {
    var draft = drafts.get(product);
    drafts.delete(product);
    currentProduct = product;
    if (menu) menu.value = product.value;
    filesOnly.checked = !!draft && draft.filesOnly;
    laterUploads.textContent = "";
    writingIdea = draft ? draft.idea : "";
    each(ratings, function (r) { r.checked = !!draft && draft.rating === Number(r.value); });
    showStars(rating());
    headline.value = draft ? draft.headline : "";
    body.value = draft ? draft.body : "";
    displayName.value = draft ? draft.displayName : "";
    updateCount();
    picked = draft ? draft.media : [];
    renderMedia();
    mediaError.hidden = true;
    say("");
    questions.forEach(function (q) {
      each(inputsOf(q), function (i) { i.checked = false; });
      setAnswerError(q, "");
    });
    if (draft) each(draft.answers, function (i) { i.checked = true; });
    questions.forEach(limitChoices);
    showQuestions();
    setBusy(false);
    if (unconfirmed.has(product)) say(body.value ? SUBMIT_ERRORS[0] : msg.pendingReceipt, "error");
  }
  function nextUnreviewed(from) {
    var start = products.indexOf(from);
    var pending = null;
    for (var i = 1; i <= products.length; i++) {
      var p = products[(start + i) % products.length];
      if (unconfirmed.has(p)) pending = pending || p;
      else if (!reviewed[p.value]) return p;
    }
    return pending;
  }
  function markReviewed(product) {
    reviewed[product.value] = true;
    product.dataset.reviewed = "1";
    delete product.dataset.mediaBinding;
    product.dataset.reward = "0";
    var mark = product.parentNode.querySelector(".done");
    if (mark) mark.hidden = false;
    if (menu && mark) menu.options[products.indexOf(product)].textContent = product.dataset.title + " " + mark.textContent;
  }
  function showDone(product, recovered) {
    byId("recovery-note").hidden = !recovered;
    byId("done-product").textContent = product.dataset.title;
    var next = nextUnreviewed(product);
    nextBtn.hidden = !next;
    nextTitle.textContent = next ? next.dataset.title : "";
    allDone.hidden = Boolean(next) || products.length < 2;
    if (rewardSentNote) rewardSentNote.hidden = true;
    if (rewardMediaNote) rewardMediaNote.hidden = true;
    formView.hidden = true;
    doneView.hidden = false;
    window.scrollTo(0, 0);
    doneView.focus();
  }
  function send(target, file, bar) {
    return new Promise(function (resolve) {
      var xhr = new XMLHttpRequest();
      var later = typeof target !== "string";
      xhr.open("POST", later
        ? cfg.laterUrl + "?productId=" + encodeURIComponent(target.productId)
        : cfg.mediaBase + "/" + encodeURIComponent(target) + "/media");
      if (later) {
        xhr.setRequestHeader("x-review-binding", target.binding);
        xhr.responseType = "json";
      }
      xhr.setRequestHeader("content-type", file.type || "application/octet-stream");
      var timer;
      function watch() {
        clearTimeout(timer);
        timer = setTimeout(function () { xhr.abort(); }, 30000);
      }
      function finish(status) {
        clearTimeout(timer);
        resolve(status);
      }
      xhr.timeout = 300000;
      xhr.upload.onprogress = function (e) {
        watch();
        if (e.lengthComputable) bar.value = e.loaded / e.total;
      };
      xhr.onload = function () {
        if (later && xhr.status >= 200 && xhr.status < 300 &&
            (xhr.status !== 201 || !xhr.response || xhr.response.attached !== true)) return finish(0);
        finish(xhr.status);
      };
      xhr.onerror = xhr.onabort = xhr.ontimeout = function () { finish(0); };
      watch();
      xhr.send(file);
    });
  }
  function uploadAll(target, offered) {
    var later = typeof target !== "string";
    var results = later ? laterUploads : uploads;
    var queue = picked;
    picked = [];
    renderMedia();
    results.textContent = "";
    results.hidden = queue.length === 0;
    var added = 0;
    var chain = Promise.resolve();
    queue.forEach(function (m) {
      var li = document.createElement("li");
      var name = document.createElement("span");
      name.textContent = m.file.name;
      var bar = document.createElement("progress");
      bar.max = 1;
      bar.value = 0;
      var state = document.createElement("span");
      state.textContent = msg.waiting;
      li.appendChild(name);
      li.appendChild(bar);
      li.appendChild(state);
      results.appendChild(li);
      chain = chain.then(function () {
        state.textContent = msg.uploading;
        return send(target, m.file, bar).then(function (code) {
          URL.revokeObjectURL(m.url);
          if (code >= 200 && code < 300) {
            added++;
            bar.value = 1;
            state.textContent = msg.added;
            state.dataset.tone = "ok";
          } else {
            var problem = UPLOAD_ERRORS[code] || UPLOAD_ERRORS.other;
            if (later && (code === 410 || code === 401)) problem = SUBMIT_ERRORS[code];
            if (later && code === 404) problem = UPLOAD_ERRORS[409];
            if (later) {
              state.textContent = problem;
            } else {
              li.className = "failed";
              bar.hidden = true;
              var lead = document.createElement("strong");
              lead.textContent = UPLOAD_ERRORS.other;
              state.replaceChildren(lead, " " + msg.stillSent);
              if (problem !== UPLOAD_ERRORS.other) name.append(": " + problem);
            }
            state.dataset.tone = "error";
          }
        });
      });
    });
    return chain.then(function () {
      if (later) return;
      if (rewardSentNote) rewardSentNote.hidden = !offered || (rewardMediaNote && added === 0);
      if (rewardMediaNote) rewardMediaNote.hidden = !(offered && added === 0);
    });
  }

  function updateMode() {
    var eligible = currentProduct && currentProduct.dataset.mediaBinding && !unconfirmed.has(currentProduct);
    if (!eligible) filesOnly.checked = false;
    var later = filesOnly.checked;
    byId("attachment-choice").hidden = !eligible;
    filesOnly.disabled = busy || !eligible;
    byId("review-content").hidden = byId("author-field").hidden = byId("review-questions").hidden = later;
    byId("media-optional").hidden = later;
    if (rewardBanner) rewardBanner.hidden = !currentProduct || currentProduct.dataset.reward !== "1";
    attachBtn.hidden = !later;
    attachBtn.disabled = busy || !picked.length;
    laterUploads.hidden = !later || !laterUploads.childElementCount;
    byId("submit-btn").hidden = later || !checkBtn.hidden;
  }
  filesOnly.addEventListener("change", function () {
    say("");
    updateMode();
  });
  attachBtn.addEventListener("click", async function () {
    var product = currentProduct;
    if (busy || !filesOnly.checked || !picked.length || cfg.preview === "1" ||
        !product || product !== selectedProduct() || !product.dataset.mediaBinding || unconfirmed.has(product)) return;
    setBusy(true);
    try {
      await uploadAll({ productId: product.value, binding: product.dataset.mediaBinding }, false);
      laterUploads.focus();
    } finally {
      setBusy(false);
    }
  });
  updateMode();

  function setBusy(value) {
    busy = value;
    var locked = busy || unconfirmed.has(currentProduct);
    each(form.querySelectorAll("fieldset, button"), function (el) { el.disabled = locked; });
    form.querySelector(".products").disabled = nextBtn.disabled = busy;
    headline.readOnly = body.readOnly = displayName.readOnly = fileInput.disabled = locked;
    showIdea(writingIdea);
    checkBtn.hidden = !unconfirmed.has(currentProduct);
    checkBtn.disabled = busy;
    var attempt = unconfirmed.get(currentProduct);
    retryBtn.hidden = busy || !attempt?.payload || !attempt.checked;
    retryBtn.disabled = retryBtn.hidden;
    updateMode();
    if (cfg.preview === "1") byId("submit-btn").disabled = true;
  }
  async function requestJson(url, commandId, payload) {
    // Keep the deadline active through the JSON body, even after headers arrive.
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, 30000);
    try {
      var res = await fetch(url, {
        method: payload ? "POST" : "GET",
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        signal: controller.signal,
        headers: { "content-type": "application/json", accept: "application/json", "idempotency-key": commandId },
        body: payload ? JSON.stringify(payload) : undefined
      });
      // Never attach files or acknowledge an earlier attempt's successful response.
      if (res.ok && res.headers.get("idempotency-key") !== commandId) throw new Error();
      return { status: res.status, data: await res.json() };
    } finally {
      clearTimeout(timer);
    }
  }
  function keepDraft() {
    say(SUBMIT_ERRORS[0], "error");
    status.focus();
  }
  function confirmedReview(statusCode, data) {
    if (!data || typeof data.reviewId !== "string" || !Number.isSafeInteger(data.revision)) return false;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(data.reviewId)) return false;
    return (statusCode === 201 && data.created === true && data.revision === 1)
      || (statusCode === 200 && data.created === false && data.revision > 1);
  }
  form.addEventListener("submit", function (e) {
    e.preventDefault();
    if (cfg.preview === "1" || busy || filesOnly.checked) return;
    var product = selectedProduct();
    var n = rating();
    if (!product) return say(SUBMIT_ERRORS.other, "error");
    if (unconfirmed.has(product)) return status.focus();
    if (!n) { say(msg.chooseRating, "error"); ratings[0].focus(); return; }
    if (!body.value.trim()) { say(msg.writeBody, "error"); body.focus(); return; }
    var collected = collectAnswers();
    if (collected.missing) { say(msg.answerSummary, "error"); focusQuestion(collected.missing); return; }
    var payload = { productId: product.value, rating: n, title: headline.value.trim() || null, body: body.value, customAnswers: collected.answers };
    if (displayName.value.trim()) payload.authorDisplayName = displayName.value.trim();
    var commandId;
    try {
      commandId = crypto.randomUUID();
      saveAttempt(product, commandId);
    } catch {
      say(SUBMIT_ERRORS.other, "error");
      return status.focus();
    }
    unconfirmed.set(product, { id: commandId, payload: payload });
    sendReview(product, commandId, payload);
  });

  retryBtn.addEventListener("click", function () {
    var attempt = unconfirmed.get(currentProduct);
    if (busy || cfg.preview === "1" || !attempt?.payload || !attempt.checked) return;
    attempt.checked = false;
    sendReview(currentProduct, attempt.id, attempt.payload, true);
  });

  function sendReview(product, commandId, payload, retry) {
    setBusy(true);
    say(msg.sending);
    requestJson(cfg.submitUrl, commandId, payload).then(function (res) {
      var data = res.data;
      if ([400, 401, 404, 410, 429].includes(res.status) && data && typeof data.error === "string") {
        clearAttempt(product);
        if (data.error === "invalid_custom_answers") {
          setBusy(false);
          var first = showAnswerIssues(data.issues);
          say(msg.answerSummary, "error");
          if (first) focusQuestion(first);
          return;
        }
        say(SUBMIT_ERRORS[res.status] || SUBMIT_ERRORS.other, "error");
        return;
      }
      if (res.status === 409) {
        unconfirmed.set(product, { id: commandId });
        if (retry && data?.error === "duplicate_submission") return checkReceipt(product, commandId, true);
      }
      if (!confirmedReview(res.status, data)) return keepDraft();
      clearAttempt(product);
      say("");
      var matches = cfg.incentiveVersion === data.incentiveVersion;
      var offered = matches && data.created && data.incentiveStatus === "offered" && product.dataset.reward === "1";
      if (!matches || data.incentiveStatus === "unavailable") {
        products.forEach(function (p) { p.dataset.reward = "0"; });
      }
      markReviewed(product);
      showDone(product);
      return uploadAll(data.reviewId, offered);
    }, keepDraft).finally(function () {
      setBusy(false);
    });
  }

  checkBtn.addEventListener("click", function () {
    var product = currentProduct;
    var id = unconfirmed.get(product)?.id;
    if (busy || !id || cfg.preview === "1") return;
    setBusy(true);
    checkReceipt(product, id, false).finally(function () { setBusy(false); });
  });

  async function checkReceipt(product, id, automatic) {
    say(msg.waiting);
    var attempt = unconfirmed.get(product);
    if (attempt) attempt.checked = false;
    try {
      var res = await requestJson(cfg.receiptUrl + "?productId=" + encodeURIComponent(product.value), id);
      if (!automatic && [401, 404, 410].includes(res.status)) {
        say(SUBMIT_ERRORS[res.status], "error");
        return status.focus();
      }
      if (res.status === 200 && res.data?.confirmed === false && attempt?.id === id) {
        attempt.checked = true;
      }
      if (res.status === 200 && res.data && res.data.confirmed === true) {
        clearAttempt(product);
        picked.forEach(function (m) { URL.revokeObjectURL(m.url); });
        picked = [];
        renderMedia();
        say("");
        markReviewed(product);
        showDone(product, true);
        return;
      }
    } catch {
      // Unknown outcome. Keep the same command for another explicit status check.
    }
    if (automatic) return keepDraft();
    say(msg.pendingReceipt, "error");
    status.focus();
  }

  var saved = history.state && history.state.reviewAttempts;
  if (saved && cfg.preview !== "1") {
    products.forEach(function (product) {
      var id = saved[product.dataset.scope];
      if (typeof id === "string" && id) unconfirmed.set(product, { id: id });
    });
    var pending = products.find(function (product) { return unconfirmed.has(product); });
    if (pending) {
      pending.checked = true;
      restoreProduct(pending);
    }
  }

  nextBtn.addEventListener("click", function () {
    var next = nextUnreviewed(selectedProduct());
    if (!next) return;
    next.checked = true;
    restoreProduct(next);
    uploads.hidden = true;
    doneView.hidden = true;
    formView.hidden = false;
    window.scrollTo(0, 0);
    (menu || ratings[0]).focus();
  });
})();`;

const FORM_SCRIPT_HASH = cspHash(FORM_SCRIPT);

/** Null endpoints render the preview: same page, submissions off. */
interface HostedFormPage {
  readonly view: Omit<CollectionFormView, "orderId">;
  readonly endpoints: {
    readonly submit: string;
    readonly receipt: string;
    readonly mediaBase: string;
    readonly laterUrl: string;
  } | null;
  readonly query: URLSearchParams;
  readonly locale: Locale;
}

/**
 * Escapes `template` around one `{slot}` and puts trusted markup in its place, so a translation
 * can place the product title where its grammar needs it. A template without the slot ends with it.
 */
function withSlot(template: string, slot: string, slotHtml: string): string {
  const token = `{${slot}}`;
  const [before = "", ...rest] = template.split(token);
  return `${escapeHtml(before)}${slotHtml}${escapeHtml(rest.join(token))}`;
}

/** The locale for a page: `?lang=` first, then `Accept-Language`, then the tenant default. */
function pageLocale(request: Request, url: URL, fallback?: Locale): Locale {
  return negotiateLocale({
    explicit: url.searchParams.get("lang"),
    acceptLanguage: request.headers.get("accept-language"),
    ...(fallback ? { fallback } : {}),
  });
}

const PREVIEW_FORM_VIEW: Omit<CollectionFormView, "orderId"> = {
  storeName: "Your store",
  accentColor: DEFAULT_EMAIL_TEMPLATE.accentColor,
  logoUrl: null,
  incentiveDisclosure: null,
  incentiveRequiresMedia: false,
  allowVideo: true,
  items: SAMPLE_EMAIL_ITEMS.map((item) => ({
    ...item,
    lineItemId: item.productId,
    alreadyReviewed: false,
  })),
  questions: [],
};

/** `?productId=` when it names an item, else the first unreviewed item, else the first. */
function pickProduct(items: CollectionFormView["items"], requested: string | null) {
  return (
    items.find((i) => i.productId === requested) ??
    items.find((i) => !i.alreadyReviewed) ??
    items[0]
  );
}

/** `?rating=` as an integer clamped to 1..5, or null when it is not a number. */
function pickRating(raw: string | null): number | null {
  const n = Number.parseInt(raw ?? "", 10);
  return Number.isNaN(n) ? null : Math.min(5, Math.max(1, n));
}

function megabytes(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

/** Inputs for one question. Attribute keys match `[a-z0-9_-]`, so they are safe in ids. */
function questionInputs(q: CollectionFormQuestion, id: string): string {
  const name = escapeHtml(id);
  if (q.kind === "scale_1_5") {
    const ends: Record<number, string> = { 1: q.lowLabel, 3: q.midLabel, 5: q.highLabel };
    const steps = [1, 2, 3, 4, 5]
      .map((n) => {
        const spoken = ends[n] ? `${n}, ${escapeHtml(ends[n])}` : String(n);
        return `<input class="vh" type="radio" id="${name}-${n}" name="${name}" value="${n}"><label for="${name}-${n}"><span aria-hidden="true">${n}</span><span class="vh">${spoken}</span></label>`;
      })
      .join("");
    return `<div class="scale">${steps}</div><div class="scale-ends" aria-hidden="true"><span>${escapeHtml(q.lowLabel)}</span><span>${escapeHtml(q.midLabel)}</span><span>${escapeHtml(q.highLabel)}</span></div>`;
  }
  const type = q.kind === "multi_choice" ? "checkbox" : "radio";
  const options = q.options
    .map(
      (option) =>
        `<label class="choice"><input type="${type}" name="${name}" value="${escapeHtml(option)}"><span>${escapeHtml(option)}</span></label>`,
    )
    .join("");
  return `<div class="choices">${options}</div>`;
}

/**
 * One fieldset per question, hidden unless it is asked on `selected`. The script shows the ones
 * asked on whichever item is picked and reads answers only from the shown ones.
 */
function renderQuestion(
  q: CollectionFormQuestion,
  selected: string | undefined,
  s: FormStrings,
): string {
  const id = `cq-${q.attributeKey}`;
  const max = q.kind === "multi_choice" ? q.maxSelections : 0;
  const notes = [
    q.helpText ? `<p class="hint" id="${escapeHtml(id)}-help">${escapeHtml(q.helpText)}</p>` : "",
    max
      ? `<p class="hint" id="${escapeHtml(id)}-max">${escapeHtml(formatMessage(s.answers.chooseUpTo, { count: max }))}</p>`
      : "",
  ].join("");
  const describedBy = [q.helpText ? `${id}-help` : "", max ? `${id}-max` : "", `${id}-error`]
    .filter(Boolean)
    .join(" ");
  const shown = selected !== undefined && q.forProductIds.includes(selected);
  return `<fieldset class="cq" id="${escapeHtml(id)}" data-key="${escapeHtml(q.attributeKey)}" data-kind="${q.kind}" data-required="${q.required ? "1" : "0"}" data-max="${max}" data-products="${escapeHtml(JSON.stringify(q.forProductIds))}" aria-describedby="${escapeHtml(describedBy)}"${shown ? "" : " hidden"}>
<legend>${escapeHtml(q.label)}${q.required ? "" : ` <span class="opt">${escapeHtml(s.optional)}</span>`}</legend>
${notes}${questionInputs(q, id)}
<p class="err" id="${escapeHtml(id)}-error" role="alert" hidden></p>
</fieldset>`;
}

function renderHostedForm({ view, endpoints, query, locale }: HostedFormPage): HtmlPage {
  const s = FORM_STRINGS[locale];
  const dir = localeDirection(locale);
  const accent = isEmailAccentColor(view.accentColor)
    ? view.accentColor
    : DEFAULT_EMAIL_TEMPLATE.accentColor;
  const ink = contrastText(accent);
  // Keep the merchant's button color. A selected item also needs a visible edge on either panel.
  const selectionLight = ink === "#FFFFFF" ? accent : "#0F766E";
  const selectionDark = ink === "#FFFFFF" ? "#5EEAD4" : accent;
  const style = `:root{--accent:${accent};--accent-ink:${ink};--selection-light:${selectionLight};--selection-dark:${selectionDark}}${FORM_STYLE}`;
  // The collection service already selects one eligible line per product.
  const items = view.items;
  const requested = query.getAll("productId");
  const product = pickProduct(items, requested[0] ?? null);
  const selected = product?.productId;
  // A stale invitation must never carry a rating over to the fallback product.
  const rating =
    requested.length === 0 || (requested.length === 1 && requested[0] === selected)
      ? pickRating(query.get("rating"))
      : null;
  const rawStoreName = view.storeName?.trim() || null;
  const storeName = rawStoreName && !isRatingGatedCopy(rawStoreName) ? rawStoreName : null;
  const rawReward = view.incentiveDisclosure?.trim() || null;
  const reward =
    rawReward && isRatingGatedCopy(rawReward)
      ? safeIncentiveDisclosureForReward(view.incentiveRewardType)
      : rawReward;
  const version =
    reward && view.incentiveVersion
      ? ` data-incentive-version="${escapeHtml(view.incentiveVersion)}"`
      : "";
  const maxVideos = view.allowVideo ? MAX_VIDEOS_PER_REVIEW : 0;
  const accept = [...IMAGE_TYPES, ...(view.allowVideo ? VIDEO_TYPES : [])].join(",");
  const preview = endpoints === null;

  const shopUrl = safeHttpsUrl(view.shopUrl);
  const brand = view.logoUrl
    ? `<img src="${escapeHtml(view.logoUrl)}" alt="${escapeHtml(storeName ?? s.logoAlt)}" height="40">`
    : `<span>${escapeHtml(storeName ?? s.brandFallback)}</span>`;

  const productCards = items
    .map((item) => {
      const thumb = item.imageUrl
        ? `<img class="thumb" src="${escapeHtml(item.imageUrl)}" alt="" width="56" height="56">`
        : `<span class="thumb thumb-empty" aria-hidden="true">${escapeHtml([...item.title.trim()][0]?.toUpperCase() ?? "?")}</span>`;
      const scope = createHash("sha256")
        .update(JSON.stringify([endpoints?.submit, item.productId]))
        .digest("base64url");
      return `<div class="product"><input hidden class="vh" type="radio" data-scope="${scope}" name="productId" value="${escapeHtml(item.productId)}" data-title="${escapeHtml(item.title)}" data-reward="${reward && item.incentiveEligible !== false ? "1" : "0"}" data-reviewed="${item.alreadyReviewed ? "1" : "0"}"${item.mediaBinding && !preview ? ` data-media-binding="${escapeHtml(item.mediaBinding)}"` : ""}${item.productId === selected ? " checked" : ""}><span class="pbox">${thumb}<span class="ptitle">${escapeHtml(item.title)}</span><span class="done"${item.alreadyReviewed ? "" : " hidden"}>&#10003; ${escapeHtml(s.reviewed)}</span></span></div>`;
    })
    .join("\n");

  const starInputs = s.ratingWords
    .map((word, i) => {
      const n = i + 1;
      const label = formatPlural(locale, s.starLabel, n, { word });
      return `<input class="vh" type="radio" id="rating-${n}" name="rating" value="${n}"${n === rating ? " checked" : ""}><label for="rating-${n}" data-caption="${escapeHtml(word)}"><svg viewBox="0 0 24 24" width="36" height="36" aria-hidden="true"><path d="M12 2l3 6.5 7 1-5 5 1.2 7L12 18l-6.2 3.5 1.2-7-5-5 7-1z"/></svg><span class="vh">${escapeHtml(label)}</span></label>`;
    })
    .join("");

  const photoHint = formatPlural(locale, s.photosHint, MAX_IMAGES_PER_REVIEW, {
    size: megabytes(MAX_IMAGE_BYTES),
  });
  const mediaHint = view.allowVideo
    ? formatMessage(s.mediaHintBoth, {
        photos: photoHint,
        videos: formatPlural(locale, s.videosHint, MAX_VIDEOS_PER_REVIEW, {
          size: megabytes(MAX_VIDEO_BYTES),
        }),
      })
    : formatMessage(s.mediaHintPhotos, { photos: photoHint });

  // Counts are fixed per page, so the plural is chosen here and the script gets final text.
  const answers = s.answers;
  const clientMessages = {
    ...s.client,
    answerSummary: answers.summary,
    answerErrors: answers.errors,
    limitPhotos: formatPlural(locale, s.client.limitPhotos, MAX_IMAGES_PER_REVIEW),
    limitVideos: formatPlural(locale, s.client.limitVideos, MAX_VIDEOS_PER_REVIEW),
  };

  const rewardBanner = reward
    ? `<aside class="reward" aria-label="${escapeHtml(s.rewardTitle)}"${product?.incentiveEligible === false ? " hidden" : ""}><strong>${escapeHtml(s.rewardTitle)}</strong><p>${escapeHtml(reward)}</p>${
        view.incentiveRequiresMedia ? `<p>${escapeHtml(s.rewardNeedsMedia)}</p>` : ""
      }</aside>`
    : "";
  const rewardNotes = reward
    ? `<p class="note" id="reward-sent-note" hidden>${escapeHtml(s.rewardSent)}</p>${
        view.incentiveRequiresMedia
          ? `<p class="note" id="reward-media-note" data-tone="error" hidden>${escapeHtml(s.rewardMediaMissing)}</p>`
          : ""
      }`
    : "";

  const html = `<!doctype html>
<html lang="${locale}" dir="${dir}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex">
<title>${escapeHtml(storeName ? formatMessage(s.pageTitleWithStore, { store: storeName }) : s.pageTitle)}</title>
<style>${style}</style>
</head>
<body>
<header class="brand">
${brand}
${shopUrl ? `<a href="${escapeHtml(shopUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(s.shop)}</a>` : ""}
<button type="button" popovertarget="review-help">${escapeHtml(s.help)}</button>
</header>
<div id="review-help" popover>
<strong>${escapeHtml(s.heading)}</strong>
<p>${escapeHtml(s.lede)}</p>
<p>${escapeHtml(mediaHint)}</p>
</div>
<main class="wrap">
<section id="form-view" class="panel" aria-labelledby="form-title">
<h1 id="form-title">${escapeHtml(s.heading)}</h1>
<p class="lede">${escapeHtml(s.lede)}</p>
${preview ? `<p class="banner" role="note"><svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M8 1.5 15 14H1Z M8 5v5 M8 11v1"/></svg><span><strong>${escapeHtml(s.previewLabel)}</strong> ${escapeHtml(s.previewBanner)}</span></p>` : ""}
<form id="review-form" novalidate autocomplete="off"${version} data-receipt-url="${escapeHtml(endpoints?.receipt ?? "")}" data-submit-url="${escapeHtml(endpoints?.submit ?? "")}" data-media-base="${escapeHtml(endpoints?.mediaBase ?? "")}" data-later-url="${escapeHtml(endpoints?.laterUrl ?? "")}" data-max-images="${MAX_IMAGES_PER_REVIEW}" data-max-image-bytes="${MAX_IMAGE_BYTES}" data-max-videos="${maxVideos}" data-max-video-bytes="${MAX_VIDEO_BYTES}" data-preview="${preview ? "1" : "0"}">
<fieldset class="products">
<legend>${escapeHtml(s.yourItem)}</legend>
${productCards}
${
  items.length > 1
    ? `<label for="other-items">${escapeHtml(s.chooseItem)}</label>
<select id="other-items" size="${Math.min(items.length, 4)}">${items.map((item) => `<option value="${escapeHtml(item.productId)}"${item.productId === selected ? " selected" : ""}>${escapeHtml(item.title)}${item.alreadyReviewed ? ` ✓ ${escapeHtml(s.reviewed)}` : ""}</option>`).join("")}</select>`
    : ""
}
</fieldset>
<div id="attachment-choice" class="field" hidden>
<label class="choice"><input id="files-only" type="checkbox"><span>${escapeHtml(s.filesOnly)}</span></label>
</div>
<div id="review-content">
<fieldset class="stars" id="stars" data-show="${rating ?? ""}">
<legend>${escapeHtml(s.ratingLegend)}</legend>
<div class="star-row" id="star-row">${starInputs}</div>
<p class="caption" id="rating-caption" data-empty="${escapeHtml(s.ratingPrompt)}" aria-live="polite">${escapeHtml(rating ? s.ratingWords[rating - 1]! : s.ratingPrompt)}</p>
</fieldset>
<div class="field">
<label class="label" for="headline">${escapeHtml(s.headlineLabel)} <span class="opt">${escapeHtml(s.optional)}</span></label>
<input type="text" id="headline" name="title" maxlength="200" autocomplete="off">
</div>
<div class="field">
<label class="label" for="body">${escapeHtml(s.bodyLabel)}</label>
<textarea id="body" name="body" dir="auto" maxlength="5000" rows="6" required aria-describedby="body-count" placeholder="${escapeHtml(s.bodyPlaceholder)}"></textarea>
<div class="writing-tools">
<button type="button" id="writing-toggle" aria-controls="writing-prompt" aria-expanded="false" hidden></button>
<span class="count" id="body-count">0 / 5000</span>
</div>
<div role="status" aria-atomic="true"><p id="writing-prompt" hidden><bdi id="writing-product"></bdi><span id="writing-question"></span></p></div>
</div>
</div>
<div class="field">
<span class="label" id="media-label">${escapeHtml(view.allowVideo ? s.mediaLabelPhotosVideo : s.mediaLabelPhotos)} <span class="opt" id="media-optional">${escapeHtml(s.optional)}</span></span>
<div class="drop" id="drop">
<p>${escapeHtml(view.allowVideo ? s.dropPhotosVideo : s.dropPhotos)}</p>
<input class="vh" type="file" id="media-input" accept="${accept}" multiple aria-labelledby="media-label media-pick">
<label class="pick" id="media-pick" for="media-input"><span class="desktop-pick">${escapeHtml(s.chooseFiles)}</span><span class="phone-pick">${locale === "en" ? "Add photos" : escapeHtml(s.chooseFiles)}</span></label>
<p class="hint">${escapeHtml(mediaHint)}</p>
</div>
<p class="err" id="media-error" role="alert" hidden></p>
<ul class="media-list" id="media-list" aria-label="${escapeHtml(s.selectedFilesLabel)}"></ul>
</div>
<div class="field" id="author-field">
<label class="label" for="display-name">${escapeHtml(s.displayNameLabel)} <span class="opt">${escapeHtml(s.optional)}</span></label>
<input type="text" id="display-name" name="authorDisplayName" maxlength="100" autocomplete="off">
<p class="hint">${escapeHtml(s.displayNameHint)}</p>
</div>
<div id="review-questions">${view.questions.map((q) => renderQuestion(q, selected, s)).join("\n")}</div>
${rewardBanner}
<button class="submit" type="button" id="attach-btn" hidden disabled>${escapeHtml(s.attachFiles)}</button>
<ul class="uploads" id="later-uploads" aria-label="${escapeHtml(s.uploadsLabel)}" tabindex="-1" aria-live="polite" hidden></ul>
<button class="submit" type="submit" id="submit-btn"${preview ? " disabled" : ""}>${escapeHtml(s.submit)}</button>
<p class="status" id="status" role="status" tabindex="-1" aria-live="polite"></p>
<button class="submit" type="button" id="retry-btn" hidden>${escapeHtml(s.client.tryAgain)}</button>
<button class="submit" type="button" id="check-btn" hidden>${escapeHtml(s.client.checkReceipt)}</button>
<noscript><p class="status">${escapeHtml(s.noscript)}</p></noscript>
</form>
</section>
<section id="done-view" class="panel done-view" tabindex="-1" aria-labelledby="done-title" hidden>
<h2 id="done-title">${escapeHtml(s.doneTitle)}</h2>
<p class="lede">${withSlot(s.doneBody, "product", `<strong id="done-product"></strong>`)}</p>
<p class="note" id="recovery-note" hidden>${escapeHtml(s.client.recovered)}</p>
${rewardNotes}
<ul class="uploads" id="uploads" aria-label="${escapeHtml(s.uploadsLabel)}" hidden></ul>
<button class="submit" type="button" id="next-btn" hidden>${withSlot(s.nextItem, "title", `<span id="next-title"></span>`)}</button>
<p class="note" id="all-done" hidden>${escapeHtml(s.allDone)}</p>
</section>
</main>
<script type="application/json" id="form-i18n">${serializeSafeJsonLd(clientMessages)}</script>
<script>${FORM_SCRIPT}</script>
</body>
</html>`;

  const csp = [
    "default-src 'none'",
    `style-src ${cspHash(style)}`,
    `script-src ${FORM_SCRIPT_HASH}`,
    "img-src 'self' https: blob:",
    "media-src 'self' blob:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
  return { html, csp };
}

const UNSUBSCRIBE_STYLE = `*{box-sizing:border-box}body{margin:0;background:#FFFFFF;color:#1C1917;font:14px/1.5 ${PAGE_FONT}}main{max-width:460px;margin:0 auto;padding:clamp(80px,20vh,200px) 16px 48px;text-align:center}h1{margin:0 0 8px;font-size:24px;font-weight:600;line-height:1.3}p{margin:0;color:#44403C}form{margin-top:12px}button{padding:6px 14px;border:0;border-radius:8px;background:#1C1917;color:#FFFFFF;font:inherit;font-size:13px;font-weight:500;cursor:pointer}button:focus-visible{outline:3px solid #1C1917;outline-offset:2px}`;

const UNSUBSCRIBE_CSP = [
  "default-src 'none'",
  `style-src ${cspHash(UNSUBSCRIBE_STYLE)}`,
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

type UnsubscribeState = "confirm" | "done" | "invalid";

function messagePage(locale: Locale, title: string, body: string, extra = ""): HtmlPage {
  const html = `<!doctype html>
<html lang="${locale}" dir="${localeDirection(locale)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>${UNSUBSCRIBE_STYLE}</style>
</head>
<body>
<main><div class="panel"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p>${extra}</div></main>
</body>
</html>`;
  return { html, csp: UNSUBSCRIBE_CSP };
}

/** No script. `confirm` posts back to `action`, so only a deliberate click unsubscribes. */
function unsubscribePage(state: UnsubscribeState, action: string, locale: Locale): HtmlPage {
  const strings = FORM_STRINGS[locale].unsubscribe;
  const form =
    state === "confirm"
      ? `<form method="post" action="${escapeHtml(action)}"><input type="hidden" name="List-Unsubscribe" value="One-Click"><button type="submit">${escapeHtml(strings.button)}</button></form>`
      : "";
  return messagePage(locale, strings[`${state}Title`], strings[`${state}Body`], form);
}

/** The GET page: mail scanners prefetch links, so only its button verifies. */
const VERIFY_REVIEW_CONFIRM: Readonly<Record<Locale, readonly [string, string, string]>> = {
  en: [
    "Confirm your review",
    "Press the button to confirm that you wrote this review with this email address.",
    "Confirm my review",
  ],
  es: [
    "Confirma tu reseña",
    "Pulsa el botón para confirmar que escribiste esta reseña con este correo.",
    "Confirmar mi reseña",
  ],
  fr: [
    "Confirmez votre avis",
    "Appuyez sur le bouton pour confirmer que vous avez écrit cet avis avec cette adresse e-mail.",
    "Confirmer mon avis",
  ],
  de: [
    "Bestätigen Sie Ihre Bewertung",
    "Klicken Sie auf die Schaltfläche, um zu bestätigen, dass Sie diese Bewertung mit dieser E-Mail-Adresse geschrieben haben.",
    "Bewertung bestätigen",
  ],
  it: [
    "Conferma la tua recensione",
    "Premi il pulsante per confermare di aver scritto questa recensione con questo indirizzo email.",
    "Conferma la mia recensione",
  ],
  pt: [
    "Confirme a sua avaliação",
    "Prima o botão para confirmar que escreveu esta avaliação com este e-mail.",
    "Confirmar a minha avaliação",
  ],
  nl: [
    "Bevestig je review",
    "Klik op de knop om te bevestigen dat je deze review met dit e-mailadres hebt geschreven.",
    "Mijn review bevestigen",
  ],
  sv: [
    "Bekräfta ditt omdöme",
    "Tryck på knappen för att bekräfta att du skrev omdömet med den här e-postadressen.",
    "Bekräfta mitt omdöme",
  ],
  da: [
    "Bekræft din anmeldelse",
    "Tryk på knappen for at bekræfte, at du skrev anmeldelsen med denne e-mailadresse.",
    "Bekræft min anmeldelse",
  ],
  no: [
    "Bekreft vurderingen din",
    "Trykk på knappen for å bekrefte at du skrev vurderingen med denne e-postadressen.",
    "Bekreft vurderingen min",
  ],
  fi: [
    "Vahvista arvostelusi",
    "Vahvista painikkeella, että kirjoitit arvostelun tällä sähköpostiosoitteella.",
    "Vahvista arvosteluni",
  ],
  pl: [
    "Potwierdź swoją opinię",
    "Naciśnij przycisk, aby potwierdzić, że ta opinia została napisana z tego adresu e-mail.",
    "Potwierdź moją opinię",
  ],
  ja: [
    "レビューの確認",
    "このメールアドレスでこのレビューを書いたことを確認するには、ボタンを押してください。",
    "レビューを確認する",
  ],
  ko: [
    "리뷰 확인",
    "이 이메일 주소로 이 리뷰를 작성했음을 확인하려면 버튼을 누르세요.",
    "내 리뷰 확인",
  ],
  zh: ["确认您的评价", "请点击按钮，确认这条评价是您用此邮箱撰写的。", "确认我的评价"],
  ar: [
    "أكّد مراجعتك",
    "اضغط على الزر لتأكيد أنك كتبت هذه المراجعة باستخدام عنوان البريد الإلكتروني هذا.",
    "تأكيد مراجعتي",
  ],
  he: [
    "אשרו את הביקורת",
    "לחצו על הכפתור כדי לאשר שכתבתם את הביקורת עם כתובת האימייל הזו.",
    "אישור הביקורת שלי",
  ],
  tr: [
    "Yorumunuzu onaylayın",
    "Bu yorumu bu e-posta adresiyle yazdığınızı onaylamak için düğmeye basın.",
    "Yorumumu onayla",
  ],
};

function verifyReviewConfirmPage(action: string, locale: Locale): HtmlPage {
  const [title, body, button] = VERIFY_REVIEW_CONFIRM[locale];
  const form = `<form method="post" action="${escapeHtml(action)}"><button type="submit">${escapeHtml(button)}</button></form>`;
  return messagePage(locale, title, body, form);
}

type VerifyCopy = Readonly<Record<OnsiteVerificationOutcome, readonly [string, string]>>;

/** Title and body per outcome of `POST /v1/verify-review/:token`. */
const VERIFY_REVIEW_STRINGS: Readonly<Record<Locale, VerifyCopy>> = {
  en: {
    verified_buyer: [
      "Your review is verified",
      "Your email matches an order for this product. Your review now shows that you bought it.",
    ],
    email_confirmed: [
      "Your email is confirmed",
      "We could not find an order for this product with this email, so your review stays as it is.",
    ],
    invalid: ["This link does not work", "The link is not valid or has expired."],
  },
  es: {
    verified_buyer: [
      "Tu reseña está verificada",
      "Tu correo coincide con un pedido de este producto. Tu reseña ahora muestra que lo compraste.",
    ],
    email_confirmed: [
      "Tu correo está confirmado",
      "No encontramos un pedido de este producto con este correo, así que tu reseña no cambia.",
    ],
    invalid: ["Este enlace no funciona", "El enlace no es válido o ha caducado."],
  },
  fr: {
    verified_buyer: [
      "Votre avis est vérifié",
      "Votre adresse e-mail correspond à une commande de ce produit. Votre avis indique désormais que vous l’avez acheté.",
    ],
    email_confirmed: [
      "Votre adresse e-mail est confirmée",
      "Nous n’avons trouvé aucune commande de ce produit avec cette adresse, votre avis reste donc inchangé.",
    ],
    invalid: ["Ce lien ne fonctionne pas", "Le lien n’est pas valide ou a expiré."],
  },
  de: {
    verified_buyer: [
      "Ihre Bewertung ist verifiziert",
      "Ihre E-Mail-Adresse passt zu einer Bestellung dieses Produkts. Ihre Bewertung zeigt jetzt, dass Sie es gekauft haben.",
    ],
    email_confirmed: [
      "Ihre E-Mail-Adresse ist bestätigt",
      "Wir haben keine Bestellung dieses Produkts mit dieser E-Mail-Adresse gefunden. Ihre Bewertung bleibt unverändert.",
    ],
    invalid: ["Dieser Link funktioniert nicht", "Der Link ist ungültig oder abgelaufen."],
  },
  it: {
    verified_buyer: [
      "La tua recensione è verificata",
      "La tua email corrisponde a un ordine di questo prodotto. La tua recensione ora mostra che l’hai acquistato.",
    ],
    email_confirmed: [
      "La tua email è confermata",
      "Non abbiamo trovato un ordine di questo prodotto con questa email, quindi la tua recensione resta invariata.",
    ],
    invalid: ["Questo link non funziona", "Il link non è valido o è scaduto."],
  },
  pt: {
    verified_buyer: [
      "Sua avaliação foi verificada",
      "Seu e-mail corresponde a um pedido deste produto. Sua avaliação agora mostra que você o comprou.",
    ],
    email_confirmed: [
      "Seu e-mail foi confirmado",
      "Não encontramos um pedido deste produto com este e-mail, então sua avaliação continua igual.",
    ],
    invalid: ["Este link não funciona", "O link não é válido ou expirou."],
  },
  nl: {
    verified_buyer: [
      "Je review is geverifieerd",
      "Je e-mailadres hoort bij een bestelling van dit product. Je review laat nu zien dat je het hebt gekocht.",
    ],
    email_confirmed: [
      "Je e-mailadres is bevestigd",
      "We vonden geen bestelling van dit product met dit e-mailadres, dus je review blijft zoals hij is.",
    ],
    invalid: ["Deze link werkt niet", "De link is ongeldig of verlopen."],
  },
  sv: {
    verified_buyer: [
      "Ditt omdöme är verifierat",
      "Din e-postadress matchar en beställning av den här produkten. Ditt omdöme visar nu att du har köpt den.",
    ],
    email_confirmed: [
      "Din e-postadress är bekräftad",
      "Vi hittade ingen beställning av den här produkten med den här e-postadressen, så ditt omdöme är oförändrat.",
    ],
    invalid: ["Länken fungerar inte", "Länken är ogiltig eller har gått ut."],
  },
  da: {
    verified_buyer: [
      "Din anmeldelse er bekræftet",
      "Din e-mailadresse passer til en ordre på dette produkt. Din anmeldelse viser nu, at du har købt det.",
    ],
    email_confirmed: [
      "Din e-mailadresse er bekræftet",
      "Vi fandt ingen ordre på dette produkt med denne e-mailadresse, så din anmeldelse er uændret.",
    ],
    invalid: ["Linket virker ikke", "Linket er ugyldigt eller udløbet."],
  },
  no: {
    verified_buyer: [
      "Anmeldelsen din er bekreftet",
      "E-postadressen din samsvarer med en bestilling av dette produktet. Anmeldelsen din viser nå at du har kjøpt det.",
    ],
    email_confirmed: [
      "E-postadressen din er bekreftet",
      "Vi fant ingen bestilling av dette produktet med denne e-postadressen, så anmeldelsen din er uendret.",
    ],
    invalid: ["Lenken fungerer ikke", "Lenken er ugyldig eller utløpt."],
  },
  fi: {
    verified_buyer: [
      "Arvostelusi on vahvistettu",
      "Sähköpostiosoitteesi vastaa tämän tuotteen tilausta. Arvostelusi näyttää nyt, että olet ostanut sen.",
    ],
    email_confirmed: [
      "Sähköpostiosoitteesi on vahvistettu",
      "Emme löytäneet tämän tuotteen tilausta tällä sähköpostiosoitteella, joten arvostelusi pysyy ennallaan.",
    ],
    invalid: ["Linkki ei toimi", "Linkki on virheellinen tai vanhentunut."],
  },
  pl: {
    verified_buyer: [
      "Twoja opinia jest zweryfikowana",
      "Twój adres e-mail pasuje do zamówienia tego produktu. Twoja opinia jest teraz oznaczona jako opinia kupującego.",
    ],
    email_confirmed: [
      "Twój adres e-mail jest potwierdzony",
      "Nie znaleźliśmy zamówienia tego produktu z tym adresem e-mail, więc Twoja opinia pozostaje bez zmian.",
    ],
    invalid: ["Ten link nie działa", "Link jest nieprawidłowy lub wygasł."],
  },
  ja: {
    verified_buyer: [
      "レビューが認証されました",
      "メールアドレスがこの商品の注文と一致しました。レビューに購入者であることが表示されます。",
    ],
    email_confirmed: [
      "メールアドレスが確認されました",
      "このメールアドレスでこの商品の注文が見つからなかったため、レビューは変更されません。",
    ],
    invalid: ["このリンクは使用できません", "リンクが無効か、有効期限が切れています。"],
  },
  ko: {
    verified_buyer: [
      "리뷰가 인증되었습니다",
      "이메일 주소가 이 상품의 주문과 일치합니다. 이제 리뷰에 구매자임이 표시됩니다.",
    ],
    email_confirmed: [
      "이메일 주소가 확인되었습니다",
      "이 이메일 주소로 이 상품의 주문을 찾지 못해 리뷰는 그대로 유지됩니다.",
    ],
    invalid: ["이 링크는 작동하지 않습니다", "링크가 유효하지 않거나 만료되었습니다."],
  },
  zh: {
    verified_buyer: [
      "您的评价已验证",
      "您的邮箱与该商品的一笔订单匹配。您的评价现在会显示您购买过该商品。",
    ],
    email_confirmed: [
      "您的邮箱已确认",
      "我们未找到使用此邮箱购买该商品的订单，因此您的评价保持不变。",
    ],
    invalid: ["此链接无效", "该链接无效或已过期。"],
  },
  ar: {
    verified_buyer: [
      "تم توثيق مراجعتك",
      "يتطابق بريدك الإلكتروني مع طلب لهذا المنتج. تُظهر مراجعتك الآن أنك اشتريته.",
    ],
    email_confirmed: [
      "تم تأكيد بريدك الإلكتروني",
      "لم نعثر على طلب لهذا المنتج بهذا البريد الإلكتروني، لذا تبقى مراجعتك كما هي.",
    ],
    invalid: ["هذا الرابط لا يعمل", "الرابط غير صالح أو انتهت صلاحيته."],
  },
  he: {
    verified_buyer: [
      "הביקורת שלך אומתה",
      "כתובת האימייל שלך תואמת הזמנה של המוצר הזה. הביקורת שלך מציגה עכשיו שקנית אותו.",
    ],
    email_confirmed: [
      "כתובת האימייל שלך אושרה",
      "לא מצאנו הזמנה של המוצר הזה עם כתובת האימייל הזו, ולכן הביקורת שלך לא השתנתה.",
    ],
    invalid: ["הקישור הזה לא עובד", "הקישור אינו תקין או שתוקפו פג."],
  },
  tr: {
    verified_buyer: [
      "Değerlendirmeniz doğrulandı",
      "E-posta adresiniz bu ürünün bir siparişiyle eşleşiyor. Değerlendirmeniz artık ürünü satın aldığınızı gösteriyor.",
    ],
    email_confirmed: [
      "E-posta adresiniz onaylandı",
      "Bu e-posta adresiyle bu ürüne ait bir sipariş bulamadık, bu yüzden değerlendirmeniz değişmedi.",
    ],
    invalid: ["Bu bağlantı çalışmıyor", "Bağlantı geçersiz veya süresi dolmuş."],
  },
};

function pathSegment(raw: string | undefined): string {
  const decoded = decodePathSegment(raw ?? "");
  if (decoded === null) throw new ReviewError("invalid_content", { reason: "malformed_path" });
  return decoded;
}

function mapError(error: unknown): Response {
  // The server answers an over-limit body with 413.
  if (error instanceof Error && error.name === "PayloadTooLargeError") throw error;
  if (error instanceof ReviewError) {
    if (error.code === "actor_not_allowed") return respond(401, { error: "invalid_token" });
    if (error.code === "plan_upgrade_required") {
      return respond(402, {
        error: error.code,
        ...(isRecord(error.detail) ? error.detail : {}),
      });
    }
    if (error.code === "stale_revision") return respond(410, { error: "expired_token" });
    if (error.code === "not_found") return respond(404, { error: "not_found" });
    if (error.code === "illegal_transition") return respond(409, { error: "illegal_transition" });
    if (error.code === "command_conflict") {
      if (isRecord(error.detail) && error.detail.reason === "duplicate_submission")
        return respond(409, { error: "duplicate_submission" });
      return respond(429, { error: "rate_limited" });
    }
    if (error.code === "invalid_content") {
      const detail = isRecord(error.detail) ? error.detail : undefined;
      if (detail?.reason === "invalid_custom_answers") {
        return respond(400, { error: "invalid_custom_answers", issues: detail.issues });
      }
      if (detail?.reason === "unsupported_media_type") {
        return respond(415, { error: "unsupported_media_type" });
      }
      if (detail?.reason === "file_too_large") {
        return respond(413, { error: "file_too_large" });
      }
      return respond(400, { error: error.code, detail: error.detail });
    }
    return respond(400, { error: error.code, detail: error.detail });
  }
  return respond(500, { error: "internal_error" });
}

/** Collection-link uploads, and on-site uploads at `/v1/:publicKey/reviews/:reviewId/media`. */
const MEDIA_UPLOAD_PATH =
  /^\/v1\/(?:collect\/[^/]+\/(?:reviews\/[^/]+\/)?|(?!admin\/|collect\/)[^/]+\/reviews\/[^/]+\/)media\/?$/;
const MEDIA_SNIFF_BYTES = 4096;

export function isMediaUploadPath(pathname: string): boolean {
  return MEDIA_UPLOAD_PATH.test(pathname);
}

interface PartialBody {
  readonly reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  readonly chunks: Uint8Array[];
  total: number;
}

async function readUntil(body: PartialBody, byteCount: number): Promise<void> {
  while (body.reader && body.total < byteCount) {
    const { done, value } = await body.reader.read();
    if (done) return;
    body.chunks.push(value);
    body.total += value.byteLength;
  }
}

async function sniffMediaKind(body: PartialBody): Promise<ReturnType<typeof detectMediaKind>> {
  const header = new Uint8Array(MEDIA_SNIFF_BYTES);
  let filled = 0;
  for (const chunk of body.chunks) {
    filled += copyHeader(header, filled, chunk);
  }
  while (body.reader && filled < MEDIA_SNIFF_BYTES) {
    const { done, value } = await body.reader.read();
    if (done) break;
    body.chunks.push(value);
    body.total += value.byteLength;
    filled += copyHeader(header, filled, value);
    const kind = detectMediaKind(header.subarray(0, filled));
    if (kind !== "unknown") return kind;
  }
  return detectMediaKind(header.subarray(0, filled));
}

function copyHeader(header: Uint8Array, filled: number, chunk: Uint8Array): number {
  const take = Math.min(chunk.byteLength, header.byteLength - filled);
  if (take > 0) header.set(chunk.subarray(0, take), filled);
  return Math.max(take, 0);
}

function joinChunks(body: PartialBody, limit = body.total): Uint8Array {
  const out = new Uint8Array(Math.min(body.total, limit));
  let offset = 0;
  for (const chunk of body.chunks) {
    if (offset >= out.byteLength) break;
    out.set(chunk.subarray(0, out.byteLength - offset), offset);
    offset += chunk.byteLength;
  }
  return out;
}

const MAX_PRODUCT_ID_LENGTH = 128;

function isProductId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_PRODUCT_ID_LENGTH &&
    !hasControlChars(value)
  );
}

/**
 * The optional `language` of a submit body, as its 2-letter language ("pt-BR" -> "pt"). A
 * malformed value is ignored, as every value was before languages were captured, and the
 * service detects the language from the text instead.
 */
function submittedLanguage(raw: unknown): string | undefined {
  return normalizeLanguageTag(raw) ?? undefined;
}

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await request.json();
    return isRecord(parsed) ? parsed : null;
  } catch (error) {
    // The server answers an over-limit body with 413.
    if (error instanceof Error && error.name === "PayloadTooLargeError") throw error;
    return null;
  }
}

/** `customAnswers` when it is absent or an object; a 400 response otherwise. */
function readCustomAnswers(
  body: Record<string, unknown>,
): { readonly customAnswers?: Record<string, unknown> } | Response {
  if (body.customAnswers === undefined) return {};
  if (isRecord(body.customAnswers)) return { customAnswers: body.customAnswers };
  return respond(400, {
    error: "invalid_custom_answers",
    issues: [{ attributeKey: "*", code: "invalid_value_type" }],
  });
}

type UploadKind = "image" | "video" | "any";

/**
 * Streams one photo or video into `upload` after `preflight` admits it, refusing an oversized or
 * refused upload before buffering the rest of the body. Answers 201 with what `upload` returns.
 */
async function receiveMedia(
  request: Request,
  canUploadVideo: CollectionHandlerDeps["canUploadVideo"],
  preflight: (kind: UploadKind) => Promise<{ readonly tenantId: string }>,
  upload: (bytes: Uint8Array) => Promise<unknown>,
): Promise<Response> {
  const contentType =
    request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
  const declaredVideo = contentType.startsWith("video/");
  const sniffs = contentType === "" || contentType === "application/octet-stream";
  // Refuse forged links, foreign or published reviews, and full quotas before reading any body bytes.
  const { tenantId } = await preflight(declaredVideo ? "video" : sniffs ? "any" : "image");
  const videoRefused = async () =>
    canUploadVideo !== undefined && !(await canUploadVideo(tenantId));
  const upgradeRequired = () =>
    respond(402, { error: "plan_upgrade_required", capability: "videoReviews" });
  if (declaredVideo && (await videoRefused())) return upgradeRequired();

  const body: PartialBody = { reader: request.body?.getReader(), chunks: [], total: 0 };
  const refuse = async (response: Response) => {
    await body.reader?.cancel().catch(() => {});
    return response;
  };
  let isVideo = declaredVideo;
  if (sniffs) {
    isVideo = (await sniffMediaKind(body)) === "video";
    if (isVideo && (await videoRefused())) return refuse(upgradeRequired());
    await preflight(isVideo ? "video" : "image").catch(async (error: unknown) => {
      await body.reader?.cancel().catch(() => {});
      throw error;
    });
  }
  const maxBytes = isVideo ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
  if (Number(request.headers.get("content-length") ?? "") > maxBytes) {
    return refuse(respond(413, { error: "file_too_large" }));
  }
  await readUntil(body, maxBytes + 1);
  if (body.total > maxBytes) return refuse(respond(413, { error: "file_too_large" }));
  return respond(201, await upload(joinChunks(body)));
}

/**
 * Web-standard HTTP handler for:
 *   GET  /v1/collect/:token          (hosted review page for browsers, JSON form context otherwise)
 *   GET  /v1/collect/preview         (the hosted page for a sample order; submissions off)
 *   GET  /v1/collect/:token/receipt?productId=...  (Idempotency-Key, acceptance only)
 *   POST /v1/collect/:token/submit   (verified-buyer submit / revision, max 3/day per product)
 *   POST /v1/collect/:token/reviews/:reviewId/media  (EXIF-stripped JPEG/PNG/WebP photo upload)
 *   POST /v1/collect/:token/media?productId=...      (returning buyer, requires x-review-binding)
 *   POST /v1/collect/:token/media?reviewId=...       (legacy form of the same upload)
 *   POST /v1/:publicKey/reviews      (public on-site review form with IP+shop rate limit & honeypot)
 *   POST /v1/:publicKey/reviews/:reviewId/media  (on-site upload; `x-upload-token` from the submit)
 *   GET  /v1/verify-review/:token    (confirmation page; never verifies)
 *   POST /v1/verify-review/:token    (spends an on-site review's emailed verification link)
 *   GET  /v1/unsubscribe/:token      (confirmation page; never unsubscribes)
 *   POST /v1/unsubscribe/:token      (RFC 8058 one-click unsubscribe)
 */
export function createCollectionHandler(
  deps: CollectionHandlerDeps,
): (request: Request) => Promise<Response> {
  const allowRate = rateLimiterFor(
    "public-reviews",
    deps.publicRateLimitPerMinute ?? 10,
    deps.sharedRateLimit,
  );
  const limitAnswers = keyedRateLimiter(
    "collect-answers",
    deps.publicRateLimitPerMinute ?? 10,
    deps.sharedRateLimit,
  );

  const limitReceipts = keyedRateLimiter(
    "collect-receipt",
    deps.publicIpRateLimitPerMinute ?? 30,
    deps.sharedRateLimit,
  );
  const limitVerifications = keyedRateLimiter(
    "verify-review",
    deps.publicIpRateLimitPerMinute ?? 30,
    deps.sharedRateLimit,
  );
  const allowMediaUpload = keyedRateLimiterAll(
    [
      { scope: "collect-media-ip", limitPerMinute: deps.mediaUploadPerIpPerMinute ?? 30 },
      { scope: "collect-media-link", limitPerMinute: deps.mediaUploadPerLinkPerMinute ?? 20 },
    ],
    deps.sharedRateLimit,
  );

  const allowIp = publicWriteIpLimiter(
    "public-reviews-ip",
    deps.publicIpRateLimitPerMinute ?? 30,
    deps.sharedRateLimit,
  );

  return async (request) => {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);

    try {
      // GET /v1/collect/:token (HTML form for browser navigation, JSON context for API callers)
      if (
        request.method === "GET" &&
        parts.length === 3 &&
        parts[0] === "v1" &&
        parts[1] === "collect"
      ) {
        // GET /v1/collect/preview: sample order, no token, no database, submissions off.
        if (`/${parts.join("/")}` === PREVIEW_COLLECT_PATH) {
          return htmlResponse(
            200,
            renderHostedForm({
              view: PREVIEW_FORM_VIEW,
              endpoints: null,
              query: url.searchParams,
              locale: pageLocale(request, url),
            }),
          );
        }
        const token = pathSegment(parts[2]);
        const view = await deps.collection.loadFormByToken(token, wantsHtml(request));
        if (wantsHtml(request)) {
          const base = `/v1/collect/${encodeURIComponent(token)}`;
          return htmlResponse(
            200,
            renderHostedForm({
              view,
              endpoints: {
                submit: `${base}/submit`,
                receipt: `${base}/receipt`,
                mediaBase: `${base}/reviews`,
                laterUrl: `${base}/media`,
              },
              query: url.searchParams,
              locale: pageLocale(request, url, view.defaultLocale),
            }),
          );
        }
        const product = pickProduct(view.items, url.searchParams.get("productId"));
        if (product?.incentiveEligible === false)
          return respond(200, {
            ...view,
            incentiveDisclosure: null,
            incentiveRequiresMedia: false,
          });
        return respond(200, view);
      }

      if (
        request.method === "GET" &&
        parts.length === 4 &&
        parts[0] === "v1" &&
        parts[1] === "collect" &&
        parts[3] === "receipt"
      ) {
        const limited = await limitReceipts?.(clientIpFromRequest(request));
        if (limited && !limited.allowed) return rateLimitedResponse(limited.retryAfterSec);
        const product = url.searchParams.getAll("productId");
        const commandId = request.headers.get("idempotency-key");
        if (product.length !== 1 || !isProductId(product[0]) || !commandId || !isUuid(commandId))
          return respond(400, { error: "invalid_command" });
        const confirmed = await deps.collection.hasSubmissionReceipt(
          pathSegment(parts[2]),
          product[0],
          commandId,
        );
        return respond(200, { confirmed }, commandId);
      }

      // POST /v1/collect/:token/submit
      if (
        request.method === "POST" &&
        parts.length === 4 &&
        parts[0] === "v1" &&
        parts[1] === "collect" &&
        parts[3] === "submit"
      ) {
        const token = pathSegment(parts[2]);
        const body = await readJson(request);
        if (
          !body ||
          !isProductId(body.productId) ||
          typeof body.rating !== "number" ||
          typeof body.body !== "string"
        ) {
          return respond(400, { error: "invalid_content" });
        }
        const answers = readCustomAnswers(body);
        if (answers instanceof Response) return answers;
        const language = submittedLanguage(body.language);
        const commandId = request.headers.get("idempotency-key") ?? undefined;
        if (commandId !== undefined && !isUuid(commandId))
          return respond(400, { error: "invalid_command_id" });
        const res = await deps.collection.submitByToken(
          token,
          {
            productId: body.productId,
            rating: body.rating,
            body: body.body,
            ...(typeof body.title === "string" || body.title === null ? { title: body.title } : {}),
            ...(typeof body.authorDisplayName === "string"
              ? { authorDisplayName: body.authorDisplayName }
              : {}),
            ...answers,
            ...(language ? { language } : {}),
          },
          commandId,
        );
        return respond(res.created ? 201 : 200, res, commandId);
      }

      // POST /v1/collect/:token/questions/:questionId/answers (verified-buyer Q&A answer)
      if (
        deps.qaAndAi &&
        request.method === "POST" &&
        parts.length === 6 &&
        parts[0] === "v1" &&
        parts[1] === "collect" &&
        parts[3] === "questions" &&
        parts[5] === "answers"
      ) {
        const limited = await limitAnswers?.(clientIpFromRequest(request));
        if (limited && !limited.allowed) return rateLimitedResponse(limited.retryAfterSec);
        const token = pathSegment(parts[2]);
        const questionId = pathSegment(parts[4]);
        const buyer = await deps.collection.resolveVerifiedBuyerByToken(token);
        if (!allowsCapability(await deps.getEntitlements?.(buyer.tenantId), "qaAndAi")) {
          return respond(404, { error: "not_found" });
        }
        const body = await readJson(request);
        if (
          !body ||
          typeof body.body !== "string" ||
          (body.authorDisplayName !== undefined && typeof body.authorDisplayName !== "string")
        ) {
          return respond(400, { error: "invalid_content" });
        }
        const authorDisplayName =
          body.authorDisplayName !== undefined
            ? body.authorDisplayName
            : (buyer.authorDisplayName ?? undefined);
        try {
          const answer = await deps.qaAndAi.answerQuestion(
            buyer.tenantId,
            questionId,
            {
              body: body.body,
              authorKind: "verified_buyer",
              ...(authorDisplayName !== undefined ? { authorDisplayName } : {}),
            },
            { kind: "person", id: buyer.customerId, role: "verified_buyer" },
          );
          return respond(201, answer);
        } catch (error) {
          if (error instanceof ReviewError && error.code === "rate_limited") {
            return respond(429, { error: "rate_limited" });
          }
          throw error;
        }
      }

      // POST /v1/collect/:token/reviews/:reviewId/media or /v1/collect/:token/media?reviewId=...
      const isNestedMedia = parts.length === 6 && parts[3] === "reviews" && parts[5] === "media";
      const isLegacyMedia = parts.length === 4 && parts[3] === "media";
      if (
        request.method === "POST" &&
        (isNestedMedia || isLegacyMedia) &&
        isMediaUploadPath(url.pathname)
      ) {
        const token = pathSegment(parts[2]);
        const reviewId = isNestedMedia
          ? pathSegment(parts[4])
          : (url.searchParams.get("reviewId") ?? "");
        if (allowMediaUpload) {
          const linkKey = createHash("sha256").update(token).digest("base64url");
          const rate = await allowMediaUpload([clientIpFromRequest(request), linkKey]);
          if (!rate.allowed) return rateLimitedResponse(rate.retryAfterSec);
        }
        const binding = request.headers.get("x-review-binding");
        const products = url.searchParams.getAll("productId");
        if (binding !== null || products.length) {
          if (
            !isLegacyMedia ||
            url.searchParams.has("reviewId") ||
            products.length !== 1 ||
            !isProductId(products[0]) ||
            !binding ||
            !/^[A-Za-z0-9_-]{43}$/.test(binding)
          )
            return respond(400, { error: "invalid_content" });
          const target = { productId: products[0], binding };
          return await receiveMedia(
            request,
            deps.canUploadVideo,
            (kind) => deps.collection.preflightMediaUpload(token, target, kind),
            async (bytes) => {
              await deps.collection.uploadMediaByToken(token, target, bytes);
              return { attached: true };
            },
          );
        }
        if (!isUuid(reviewId)) return respond(400, { error: "invalid_content" });
        return await receiveMedia(
          request,
          deps.canUploadVideo,
          (kind) => deps.collection.preflightMediaUpload(token, reviewId, kind),
          async (bytes) => {
            const { reviewId: _target, ...saved } = await deps.collection.uploadMediaByToken(
              token,
              reviewId,
              bytes,
            );
            return saved;
          },
        );
      }

      // POST /v1/:publicKey/reviews/:reviewId/media (on-site upload with the submit's upload token)
      if (
        request.method === "POST" &&
        parts.length === 5 &&
        parts[0] === "v1" &&
        parts[1] !== "collect" &&
        parts[2] === "reviews" &&
        parts[4] === "media"
      ) {
        const uploadToken = request.headers.get("x-upload-token") ?? "";
        if (!uploadToken) return respond(401, { error: "invalid_token" });
        const publicKey = pathSegment(parts[1]);
        const reviewId = pathSegment(parts[3]);
        if (!isPublicKeySyntax(publicKey)) return respond(404, { error: "not_found" });
        const contentType = request.headers.get("content-type")?.trim().toLowerCase() ?? "";
        if (!contentType.startsWith("image/") && !contentType.startsWith("video/")) {
          return respond(415, { error: "unsupported_media_type" });
        }
        if (allowMediaUpload) {
          const tokenKey = createHash("sha256").update(uploadToken).digest("base64url");
          const rate = await allowMediaUpload([clientIpFromRequest(request), tokenKey]);
          if (!rate.allowed) return rateLimitedResponse(rate.retryAfterSec);
        }
        try {
          return await receiveMedia(
            request,
            deps.canUploadVideo,
            (kind) =>
              deps.collection.preflightOnsiteMediaUpload(publicKey, uploadToken, reviewId, kind),
            async (bytes) => {
              const saved = await deps.collection.uploadOnsiteMedia(
                publicKey,
                uploadToken,
                reviewId,
                bytes,
              );
              return { mediaId: saved.mediaId, status: "pending" };
            },
          );
        } catch (error) {
          // A rejected or unpublished review, or a tenant that went inactive, takes no media.
          if (error instanceof ReviewError && error.code === "illegal_transition") {
            return respond(404, { error: "not_found" });
          }
          throw error;
        }
      }

      // GET|POST /v1/verify-review/:token. Every refused link gets the same page, so none is an oracle.
      if (
        (request.method === "GET" || request.method === "POST") &&
        parts.length === 3 &&
        parts[0] === "v1" &&
        parts[1] === "verify-review"
      ) {
        if (request.method === "GET") {
          return htmlResponse(
            200,
            verifyReviewConfirmPage(`${url.pathname}${url.search}`, pageLocale(request, url)),
          );
        }
        const limited = await limitVerifications?.(clientIpFromRequest(request));
        if (limited && !limited.allowed) return rateLimitedResponse(limited.retryAfterSec);
        const outcome = await deps.collection.verifyOnsiteReview(
          decodePathSegment(parts[2] ?? "") ?? "",
        );
        const locale = pageLocale(request, url);
        const [title, body] = VERIFY_REVIEW_STRINGS[locale][outcome];
        return htmlResponse(outcome === "invalid" ? 404 : 200, messagePage(locale, title, body));
      }

      // GET|POST /v1/unsubscribe/one-click?token=... or /v1/unsubscribe/:token (RFC 8058 one-click)
      if (
        (request.method === "GET" || request.method === "POST") &&
        parts.length === 3 &&
        parts[0] === "v1" &&
        parts[1] === "unsubscribe"
      ) {
        const token =
          parts[2] === "one-click" ? (url.searchParams.get("token") ?? "") : pathSegment(parts[2]);
        const action = `${url.pathname}${url.search}`;
        // A GET never unsubscribes: mail scanners prefetch links. It only offers the button.
        // `?lang=` stays in `action`, so the confirmation and the result page share one language.
        const locale = pageLocale(request, url);
        if (request.method === "GET") {
          return htmlResponse(200, unsubscribePage("confirm", action, locale));
        }
        const res = await deps.requests.handleOneClickUnsubscribe(token);
        if (wantsHtml(request)) {
          return htmlResponse(
            res.ok ? 200 : 400,
            unsubscribePage(res.ok ? "done" : "invalid", action, locale),
          );
        }
        return res.ok ? respond(200, { unsubscribed: true }) : respond(400, { error: res.error });
      }

      // POST /v1/:publicKey/reviews (public on-site form)
      if (
        request.method === "POST" &&
        parts.length === 3 &&
        parts[0] === "v1" &&
        parts[2] === "reviews"
      ) {
        const ip = clientIpFromRequest(request);
        if (allowIp && !(await allowIp(ip))) return respond(429, { error: "rate_limited" });

        const publicKey = pathSegment(parts[1]);
        if (!isPublicKeySyntax(publicKey)) return respond(404, { error: "not_found" });
        const tenant = await deps.resolveActiveTenant?.(publicKey);
        if (deps.resolveActiveTenant && !tenant) return respond(404, { error: "not_found" });
        if (!(await allowRate(`${tenant?.id ?? publicKey}:${ip}`))) {
          return respond(429, { error: "rate_limited" });
        }

        const body = await readJson(request);
        if (!body) return respond(400, { error: "invalid_content" });

        // Honeypot field (`website`): silently drop and log (§5.6).
        if (typeof body.website === "string" && body.website.trim().length > 0) {
          deps.onHoneypotHit?.({ publicKey, ip });
          return respond(202, { accepted: true });
        }

        if (
          !isProductId(body.productId) ||
          typeof body.rating !== "number" ||
          typeof body.body !== "string"
        ) {
          return respond(400, { error: "invalid_content" });
        }
        const answers = readCustomAnswers(body);
        if (answers instanceof Response) return answers;
        const language = submittedLanguage(body.language);

        const created = await deps.collection.submitOnsite(publicKey, {
          productId: body.productId,
          rating: body.rating,
          body: body.body,
          ...(typeof body.title === "string" || body.title === null ? { title: body.title } : {}),
          ...(typeof body.authorDisplayName === "string"
            ? { authorDisplayName: body.authorDisplayName }
            : {}),
          ...(typeof body.email === "string" ? { email: body.email } : {}),
          ...answers,
          ...(language ? { language } : {}),
        });
        return respond(201, created);
      }

      return respond(404, { error: "not_found" });
    } catch (error) {
      return unavailableReviewLink(request, error, "collect") ?? mapError(error);
    }
  };
}
