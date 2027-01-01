import { unavailableReviewLink } from "./unavailable-review-link.ts";
import { createHash } from "node:crypto";
import { requireLead } from "../domain/actor.ts";
import { ReviewError } from "../domain/errors.ts";
import { FREE_PRODUCT_DISCLOSURE_TEXT } from "../domain/incentive-disclosure.ts";
import { isRecord } from "../domain/policy.ts";
import {
  RECIPIENT_STATUSES,
  isCampaignAction,
  safeSamplingProductLabel,
  samplingDisclosureProblem,
  type RecipientStatus,
} from "../domain/sampling.ts";
import { isUuid } from "../domain/uuid.ts";
import type { SamplingService } from "../service/sampling.ts";
import {
  decodePathSegment,
  intParam,
  jsonResponse,
  readJsonBody,
  reviewErrorResponse,
} from "./admin-moderation.ts";
import type { AdminAuthContext } from "./admin-profile.ts";
import {
  clientIpFromRequest,
  keyedRateLimiter,
  publicWriteIpLimiter,
  rateLimitedResponse,
  type SharedRateLimit,
} from "./rate-limit.ts";

type AdminSampling = Pick<
  SamplingService,
  | "createCampaign"
  | "updateCampaign"
  | "listCampaigns"
  | "getCampaign"
  | "transition"
  | "enrollRecipients"
  | "listRecipients"
  | "markShipped"
  | "optOut"
>;

const CAMPAIGN_PATH = /^\/v1\/admin\/sampling\/campaigns\/([^/]+)(?:\/(.+))?$/;

/**
 * `/v1/admin/sampling/campaigns*`. Reads are open to any signed-in actor except the roster, which
 * is person-only. Every write needs a lead.
 */
export function createAdminSamplingHandler(deps: {
  sampling: AdminSampling;
  authenticate: (request: Request) => Promise<AdminAuthContext | null>;
}) {
  return async (request: Request): Promise<Response> => {
    try {
      const auth = await deps.authenticate(request);
      if (!auth) return jsonResponse(401, { error: "unauthorized" });
      const { tenantId, actor } = auth;
      const { sampling } = deps;
      const { pathname, searchParams } = new URL(request.url);
      const method = request.method;

      const page = () => {
        const limit = intParam(searchParams.get("limit"));
        const offset = intParam(searchParams.get("offset"));
        return {
          ...(limit === undefined ? {} : { limit }),
          ...(offset === undefined ? {} : { offset }),
        };
      };

      if (pathname === "/v1/admin/sampling/campaigns") {
        if (method === "GET") {
          return jsonResponse(200, { campaigns: await sampling.listCampaigns(tenantId, page()) });
        }
        if (method === "POST") {
          if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
          requireLead(actor);
          const body = await readJsonBody(request);
          if (!body) throw new ReviewError("invalid_command");
          return jsonResponse(201, await sampling.createCampaign(tenantId, body));
        }
        return jsonResponse(404, { error: "not_found" });
      }

      const match = CAMPAIGN_PATH.exec(pathname);
      if (!match) return jsonResponse(404, { error: "not_found" });
      const id = decodePathSegment(match[1]!);
      if (!id || !isUuid(id)) throw new ReviewError("not_found");
      const rest = match[2];

      if (rest === undefined) {
        if (method === "GET") return jsonResponse(200, await sampling.getCampaign(tenantId, id));
        if (method === "PATCH") {
          if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
          requireLead(actor);
          const body = await readJsonBody(request);
          if (!body) throw new ReviewError("invalid_command");
          return jsonResponse(200, await sampling.updateCampaign(tenantId, id, body));
        }
        return jsonResponse(404, { error: "not_found" });
      }

      if (method === "POST" && isCampaignAction(rest)) {
        if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
        requireLead(actor);
        return jsonResponse(200, await sampling.transition(tenantId, id, rest));
      }

      if (rest === "recipients") {
        if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
        if (method === "GET") {
          const status = searchParams.get("status");
          if (status !== null && !(RECIPIENT_STATUSES as readonly string[]).includes(status)) {
            throw new ReviewError("invalid_command", { field: "status" });
          }
          return jsonResponse(200, {
            recipients: await sampling.listRecipients(tenantId, id, {
              ...(status === null ? {} : { status: status as RecipientStatus }),
              ...page(),
            }),
          });
        }
        if (method === "POST") {
          requireLead(actor);
          const body = await readJsonBody(request);
          if (!body) throw new ReviewError("invalid_command");
          return jsonResponse(201, await sampling.enrollRecipients(tenantId, id, body.recipients));
        }
        return jsonResponse(404, { error: "not_found" });
      }

      if (rest === "recipients/ship" && method === "POST") {
        if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
        requireLead(actor);
        const body = await readJsonBody(request);
        if (!body) throw new ReviewError("invalid_command");
        return jsonResponse(
          200,
          await sampling.markShipped(tenantId, id, body.recipientIds, body.shipmentReference),
        );
      }

      const optOut = /^recipients\/([^/]+)\/opt-out$/.exec(rest);
      if (optOut && method === "POST") {
        if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
        requireLead(actor);
        const recipientId = decodePathSegment(optOut[1]!);
        if (!recipientId || !isUuid(recipientId)) throw new ReviewError("not_found");
        await sampling.optOut(tenantId, id, recipientId);
        return jsonResponse(200, { ok: true });
      }

      return jsonResponse(404, { error: "not_found" });
    } catch (error) {
      return reviewErrorResponse(error);
    }
  };
}

const PUBLIC_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
} as const;

function respond(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: PUBLIC_HEADERS });
}

/** Same mapping as `/v1/collect/`: a bad link is 401, an expired one 410, a closed one 409. */
function mapError(error: unknown): Response {
  if (error instanceof ReviewError) {
    if (error.code === "actor_not_allowed") return respond(401, { error: "invalid_token" });
    if (error.code === "stale_revision") return respond(410, { error: "expired_token" });
    if (error.code === "not_found") return respond(404, { error: "not_found" });
    if (error.code === "illegal_transition") return respond(409, { error: "illegal_transition" });
    return respond(400, {
      error: error.code,
      ...(isRecord(error.detail) ? { detail: error.detail } : {}),
    });
  }
  if (error instanceof Error && error.name === "PayloadTooLargeError") {
    return respond(413, { error: "payload_too_large" });
  }
  return respond(500, { error: "internal_error" });
}

const MAX_SUBMIT_BODY_BYTES = 32 * 1024;

/** `mapError` answers it with 413 `payload_too_large`. */
const payloadTooLarge = () =>
  Object.assign(new Error("payload_too_large"), { name: "PayloadTooLargeError" });

/**
 * Reads at most `limit` bytes of JSON, cancelling the stream as soon as it runs over. A body over
 * the limit throws `PayloadTooLargeError`; a body that is not a JSON object returns null.
 */
async function readBoundedJson(
  request: Request,
  limit: number,
): Promise<Record<string, unknown> | null> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) throw payloadTooLarge();
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw payloadTooLarge();
    }
    chunks.push(value);
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const escapeHtml = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

const FORM_STYLE = `
    body{font-size:14px;line-height:1.43;font-family:system-ui,-apple-system,sans-serif;max-width:560px;margin:2rem auto;padding:0 1rem;color:#1c1917;background:#ffffff}
    h1{font-size:24px;font-weight:600;margin:0}
    .disclosure+p,#receipt p,#rating-word{color:#57534e}
    label,legend,strong{font-weight:500;font-size:13px}
    label{display:block;margin-top:1rem;margin-bottom:.25rem}
    input,textarea,button{width:100%;box-sizing:border-box;padding:.6rem .75rem;border:1px solid #d1d5db;border-radius:6px;font:inherit}
    input,textarea{color:inherit}button{font-size:13px;margin-top:1.25rem;background:#1c1917;color:#ffffff;border:none;cursor:pointer;font-weight:500}
    .disclosure{font-weight:500} .hint{color:#78716c;font-size:13px;margin:.25rem 0}
    .status{margin-top:1rem;font-size:.95rem}
    fieldset{padding:0;margin:1.25rem 0;border:0}
    legend{padding:0}
    .stars{display:flex;gap:4px}
    .stars input{position:absolute;width:1px;height:1px;opacity:0;padding:0}
    .stars label{cursor:pointer;font-size:32px;line-height:1.4;margin:0;padding:0 4px;color:#d1d5db}
    .stars:has(input:checked) label{color:currentColor}
    .stars input:checked~input+label{color:#d1d5db}
    .stars input:focus-visible+label{outline:2px solid currentColor}
    .product{display:flex;align-items:center;gap:12px;overflow-wrap:anywhere;border:1px solid #8884;border-radius:8px;padding:.5rem .75rem;margin-top:6px}.product span{background:#8882;padding:10px 14px;border-radius:6px}
    #receipt{text-align:center;margin:12vh auto;outline:none}
    [hidden]{display:none}
    @media(prefers-color-scheme:dark){body{color-scheme:dark;background:#181818;color:#fafafa}.hint,.disclosure+p,#receipt p,#rating-word{color:#ccc}button{background:#fafafa;color:#181818}.stars label,.stars input:checked~input+label{color:#777}.stars:has(input:checked) label{color:currentColor}}
  `;

const FORM_SCRIPT = `
    document.getElementById("review-form").addEventListener("change", function(e){
      if(e.target.name==="rating") document.getElementById("rating-word").textContent=e.target.nextElementSibling.title;
    });
    document.getElementById("review-form").addEventListener("submit", async function (e) {
      e.preventDefault();
      var form = e.currentTarget;
      var status = document.getElementById("status");
      var chosen = form.querySelector('input[name="rating"]:checked');
      if (!chosen) {
        status.textContent = "Please select a rating before submitting.";
        return;
      }
      var button = form.querySelector("button");
      if (button.disabled) return;
      button.disabled = true;
      status.textContent = "Submitting…";
      var titleInput = form.elements.namedItem("title");
      var bodyInput = form.elements.namedItem("body");
      var authorInput = form.elements.namedItem("authorDisplayName");
      var payload = {
        rating: Number(chosen.value),
        title: (titleInput && titleInput.value ? titleInput.value.trim() : "") || null,
        body: bodyInput && bodyInput.value ? bodyInput.value : "",
        authorDisplayName: (authorInput && authorInput.value ? authorInput.value.trim() : "") || undefined
      };
      try {
        var res = await fetch(location.pathname, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload)
        });
        if(res.ok){
          form.hidden=true;
          document.getElementById("receipt").hidden=false;
          document.getElementById("receipt").focus();
          return;
        }
        status.textContent = "Could not submit review. Please check your details and try again.";
      } catch (_err) {
        status.textContent = "Network error submitting review. Please try again.";
      } finally { button.disabled = false; }
    });
  `;

const FORM_CSP = [
  "default-src 'none'",
  `style-src 'sha256-${createHash("sha256").update(FORM_STYLE, "utf8").digest("base64")}'`,
  `script-src 'sha256-${createHash("sha256").update(FORM_SCRIPT, "utf8").digest("base64")}'`,
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

function renderForm(view: {
  readonly productId: string;
  readonly disclosureText: string;
  readonly campaignName: string;
}): string {
  const safeDisclosure =
    samplingDisclosureProblem(view.disclosureText) === null
      ? view.disclosureText
      : FREE_PRODUCT_DISCLOSURE_TEXT;
  const safeProduct = safeSamplingProductLabel(view.productId);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <title>Write a review</title>
  <style>${FORM_STYLE}</style>
</head>
<body>
  <form id="review-form">
    <h1>Write a review</h1>
    <p class="disclosure">${escapeHtml(safeDisclosure)}</p>
    <p>Share what you honestly think. Any rating is welcome.</p>
    <strong>Your item</strong>
    <p class="product"><span aria-hidden="true">${escapeHtml([...safeProduct][0]?.toUpperCase() ?? "")}</span>${escapeHtml(safeProduct)}</p>
    <fieldset><legend>Your rating</legend><div class="stars">
    ${["Poor", "Fair", "Okay", "Good", "Excellent"].map((word, i) => `<input type="radio" name="rating" id="rating-${i + 1}" value="${i + 1}" required aria-label="${i + 1} of 5, ${word}"><label for="rating-${i + 1}" title="${word}"><span aria-hidden="true">&#9733;</span></label>`).join("")}
    </div><p class="hint" id="rating-word">Select a rating</p></fieldset>
    <label for="title">Headline (optional)</label>
    <input id="title" name="title" maxlength="200" />
    <label for="body">Your review</label>
    <textarea id="body" name="body" rows="5" required maxlength="5000"></textarea>
    <label for="authorDisplayName">Display name (optional)</label>
    <input id="authorDisplayName" name="authorDisplayName" maxlength="100" />
    <p class="hint">Shown with your review.</p>
    <button type="submit">Submit review</button>
    <p id="status" class="status" role="status" aria-live="polite"></p>
  </form>
  <section hidden id="receipt" tabindex="-1" role="status">
    <h1>Thank you for your review</h1>
    <p>We received your review for <bdi>${escapeHtml(safeProduct)}</bdi>.</p>
  </section>
  <script>${FORM_SCRIPT}</script>
</body>
</html>`;
}

export interface PublicSamplingHandlerDeps {
  readonly sampling: Pick<SamplingService, "loadSampleForm" | "submitSample">;
  /** Max review posts per client IP per minute. Default 30. 0 disables. */
  readonly publicIpRateLimitPerMinute?: number;
  /** Max review posts per link per minute. Default 10. 0 disables. */
  readonly linkRateLimitPerMinute?: number;
  readonly sharedRateLimit?: SharedRateLimit;
}

/**
 *   GET  /v1/sample/:token   the disclosure and product of a signed sampling link
 *   POST /v1/sample/:token   a review of any rating from 1 to 5
 */
export function createPublicSamplingHandler(deps: PublicSamplingHandlerDeps) {
  const allowIp = publicWriteIpLimiter(
    "sample-submit-ip",
    deps.publicIpRateLimitPerMinute ?? 30,
    deps.sharedRateLimit,
  );
  const limitLink = keyedRateLimiter(
    "sample-submit-link",
    deps.linkRateLimitPerMinute ?? 10,
    deps.sharedRateLimit,
  );

  return async (request: Request): Promise<Response> => {
    try {
      const url = new URL(request.url);
      const parts = url.pathname.split("/").filter(Boolean);
      if (parts.length !== 3 || parts[0] !== "v1" || parts[1] !== "sample") {
        return respond(404, { error: "not_found" });
      }
      const token = decodePathSegment(parts[2]!);
      if (token === null) throw new ReviewError("invalid_content", { reason: "malformed_path" });

      if (request.method === "GET") {
        const view = await deps.sampling.loadSampleForm(token);
        const accept = request.headers.get("accept") ?? "";
        if (/\btext\/html\b/i.test(accept) && !/^\s*application\/json\b/i.test(accept)) {
          return new Response(renderForm(view), {
            status: 200,
            headers: {
              "content-type": "text/html; charset=utf-8",
              "cache-control": "no-store",
              "referrer-policy": "no-referrer",
              "x-content-type-options": "nosniff",
              "x-frame-options": "DENY",
              "content-security-policy": FORM_CSP,
            },
          });
        }
        return respond(200, view);
      }

      if (request.method === "POST") {
        if (allowIp && !(await allowIp(clientIpFromRequest(request)))) {
          return rateLimitedResponse(60);
        }
        if (limitLink) {
          const decision = await limitLink(createHash("sha256").update(token).digest("hex"));
          if (!decision.allowed) return rateLimitedResponse(decision.retryAfterSec);
        }
        const body = await readBoundedJson(request, MAX_SUBMIT_BODY_BYTES);
        if (!body || typeof body.rating !== "number" || typeof body.body !== "string") {
          return respond(400, { error: "invalid_content" });
        }
        const result = await deps.sampling.submitSample(token, {
          rating: body.rating,
          body: body.body,
          ...(typeof body.title === "string" || body.title === null ? { title: body.title } : {}),
          ...(typeof body.authorDisplayName === "string"
            ? { authorDisplayName: body.authorDisplayName }
            : {}),
        });
        return respond(result.created ? 201 : 200, result);
      }

      return respond(404, { error: "not_found" });
    } catch (error) {
      return unavailableReviewLink(request, error, "sample") ?? mapError(error);
    }
  };
}
