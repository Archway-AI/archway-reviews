import type pg from "pg";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import { isSafeKey } from "../domain/safe-key.ts";
import { parseStrictIsoTimestamp } from "../domain/strict-iso-timestamp.ts";
import { canonicalUuid, isUuid } from "../domain/uuid.ts";
import { withRepeatableReadTenantTransaction } from "../store/db.ts";
import { readReviewOrders, type ReviewOrder } from "../store/review-orders.ts";
import { tenantInstall } from "../store/setup-status.ts";

const MAX_ORDERS = 5000;

export interface ReviewOrderSnapshot {
  readonly schema: "archway.review-orders.v1";
  readonly tenantId: string;
  readonly from: string;
  readonly until: string;
  readonly asOf: string;
  readonly orders: readonly ReviewOrder[];
}

function canonicalInstant(value: string): boolean {
  return (
    typeof value === "string" &&
    !value.startsWith("0000") &&
    parseStrictIsoTimestamp(value)?.toISOString() === value
  );
}

/** Only for an authorized Shopify host joining private order keys to its ledger in memory. */
export function createReviewOrderSource(deps: { readonly pool: pg.Pool; readonly clock: Clock }) {
  return async (tenantId: string, from: string, until: string): Promise<ReviewOrderSnapshot> => {
    if (typeof tenantId !== "string" || !isUuid(tenantId) || tenantId !== canonicalUuid(tenantId))
      throw new ReviewError("not_found");
    if (!canonicalInstant(from) || !canonicalInstant(until) || from >= until)
      throw new ReviewError("invalid_command", { reason: "invalid_review_interval" });
    return withRepeatableReadTenantTransaction(deps.pool, tenantId, async (db) => {
      const install = await tenantInstall(db, tenantId);
      if (!install?.connected || install.host !== "shopify") throw new ReviewError("not_found");
      const asOf = deps.clock.now().toISOString();
      if (until > asOf)
        throw new ReviewError("invalid_command", { reason: "invalid_review_interval" });
      const orders = await readReviewOrders(db, tenantId, from, until, MAX_ORDERS + 1);
      if (orders.length > MAX_ORDERS)
        throw new ReviewError("invalid_command", { reason: "too_many_review_orders" });
      if (orders.some(({ orderId }) => !isSafeKey(orderId)))
        throw new ReviewError("invalid_reference");
      return { schema: "archway.review-orders.v1", tenantId, from, until, asOf, orders };
    });
  };
}
