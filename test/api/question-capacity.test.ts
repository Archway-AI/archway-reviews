import { CaptureMailProvider } from "@archwayai/sender-port";
import pg from "pg";
import { expect, it, vi } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { createCollectionService } from "../../src/service/collection.ts";
import { createCustomQuestionService } from "../../src/service/custom-questions.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { benchmarkHostedForm } from "../support/benchmark-hosted-form.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, lead } from "../support/world.ts";

const keys = (start: number, n: number) => Array.from({ length: n }, (_, i) => "q" + (i + start));
const answers = (fields: string[], choice = "A") =>
  Object.fromEntries(fields.map((key) => [key, choice]));
const review = (productId: string, customAnswers?: Record<string, string>) => ({
  productId,
  rating: 1 as const,
  body: "These were useful in winter.",
  ...(customAnswers && { customAnswers }),
});

it.each(["shopify", "commerce"] as const)(
  "keeps %s forms answerable after retargeting a full review",
  async (host) => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool);
    try {
      const { id, publicKey } = await w.core.createTenant({
        host,
        shopKey: "capacity.example.com",
      });
      const proposal = {
        schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
        requestPolicy: { enabled: true, senderName: "Sample Store", postalAddress: "1 Main St" },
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
        appBaseUrl: "https://shop.example",
      });
      const orderId = "capacity";
      await requests.recordOrderCreated(id, {
        orderId,
        customerId: "buyer",
        email: "buyer@shop.example",
        displayName: "Sample Buyer",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: ["boots", "gloves", "bag"].map((productId) => ({
          productId,
          variantId: "blue",
          lineItemId: productId,
          title: productId,
          imageUrl: null,
        })),
      });
      await requests.handleFulfillmentDelivered(id, orderId);
      const token = requests.mintLinkForOrder(id, orderId)!;
      const create = (i: number, required = true) =>
        questions.create(
          id,
          {
            attributeKey: "q" + i,
            label: "Question " + i,
            kind: "single_choice",
            options: ["A", "B"],
            sortOrder: i,
            required,
          },
          lead,
        );
      const first = await create(0);
      for (let i = 1; i < 10; i++) await create(i);
      const { reviewId } = await collection.submitByToken(
        token,
        review("boots", answers(keys(0, 10))),
      );
      const other = await collection.submitByToken(token, review("gloves"));
      await w.pool.query(
        "insert into review_attribute(tenant_id,review_id,attribute_key,attribute_label,value_text,created_at) values($1,$2,'material','Material','Cotton',$3)",
        [id, other.reviewId, w.clock.now()],
      );
      await questions.update(
        id,
        first.id,
        { scope: "variants", variantProductId: "boots", variantIds: ["red"] },
        lead,
      );
      await create(10);
      const visible = async () => {
        const counter = vi.spyOn(pg.Client.prototype, "query");
        try {
          const view = await collection.loadFormByToken(token);
          const sql = counter.mock.calls.map(([statement]) => String(statement));
          expect(sql.filter((q) => q.includes("review_attribute"))).toHaveLength(1);
          return (productId: string) =>
            view.questions
              .filter((q) => q.forProductIds.includes(productId))
              .map((q) => q.attributeKey);
        } finally {
          counter.mockRestore();
        }
      };
      const initial = await visible();
      expect(initial("boots")).toEqual(keys(1, 9));
      expect(initial("gloves")).toEqual(keys(1, 9));
      expect(initial("bag")).toEqual(keys(1, 10));
      const eligible = answers(keys(1, 9), "B");
      await expect(
        collection.submitByToken(token, review("boots", eligible)),
      ).resolves.toMatchObject({ reviewId, created: false });
      await expect(
        questions.submitAnswersByToken(token, other.reviewId, eligible),
      ).resolves.toMatchObject({ reviewId: other.reviewId });
      await expect(
        questions.submitAnswersByToken(token, reviewId, answers(keys(1, 10))),
      ).rejects.toMatchObject({ code: "invalid_command" });
      await expect(
        questions.submitAnswersByToken(token, reviewId.toUpperCase(), eligible),
      ).resolves.toMatchObject({ reviewId: reviewId.toUpperCase() });
      await expect(
        questions.submitAnswersByToken(token, reviewId.toUpperCase(), answers(keys(1, 10))),
      ).rejects.toMatchObject({ code: "invalid_command" });
      await expect(
        collection.submitByToken(token, review("gloves", answers(keys(1, 10)))),
      ).rejects.toMatchObject({ code: "invalid_content" });
      const rows = await w.pool.query(
        "select review_id,attribute_key,value_text from review_attribute where tenant_id=$1",
        [id],
      );
      expect(rows.rows).toHaveLength(20);
      expect(rows.rows).toContainEqual({
        review_id: reviewId,
        attribute_key: "q0",
        value_text: "A",
      });
      expect(rows.rows).toContainEqual({
        review_id: other.reviewId,
        attribute_key: "material",
        value_text: "Cotton",
      });
      expect(rows.rows.filter((row) => row.value_text === "B")).toHaveLength(18);
      // Twenty-five enabled. A later required question wins over earlier optional questions.
      for (const question of await questions.list(id)) {
        if (question.sortOrder >= 1 && question.sortOrder <= 3)
          await questions.update(id, question.id, { required: false }, lead);
      }
      for (let i = 11; i < 25; i++) await create(i, i === 24);
      const fresh = await visible();
      const chosen = ["q1", "q2", ...keys(4, 7), "q24"];
      expect(fresh("bag")).toEqual(chosen);
      expect(fresh("boots")).toEqual(keys(1, 9));
      expect(
        (await questions.publicQuestions(id, "bag")).questions.map((q) => q.attributeKey),
      ).toEqual(chosen);
      await expect(
        collection.submitByToken(token, review("bag", answers(chosen))),
      ).resolves.toMatchObject({ created: true });
      await expect(
        collection.submitOnsite(publicKey, review("bag", answers(chosen))),
      ).resolves.toMatchObject({ state: "pending" });
      const filled = await visible();
      expect(filled("bag")).toEqual(chosen);
      await benchmarkHostedForm(collection, token, {
        host,
        lines: 3,
        storedRows: 30,
        definitions: 25,
      });
      expect(mailProvider.sent).toEqual([]);
    } finally {
      await pool.end();
      await w.close();
    }
  },
);
