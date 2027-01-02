import type pg from "pg";
import { requireLead, type Actor } from "../domain/actor.ts";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import {
  parseGroupKey,
  parseProductGroupInput,
  parseProductGroupMemberInput,
  parseProductId,
  type ProductGroup,
  type ProductGroupRatingRollup,
  type ProductGroupShare,
  type SharedProductReviewItem,
} from "../domain/product-groups.ts";
import { isUuid } from "../domain/uuid.ts";
import { lockTenantConfig } from "../store/config-v1.ts";
import { isPgError, withTenantTransaction } from "../store/db.ts";
import { assertTenantActive } from "../store/tenants.ts";
import { assertTenantConfigWithinLimitsInTx } from "./config-limits.ts";
import {
  acceptProductGroupShare,
  addProductGroupMembers,
  createProductGroup,
  findProductGroup,
  grantProductGroupShare,
  listIncomingProductGroupShares,
  listProductGroups,
  queryProductGroupRollup,
  querySharedProductReviews,
  removeProductGroupMember,
  revokeIncomingProductGroupShare,
  revokeProductGroupShare,
  upsertProductGroup,
} from "../store/product-groups.ts";

export const MAX_SHARED_REVIEWS_PAGE = 100;
const MAX_SHARED_REVIEWS_OFFSET = 10_000;

export interface ProductGroupServiceDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
}

export interface ShareTarget {
  readonly groupKey: string;
  readonly targetTenantId: string;
  readonly targetProductId: string;
}

export interface ProductGroupService {
  upsertGroup(tenantId: string, raw: unknown, rawMembers?: unknown): Promise<ProductGroup>;
  /** Creates the group and its initial members in one transaction; an existing key throws `group_already_exists`. */
  createGroup(tenantId: string, raw: unknown, rawMembers?: unknown): Promise<ProductGroup>;
  addMembers(
    tenantId: string,
    groupKey: string,
    rawMembers: unknown,
    options?: { readonly preserveExistingRoles?: boolean },
  ): Promise<ProductGroup>;
  removeMember(
    tenantId: string,
    groupKey: string,
    productId: string,
  ): Promise<{ removed: boolean }>;
  /**
   * Deletes the group with its members and shares. Rollups and shared-review pages are computed
   * on read, so every former member stops seeing its siblings at once; cached public pages
   * carrying the group tag expire on their short TTL. Throws `not_found` for an unknown key.
   * `actor` must be a lead; the API checks it, the service re-checks it.
   */
  deleteGroup(
    tenantId: string,
    groupKey: string,
    actor: Actor,
  ): Promise<{ deleted: true; productIds: readonly string[] }>;
  listGroups(tenantId: string): Promise<readonly ProductGroup[]>;
  /** Run as the owner tenant: the grant is always written under the owner's RLS context. */
  grantShare(ownerTenantId: string, target: ShareTarget): Promise<ProductGroupShare>;
  revokeShare(ownerTenantId: string, target: ShareTarget): Promise<{ revoked: boolean }>;
  /** Run as the target tenant to view, accept, or revoke incoming cross-store shares. */
  listIncomingShares(targetTenantId: string): Promise<readonly ProductGroupShare[]>;
  acceptShare(targetTenantId: string, shareId: string): Promise<ProductGroupShare>;
  revokeIncomingShare(targetTenantId: string, shareId: string): Promise<{ revoked: boolean }>;
  rollup(tenantId: string, productId: string): Promise<ProductGroupRatingRollup>;
  rollupWithGroupIds(
    tenantId: string,
    productId: string,
  ): ReturnType<typeof queryProductGroupRollup>;
  sharedReviews(
    tenantId: string,
    productId: string,
    options?: { readonly limit?: number; readonly offset?: number },
  ): Promise<readonly SharedProductReviewItem[]>;
  sharedReviewPage(
    tenantId: string,
    productId: string,
    options?: { readonly limit?: number; readonly offset?: number },
  ): ReturnType<typeof querySharedProductReviews>;
}

function requireTenant(tenantId: string): void {
  if (!isUuid(tenantId)) throw new ReviewError("not_found");
}

function parsePage(options: { readonly limit?: number; readonly offset?: number }): {
  limit: number;
  offset: number;
} {
  const limit = options.limit ?? 20;
  const offset = options.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SHARED_REVIEWS_PAGE) {
    throw new ReviewError("invalid_command", { field: "limit", problem: "out_of_range" });
  }
  if (!Number.isInteger(offset) || offset < 0 || offset > MAX_SHARED_REVIEWS_OFFSET) {
    throw new ReviewError("invalid_command", { field: "offset", problem: "out_of_range" });
  }
  return { limit, offset };
}

function parseShareTarget(ownerTenantId: string, target: ShareTarget): ShareTarget {
  requireTenant(ownerTenantId);
  if (!isUuid(target.targetTenantId)) throw new ReviewError("invalid_reference");
  if (target.targetTenantId.toLowerCase() === ownerTenantId.toLowerCase()) {
    throw new ReviewError("invalid_reference", { problem: "share_to_self" });
  }
  return {
    groupKey: parseGroupKey(target.groupKey),
    targetTenantId: target.targetTenantId,
    targetProductId: parseProductId(target.targetProductId),
  };
}

export function createProductGroupService(deps: ProductGroupServiceDeps): ProductGroupService {
  const { pool, clock } = deps;

  const rollupWithGroupIds: ProductGroupService["rollupWithGroupIds"] = async (
    tenantId,
    productId,
  ) => {
    requireTenant(tenantId);
    const product = parseProductId(productId);
    return queryProductGroupRollup(pool, tenantId, product);
  };

  const sharedReviewPage: ProductGroupService["sharedReviewPage"] = async (
    tenantId,
    productId,
    options = {},
  ) => {
    requireTenant(tenantId);
    const product = parseProductId(productId);
    const page = parsePage(options);
    return querySharedProductReviews(pool, tenantId, product, page);
  };

  return {
    async upsertGroup(tenantId, raw, rawMembers) {
      requireTenant(tenantId);
      const input = parseProductGroupInput(raw);
      const members = rawMembers !== undefined ? parseProductGroupMemberInput(rawMembers) : null;
      return withTenantTransaction(pool, tenantId, async (db) => {
        await lockTenantConfig(db, tenantId);
        await assertTenantActive(db, tenantId);
        const now = clock.now();
        const group = await upsertProductGroup(db, tenantId, input, now);
        if (members !== null) {
          await addProductGroupMembers(db, tenantId, input.groupKey, members, now);
        }
        await assertTenantConfigWithinLimitsInTx(db, tenantId, { errorCode: "invalid_command" });
        return members === null
          ? group
          : ((await findProductGroup(db, tenantId, input.groupKey)) as ProductGroup);
      });
    },

    async createGroup(tenantId, raw, rawMembers) {
      requireTenant(tenantId);
      const input = parseProductGroupInput(raw);
      const members = rawMembers !== undefined ? parseProductGroupMemberInput(rawMembers) : [];
      return withTenantTransaction(pool, tenantId, async (db) => {
        await lockTenantConfig(db, tenantId);
        await assertTenantActive(db, tenantId);
        const created = await createProductGroup(db, tenantId, input, clock.now());
        if (!created) throw new ReviewError("group_already_exists");
        if (members.length > 0) {
          await addProductGroupMembers(db, tenantId, input.groupKey, members, clock.now());
        }
        await assertTenantConfigWithinLimitsInTx(db, tenantId, { errorCode: "invalid_command" });
        return members.length === 0
          ? created
          : ((await findProductGroup(db, tenantId, input.groupKey)) as ProductGroup);
      });
    },

    async addMembers(tenantId, groupKey, rawMembers, options) {
      requireTenant(tenantId);
      const key = parseGroupKey(groupKey);
      const members = parseProductGroupMemberInput(rawMembers);
      return withTenantTransaction(pool, tenantId, async (db) => {
        await lockTenantConfig(db, tenantId);
        await assertTenantActive(db, tenantId);
        if (
          !(await addProductGroupMembers(db, tenantId, key, members, clock.now(), {
            preserveExistingRoles: options?.preserveExistingRoles === true,
          }))
        ) {
          throw new ReviewError("not_found");
        }
        await assertTenantConfigWithinLimitsInTx(db, tenantId, { errorCode: "invalid_command" });
        return (await findProductGroup(db, tenantId, key)) as ProductGroup;
      });
    },

    async removeMember(tenantId, groupKey, productId) {
      requireTenant(tenantId);
      const key = parseGroupKey(groupKey);
      const product = parseProductId(productId);
      const removed = await withTenantTransaction(pool, tenantId, async (db) => {
        await lockTenantConfig(db, tenantId);
        await assertTenantActive(db, tenantId);
        return removeProductGroupMember(db, tenantId, key, product);
      });
      return { removed };
    },

    async deleteGroup(tenantId, groupKey, actor) {
      requireLead(actor);
      requireTenant(tenantId);
      const key = parseGroupKey(groupKey);
      return withTenantTransaction(pool, tenantId, async (db) => {
        await lockTenantConfig(db, tenantId);
        await assertTenantActive(db, tenantId);
        const group = await findProductGroup(db, tenantId, key);
        if (!group) throw new ReviewError("not_found");
        // Members and shares go with the group (on delete cascade).
        await db.query("delete from product_review_group where tenant_id = $1 and id = $2", [
          tenantId,
          group.id,
        ]);
        return { deleted: true as const, productIds: group.productIds };
      });
    },

    async listGroups(tenantId) {
      requireTenant(tenantId);
      return withTenantTransaction(pool, tenantId, (db) => listProductGroups(db, tenantId));
    },

    async grantShare(ownerTenantId, rawTarget) {
      const target = parseShareTarget(ownerTenantId, rawTarget);
      try {
        const share = await withTenantTransaction(pool, ownerTenantId, async (db) => {
          await assertTenantActive(db, ownerTenantId);
          return grantProductGroupShare(db, { ownerTenantId, ...target, now: clock.now() });
        });
        if (!share) throw new ReviewError("not_found");
        return share;
      } catch (error) {
        if (isPgError(error, "23503")) throw new ReviewError("invalid_reference");
        throw error;
      }
    },

    async revokeShare(ownerTenantId, rawTarget) {
      const target = parseShareTarget(ownerTenantId, rawTarget);
      const revoked = await withTenantTransaction(pool, ownerTenantId, async (db) => {
        await assertTenantActive(db, ownerTenantId);
        return revokeProductGroupShare(db, { ownerTenantId, ...target });
      });
      return { revoked };
    },

    async listIncomingShares(targetTenantId) {
      requireTenant(targetTenantId);
      return withTenantTransaction(pool, targetTenantId, (db) =>
        listIncomingProductGroupShares(db, targetTenantId),
      );
    },

    async acceptShare(targetTenantId, shareId) {
      requireTenant(targetTenantId);
      if (!isUuid(shareId)) throw new ReviewError("not_found");
      const accepted = await withTenantTransaction(pool, targetTenantId, async (db) => {
        await assertTenantActive(db, targetTenantId);
        return acceptProductGroupShare(db, targetTenantId, shareId, clock.now());
      });
      if (!accepted) throw new ReviewError("not_found");
      return accepted;
    },

    async revokeIncomingShare(targetTenantId, shareId) {
      requireTenant(targetTenantId);
      if (!isUuid(shareId)) throw new ReviewError("not_found");
      const revoked = await withTenantTransaction(pool, targetTenantId, async (db) => {
        await assertTenantActive(db, targetTenantId);
        return revokeIncomingProductGroupShare(db, targetTenantId, shareId, clock.now());
      });
      return { revoked };
    },

    async rollup(tenantId, productId) {
      return (await rollupWithGroupIds(tenantId, productId)).rollup;
    },

    async sharedReviews(tenantId, productId, options) {
      return (await sharedReviewPage(tenantId, productId, options)).reviews;
    },

    rollupWithGroupIds,
    sharedReviewPage,
  };
}
