import { it, expect } from "vitest";
import { createAdminQaAndAiHandler, createPublicQaAndAiHandler } from "../../src/api/qa-and-ai.ts";
import { FIT_PERIOD } from "../../src/domain/fit-evidence.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { createWorld, lead, reviewInput } from "../support/world.ts";
import { reviewsAppPool } from "../support/db.ts";

it.each(["shopify", "commerce"] as const)(
  "discovers recurring width complaints only in a merchant's eligible variant samples on %s",
  async (host) => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool);
    try {
      const { id, publicKey } = await w.core.createTenant({ host, shopKey: "fit.example.com" });
      const other = (await w.tenant()).id;
      const qaAndAi = createQaAndAiService({
        pool,
        clock: w.clock,
        keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      });
      const admin = createAdminQaAndAiHandler({
        qaAndAi,
        authenticate: async () => ({ tenantId: id, actor: lead }),
      });
      const shopper = createPublicQaAndAiHandler({ pool, qaAndAi });
      const read = async (variant = "") => {
        const response = await admin(
          new Request(
            "http://localhost/v1/admin/ai/products/boots/fit-evidence" +
              (variant ? "?variantId=" + encodeURIComponent(variant) : ""),
          ),
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        return response.json();
      };
      const add = async (tenant: string, variantId: string, count: number, narrow: number) => {
        const ids: string[] = [];
        for (let i = 0; i < count; i++) {
          const body =
            i < narrow ? "Runs narrow. The toe box is narrow." : "The width was perfect.";
          const { reviewId } = await w.core.submitReview(
            tenant,
            reviewInput({
              subject: { kind: "product", productId: "boots", variantId },
              language: "en",
              content: { rating: 5, body },
            }),
          );
          await w.decide(tenant, reviewId, { action: "publish" }, lead, "fit-" + reviewId);
          ids.push(reviewId);
        }
        return ids;
      };
      const variant = "gid://shopify/ProductVariant/100";
      await add(id, variant, 10, 3);
      await add(id, "red", 10, 2);
      await add(id, "small", 9, 6);
      await add(other, "small", 1, 1);
      w.clock.advance(FIT_PERIOD);
      const current = await add(id, variant, 10, 4);
      await add(id, "red", 10, 5);
      await add(id, "small", 10, 6);
      expect(await read()).toMatchObject({
        recurringNarrowFit: true,
        recurringVariants: [
          {
            variantId: variant,
            current: { sampled: 10, narrow: 4 },
            previous: { sampled: 10, narrow: 3 },
          },
        ],
      });
      const publicResult = await shopper(
        new Request("http://localhost/v1/public/" + publicKey + "/products/boots/fit-evidence"),
      );
      expect(publicResult.status).toBe(200);
      expect(await publicResult.json()).not.toHaveProperty("recurringVariants");
      const focused = await read(variant);
      expect(focused).toMatchObject({
        current: { sampled: 10, mentions: { narrow: 4, standard: 6 } },
        previous: { sampled: 10, mentions: { narrow: 3, standard: 7 } },
        recurringNarrowFit: true,
        status: "mixed",
      });
      expect(focused).not.toHaveProperty("recurringVariants");
      await w.core.eraseReview(id, current[0]!);
      expect(await read()).toMatchObject({ recurringVariants: [] });
      expect(await read(variant)).toMatchObject({
        current: { sampled: 9 },
        recurringNarrowFit: false,
      });
    } finally {
      await pool.end();
      await w.close();
    }
  },
);
