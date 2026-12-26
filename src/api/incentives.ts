import { requireLead } from "../domain/actor.ts";
import { ReviewError } from "../domain/errors.ts";
import { isUuid } from "../domain/uuid.ts";
import type { IncentiveService } from "../service/incentives.ts";
import { jsonResponse, readJsonBody, reviewErrorResponse } from "./admin-moderation.ts";
import type { AdminAuthContext } from "./admin-profile.ts";

export function createAdminIncentivesHandler(deps: {
  incentives: Pick<
    IncentiveService,
    "getProgram" | "upsertProgram" | "listIssuances" | "pendingReservations" | "issueForReview"
  >;
  authenticate: (request: Request) => Promise<AdminAuthContext | null>;
}) {
  return async (request: Request): Promise<Response> => {
    try {
      const auth = await deps.authenticate(request);
      if (!auth) return jsonResponse(401, { error: "unauthorized" });
      const { tenantId, actor } = auth;
      const { incentives } = deps;
      const { pathname, searchParams } = new URL(request.url);
      if (pathname === "/v1/admin/incentives/program" && request.method === "GET") {
        return jsonResponse(200, await incentives.getProgram(tenantId));
      }
      if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
      if (pathname === "/v1/admin/incentives/program" && request.method === "PUT") {
        requireLead(actor);
        const body = await readJsonBody(request);
        if (!body) throw new ReviewError("invalid_command");
        return jsonResponse(200, await incentives.upsertProgram(tenantId, body, actor));
      }
      if (pathname === "/v1/admin/incentives/reservations" && request.method === "GET") {
        requireLead(actor);
        for (const key of searchParams.keys()) {
          if ((key !== "after" && key !== "limit") || searchParams.getAll(key).length !== 1)
            throw new ReviewError("invalid_command");
        }
        const size = searchParams.get("limit") ?? "50";
        if (!/^\d{1,3}$/.test(size)) throw new ReviewError("invalid_command");
        return jsonResponse(
          200,
          await incentives.pendingReservations(
            tenantId,
            actor,
            searchParams.get("after"),
            Number(size),
          ),
        );
      }
      if (pathname === "/v1/admin/incentives/issuances" && request.method === "GET") {
        const page: { limit?: number; offset?: number } = {};
        for (const key of ["limit", "offset"] as const) {
          const raw = searchParams.get(key);
          if (raw === null) continue;
          if (!/^\d+$/.test(raw)) throw new ReviewError("invalid_command");
          page[key] = Number(raw);
        }
        return jsonResponse(200, {
          issuances: await incentives.listIssuances(tenantId, page, actor),
        });
      }
      const issue = /^\/v1\/admin\/incentives\/issue\/([^/]+)$/.exec(pathname);
      if (issue && request.method === "POST") {
        const reviewId = issue[1]!;
        if (!isUuid(reviewId)) throw new ReviewError("invalid_command", { field: "reviewId" });
        const result = await incentives.issueForReview(tenantId, reviewId);
        return jsonResponse(result.issued && !result.alreadyIssued ? 201 : 200, result);
      }
      return jsonResponse(404, { error: "not_found" });
    } catch (error) {
      return reviewErrorResponse(error);
    }
  };
}
