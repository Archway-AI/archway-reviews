import { trimTrailingSlashes } from "../domain/base-url.ts";
import { ReviewError } from "../domain/errors.ts";
import {
  REMODERATION_RESOLUTIONS,
  isRemoderationResolution,
  type RemoderationItemView,
  type RemoderationService,
} from "../service/remoderation.ts";
import {
  decodePathSegment,
  intParam,
  jsonResponse,
  readJsonBody,
  reviewErrorResponse,
} from "./admin-moderation.ts";
import type { AdminAuthContext } from "./admin-profile.ts";

export interface AdminRemoderationHandlerDeps {
  readonly remoderation: RemoderationService;
  readonly authenticate: (request: Request) => Promise<AdminAuthContext | null>;
}

/** Paths this handler answers, for the app's router. */
export const ADMIN_REMODERATION_ROUTE = /^\/v1\/admin\/remoderation(?:\/.*)?$/;

const RESOLVE_ROUTE = /^remoderation\/([^/]+)\/resolve$/;

function toWireItem(item: RemoderationItemView) {
  return {
    id: item.id,
    reviewId: item.reviewId,
    importBatchId: item.importBatchId,
    productId: item.review.productId ?? "store",
    authorName: item.review.authorName,
    conflictKind: item.conflictKind,
    expectedReviewRevision: item.expectedReviewRevision,
    currentReviewRevision: item.currentReviewRevision,
    pendingEditAwaitingModeration: item.pendingEditAwaitingModeration === true,
    currentState: item.review.state,
    sourceStatusBefore: item.sourceStatusBefore,
    sourceStatusAfter: item.sourceStatusAfter,
    currentTitle: item.review.title,
    currentBody: item.review.body,
    incomingTitle: item.incoming.title,
    incomingBody: item.incoming.body,
    incomingRatingChanged: item.incomingRatingChanged,
    currentReplyBody: item.review.reply?.body ?? null,
    incomingReplyBody: item.incoming.reply?.body ?? null,
    incomingReplyPublic: item.incoming.reply?.public ?? null,
    incomingReplyPermission: item.incoming.reply?.permission ?? null,
    incomingDisclosureChanged: item.incoming.disclosure !== null,
    currentIncentiveDisclosed: item.review.incentiveDisclosed,
    incomingIncentiveDisclosed: item.incoming.disclosure?.incentiveDisclosed ?? null,
    incomingIncentiveKind: item.incoming.disclosure?.incentiveKind ?? null,
    currentAffiliation: item.review.affiliation,
    incomingAffiliation: item.incoming.disclosure?.affiliation ?? null,
    createdAt: item.createdAt.toISOString(),
  };
}

function resolutionOf(body: Record<string, unknown> | null, fields: readonly string[]) {
  if (!body || Object.keys(body).some((key) => !fields.includes(key)))
    throw new ReviewError("invalid_command");
  if (!isRemoderationResolution(body.resolution))
    throw new ReviewError("invalid_command", {
      field: "resolution",
      allowed: REMODERATION_RESOLUTIONS,
    });
  return body.resolution;
}

/**
 * Re-moderation of reviews an overlapping export changed.
 *
 *   GET  /v1/admin/remoderation?limit=&offset=                  (moderator or lead)
 *   POST /v1/admin/remoderation/:id/resolve    { resolution, expectedReviewRevision? }   (lead only)
 *   POST /v1/admin/remoderation/bulk-resolve
 *        { ids, resolution, expectedReviewRevisions?: { [id]: revision } }  (lead only, up to 100)
 *
 * `resolution` is `keep_existing`, `accept_incoming` or `hold_offline`. A revision the review has
 * moved past answers 409 `stale_revision`, and an item a later export replaced answers 409
 * `command_conflict` with reason `remoderation_superseded`. Listings are rating-blind
 * (16 CFR 465): they say whether the export's rating changed, never what either rating is. Every
 * route is person-only, and a bulk resolution resolves all of its items or none.
 */
export function createAdminRemoderationHandler(
  deps: AdminRemoderationHandlerDeps,
): (request: Request) => Promise<Response> {
  return async (request) => {
    try {
      const auth = await deps.authenticate(request);
      if (!auth) return jsonResponse(401, { error: "unauthorized" });
      const url = new URL(request.url);
      const rest = trimTrailingSlashes(url.pathname).replace(/^\/v1\/admin\//, "");
      const { actor } = auth;
      if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");

      if (rest === "remoderation") {
        if (request.method !== "GET") return jsonResponse(405, { error: "method_not_allowed" });
        if (actor.role !== "lead" && actor.role !== "moderator")
          throw new ReviewError("actor_not_allowed");
        if ([...url.searchParams.keys()].some((key) => key !== "limit" && key !== "offset"))
          throw new ReviewError("invalid_command");
        const limit = intParam(url.searchParams.get("limit"));
        const offset = intParam(url.searchParams.get("offset"));
        const items = await deps.remoderation.listOpen(auth.tenantId, {
          ...(limit === undefined ? {} : { limit }),
          ...(offset === undefined ? {} : { offset }),
        });
        const totalOpen = deps.remoderation.countOpen
          ? await deps.remoderation.countOpen(auth.tenantId)
          : items.length;
        return jsonResponse(200, { items: items.map(toWireItem), totalOpen });
      }

      if (rest === "remoderation/bulk-resolve") {
        if (request.method !== "POST") return jsonResponse(405, { error: "method_not_allowed" });
        const body = await readJsonBody(request);
        const resolution = resolutionOf(body, ["ids", "resolution", "expectedReviewRevisions"]);
        const ids = body?.ids;
        if (!Array.isArray(ids) || !ids.every((id): id is string => typeof id === "string"))
          throw new ReviewError("invalid_command", { field: "ids" });
        const revisions = body?.expectedReviewRevisions;
        if (
          revisions !== undefined &&
          (typeof revisions !== "object" || revisions === null || Array.isArray(revisions))
        )
          throw new ReviewError("invalid_command", { field: "expectedReviewRevisions" });
        const results = await deps.remoderation.bulkResolve(
          auth.tenantId,
          ids,
          resolution,
          actor,
          revisions === undefined
            ? {}
            : {
                expectedReviewRevisions: Object.fromEntries(
                  Object.entries(revisions as Record<string, unknown>).filter(
                    ([, revision]) => revision !== null,
                  ),
                ) as Record<string, number>,
              },
        );
        return jsonResponse(200, { ok: true, resolved: results.length, results });
      }

      const resolve = RESOLVE_ROUTE.exec(rest);
      if (resolve) {
        if (request.method !== "POST") return jsonResponse(405, { error: "method_not_allowed" });
        const itemId = decodePathSegment(resolve[1] ?? "");
        if (itemId === null) return jsonResponse(404, { error: "not_found" });
        const body = await readJsonBody(request);
        const resolution = resolutionOf(body, ["resolution", "expectedReviewRevision"]);
        const revision = body?.expectedReviewRevision;
        // Null is what the listing sends for an item opened before revisions were kept.
        if (
          revision !== undefined &&
          revision !== null &&
          (!Number.isSafeInteger(revision) || (revision as number) < 1)
        )
          throw new ReviewError("invalid_command", { field: "expectedReviewRevision" });
        const result = await deps.remoderation.resolve(
          auth.tenantId,
          itemId,
          resolution,
          actor,
          typeof revision === "number" ? { expectedReviewRevision: revision } : {},
        );
        return jsonResponse(200, { ok: true, ...result });
      }

      return jsonResponse(404, { error: "not_found" });
    } catch (error) {
      return reviewErrorResponse(error);
    }
  };
}
