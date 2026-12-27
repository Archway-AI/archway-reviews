import { expect, it } from "vitest";
import { createAdminQaAndAiHandler, createPublicQaAndAiHandler } from "../../src/api/qa-and-ai.ts";
import { FIT_PERIOD } from "../../src/domain/fit-evidence.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, lead, reviewInput } from "../support/world.ts";

it.each(["shopify", "commerce"] as const)(
  "keeps Spanish width evidence isolated and current on %s",
  async (host) => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool);
    try {
      const { id, publicKey } = await w.core.createTenant({ host, shopKey: "fit-es.example.org" });
      const qaAndAi = createQaAndAiService({
        pool,
        clock: w.clock,
        keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      });
      const admin = createAdminQaAndAiHandler({
        qaAndAi,
        authenticate: async () => ({ tenantId: id, actor: lead }),
      });
      const shopper = createPublicQaAndAiHandler({ qaAndAi, pool });
      const get = (merchant: boolean, query: string) => {
        const path = merchant ? "admin/ai" : "public/" + publicKey;
        return (merchant ? admin : shopper)(
          new Request("http://localhost/v1/" + path + "/products/boots/fit-evidence" + query),
        );
      };
      const add = async (
        body: string,
        language: string | null = "es-MX",
        publish = true,
        tenant = id,
      ) => {
        const { reviewId } = await w.core.submitReview(
          tenant,
          reviewInput({
            subject: { kind: "product", productId: "boots", variantId: "azul" },
            content: { rating: body === "La horma es estrecha." ? 5 : 1, body },
            ...(language === null ? {} : { language }),
          }),
        );
        if (publish)
          await w.decide(tenant, reviewId, { action: "publish" }, lead, "publish-" + reviewId);
        return reviewId;
      };
      const narrow = "La horma es estrecha.";
      const opposed = "La horma es ancha, pero la puntera es estrecha.";
      const standard = "El ancho es normal.";
      for (let i = 0; i < 10; i++) await add(i < 3 ? narrow : standard);
      w.clock.advance(FIT_PERIOD);
      await add(narrow, "es", true, (await w.tenant()).id);
      await add(narrow, "es", false);
      await add("Runs narrow.", "en");
      await add(narrow, "fr");
      await add(narrow, null);
      for (let i = 0; i < 2; i++) await add(narrow);
      const removed = await add(opposed);
      for (let i = 0; i < 2; i++) await add(standard);
      for (let i = 0; i < 5; i++) await add("No son estrechos.");
      const query = "?language=es&variantId=azul";
      for (const merchant of [false, true]) {
        for (const bad of [
          "?language=es&language=en",
          "?language=",
          "?language=fr",
          "?language=es-MX",
        ]) {
          expect((await get(merchant, bad)).status).toBe(400);
        }
        const reply = await get(merchant, query);
        expect(reply.status).toBe(200);
        expect(reply.headers.get("cache-control")).toBe("no-store");
        const result = await reply.json();
        expect(result).toMatchObject({
          language: "es",
          status: "mixed",
          narrowShareChangePoints: 0,
          recurringNarrowFit: true,
          current: {
            sampled: 10,
            matched: 5,
            mentions: { narrow: 3, wide: 1, standard: 2 },
            citations: expect.arrayContaining(
              ["wide", "narrow"].map((signal) =>
                expect.objectContaining({
                  reviewId: removed,
                  revision: 1,
                  signal,
                  quote: opposed,
                  ...(merchant ? {} : { href: `/v1/${publicKey}/reviews/${removed}` }),
                }),
              ),
            ),
          },
          previous: { sampled: 10, matched: 10, mentions: { narrow: 3, wide: 0, standard: 7 } },
        });
        expect(result).not.toHaveProperty("recurringVariants");
        expect(await (await get(merchant, "")).json()).toMatchObject({
          language: "en",
          current: { sampled: 2, matched: 1 },
        });
      }
      expect(await (await get(true, "?language=es")).json()).toMatchObject({
        recurringVariants: [
          {
            variantId: "azul",
            current: { sampled: 10, narrow: 3 },
            previous: { sampled: 10, narrow: 3 },
          },
        ],
      });
      expect(await (await get(false, "?language=es")).json()).not.toHaveProperty(
        "recurringVariants",
      );
      expect(await (await get(false, "?language=es&variantId=otro")).json()).toMatchObject({
        status: "insufficient",
        current: { sampled: 0 },
      });
      await w.core.eraseReview(id, removed);
      for (const merchant of [false, true]) {
        const after = await (await get(merchant, query)).json();
        expect(after).toMatchObject({
          language: "es",
          recurringNarrowFit: false,
          current: { sampled: 9, matched: 4, mentions: { narrow: 2, wide: 0 } },
        });
        expect(JSON.stringify(after)).not.toContain(removed);
      }
      // Replace the erased review and let the earlier evidence age out.
      await add(standard);
      w.clock.advance(FIT_PERIOD);
      for (let i = 0; i < 10; i++) await add("La horma es estrecha. Era otro modelo.");
      for (const merchant of [false, true]) {
        const sparse = await (await get(merchant, query)).json();
        expect(sparse).toMatchObject({
          language: "es",
          status: "insufficient",
          current: { sampled: 10, matched: 0, citations: [] },
          previous: { sampled: 10, matched: 5 },
          narrowShareChangePoints: null,
          recurringNarrowFit: false,
          fallback: "read_reviews",
        });
      }
    } finally {
      await pool.end();
      await w.close();
    }
  },
);
