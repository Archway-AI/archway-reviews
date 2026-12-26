import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import {
  parseAbuseReport,
  parseHelpfulVote,
  type ShopperFingerprint,
} from "../domain/helpfulness.ts";
import { isUuid } from "../domain/uuid.ts";
import type { HelpfulnessService } from "../service/helpfulness.ts";
import type { PublicReads } from "../service/public-reads.ts";
import {
  decodePathSegment,
  jsonResponse,
  readJsonBody,
  reviewErrorResponse,
} from "./admin-moderation.ts";
import type { AdminAuthContext } from "./admin-profile.ts";
import { isPublicKeySyntax } from "./path.ts";
import {
  clientIpFromRequest,
  publicWriteIpLimiter,
  type RateLimiter,
  type SharedRateLimit,
} from "./rate-limit.ts";

export interface HelpfulnessHandlerDeps {
  readonly reads: Pick<PublicReads, "tenantForKey">;
  readonly helpfulness: HelpfulnessService;
  /** Votes allowed per client IP per minute, counted before any read. Default 60. 0 disables. */
  readonly voteRateLimitPerMinute?: number;
  /** Abuse reports allowed per client IP per minute, counted before any read. Default 10. 0 disables. */
  readonly reportRateLimitPerMinute?: number;
  readonly sharedRateLimit?: SharedRateLimit;
  /** The in-process limiters' clock. Default the system clock. */
  readonly clock?: Clock;
}

function respond(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      ...headers,
    },
  });
}

/** Null when the client address may go on, else the 429, or a 503 when the limit store is down. */
async function ipRefusal(
  allow: RateLimiter | undefined,
  request: Request,
): Promise<Response | null> {
  if (!allow) return null;
  try {
    return (await allow(clientIpFromRequest(request)))
      ? null
      : respond(429, { error: "rate_limited" });
  } catch {
    return respond(503, { error: "service_unavailable" }, { "retry-after": "1" });
  }
}

const NOT_FOUND = { error: "not_found" };

function shopperOf(request: Request): ShopperFingerprint {
  return {
    ip: clientIpFromRequest(request),
    userAgent: request.headers.get("user-agent") ?? "",
  };
}

const ACTION = /^\/v1\/([^/]+)\/reviews\/([^/]+)\/(vote|report)\/?$/;

/**
 * Shopper signals on a published review:
 *   POST /v1/:publicKey/reviews/:reviewId/vote    `{ vote: "yes" | "no" }`
 *   POST /v1/:publicKey/reviews/:reviewId/report  `{ reason, note? }`
 * Each is limited per client IP before the key is read. A review that is not published answers
 * 404, the same as a missing one.
 */
export function createHelpfulnessHandler(
  deps: HelpfulnessHandlerDeps,
): (request: Request) => Promise<Response> {
  const { clock } = deps;
  const now = clock ? () => clock.now().getTime() : undefined;
  const limiters = {
    vote: publicWriteIpLimiter(
      "public-vote-ip",
      deps.voteRateLimitPerMinute ?? 60,
      deps.sharedRateLimit,
      now,
    ),
    report: publicWriteIpLimiter(
      "public-report-ip",
      deps.reportRateLimitPerMinute ?? 10,
      deps.sharedRateLimit,
      now,
    ),
  };

  return async (request) => {
    const match = ACTION.exec(new URL(request.url).pathname);
    if (!match || request.method !== "POST") return respond(404, NOT_FOUND);
    const action = match[3] as "vote" | "report";
    const refused = await ipRefusal(limiters[action], request);
    if (refused) return refused;
    const publicKey = decodePathSegment(match[1] ?? "");
    const reviewId = decodePathSegment(match[2] ?? "");
    if (!publicKey || !isPublicKeySyntax(publicKey)) {
      return respond(404, NOT_FOUND);
    }
    if (!reviewId || !isUuid(reviewId)) return respond(404, NOT_FOUND);
    const tenantId = await deps.reads.tenantForKey(publicKey);
    if (!tenantId) return respond(404, NOT_FOUND);
    const body = await readJsonBody(request);
    try {
      if (action === "vote") {
        const vote = parseHelpfulVote(body);
        if (!vote) return respond(400, { error: "invalid_content", field: "vote" });
        return respond(
          200,
          await deps.helpfulness.vote(tenantId, reviewId, shopperOf(request), vote),
        );
      }
      const report = parseAbuseReport(body);
      if (!report) return respond(400, { error: "invalid_content", field: "reason" });
      await deps.helpfulness.report(tenantId, reviewId, shopperOf(request), report);
      return respond(202, { reviewId, reported: true });
    } catch (error) {
      if (error instanceof ReviewError && error.code === "not_found") {
        return respond(404, NOT_FOUND);
      }
      throw error;
    }
  };
}

export interface AdminHelpfulnessHandlerDeps {
  readonly helpfulness: HelpfulnessService;
  readonly authenticate: (request: Request) => Promise<AdminAuthContext | null>;
}

const REPORTS = /^\/v1\/admin\/reviews\/([^/]+)\/reports\/?$/;

/** `GET /v1/admin/reviews/:reviewId/reports`: the shopper reports on one review, for a person. */
export function createAdminHelpfulnessHandler(
  deps: AdminHelpfulnessHandlerDeps,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const match = REPORTS.exec(new URL(request.url).pathname);
    if (!match || request.method !== "GET") return jsonResponse(404, NOT_FOUND);
    try {
      const auth = await deps.authenticate(request);
      if (!auth) return jsonResponse(401, { error: "unauthorized" });
      const reviewId = decodePathSegment(match[1] ?? "");
      if (!reviewId || !isUuid(reviewId)) return jsonResponse(404, NOT_FOUND);
      const result = await deps.helpfulness.listReports(auth.tenantId, reviewId, auth.actor);
      return jsonResponse(200, {
        ...result,
        alertedAt: result.alertedAt?.toISOString() ?? null,
        reports: result.reports.map((report) => ({
          ...report,
          createdAt: report.createdAt.toISOString(),
        })),
      });
    } catch (error) {
      return reviewErrorResponse(error);
    }
  };
}
