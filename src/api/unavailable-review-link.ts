import { createHash } from "node:crypto";
import { ReviewError } from "../domain/errors.ts";

const style =
  "body{color-scheme:light dark;background:Canvas;color:light-dark(#1c1917,#fafaf9);font:14px/20px system-ui;margin:0}main{max-width:28rem;margin:24vh auto;padding:24px;text-align:center}h1{font-size:18px;line-height:24px;font-weight:600;letter-spacing:-.015em}";

/** Leave API errors and submission responses to the route's JSON mapper. */
export function unavailableReviewLink(
  request: Request,
  error: unknown,
  kind: "sample" | "collect",
): Response | null {
  if (request.method !== "GET" || !(error instanceof ReviewError)) return null;
  const accept = request.headers.get("accept") ?? "";
  if (!/\btext\/html\b/i.test(accept) || /^\s*application\/json\b/i.test(accept)) return null;
  if (!new RegExp("^/v1/" + kind + "/[^/]+/?$").test(new URL(request.url).pathname)) return null;
  const status =
    error.code === "stale_revision"
      ? 410
      : error.code === "actor_not_allowed"
        ? 401
        : error.code === "not_found"
          ? 404
          : error.code === "illegal_transition"
            ? 409
            : null;
  if (!status) return null;
  const heading =
    kind === "sample"
      ? "This sample review link is unavailable"
      : status === 410
        ? "This review link has expired"
        : status === 409
          ? "This review is closed"
          : "This link is unavailable";
  const reason =
    typeof error.detail === "object" && error.detail !== null && "reason" in error.detail
      ? error.detail.reason
      : undefined;
  const hint =
    kind === "sample"
      ? reason === "invalid_product_id"
        ? "This review link is no longer valid for submission. Please contact the store for a replacement link."
        : "The campaign no longer accepts reviews from this link."
      : "Open the newest review request email and try its link.";
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${heading}</title><style>${style}</style><main><h1>${heading}</h1><p>${hint}</p></main></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "x-frame-options": "DENY",
        "content-security-policy": `default-src 'none'; style-src 'sha256-${createHash("sha256").update(style).digest("base64")}'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
      },
    },
  );
}
