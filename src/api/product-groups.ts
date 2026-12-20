import type pg from "pg";
import { requireLead } from "../domain/actor.ts";
import { requireCapability, type GetEntitlements } from "../domain/billing.ts";
import { isSafeKey } from "../domain/content.ts";
import { ReviewError } from "../domain/errors.ts";
import {
  parseProductGroupMemberInput,
  PRODUCT_GROUP_CACHE_TAG_PREFIX,
} from "../domain/product-groups.ts";
import { isUuid } from "../domain/uuid.ts";
import type { ProductGroupService } from "../service/product-groups.ts";
import { withTenantTransaction } from "../store/db.ts";
import { findActiveTenantByPublicKey } from "../store/tenants.ts";
import {
  decodePathSegment,
  jsonResponse,
  readJsonBody,
  reviewErrorResponse,
} from "./admin-moderation.ts";
import type { AdminAuthContext } from "./admin-profile.ts";
import type { RequestRateGate } from "./rate-limit.ts";

export interface ProductGroupsHandlerDeps {
  readonly pool: pg.Pool;
  readonly productGroups: ProductGroupService;
  readonly authenticate: (request: Request) => Promise<AdminAuthContext | null>;
  readonly getEntitlements?: GetEntitlements;
  /** Refuses a client IP over the shared public read limit, before any database read. */
  readonly limitPublicRead?: RequestRateGate;
}

const NOT_FOUND = { error: "not_found" } as const;

function publicJson(body: unknown, productId: string, groupIds: readonly string[]): Response {
  const tags = [
    ...(isSafeKey(productId) ? [`product:${productId}`] : []),
    ...groupIds.map((id) => `${PRODUCT_GROUP_CACHE_TAG_PREFIX}${id}`),
  ];
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=60, s-maxage=300",
      ...(tags.length ? { "surrogate-key": tags.join(" "), "cache-tag": tags.join(",") } : {}),
      "x-content-type-options": "nosniff",
    },
  });
}

function parseIntParam(value: string | null): number | undefined {
  if (value === null) return undefined;
  return /^\d{1,6}$/.test(value) ? Number(value) : Number.NaN;
}

async function findShareTarget(
  pool: pg.Pool,
  ownerTenantId: string,
  groupKey: string,
  shareId: string,
): Promise<{ targetTenantId: string; targetProductId: string } | undefined> {
  if (!isUuid(ownerTenantId) || !isUuid(shareId)) return undefined;
  return withTenantTransaction(pool, ownerTenantId, async (db) => {
    const { rows } = await db.query<{ targetTenantId: string; targetProductId: string }>(
      `select s.target_tenant_id as "targetTenantId", s.target_product_id as "targetProductId"
       from product_review_group_share s
       join product_review_group g on g.tenant_id = s.owner_tenant_id and g.id = s.group_id
       where s.owner_tenant_id = $1 and g.group_key = $2 and s.id = $3`,
      [ownerTenantId, groupKey, shareId],
    );
    return rows[0];
  });
}

/**
 * Product review groups (SKU families, bundles, regional and sister stores).
 *
 * Admin, lead-only for writes (`:groupId` is the tenant's stable `groupKey`):
 *   GET    /v1/admin/product-groups
 *   POST   /v1/admin/product-groups                              { groupKey, scope, title, members? }
 *   POST   /v1/admin/product-groups/:groupId/members             { members }
 *   DELETE /v1/admin/product-groups/:groupId/members/:productId
 *   POST   /v1/admin/product-groups/:groupId/shares              { targetTenantId, targetProductId }
 *   DELETE /v1/admin/product-groups/:groupId/shares/:shareId
 *
 * Public storefront reads, same 404-for-every-"no" convention as `public-read.ts`:
 *   GET /v1/public/:publicKey/products/:productId/group-rollup
 *   GET /v1/public/:publicKey/products/:productId/group-reviews?limit=&offset=
 */
export function createProductGroupsHandler(
  deps: ProductGroupsHandlerDeps,
): (request: Request) => Promise<Response> {
  const { pool, productGroups } = deps;

  async function publicRoute(request: Request, parts: readonly string[]): Promise<Response> {
    const [, , rawKey, products, rawProduct, view] = parts;
    if (
      request.method !== "GET" ||
      parts.length !== 6 ||
      products !== "products" ||
      (view !== "group-rollup" && view !== "group-reviews")
    ) {
      return jsonResponse(404, NOT_FOUND);
    }
    const limited = await deps.limitPublicRead?.(request);
    if (limited) return limited;
    const publicKey = decodePathSegment(rawKey ?? "");
    const productId = decodePathSegment(rawProduct ?? "");
    if (!publicKey || !productId) return jsonResponse(404, NOT_FOUND);
    const tenant = await findActiveTenantByPublicKey(pool, publicKey);
    if (!tenant) return jsonResponse(404, NOT_FOUND);

    try {
      if (view === "group-rollup") {
        const { rollup, groupIds } = await productGroups.rollupWithGroupIds(tenant.id, productId);
        return publicJson(rollup, productId, groupIds);
      }
      const url = new URL(request.url);
      const limit = parseIntParam(url.searchParams.get("limit")) ?? 20;
      const offset = parseIntParam(url.searchParams.get("offset")) ?? 0;
      const { reviews, groupIds } = await productGroups.sharedReviewPage(tenant.id, productId, {
        limit,
        offset,
      });
      const shown = reviews.map(({ sourceTenantId: _hidden, ...review }) => review);
      return publicJson({ productId, limit, offset, reviews: shown }, productId, groupIds);
    } catch (error) {
      if (error instanceof ReviewError && error.code === "invalid_command") {
        return reviewErrorResponse(error);
      }
      if (error instanceof ReviewError) return jsonResponse(404, NOT_FOUND);
      throw error;
    }
  }

  async function adminRoute(request: Request, parts: readonly string[]): Promise<Response> {
    const auth = await deps.authenticate(request);
    if (!auth) return jsonResponse(401, { error: "unauthorized" });

    const [groupKey, sub, rawItem] = parts.slice(3).map((p) => decodePathSegment(p));
    if ([groupKey, sub, rawItem].includes(null) || parts.length > 6) {
      return jsonResponse(404, NOT_FOUND);
    }
    const { tenantId, actor } = auth;

    try {
      if (request.method === "GET" && parts.length === 3) {
        return jsonResponse(200, { groups: await productGroups.listGroups(tenantId) });
      }
      if (request.method === "GET" && groupKey === "incoming-shares" && parts.length === 4) {
        if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
        return jsonResponse(200, { shares: await productGroups.listIncomingShares(tenantId) });
      }
      requireLead(actor);

      if (
        request.method === "POST" &&
        groupKey === "incoming-shares" &&
        sub &&
        rawItem === "accept" &&
        parts.length === 6
      ) {
        requireCapability(await deps.getEntitlements?.(tenantId), "productGroups");
        return jsonResponse(200, await productGroups.acceptShare(tenantId, sub));
      }
      if (
        request.method === "DELETE" &&
        groupKey === "incoming-shares" &&
        sub &&
        parts.length === 5
      ) {
        return jsonResponse(200, await productGroups.revokeIncomingShare(tenantId, sub));
      }

      if (request.method === "POST" && parts.length === 3) {
        requireCapability(await deps.getEntitlements?.(tenantId), "productGroups");
        const body = await readJsonBody(request);
        if (!body) throw new ReviewError("invalid_command", { field: "group" });
        const { members, ...group } = body;
        const parsedMembers =
          members !== undefined ? parseProductGroupMemberInput(members) : undefined;
        let saved = await productGroups.upsertGroup(tenantId, group);
        if (parsedMembers !== undefined) {
          saved = await productGroups.addMembers(tenantId, saved.groupKey, parsedMembers);
        }
        return jsonResponse(200, saved);
      }
      if (groupKey === undefined || groupKey === null) return jsonResponse(404, NOT_FOUND);

      if (request.method === "POST" && sub === "members" && parts.length === 5) {
        requireCapability(await deps.getEntitlements?.(tenantId), "productGroups");
        const body = await readJsonBody(request);
        return jsonResponse(200, await productGroups.addMembers(tenantId, groupKey, body?.members));
      }
      if (request.method === "DELETE" && sub === "members" && rawItem) {
        return jsonResponse(200, await productGroups.removeMember(tenantId, groupKey, rawItem));
      }
      if (request.method === "POST" && sub === "shares" && parts.length === 5) {
        requireCapability(await deps.getEntitlements?.(tenantId), "productGroups");
        const body = await readJsonBody(request);
        if (
          !body ||
          typeof body.targetTenantId !== "string" ||
          typeof body.targetProductId !== "string"
        ) {
          throw new ReviewError("invalid_command", {
            expected: "{ targetTenantId, targetProductId }",
          });
        }
        const share = await productGroups.grantShare(tenantId, {
          groupKey,
          targetTenantId: body.targetTenantId,
          targetProductId: body.targetProductId,
        });
        return jsonResponse(201, share);
      }
      if (request.method === "DELETE" && sub === "shares" && rawItem) {
        const target = await findShareTarget(pool, tenantId, groupKey, rawItem);
        if (!target) throw new ReviewError("not_found");
        return jsonResponse(
          200,
          await productGroups.revokeShare(tenantId, { groupKey, ...target }),
        );
      }
      return jsonResponse(404, NOT_FOUND);
    } catch (error) {
      return reviewErrorResponse(error);
    }
  }

  return async (request) => {
    const parts = new URL(request.url).pathname.split("/").filter(Boolean);
    if (parts[0] === "v1" && parts[1] === "public") return publicRoute(request, parts);
    if (parts[0] === "v1" && parts[1] === "admin" && parts[2] === "product-groups") {
      return adminRoute(request, parts);
    }
    return jsonResponse(404, NOT_FOUND);
  };
}
