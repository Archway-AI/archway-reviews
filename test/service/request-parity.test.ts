import { CaptureMailProvider } from "@archwayai/sender-port";
import { it, expect } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createCollectionService } from "../../src/service/collection.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { createWorld, lead, DAY } from "../support/world.ts";

class Captured extends CaptureMailProvider {
  html = "";
  override async sendRaw(payload: Parameters<CaptureMailProvider["sendRaw"]>[0]) {
    this.html = payload.html;
    return super.sendRaw(payload);
  }
}

it("keeps product exclusions across email, submission, publication and removal, without duplicate invitations", async () => {
  const w = await createWorld();
  try {
    const { id } = await w.tenant();
    const proposal = {
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      requestPolicy: {
        enabled: true,
        delayBasis: "fulfilled",
        delayDays: 2,
        fallbackDays: 14,
        reminders: 2,
        reminderDelayDays: 3,
        dedupWindowDays: 7,
        maxProductsPerRequest: 2,
        consentMode: "subscribed_only",
        excludedProductIds: ["excluded"],
        senderName: "Demo shop",
        senderDomain: "mail.shop.example",
        postalAddress: "1 Sample Road",
        senderAdapter: "capture",
      },
    };
    await w.core.applyProfile(id, proposal, await w.core.planProfile(id, proposal), lead);
    const mailProvider = new Captured();
    const deps = {
      pool: w.pool,
      core: w.core,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
    };
    const request = createRequestService({
      ...deps,
      mailProvider,
      appBaseUrl: "https://localhost",
      senderHmacSecret: "S".repeat(32),
    });
    const form = createCollectionService(deps);
    const reads = createPublicReads(w.pool);
    const order = {
      customerId: "buyer",
      orderId: "sample",
      email: "buyer@shop.example",
      displayName: "Sample Buyer",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: ["excluded", "boots", "boots", "socks", "bag"].map((productId, index) => ({
        productId,
        lineItemId: "item-" + index,
        title: index === 2 ? "Another pair of boots" : "Product " + productId,
        imageUrl: null,
      })),
    };
    await request.recordOrderCreated(id, order);
    await request.handleOrderFulfilled(id, order.orderId);
    await request.handleOrderFulfilled(id, order.orderId);
    await request.handleFulfillmentDelivered(id, order.orderId);
    w.clock.advance(DAY);
    await request.processDueJobs("test");
    expect(mailProvider.sent.length).toBe(0);
    w.clock.advance(DAY);
    await request.processDueJobs("test");
    expect(mailProvider.sent.length).toBe(1);
    expect(mailProvider.html).not.toContain("Product excluded");
    expect(mailProvider.html).toContain("Product boots");
    expect(mailProvider.html).not.toContain("Another pair of boots");
    expect(mailProvider.html).toContain("Product socks");
    expect(mailProvider.html).not.toContain("Product bag");
    const token = /\/v1\/collect\/([^"?]+)/.exec(mailProvider.html)?.[1] ?? "";
    const view = await form.loadFormByToken(token);
    expect(view.items.map((i) => [i.lineItemId, i.productId])).toEqual([
      ["item-1", "boots"],
      ["item-3", "socks"],
      ["item-4", "bag"],
    ]);
    await expect(
      form.submitByToken(token, { productId: "excluded", rating: 4, body: "I bought this." }),
    ).rejects.toMatchObject({ code: "invalid_subject" });
    for (const [productId, rating] of [
      ["boots", 1],
      ["socks", 5],
      ["bag", 3],
    ] as const) {
      const { reviewId } = await form.submitByToken(token, {
        productId,
        rating,
        body: "These fit as described.",
      });
      expect((await reads.productPage(id, productId, {})).summary.count).toBe(0);
      await w.decide(id, reviewId, { action: "publish" }, lead, "publish-" + productId);
      expect((await reads.productPage(id, productId, {})).summary).toMatchObject({
        count: 1,
        average: rating,
      });
      await w.core.eraseReview(id, reviewId);
      expect((await reads.productPage(id, productId, {})).summary.count).toBe(0);
    }
    w.clock.advance(10 * DAY);
    await request.processDueJobs("test");
    expect(mailProvider.sent.length).toBe(1);
  } finally {
    await w.close();
  }
});
