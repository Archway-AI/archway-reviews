import type pg from "pg";
import { requireLead } from "../domain/actor.ts";
import { requireCapability, type GetEntitlements } from "../domain/billing.ts";
import { isSafeKey } from "../domain/content.ts";
import { ReviewError } from "../domain/errors.ts";
import { PRODUCT_GROUP_CACHE_TAG_PREFIX } from "../domain/product-groups.ts";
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

const READ_PUBLIC_KEY_PATTERN = /^pk_[A-Za-z0-9_-]{4,64}$/;

export interface ProductGroupsHandlerDeps {
  readonly pool: pg.Pool;
  readonly productGroups: ProductGroupService;
  readonly authenticate: (request: Request) => Promise<AdminAuthContext | null>;
  readonly getEntitlements?: GetEntitlements;
  /** Optional shared cached lookup for public keys; defaults to direct active-tenant DB lookup. */
  readonly resolveActiveTenant?: (
    publicKey: string,
  ) => Promise<{ readonly id: string } | undefined>;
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
 *   DELETE /v1/admin/product-groups/:groupId                     (deletes the group, its members and shares)
 *   POST   /v1/admin/product-groups/:groupId/members             { members }
 *   DELETE /v1/admin/product-groups/:groupId/members/:productId
 *   DELETE /v1/admin/product-groups/:groupId/members?productId=  (slash-safe, e.g. Shopify GIDs)
 *   POST   /v1/admin/product-groups/:groupId/shares              { targetTenantId, targetProductId }
 *   DELETE /v1/admin/product-groups/:groupId/shares/:shareId
 *   POST   /v1/admin/product-groups/members                      { groupKey, productId, role? }
 *   DELETE /v1/admin/product-groups/members?groupKey=&productId=
 *   POST   /v1/admin/product-groups/shares                       { groupKey, targetTenantId, targetProductId }
 *   DELETE /v1/admin/product-groups/shares/:shareId?groupKey=
 *   GET    /v1/admin/product-groups/incoming-shares
 *   POST   /v1/admin/product-groups/incoming-shares/:shareId/accept
 *   DELETE /v1/admin/product-groups/incoming-shares/:shareId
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
    if (!publicKey || !productId || !READ_PUBLIC_KEY_PATTERN.test(publicKey)) {
      return jsonResponse(404, NOT_FOUND);
    }
    const tenant = deps.resolveActiveTenant
      ? await deps.resolveActiveTenant(publicKey)
      : await findActiveTenantByPublicKey(pool, publicKey);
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

    const decoded = parts.slice(3).map((p) => decodePathSegment(p));
    if (decoded.includes(null) || parts.length > 6) {
      return jsonResponse(404, NOT_FOUND);
    }
    const [first, second, third] = decoded as (string | undefined)[];
    const query = new URL(request.url).searchParams;
    // Keyless forms carry `groupKey` in the body or query, so keys like `season/winter` work.
    const keyless =
      (first === "members" || first === "shares") &&
      (parts.length === 4 || (parts.length === 5 && query.has("groupKey")));
    const groupKey = keyless ? query.get("groupKey") : first;
    const sub = keyless ? first : second;
    const rawItem = keyless ? second : third;
    const bodyGroupKey = (body: Record<string, unknown> | null): string | null | undefined => {
      if (!keyless) return groupKey;
      if (typeof body?.groupKey !== "string") {
        throw new ReviewError("invalid_command", { field: "groupKey" });
      }
      return body.groupKey;
    };
    const { tenantId, actor } = auth;

    try {
      if (request.method === "GET" && parts.length === 3) {
        return jsonResponse(200, { groups: await productGroups.listGroups(tenantId) });
      }
      if (request.method === "GET" && first === "incoming-shares" && parts.length === 4) {
        if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
        return jsonResponse(200, { shares: await productGroups.listIncomingShares(tenantId) });
      }
      requireLead(actor);

      if (request.method === "POST" && parts.length === 3) {
        requireCapability(await deps.getEntitlements?.(tenantId), "productGroups");
        const body = await readJsonBody(request);
        if (!body) throw new ReviewError("invalid_command", { field: "group" });
        const { members, createOnly, ...group } = body;
        if (createOnly !== undefined && typeof createOnly !== "boolean") {
          throw new ReviewError("invalid_command", { field: "createOnly" });
        }
        if (createOnly === true) {
          return jsonResponse(200, await productGroups.createGroup(tenantId, group, members));
        }
        return jsonResponse(200, await productGroups.upsertGroup(tenantId, group, members));
      }

      if (
        request.method === "DELETE" &&
        parts.length === 4 &&
        groupKey &&
        first !== "members" &&
        first !== "shares" &&
        first !== "incoming-shares"
      ) {
        return jsonResponse(200, await productGroups.deleteGroup(tenantId, groupKey, actor));
      }

      if (request.method === "POST" && sub === "members" && rawItem === undefined) {
        requireCapability(await deps.getEntitlements?.(tenantId), "productGroups");
        const body = await readJsonBody(request);
        const key = bodyGroupKey(body);
        if (!key) return jsonResponse(404, NOT_FOUND);
        const preserveExistingRoles = body?.preserveExistingRoles;
        if (preserveExistingRoles !== undefined && typeof preserveExistingRoles !== "boolean") {
          throw new ReviewError("invalid_command", { field: "preserveExistingRoles" });
        }
        const members =
          keyless && body?.members === undefined
            ? [
                {
                  productId: body?.productId,
                  ...(body?.role !== undefined ? { role: body.role } : {}),
                },
              ]
            : body?.members;
        return jsonResponse(
          200,
          await productGroups.addMembers(tenantId, key, members, {
            preserveExistingRoles: preserveExistingRoles === true,
          }),
        );
      }
      if (request.method === "DELETE" && sub === "members" && groupKey) {
        // Shopify GIDs contain slashes, so `?productId=` carries them without a path segment.
        const productId = rawItem ?? query.get("productId");
        if (!productId) throw new ReviewError("invalid_command", { field: "productId" });
        return jsonResponse(200, await productGroups.removeMember(tenantId, groupKey, productId));
      }
      if (request.method === "POST" && sub === "shares" && rawItem === undefined) {
        requireCapability(await deps.getEntitlements?.(tenantId), "productGroups");
        const body = await readJsonBody(request);
        const key = bodyGroupKey(body);
        if (!key) return jsonResponse(404, NOT_FOUND);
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
          groupKey: key,
          targetTenantId: body.targetTenantId,
          targetProductId: body.targetProductId,
        });
        return jsonResponse(201, share);
      }
      if (request.method === "DELETE" && sub === "shares" && rawItem && groupKey) {
        const target = await findShareTarget(pool, tenantId, groupKey, rawItem);
        if (!target) throw new ReviewError("not_found");
        return jsonResponse(
          200,
          await productGroups.revokeShare(tenantId, { groupKey, ...target }),
        );
      }

      if (first === "incoming-shares" && second && isUuid(second)) {
        if (request.method === "POST" && third === "accept" && parts.length === 6) {
          requireCapability(await deps.getEntitlements?.(tenantId), "productGroups");
          return jsonResponse(200, await productGroups.acceptShare(tenantId, second));
        }
        if (request.method === "DELETE" && parts.length === 5) {
          return jsonResponse(200, await productGroups.revokeIncomingShare(tenantId, second));
        }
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
