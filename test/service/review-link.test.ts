import { expect, it, vi } from "vitest";
import { renderReviewListHtml } from "../../src/domain/rich-snippets.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { previewReviewLink, type ReviewLinkPreview } from "../../src/service/review-link.ts";
import { createWorld, lead, reviewInput } from "../support/world.ts";

it("reserves only a visible product review anchor without sharing the review or customer", async () => {
  const w = await createWorld();
  try {
    const { id } = await w.tenant();
    const other = await w.tenant();
    const reads = createPublicReads(w.pool);
    const { reviewId } = await w.core.submitReview(id, reviewInput());
    const receipt = {
      id: "link-1",
      revision: 1,
      reference: "reviews:v1:example",
      shortUrl: "https://go.test/mug",
      active: false as const,
      track: false as const,
    };
    const reserve = vi.fn<ReviewLinkPreview["reserve"]>(async () => receipt);
    let handle = "mug";
    let productUrl = "https://shop.test/products/mug";
    const catalog = {
      async resolveProduct(tenantId: string, productId: string) {
        expect(tenantId).toBe(id);
        return {
          productId,
          productUrl,
          handle,
          title: "Mug",
          sku: null,
          brand: null,
          mpn: null,
          gtin: null,
        };
      },
    };
    const profile = (await w.core.exportProfile(id)).profile;
    const host = { ...profile.host, storefrontBaseUrl: "https://shop.test" };
    const preview = (tenantId = id) =>
      previewReviewLink({ tenantId, profile: { ...profile, host } }, "prod-1", reviewId, {
        reads,
        catalog,
        reserve,
      });
    await expect(preview()).rejects.toMatchObject({ code: "not_found" });
    await w.decide(id, reviewId, { action: "publish" }, lead, "publish-mug");
    await expect(preview(other.id)).rejects.toMatchObject({ code: "not_found" });
    expect(reserve).not.toHaveBeenCalled();
    const valid = productUrl;
    for (productUrl of [
      "https://elsewhere.test/products/mug",
      valid + "?token=private",
      "https://shop.test/collect",
    ]) {
      await expect(preview()).rejects.toMatchObject({ code: "invalid_reference" });
    }
    expect(reserve).not.toHaveBeenCalled();
    productUrl = valid;
    const anchor = "review-" + reviewId;
    const { reviews } = await reads.productPage(id, "prod-1", {});
    expect(renderReviewListHtml(reviews)).toContain('id="' + anchor + '"');
    expect(await preview()).toMatchObject({ active: false, track: false });
    expect(reserve).toHaveBeenCalledExactlyOnceWith({
      source: "reviews",
      workspaceId: id,
      draftId: expect.stringMatching(/^[a-f0-9]{64}$/),
      slot: "product-review",
      destination: valid + "#" + anchor,
    });
    const original = reserve.mock.calls[0]![0];
    handle = "tea-mug";
    productUrl = "https://shop.test/products/tea-mug";
    await preview();
    const renamed = reserve.mock.calls[1]![0];
    expect(renamed.destination).toBe(productUrl + "#" + anchor);
    expect(renamed.draftId).not.toBe(original.draftId);
    await preview();
    expect(reserve).toHaveBeenLastCalledWith(renamed);

    reserve.mockResolvedValueOnce({ ...receipt, shortUrl: "https://go.test/mug?token=private" });
    await expect(preview()).rejects.toMatchObject({ code: "invalid_reference" });
  } finally {
    await w.close();
  }
});
