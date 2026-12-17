import { isSafeKey } from "./content.ts";
import { ReviewError } from "./errors.ts";

/**
 * Product review groups (R6). A group lets published reviews flow between products of one tenant
 * (variants, bundles), and a share grant lets a group flow to another tenant's product (regional
 * stores, sister storefronts). Rollups count every published rating, 1 to 5 (16 CFR 465).
 */

export const PRODUCT_GROUP_SCOPES = [
  "sku_family",
  "bundle",
  "regional_store",
  "sister_storefront",
] as const;
export type ProductGroupScope = (typeof PRODUCT_GROUP_SCOPES)[number];

export const PRODUCT_GROUP_MEMBER_ROLES = [
  "primary",
  "member",
  "variant",
  "bundle_component",
] as const;
export type ProductGroupMemberRole = (typeof PRODUCT_GROUP_MEMBER_ROLES)[number];

export const MAX_GROUP_TITLE_CHARS = 200;
export const MAX_GROUP_MEMBERS_PER_CALL = 500;
export const PRODUCT_GROUP_CACHE_TAG_PREFIX = "group:";

export interface ProductGroupInput {
  readonly groupKey: string;
  readonly scope: ProductGroupScope;
  readonly title: string;
}

export interface ProductGroupMemberInput {
  readonly productId: string;
  readonly role: ProductGroupMemberRole;
}

export interface ProductGroup {
  readonly id: string;
  readonly groupKey: string;
  readonly scope: ProductGroupScope;
  readonly title: string;
  readonly productIds: readonly string[];
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export type ProductGroupShareStatus = "pending" | "accepted" | "revoked";

export interface ProductGroupShare {
  readonly id: string;
  readonly ownerTenantId: string;
  readonly groupId: string;
  readonly targetTenantId: string;
  readonly targetProductId: string;
  readonly status: ProductGroupShareStatus;
  readonly acceptedAt: Date | null;
  readonly revokedAt: Date | null;
  readonly createdAt: Date;
}

export type RatingHistogram = Readonly<Record<1 | 2 | 3 | 4 | 5, number>>;

export interface ProductGroupRatingRollup {
  readonly productId: string;
  /** Keys of every group, own or shared, that fed this rollup. */
  readonly groupKeys: readonly string[];
  readonly publishedCount: number;
  readonly verifiedCount: number;
  readonly averageRating: number | null;
  readonly verifiedAverageRating: number | null;
  readonly histogram: RatingHistogram;
  readonly includesCrossStoreShares: boolean;
}

export interface SharedProductReviewItem {
  readonly id: string;
  readonly sourceTenantId: string;
  readonly sourceProductId: string;
  /** From another product of the same tenant, through a group. */
  readonly isSharedFromSibling: boolean;
  /** From another tenant, through a share grant. */
  readonly isCrossStoreShare: boolean;
  readonly rating: number;
  readonly title: string | null;
  readonly body: string;
  readonly authorDisplayName: string | null;
  readonly verifiedBuyer: boolean;
  /**
   * FTC 16 CFR 465 material-connection disclosure, worded as on direct product reads:
   * "Employee of this brand", "Affiliated with this brand", or null.
   */
  readonly insiderLabel: string | null;
  /** True when the reviewer received a disclosed incentive; shown with the review. */
  readonly incentiveDisclosed: boolean;
  readonly publishedAt: Date | null;
}

// Tabs, newlines, DEL and the C1 range. A title is shown on storefronts and in admin lists.
// oxlint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isOneOf = <T extends string>(list: readonly T[], value: unknown): value is T =>
  typeof value === "string" && (list as readonly string[]).includes(value);

function invalid(field: string, problem: string): never {
  throw new ReviewError("invalid_command", { field, problem });
}

function parseKey(field: string, value: unknown): string {
  if (typeof value !== "string" || value === "") invalid(field, "required");
  if (!isSafeKey(value)) invalid(field, "unsafe_key");
  return value;
}

export function parseProductId(value: unknown): string {
  return parseKey("productId", value);
}

export function parseGroupKey(value: unknown): string {
  return parseKey("groupKey", value);
}

export function parseProductGroupInput(raw: unknown): ProductGroupInput {
  if (!isRecord(raw)) invalid("group", "must_be_object");
  for (const key of Object.keys(raw)) {
    if (key !== "groupKey" && key !== "scope" && key !== "title") invalid(key, "unknown_field");
  }
  const groupKey = parseKey("groupKey", raw.groupKey);
  if (!isOneOf(PRODUCT_GROUP_SCOPES, raw.scope)) invalid("scope", "unknown_scope");
  if (typeof raw.title !== "string") invalid("title", "required");
  const title = raw.title.trim();
  if (title === "") invalid("title", "required");
  if (title.length > MAX_GROUP_TITLE_CHARS) invalid("title", "too_long");
  if (CONTROL_CHARS.test(title)) invalid("title", "control_chars");
  return { groupKey, scope: raw.scope, title };
}

/** Members to add in one call. A product listed twice is refused rather than silently merged. */
export function parseProductGroupMemberInput(raw: unknown): readonly ProductGroupMemberInput[] {
  if (!Array.isArray(raw) || raw.length === 0) invalid("members", "required");
  if (raw.length > MAX_GROUP_MEMBERS_PER_CALL) invalid("members", "too_many");
  const seen = new Set<string>();
  return raw.map((item: unknown, index): ProductGroupMemberInput => {
    const field = `members[${index}]`;
    if (!isRecord(item)) invalid(field, "must_be_object");
    for (const key of Object.keys(item)) {
      if (key !== "productId" && key !== "role") invalid(`${field}.${key}`, "unknown_field");
    }
    const productId = parseKey(`${field}.productId`, item.productId);
    if (seen.has(productId)) invalid(`${field}.productId`, "duplicate_product");
    seen.add(productId);
    const role = item.role ?? "member";
    if (!isOneOf(PRODUCT_GROUP_MEMBER_ROLES, role)) invalid(`${field}.role`, "unknown_role");
    return { productId, role };
  });
}

/** Builds a rollup from deduplicated per-rating counts; averages come from the same counts. */
export function rollupFromCounts(input: {
  readonly productId: string;
  readonly groupKeys: readonly string[];
  readonly histogram: RatingHistogram;
  readonly verifiedCount: number;
  readonly verifiedRatingSum: number;
  readonly includesCrossStoreShares: boolean;
}): ProductGroupRatingRollup {
  const { histogram } = input;
  const publishedCount = histogram[1] + histogram[2] + histogram[3] + histogram[4] + histogram[5];
  const ratingSum =
    histogram[1] + 2 * histogram[2] + 3 * histogram[3] + 4 * histogram[4] + 5 * histogram[5];
  return {
    productId: input.productId,
    groupKeys: input.groupKeys,
    publishedCount,
    verifiedCount: input.verifiedCount,
    averageRating: publishedCount > 0 ? ratingSum / publishedCount : null,
    verifiedAverageRating:
      input.verifiedCount > 0 ? input.verifiedRatingSum / input.verifiedCount : null,
    histogram,
    includesCrossStoreShares: input.includesCrossStoreShares,
  };
}
