import { CaptureMailProvider } from "@archwayai/sender-port";
import pg from "pg";
import { expect, it, vi } from "vitest";
import { createCollectionHandler } from "../../src/api/collection.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { createCollectionService } from "../../src/service/collection.ts";
import { createCustomQuestionService } from "../../src/service/custom-questions.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, lead } from "../support/world.ts";

const target = {
  kind: "single_choice",
  attributeKey: "width",
  label: "Width",
  options: ["Narrow", "Wide"],
  scope: "variants",
  variantProductId: "boots",
  variantIds: ["small", "medium"],
  required: true,
};
const shop = "https://shop.example";

it.each(["shopify", "commerce"] as const)(
  "uses purchase evidence for %s variant questions through edits and order changes",
  async (host) => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool);
    try {
      const { id, publicKey } = await w.core.createTenant({ host, shopKey: "variant.example.com" });
      const proposal = {
        schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
        requestPolicy: {
          enabled: true,
          senderName: "Sample Store",
          postalAddress: "1 Main St",
          excludedProductIds: [],
        },
      };
      await w.core.applyProfile(id, proposal, await w.core.planProfile(id, proposal), lead);
      const deps = {
        pool,
        clock: w.clock,
        core: w.core,
        keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      };
      const questions = createCustomQuestionService(deps);
      const collection = createCollectionService(deps);
      const mailProvider = new CaptureMailProvider();
      const requests = createRequestService({
        ...deps,
        mailProvider,
        senderHmacSecret: "S".repeat(32),
        appBaseUrl: shop,
      });
      const handler = createCollectionHandler({ collection, requests });
      const created = await questions.create(id, target, lead);
      expect(await questions.list(id)).toEqual([created]);
      expect(created).toMatchObject({ ...target, productIds: [] });
      expect(await questions.list((await w.tenant()).id)).toEqual([]);
      expect(await questions.publicQuestions(id, "boots")).toEqual({
        productId: "boots",
        questions: [],
      });

      async function record(orderId: string, variants: (string | null)[], extra = 0) {
        await requests.recordOrderCreated(id, {
          orderId,
          customerId: "buyer-" + orderId,
          email: orderId + "@shop.example",
          displayName: "Sample Buyer",
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [
            ...[...variants, "small"].map((variantId, i) => ({
              productId: i === variants.length ? "gloves" : "boots",
              lineItemId: "line-" + i,
              title: i === variants.length ? "Gloves" : "Boots",
              imageUrl: null,
              ...(variantId === null ? {} : { variantId }),
            })),
            ...Array.from({ length: extra }, (_, i) => ({
              productId: "extra-" + i,
              variantId: "small",
              lineItemId: "other-" + i,
              title: "Gloves",
              imageUrl: null,
            })),
          ],
        });
      }
      async function link(orderId: string, variants: (string | null)[], extra = 0) {
        await record(orderId, variants, extra);
        await requests.handleFulfillmentDelivered(id, orderId);
        return requests.mintLinkForOrder(id, orderId)!;
      }
      const submit = async (
        token: string,
        productId: string,
        customAnswers: Record<string, string>,
        rating = 1,
      ) =>
        handler(
          new Request(shop + "/v1/collect/" + token + "/submit", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              productId,
              variantId: "small",
              rating,
              body: "I wore them outdoors in the rain.",
              customAnswers,
            }),
          }),
        );

      const token = await link("same", ["small", "small"]);
      const view = await collection.loadFormByToken(token);
      expect(view.questions).toMatchObject([{ attributeKey: "width", forProductIds: ["boots"] }]);
      expect(JSON.stringify(view)).not.toMatch(/variantProductId|variantIds|medium/);
      const page = await handler(
        new Request(shop + "/v1/collect/" + token, { headers: { accept: "text/html" } }),
      );
      expect(await page.text()).toContain('data-products="[&quot;boots&quot;]"');
      const missing = await submit(token, "boots", {});
      expect(missing.status).toBe(400);
      expect(await missing.json()).toMatchObject({
        issues: [{ attributeKey: "width", code: "required_answer_missing" }],
      });
      expect((await submit(token, "gloves", { width: "Wide" })).status).toBe(400);
      expect((await w.pool.query("select id from review where tenant_id=$1", [id])).rowCount).toBe(
        0,
      );
      const submitted = await submit(token, "boots", { width: "Wide" });
      expect(submitted.status).toBe(201);
      const { reviewId } = (await submitted.json()) as { reviewId: string };
      expect((await submit(token, "boots", { width: "Narrow" }, 5)).status).toBe(200);
      await expect(
        questions.submitAnswersByToken(token, reviewId, { width: "Wide" }),
      ).resolves.toMatchObject({ attributes: [{ attributeKey: "width", valueText: "Wide" }] });
      await w.decide(id, reviewId, { action: "publish" }, lead, "publish-boots");
      const reads = createPublicReads(pool);
      const qa = createQaAndAiService(deps);
      async function expectNoProductDisclosure() {
        expect(await qa.getProductAttributeSummary(id, "boots")).toEqual([]);
        expect(await reads.review(id, reviewId)).toMatchObject({ attributes: [] });
        const bundle = await reads.productWidgetBundle(id, "boots", {});
        expect(bundle.attributes).toEqual([]);
        const legacy = await pool.query(
          "select reviews from public.fetch_product_page_bundle($1,'boots',null,null,10)",
          [id],
        );
        expect(legacy.rows[0].reviews).toMatchObject([{ id: reviewId, attributes: [] }]);
        expect(bundle.reviews).toEqual([expect.objectContaining({ id: reviewId, attributes: [] })]);
        const page = await reads.productPage(id, "boots", {
          filters: {
            verifiedOnly: false,
            withMedia: false,
            attribute: { key: "width", value: "Wide" },
          },
        });
        expect(page.reviews).toHaveLength(0);
      }
      await expectNoProductDisclosure();
      await questions.update(id, created.id, { variantIds: ["medium"] }, lead);
      await questions.submitAnswersByToken(token, reviewId, {});
      expect(
        (
          await w.pool.query(
            "select value_text from review_attribute where tenant_id=$1 and review_id=$2 and attribute_key='width'",
            [id, reviewId],
          )
        ).rows,
      ).toEqual([{ value_text: "Wide" }]);
      await questions.update(id, created.id, { variantIds: target.variantIds }, lead);
      const excluded = {
        ...proposal,
        requestPolicy: { ...proposal.requestPolicy, excludedProductIds: ["boots"] },
      };
      await w.core.applyProfile(id, excluded, await w.core.planProfile(id, excluded), lead);
      expect((await collection.loadFormByToken(token)).questions).toEqual([]);
      await expect(
        questions.submitAnswersByToken(token, reviewId, { width: "Narrow" }),
      ).rejects.toMatchObject({ code: "not_found" });
      await w.core.applyProfile(id, proposal, await w.core.planProfile(id, proposal), lead);
      expect((await collection.loadFormByToken(token)).questions).toHaveLength(1);
      await record("same", ["medium"]);
      expect((await collection.loadFormByToken(token)).questions).toEqual([]);
      await expect(
        questions.submitAnswersByToken(token, reviewId, { width: "Narrow" }),
      ).rejects.toMatchObject({ code: "not_found" });

      for (const [i, variants] of [
        ["large"],
        ["small", "medium"],
        [null],
        ["small", null],
      ].entries()) {
        const other = await link("other-" + i, variants);
        expect((await collection.loadFormByToken(other)).questions).toEqual([]);
        expect((await submit(other, "boots", { width: "Narrow" })).status).toBe(400);
        const ok = await submit(other, "boots", {});
        expect(ok.status).toBe(201);
        const otherId = ((await ok.json()) as { reviewId: string }).reviewId;
        await expect(
          questions.submitAnswersByToken(other, otherId, { width: "Narrow" }),
        ).rejects.toMatchObject({ code: "invalid_command" });
        // A legacy review with no stored variant is never silently reassigned.
        if (variants[0] === null) {
          await record("other-" + i, ["small"]);
          expect((await collection.loadFormByToken(other)).questions).toEqual([]);
          expect((await submit(other, "boots", { width: "Wide" })).status).toBe(400);
        }
      }
      // Count the two data reads independently of the asynchronous click write.
      for (const lines of [2, 25, 500]) {
        const scale = await link("scale-" + lines, ["small"], lines - 2);
        const counter = vi.spyOn(pg.Client.prototype, "query");
        try {
          const form = await collection.loadFormByToken(scale);
          expect(form.items).toHaveLength(lines);
          expect(form.questions).toMatchObject([
            { attributeKey: "width", forProductIds: ["boots"] },
          ]);
          const sql = counter.mock.calls.map(([statement]) => String(statement));
          expect(sql.filter((q) => q.includes("from custom_question_definition"))).toHaveLength(1);
          expect(sql.filter((q) => /from review\s/.test(q))).toHaveLength(1);
        } finally {
          counter.mockRestore();
        }
        if (process.env.REVIEWS_VARIANT_QUESTION_BENCH === "1") {
          const elapsedMs: number[] = [];
          const cpu = process.cpuUsage();
          for (let sample = 0; sample < 100; sample++) {
            const start = performance.now();
            await collection.loadFormByToken(scale);
            elapsedMs.push(performance.now() - start);
          }
          const { user, system } = process.cpuUsage(cpu);
          elapsedMs.sort((a, b) => a - b);
          console.info(
            JSON.stringify({
              host,
              lines,
              samples: elapsedMs.length,
              p50: elapsedMs[49],
              p95: elapsedMs[94],
              p99: elapsedMs[98],
              max: elapsedMs.at(-1),
              nodeCpuMs: (user + system) / 1000,
              rssBytes: process.memoryUsage().rss,
              formsPerSecond: (1000 * elapsedMs.length) / elapsedMs.reduce((a, b) => a + b, 0),
            }),
          );
        }
      }
      await expect(
        collection.submitOnsite(publicKey, {
          productId: "boots",
          rating: 4,
          body: "I wore these outdoors.",
          customAnswers: { width: "Wide" },
        }),
      ).rejects.toMatchObject({ code: "invalid_content" });
      const edited = await questions.update(
        id,
        created.id,
        { scope: "products", productIds: ["boots"] },
        lead,
      );
      await expectNoProductDisclosure();
      expect((await questions.productRollup(id, "boots")).questions).toMatchObject([
        { attributeKey: "width", totalResponses: 0 },
      ]);
      await qa.setReviewAttributes(id, reviewId, [
        { attributeKey: "width", attributeLabel: "Width", valueText: "Wide" },
      ]);
      await expectNoProductDisclosure();
      expect(edited).not.toHaveProperty("variantIds");
      expect(edited).not.toHaveProperty("variantProductId");
      expect((await questions.publicQuestions(id, "boots")).questions).toMatchObject([
        { attributeKey: "width" },
      ]);
      const profile = await questions.create(
        id,
        {
          attributeKey: "experience",
          label: "Experience",
          kind: "profile_attribute",
          displayOnReviewCard: false,
          options: ["New", "Regular"],
        },
        lead,
      );
      await qa.setReviewAttributes(id, reviewId, [
        { attributeKey: "experience", attributeLabel: "Experience", valueText: "New" },
        { attributeKey: "material", attributeLabel: "Material", valueText: "Canvas" },
      ]);
      await questions.update(id, profile.id, { displayOnReviewCard: true }, lead);
      const bundle = await reads.productWidgetBundle(id, "boots", {});
      expect(bundle.attributes.map((a) => a.attributeKey)).toEqual(["experience", "material"]);
      expect(bundle.reviews[0]?.attributes.map((a) => a.key)).toEqual(["material"]);
      expect(mailProvider.sent).toEqual([]);
    } finally {
      await pool.end();
      await w.close();
    }
  },
);
