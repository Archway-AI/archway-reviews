import { CaptureMailProvider } from "@archwayai/sender-port";
import { it, expect } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { parseOrderLineItems } from "../../src/service/order-webhook-payload.ts";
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

it.each(["shopify", "commerce"] as const)(
  "keeps exclusions and only unambiguous purchased variants across %s email, submission, publication and removal",
  async (host) => {
    const w = await createWorld();
    try {
      const { id } = await w.core.createTenant({ host, shopKey: "request.example.com" });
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
        items: parseOrderLineItems({
          line_items: ["excluded", "boots", "boots", "socks", "bag"].map((productId, index) => ({
            product_id: productId,
            variant_id: [null, "small", "large", 123, "bad value"][index],
            id: "item-" + index,
            title: index === 2 ? "Another pair of boots" : "Product " + productId,
          })),
        }),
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
      expect(mailProvider.html.indexOf("Product boots")).toBeLessThan(
        mailProvider.html.indexOf("Product socks"),
      );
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
      const swapVariant = async () => {
        await request.recordOrderCreated(id, {
          ...order,
          items: order.items.map((item) =>
            item.productId === "socks" ? { ...item, variantId: "456" } : item,
          ),
        });
      };
      const racing = createCollectionService({
        ...deps,
        core: {
          ...deps.core,
          async submitReview(...args) {
            await swapVariant();
            return deps.core.submitReview(...args);
          },
        },
      });
      const socks = { productId: "socks", rating: 4 as const, body: "I bought these." };
      await expect(racing.submitByToken(token, socks)).rejects.toMatchObject({
        code: "invalid_subject",
      });
      expect(
        (
          await w.pool.query("select id from review where tenant_id=$1 and product_id='socks'", [
            id,
          ])
        ).rows,
      ).toEqual([]);
      await request.recordOrderCreated(id, order);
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
        const forVariant = (variantId: string) =>
          reads.productPage(id, productId, {
            filters: { variantId, withMedia: false, verifiedOnly: true },
          });
        expect((await forVariant("123")).reviews).toHaveLength(productId === "socks" ? 1 : 0);
        expect((await forVariant("small")).reviews).toHaveLength(0);
        expect((await forVariant("large")).reviews).toHaveLength(0);
        expect((await forVariant("large")).summary.count).toBe(1);
        if (productId === "socks") {
          await swapVariant();
          await expect(form.submitByToken(token, socks)).rejects.toMatchObject({
            code: "invalid_subject",
          });
          expect((await forVariant("123")).reviews).toHaveLength(1);
          expect((await forVariant("456")).reviews).toHaveLength(0);
        }
        await w.core.eraseReview(id, reviewId);
        expect((await reads.productPage(id, productId, {})).summary.count).toBe(0);
      }
      w.clock.advance(10 * DAY);
      await request.processDueJobs("test");
      expect(mailProvider.sent.length).toBe(1);
    } finally {
      await w.close();
    }
  },
);
