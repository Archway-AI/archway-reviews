import { requireLead, type Actor } from "../domain/actor.ts";
import {
  requireCapability,
  type GetEntitlements,
  type TenantEntitlements,
} from "../domain/billing.ts";
import { ReviewError } from "../domain/errors.ts";
import { isRecord } from "../domain/policy.ts";
import { changesLiveCheckoutCro } from "../domain/reviews-profile.ts";
import type { ReviewCore } from "../service/review-core.ts";
import { trimTrailingSlashes } from "../domain/base-url.ts";

export interface AdminAuthContext {
  readonly tenantId: string;
  readonly actor: Actor;
  readonly scopes?: ReadonlySet<string>;
  readonly canApplyDestructive?: boolean;
}

export interface AdminProfileHandlerDeps {
  readonly core: Pick<ReviewCore, "exportProfile" | "planProfile" | "applyProfile">;
  /** Host-supplied auth seam (better-auth / OAuth 2.1 / Base session). Never trust caller body for tenant/actor. */
  readonly authenticate: (request: Request) => Promise<AdminAuthContext | null>;
  readonly getEntitlements?: GetEntitlements;
}

/** The plan gate `config-v1` applies to Checkout CRO, for the legacy profile apply paths. */
export async function requireProfileCapabilities(
  core: Pick<ReviewCore, "exportProfile" | "planProfile">,
  tenantId: string,
  proposal: unknown,
  entitlements: TenantEntitlements | undefined,
): Promise<void> {
  if (!entitlements) return;
  const [current, plan] = await Promise.all([
    core.exportProfile(tenantId),
    core.planProfile(tenantId, proposal),
  ]);
  if (changesLiveCheckoutCro(current.profile.checkoutCro, plan.desired.checkoutCro))
    requireCapability(entitlements, "checkoutCro");
}

const HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: HEADERS });
}

function mapError(error: unknown): Response {
  // The server answers an over-limit body with 413.
  if (error instanceof Error && error.name === "PayloadTooLargeError") throw error;
  if (error instanceof ReviewError) {
    switch (error.code) {
      case "plan_upgrade_required":
        return jsonResponse(402, { error: error.code, detail: error.detail });
      case "actor_not_allowed":
        return jsonResponse(403, { error: error.code });
      case "not_found":
        return jsonResponse(404, { error: error.code });
      case "stale_revision":
      case "command_conflict":
      case "illegal_transition":
        return jsonResponse(409, { error: error.code, detail: error.detail });
      case "policy_names_forbidden_signal":
      case "policy_invalid":
      case "profile_invalid":
      case "profile_contains_secret":
        return jsonResponse(400, { error: error.code, detail: error.detail });
      default:
        return jsonResponse(400, { error: error.code, detail: error.detail });
    }
  }
  return jsonResponse(500, { error: "internal_error" });
}

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await request.json();
    return isRecord(parsed) ? parsed : null;
  } catch (error) {
    if (error instanceof Error && error.name === "PayloadTooLargeError") throw error;
    return null;
  }
}

/**
 * Governed Admin HTTP handler for `reviews-profile.json` Config-as-Code:
 *   GET  /v1/admin/profile        -> export deterministic canonical profile
 *   POST /v1/admin/profile/diff   -> dry-run plan/diff without mutation
 *   POST /v1/admin/profile/apply  -> lead-only idempotent apply with optimistic concurrency
 */
export function createAdminProfileHandler(
  deps: AdminProfileHandlerDeps,
): (request: Request) => Promise<Response> {
  return async (request) => {
    try {
      const auth = await deps.authenticate(request);
      if (!auth) return jsonResponse(401, { error: "unauthorized" });

      const url = new URL(request.url);
      const path = trimTrailingSlashes(url.pathname);

      if (request.method === "GET" && path === "/v1/admin/profile") {
        const exported = await deps.core.exportProfile(auth.tenantId);
        return jsonResponse(200, exported);
      }

      if (request.method === "POST" && path === "/v1/admin/profile/diff") {
        const body = await readJsonBody(request);
        if (!body || !("proposal" in body)) {
          return jsonResponse(400, {
            error: "profile_invalid",
            detail: { issues: ["Expected { proposal }"] },
          });
        }
        const plan = await deps.core.planProfile(auth.tenantId, body.proposal);
        return jsonResponse(200, plan);
      }

      if (request.method === "POST" && path === "/v1/admin/profile/apply") {
        requireLead(auth.actor);
        const body = await readJsonBody(request);
        if (
          !body ||
          !("proposal" in body) ||
          typeof body.expectedVersion !== "number" ||
          !Number.isSafeInteger(body.expectedVersion) ||
          body.expectedVersion < 1 ||
          typeof body.planHash !== "string" ||
          !/^[0-9a-f]{64}$/i.test(body.planHash)
        ) {
          return jsonResponse(400, {
            error: "profile_invalid",
            detail: { issues: ["Expected { proposal, expectedVersion, planHash }"] },
          });
        }
        await requireProfileCapabilities(
          deps.core,
          auth.tenantId,
          body.proposal,
          await deps.getEntitlements?.(auth.tenantId),
        );
        const result = await deps.core.applyProfile(
          auth.tenantId,
          body.proposal,
          {
            tenantId: auth.tenantId,
            baseVersion: body.expectedVersion,
            planHash: body.planHash,
          },
          auth.actor,
        );
        return jsonResponse(200, result);
      }

      return jsonResponse(404, { error: "not_found" });
    } catch (error) {
      return mapError(error);
    }
  };
}
