import { createHash } from "node:crypto";
import { allowsCapability, type GetEntitlements } from "../domain/billing.ts";
import { ReviewError } from "../domain/errors.ts";
import { hasControlChars } from "../domain/content.ts";
import { MAX_IMAGE_BYTES, MAX_VIDEO_BYTES, detectMediaKind } from "../domain/media-upload.ts";
import { isRecord } from "../domain/policy.ts";
import type { CollectionService } from "../service/collection.ts";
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

function respond(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: NO_REFERRER_HEADERS });
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const FORM_STYLE = `
    body{font-family:system-ui,-apple-system,sans-serif;max-width:560px;margin:2rem auto;padding:0 1rem;color:#111827;background:#ffffff}
    label{display:block;font-weight:600;margin-top:1rem;margin-bottom:.25rem}
    input,select,textarea,button{width:100%;box-sizing:border-box;padding:.6rem .75rem;border:1px solid #d1d5db;border-radius:6px;font:inherit}
    button{margin-top:1.25rem;background:#111827;color:#ffffff;border:none;cursor:pointer;font-weight:600}
    .status{margin-top:1rem;font-size:.95rem}
  `;

const FORM_SCRIPT = `
    document.getElementById("review-form").addEventListener("submit", async function (e) {
      e.preventDefault();
      var form = e.currentTarget;
      var status = document.getElementById("status");
      status.textContent = "Submitting…";
      var payload = {
        productId: form.productId.value,
        rating: Number(form.rating.value),
        title: form.title.value.trim() || null,
        body: form.body.value,
        authorDisplayName: form.authorDisplayName.value.trim() || undefined
      };
      try {
        var res = await fetch(form.dataset.submitUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload)
        });
        status.textContent = res.ok ? "Thank you! Your review has been submitted." : "Could not submit review. Please check your details and try again.";
      } catch (_err) {
        status.textContent = "Network error submitting review. Please try again.";
      }
    });
  `;

const COLLECTION_FORM_CSP = [
  "default-src 'none'",
  `style-src 'sha256-${createHash("sha256").update(FORM_STYLE, "utf8").digest("base64")}'`,
  `script-src 'sha256-${createHash("sha256").update(FORM_SCRIPT, "utf8").digest("base64")}'`,
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

function renderCollectionHtmlForm(
  token: string,
  view: {
    readonly orderId: string;
    readonly items: readonly { readonly productId: string; readonly title: string }[];
  },
  selectedProductId: string | null,
): string {
  const activeId =
    (selectedProductId && view.items.some((i) => i.productId === selectedProductId)
      ? selectedProductId
      : view.items[0]?.productId) ?? "";
  const options = view.items
    .map((item) => {
      const sel = item.productId === activeId ? " selected" : "";
      return `<option value="${escapeHtml(item.productId)}"${sel}>${escapeHtml(item.title)}</option>`;
    })
    .join("");
  const submitEndpoint = `/v1/collect/${encodeURIComponent(token)}/submit`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <title>Write a Review</title>
  <style>${FORM_STYLE}</style>
</head>
<body>
  <h1>Write a Review</h1>
  <form id="review-form" data-submit-url="${escapeHtml(submitEndpoint)}">
    <label for="productId">Product</label>
    <select id="productId" name="productId" required>${options}</select>
    <label for="rating">Rating (1 to 5)</label>
    <select id="rating" name="rating" required>
      <option value="" selected disabled>Choose a rating</option>
      <option value="5">5 — Excellent</option>
      <option value="4">4 — Good</option>
      <option value="3">3 — Okay</option>
      <option value="2">2 — Fair</option>
      <option value="1">1 — Poor</option>
    </select>
    <label for="title">Headline (optional)</label>
    <input id="title" name="title" maxlength="200" />
    <label for="body">Your honest review</label>
    <textarea id="body" name="body" rows="5" required maxlength="5000"></textarea>
    <label for="authorDisplayName">Display name (optional)</label>
    <input id="authorDisplayName" name="authorDisplayName" maxlength="100" />
    <button type="submit">Submit Review</button>
    <p id="status" class="status" role="status" aria-live="polite"></p>
  </form>
  <script>${FORM_SCRIPT}</script>
</body>
</html>`;
}

function pathSegment(raw: string | undefined): string {
  const decoded = decodePathSegment(raw ?? "");
  if (decoded === null) throw new ReviewError("invalid_content", { reason: "malformed_path" });
  return decoded;
}

function mapError(error: unknown): Response {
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
    if (error.code === "command_conflict") return respond(429, { error: "rate_limited" });
    if (error.code === "invalid_content") {
      const detail = isRecord(error.detail) ? error.detail : undefined;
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

/**
 * Reads at most `limit` bytes from the request body stream, cancelling the stream as soon as the
 * running total exceeds it. Returns `null` when the body is over the limit.
 */
const MEDIA_UPLOAD_PATH = /^\/v1\/collect\/[^/]+\/(?:reviews\/[^/]+\/)?media\/?$/;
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

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await request.json();
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Web-standard HTTP handler for:
 *   GET  /v1/collect/:token          (signed 1-tap collection form context, Referrer-Policy: no-referrer)
 *   POST /v1/collect/:token/submit   (verified-buyer submit / revision, max 3/day per product)
 *   POST /v1/collect/:token/reviews/:reviewId/media  (EXIF-stripped JPEG/PNG/WebP photo upload)
 *   POST /v1/collect/:token/media?reviewId=...       (legacy form of the same upload)
 *   POST /v1/:publicKey/reviews      (public on-site review form with IP+shop rate limit & honeypot)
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
        const token = pathSegment(parts[2]);
        const view = await deps.collection.loadFormByToken(token);
        const accept = request.headers.get("accept") ?? "";
        if (/\btext\/html\b/i.test(accept) && !/^\s*application\/json\b/i.test(accept)) {
          const selectedProductId = url.searchParams.get("productId");
          return new Response(renderCollectionHtmlForm(token, view, selectedProductId), {
            status: 200,
            headers: {
              "content-type": "text/html; charset=utf-8",
              "cache-control": "no-store",
              "referrer-policy": "no-referrer",
              "x-content-type-options": "nosniff",
              "x-frame-options": "DENY",
              "content-security-policy": COLLECTION_FORM_CSP,
            },
          });
        }
        return respond(200, view);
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
        const res = await deps.collection.submitByToken(token, {
          productId: body.productId,
          rating: body.rating,
          body: body.body,
          ...(typeof body.title === "string" || body.title === null ? { title: body.title } : {}),
          ...(typeof body.authorDisplayName === "string"
            ? { authorDisplayName: body.authorDisplayName }
            : {}),
        });
        return respond(res.created ? 201 : 200, res);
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
        if (!isUuid(reviewId)) return respond(400, { error: "invalid_content" });
        const contentType =
          request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
        const declaredVideo = contentType.startsWith("video/");
        const sniffs = contentType === "" || contentType === "application/octet-stream";
        // Refuse forged links, foreign or published reviews, and full quotas before reading any body bytes.
        const { tenantId } = await deps.collection.preflightMediaUpload(
          token,
          reviewId,
          declaredVideo ? "video" : sniffs ? "any" : "image",
        );
        const videoRefused = async () =>
          deps.canUploadVideo !== undefined && !(await deps.canUploadVideo(tenantId));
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
          await deps.collection
            .preflightMediaUpload(token, reviewId, isVideo ? "video" : "image")
            .catch(async (error: unknown) => {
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
        const bytes = joinChunks(body);
        const saved = await deps.collection.uploadMediaByToken(token, reviewId, bytes);
        return respond(201, saved);
      }

      // POST /v1/unsubscribe/one-click?token=... or POST /v1/unsubscribe/:token (RFC 8058 one-click)
      if (
        request.method === "POST" &&
        parts.length === 3 &&
        parts[0] === "v1" &&
        parts[1] === "unsubscribe"
      ) {
        const token =
          parts[2] === "one-click" ? (url.searchParams.get("token") ?? "") : pathSegment(parts[2]);
        const res = await deps.requests.handleOneClickUnsubscribe(token);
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

        const created = await deps.collection.submitOnsite(publicKey, {
          productId: body.productId,
          rating: body.rating,
          body: body.body,
          ...(typeof body.title === "string" || body.title === null ? { title: body.title } : {}),
          ...(typeof body.authorDisplayName === "string"
            ? { authorDisplayName: body.authorDisplayName }
            : {}),
          ...(typeof body.email === "string" ? { email: body.email } : {}),
        });
        return respond(201, created);
      }

      return respond(404, { error: "not_found" });
    } catch (error) {
      return mapError(error);
    }
  };
}
