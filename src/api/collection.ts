import { createHash } from "node:crypto";
import { ReviewError } from "../domain/errors.ts";
import { MAX_IMAGE_BYTES, MAX_VIDEO_BYTES } from "../domain/media-upload.ts";
import { isRecord } from "../domain/policy.ts";
import type { CollectionService } from "../service/collection.ts";
import type { QaAndAiService } from "../service/qa-and-ai.ts";
import type { RequestService } from "../service/requests.ts";
import { decodePathSegment } from "./admin-moderation.ts";

export interface CollectionHandlerDeps {
  readonly collection: CollectionService;
  readonly requests: Pick<RequestService, "handleOneClickUnsubscribe">;
  readonly qaAndAi?: Pick<QaAndAiService, "answerQuestion">;
  /** Max public on-site review posts per IP+shop per 60s window. Default 10. */
  readonly publicRateLimitPerMinute?: number;
  readonly onHoneypotHit?: (meta: { readonly publicKey: string; readonly ip: string }) => void;
  readonly canUploadVideo?: (tenantId: string) => Promise<boolean>;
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

const MAX_RATE_BUCKETS = 4096;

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
    if (error.code === "actor_not_allowed") {
      const detail = isRecord(error.detail) ? error.detail : undefined;
      if (detail?.reason === "plan_entitlement_required") {
        return respond(403, { error: "plan_entitlement_required", detail: error.detail });
      }
      return respond(401, { error: "invalid_token" });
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
async function readBodyCapped(request: Request, limit: number): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > limit) {
    await request.body?.cancel().catch(() => {});
    return null;
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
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
  const rateLimit = deps.publicRateLimitPerMinute ?? 10;
  const buckets = new Map<string, number[]>();

  function allowRate(key: string): boolean {
    const now = Date.now();
    const cutoff = now - 60_000;
    const recent = (buckets.get(key) ?? []).filter((ts) => ts > cutoff);
    if (!buckets.has(key) && buckets.size >= MAX_RATE_BUCKETS) {
      for (const [k, timestamps] of buckets) {
        if (timestamps.every((ts) => ts <= cutoff)) buckets.delete(k);
      }
      if (buckets.size >= MAX_RATE_BUCKETS) {
        const oldest = buckets.keys().next().value;
        if (oldest !== undefined) buckets.delete(oldest);
      }
    }
    if (recent.length >= rateLimit) {
      buckets.delete(key);
      buckets.set(key, recent);
      return false;
    }
    recent.push(now);
    buckets.delete(key);
    buckets.set(key, recent);
    return true;
  }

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
          typeof body.productId !== "string" ||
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
        const token = pathSegment(parts[2]);
        const questionId = pathSegment(parts[4]);
        const buyer = await deps.collection.resolveVerifiedBuyerByToken(token);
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
      }

      // POST /v1/collect/:token/reviews/:reviewId/media or /v1/collect/:token/media?reviewId=...
      const isNestedMedia = parts.length === 6 && parts[3] === "reviews" && parts[5] === "media";
      const isLegacyMedia = parts.length === 4 && parts[3] === "media";
      if (
        request.method === "POST" &&
        (isNestedMedia || isLegacyMedia) &&
        parts[0] === "v1" &&
        parts[1] === "collect"
      ) {
        const token = pathSegment(parts[2]);
        const reviewId = isNestedMedia
          ? pathSegment(parts[4])
          : (url.searchParams.get("reviewId") ?? "");
        if (!reviewId) return respond(400, { error: "invalid_content" });
        // Refuse forged, expired, or revoked links before buffering any upload bytes.
        const { tenantId } = await deps.collection.assertLinkActive(token);
        const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
        const isVideo = contentType.startsWith("video/");
        if (isVideo && deps.canUploadVideo && !(await deps.canUploadVideo(tenantId))) {
          return respond(402, { error: "plan_upgrade_required", capability: "videoReviews" });
        }
        const maxBytes = isVideo ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
        const bytes = await readBodyCapped(request, maxBytes);
        if (!bytes) return respond(413, { error: "file_too_large" });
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
        const publicKey = pathSegment(parts[1]);
        const ip =
          request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
          request.headers.get("cf-connecting-ip")?.trim() ||
          "unknown";

        if (!allowRate(`${publicKey}:${ip}`)) {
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
          typeof body.productId !== "string" ||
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
