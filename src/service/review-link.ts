import { createHash } from "node:crypto";
import { isSafeKey } from "../domain/content.ts";
import { ReviewError } from "../domain/errors.ts";
import { reviewUrl } from "../domain/google-feed.ts";
import type { ProfileExport } from "../domain/reviews-profile.ts";
import { validateHttpsMediaUrl } from "../domain/ssrf.ts";
import { isUuid } from "../domain/uuid.ts";
import type { CatalogResolver } from "./catalog-and-media-import.ts";
import type { PublicReads } from "./public-reads.ts";

export interface ReviewLinkPreview {
  reads: Pick<PublicReads, "productPage">;
  catalog: Pick<CatalogResolver, "resolveProduct">;
  reserve(request: {
    source: "reviews";
    workspaceId: string;
    draftId: string;
    slot: "product-review";
    destination: string;
  }): Promise<{
    id: string;
    reference: string;
    revision: number;
    shortUrl: string;
    active: false;
    track: false;
  }>;
}

/** Use the authorized tenant's active profile and server-bound Links reservation. */
export async function previewReviewLink(
  { tenantId, profile }: Pick<ProfileExport, "tenantId" | "profile">,
  productId: string,
  reviewId: string,
  { reads, catalog, reserve }: ReviewLinkPreview,
) {
  if (!isUuid(tenantId) || !isUuid(reviewId) || !isSafeKey(productId)) {
    throw new ReviewError("invalid_reference");
  }

  const page = await reads.productPage(tenantId, productId, { limit: profile.widgets.pageSize });
  if (
    !page.reviews.some(
      (r) => r.id === reviewId && r.subjectKind === "product" && r.productId === productId,
    )
  ) {
    throw new ReviewError("not_found");
  }

  const product = await catalog.resolveProduct(tenantId, productId);
  const origin = validateHttpsMediaUrl(profile.host.storefrontBaseUrl ?? "");
  if (
    !origin.ok ||
    origin.url.href !== origin.url.origin + "/" ||
    origin.url.port ||
    product?.productId !== productId ||
    !product.handle ||
    !/^[a-z0-9][a-z0-9_-]*$/i.test(product.handle) ||
    product.productUrl !== origin.url.origin + "/products/" + product.handle
  ) {
    throw new ReviewError("invalid_reference");
  }
  const destination = reviewUrl({ productUrl: product.productUrl, reviewId });
  const link = await reserve({
    source: "reviews",
    workspaceId: tenantId,
    draftId: createHash("sha256")
      .update(JSON.stringify([reviewId, destination]))
      .digest("hex"),
    slot: "product-review",
    destination,
  });
  if (
    link.active !== false ||
    link.track !== false ||
    !/^https:\/\/[a-z0-9.-]+\/[a-zA-Z0-9_-]+$/.test(link.shortUrl)
  ) {
    throw new ReviewError("invalid_reference");
  }
  return link;
}
