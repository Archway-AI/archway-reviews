import { purchasedVariants, requestItems } from "../domain/request-preview.ts";
import { DEFAULT_REQUEST_POLICY } from "../domain/reviews-profile.ts";
import type { Db } from "../store/db.ts";
import { activeProfileRevision, activeRequestPolicy } from "../store/profiles.ts";
import { readAuthorizedOrderForToken } from "../store/requests.ts";

// Filter by current policy before presenting products. Resolve variants using
// every original order line, including duplicates hidden from the form.
export async function reviewableOrder(
  db: Db,
  claims: Parameters<typeof readAuthorizedOrderForToken>[1],
  lock?: "share",
) {
  const { tenantId } = claims;
  const order = await readAuthorizedOrderForToken(db, claims, lock);
  const profile = (await activeProfileRevision(db, tenantId))?.profile;
  const policy =
    (await activeRequestPolicy(db, tenantId))?.config ??
    profile?.requestPolicy ??
    DEFAULT_REQUEST_POLICY;
  const items = requestItems(policy, order.items, "form");
  return { order: { ...order, items }, profile, policy, variants: purchasedVariants(order.items) };
}
