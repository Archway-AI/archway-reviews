import { canonicalUuid } from "../domain/uuid.ts";

// A caller can reuse a reply UUID after erasure. The review keeps its UUID
// even after erasure, so a late delivery can never belong to a new review.
export function replyMailKeys(rawTenantId: string, reviewId: string, replyId: string) {
  const tenantId = canonicalUuid(rawTenantId);
  const legacy = `reply:${canonicalUuid(replyId)}`;
  const idempotencyKey = `${legacy}:${canonicalUuid(reviewId)}`;
  return {
    idempotencyKey,
    scopedKey: `${tenantId}:${idempotencyKey}`,
    legacyKey: `${tenantId}:${legacy}`,
  };
}
