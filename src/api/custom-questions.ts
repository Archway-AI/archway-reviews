import type pg from "pg";
import { trimTrailingSlashes } from "../domain/base-url.ts";
import { isSafeKey } from "../domain/content.ts";
import { ReviewError } from "../domain/errors.ts";
import type { CustomQuestionService } from "../service/custom-questions.ts";
import { findActiveTenantByPublicKey } from "../store/tenants.ts";
import {
  decodePathSegment,
  jsonResponse,
  readJsonBody,
  reviewErrorResponse,
} from "./admin-moderation.ts";
import type { AdminAuthContext } from "./admin-profile.ts";
import type { RequestRateGate } from "./rate-limit.ts";

export interface CustomQuestionsHandlerDeps {
  readonly pool: pg.Pool;
  readonly customQuestions: CustomQuestionService;
  readonly authenticate: (request: Request) => Promise<AdminAuthContext | null>;
  /** Optional shared cached lookup for public keys; defaults to direct active-tenant DB lookup. */
  readonly resolveActiveTenant?: (
    publicKey: string,
  ) => Promise<{ readonly id: string } | undefined>;
  /** Refuses a client IP over the shared public read limit, before any database read. */
  readonly limitPublicRead?: RequestRateGate;
}

const ADMIN_PATH = /^\/v1\/admin\/custom-questions(?:\/([^/]+))?$/;
const PUBLIC_PATH =
  /^\/v1\/public\/([^/]+)\/products\/([^/]+)\/(custom-questions|attribute-summary)$/;
const COLLECT_PATH = /^\/v1\/collect\/([^/]+)\/reviews\/([^/]+)\/attributes$/;
const READ_PUBLIC_KEY_PATTERN = /^pk_[A-Za-z0-9_-]{4,64}$/;
const NOT_FOUND = { error: "not_found" } as const;

/** The signed link is in the path, so nothing may cache it or pass it on as a referrer. */
const NO_REFERRER_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
} as const;

function collectResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: NO_REFERRER_HEADERS });
}

/** Same statuses as the other `/v1/collect/*` routes. */
async function collectError(error: unknown): Promise<Response> {
  if (error instanceof ReviewError) {
    if (error.code === "actor_not_allowed") return collectResponse(401, { error: "invalid_token" });
    if (error.code === "stale_revision") return collectResponse(410, { error: "expired_token" });
    if (error.code === "not_found") return collectResponse(404, NOT_FOUND);
  }
  const mapped = reviewErrorResponse(error);
  return collectResponse(mapped.status, await mapped.json());
}

function publicCacheJson(body: unknown, productId: string): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=60, s-maxage=300",
      "surrogate-key": `product:${productId}`,
      "cache-tag": `product:${productId}`,
      "x-content-type-options": "nosniff",
    },
  });
}

/**
 * Merchant custom questions and buyer attributes.
 *
 * Admin (any authenticated actor reads; leads and moderators write):
 *   GET    /v1/admin/custom-questions
 *   POST   /v1/admin/custom-questions
 *   PATCH  /v1/admin/custom-questions/:questionId
 *   DELETE /v1/admin/custom-questions/:questionId
 *
 * Public storefront reads, 404 for every "no", cached 60s/300s:
 *   GET /v1/public/:publicKey/products/:productId/custom-questions
 *   GET /v1/public/:publicKey/products/:productId/attribute-summary
 *
 * Verified buyer, signed collection link:
 *   POST /v1/collect/:token/reviews/:reviewId/attributes   { answers }
 */
export function createCustomQuestionsHandler(
  deps: CustomQuestionsHandlerDeps,
): (request: Request) => Promise<Response> {
  const { pool, customQuestions } = deps;

  async function adminRoute(request: Request, rawId: string | undefined): Promise<Response> {
    try {
      const auth = await deps.authenticate(request);
      if (!auth) return jsonResponse(401, { error: "unauthorized" });
      const { tenantId, actor } = auth;
      if (rawId === undefined) {
        if (request.method === "GET") {
          return jsonResponse(200, { questions: await customQuestions.list(tenantId) });
        }
        if (request.method === "POST") {
          const body = await readJsonBody(request);
          return jsonResponse(201, await customQuestions.create(tenantId, body, actor));
        }
        return jsonResponse(404, NOT_FOUND);
      }
      const id = decodePathSegment(rawId);
      if (!id) return jsonResponse(404, NOT_FOUND);
      if (request.method === "PATCH") {
        const body = await readJsonBody(request);
        return jsonResponse(200, await customQuestions.update(tenantId, id, body, actor));
      }
      if (request.method === "DELETE") {
        return jsonResponse(200, await customQuestions.remove(tenantId, id, actor));
      }
      return jsonResponse(404, NOT_FOUND);
    } catch (error) {
      return reviewErrorResponse(error);
    }
  }

  async function publicRoute(request: Request, match: RegExpExecArray): Promise<Response> {
    if (request.method !== "GET") return jsonResponse(404, NOT_FOUND);
    const limited = await deps.limitPublicRead?.(request);
    if (limited) return limited;
    const publicKey = decodePathSegment(match[1] ?? "");
    const productId = decodePathSegment(match[2] ?? "");
    if (!publicKey || !READ_PUBLIC_KEY_PATTERN.test(publicKey)) return jsonResponse(404, NOT_FOUND);
    if (!productId || !isSafeKey(productId)) return jsonResponse(404, NOT_FOUND);
    try {
      const tenant = deps.resolveActiveTenant
        ? await deps.resolveActiveTenant(publicKey)
        : await findActiveTenantByPublicKey(pool, publicKey);
      if (!tenant) return jsonResponse(404, NOT_FOUND);
      const body =
        match[3] === "custom-questions"
          ? await customQuestions.publicQuestions(tenant.id, productId)
          : await customQuestions.productRollup(tenant.id, productId);
      return publicCacheJson(body, productId);
    } catch (error) {
      return reviewErrorResponse(error);
    }
  }

  async function collectRoute(request: Request, match: RegExpExecArray): Promise<Response> {
    if (request.method !== "POST") return collectResponse(404, NOT_FOUND);
    const token = decodePathSegment(match[1] ?? "");
    const reviewId = decodePathSegment(match[2] ?? "");
    if (!token || !reviewId) return collectResponse(404, NOT_FOUND);
    try {
      const body = await readJsonBody(request);
      return collectResponse(
        200,
        await customQuestions.submitAnswersByToken(token, reviewId, body?.answers),
      );
    } catch (error) {
      return collectError(error);
    }
  }

  return async (request) => {
    const path = trimTrailingSlashes(new URL(request.url).pathname);
    const admin = ADMIN_PATH.exec(path);
    if (admin) return adminRoute(request, admin[1]);
    const read = PUBLIC_PATH.exec(path);
    if (read) return publicRoute(request, read);
    const collect = COLLECT_PATH.exec(path);
    if (collect) return collectRoute(request, collect);
    return jsonResponse(404, NOT_FOUND);
  };
}
