import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mintCollectionLinkToken } from "../../src/domain/collection-link.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import {
  createCustomQuestionService,
  type CustomQuestionService,
} from "../../src/service/custom-questions.ts";
import { createReviewCore, type ReviewCore } from "../../src/service/review-core.ts";
import { reviewsAppPool } from "../support/db.ts";
import { agent, createWorld, lead, moderator, reviewInput, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

const fit = {
  kind: "scale_1_5",
  attributeKey: "fit",
  label: "Fit",
  helpText: "How did it fit?",
  lowLabel: "Runs Small",
  midLabel: "True to Size",
  highLabel: "Runs Large",
};
const skin = {
  kind: "single_choice",
  attributeKey: "skin-type",
  label: "Skin type",
  options: ["Dry", "Oily", "Combination"],
};
const uses = {
  kind: "multi_choice",
  attributeKey: "used_for",
  label: "Used for",
  options: ["Work", "Travel", "Gym"],
};

async function settleOutbox(core: ReviewCore, tenantId: string): Promise<void> {
  const open = await core.outbox(tenantId, { open: true });
  await core.markOutboxDone(
    tenantId,
    open.map((job) => job.id),
  );
}

describe("custom question service", () => {
  let w: World;
  let app: pg.Pool;
  let questions: CustomQuestionService;

  beforeAll(async () => {
    w = await createWorld();
    // The service runs as the granted, RLS-bound application role, as in production.
    app = await reviewsAppPool(w.pool, 4);
    questions = createCustomQuestionService({ pool: app, clock: w.clock, keyring });
  });
  afterAll(async () => {
    await app.end();
    await w.close();
  });

  async function seedOrder(
    tenantId: string,
    orderId: string,
    order: { cancelled?: boolean; revoked?: boolean; test?: boolean } = {},
  ): Promise<string> {
    const now = w.clock.now();
    await w.pool.query(
      `insert into review_request_order
         (tenant_id, order_id, customer_id, is_test_order, cancelled_at, revoked_at, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $7)`,
      [
        tenantId,
        orderId,
        `cust-${orderId}`,
        order.test ?? false,
        order.cancelled ? now : null,
        order.revoked ? now : null,
        now,
      ],
    );
    return mintCollectionLinkToken(
      keyring,
      {
        tenantId,
        requestId: `req-${orderId}`,
        orderId,
        boundIdentity: { customerId: `cust-${orderId}`, emailHmac: null },
      },
      Math.floor(now.getTime() / 1000),
    );
  }

  async function orderReview(
    tenantId: string,
    orderId: string,
    { productId = "prod-1", rating = 4, publish = false } = {},
  ): Promise<string> {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId },
        content: { title: "Mug", body: "Keeps my tea warm for an hour.", rating },
        author: { customerId: `cust-${orderId}`, displayName: "Sam", email: "sam@example.com" },
        order: { orderId, lineItemId: `li-${randomUUID()}` },
      }),
    );
    if (publish) await w.decide(tenantId, reviewId, { action: "publish" }, lead, `p-${reviewId}`);
    return reviewId;
  }

  async function tenantWithQuestions() {
    const { id: tenantId } = await w.tenant();
    await questions.create(tenantId, { ...fit, sortOrder: 1 }, lead);
    await questions.create(tenantId, { ...skin, required: true, sortOrder: 2 }, lead);
    await questions.create(tenantId, { ...uses, sortOrder: 3 }, lead);
    return tenantId;
  }

  async function storedAttributes(reviewId: string) {
    const { rows } = await w.pool.query<{ key: string; value: string; scale: number | null }>(
      `select attribute_key as key, value_text as value, numeric_scale as scale
       from review_attribute where review_id = $1 order by attribute_key`,
      [reviewId],
    );
    return rows;
  }

  describe("definitions", () => {
    it("lets leads and moderators create, edit and delete, and anyone authenticated read", async () => {
      const { id: tenantId } = await w.tenant();
      const created = await questions.create(tenantId, { ...fit, sortOrder: 5 }, lead);
      expect(created).toEqual({
        ...fit,
        id: expect.any(String),
        required: false,
        enabled: true,
        sortOrder: 5,
        scope: "store",
        productIds: [],
        createdAt: w.clock.now().toISOString(),
        updatedAt: w.clock.now().toISOString(),
      });
      const second = await questions.create(tenantId, skin, moderator);
      await expect(questions.create(tenantId, uses, agent)).rejects.toMatchObject({
        code: "actor_not_allowed",
      });
      expect((await questions.list(tenantId)).map((q) => q.attributeKey)).toEqual([
        "skin-type",
        "fit",
      ]);

      w.clock.advance(60_000);
      const edited = await questions.update(
        tenantId,
        second.id,
        { label: "Your skin", required: true },
        moderator,
      );
      expect(edited).toMatchObject({
        id: second.id,
        label: "Your skin",
        required: true,
        createdAt: second.createdAt,
        updatedAt: w.clock.now().toISOString(),
      });
      await expect(
        questions.update(tenantId, second.id, { label: "x" }, agent),
      ).rejects.toMatchObject({ code: "actor_not_allowed" });
      await expect(
        questions.update(tenantId, second.id, { kind: "multi_choice" }, lead),
      ).rejects.toMatchObject({
        code: "invalid_command",
        detail: {
          reason: "invalid_question",
          issues: [{ field: "kind", code: "immutable_field" }],
        },
      });
      await expect(
        questions.update(tenantId, randomUUID(), { label: "x" }, lead),
      ).rejects.toMatchObject({ code: "not_found" });

      await expect(questions.remove(tenantId, second.id, agent)).rejects.toMatchObject({
        code: "actor_not_allowed",
      });
      expect(await questions.remove(tenantId, second.id, lead)).toEqual({
        deleted: true,
        id: second.id,
      });
      await expect(questions.remove(tenantId, second.id, lead)).rejects.toMatchObject({
        code: "not_found",
      });
      expect((await questions.list(tenantId)).map((q) => q.id)).toEqual([created.id]);
    });

    it("refuses to delete a question once the shop is uninstalled or being redacted", async () => {
      const inactive = { code: "illegal_transition", detail: { reason: "tenant_inactive" } };
      for (const redact of [false, true]) {
        const { id: tenantId } = await w.tenant();
        const question = await questions.create(tenantId, fit, lead);
        await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
          tenantId,
          w.clock.now(),
        ]);
        if (redact) expect(await w.core.requestTenantRedaction(tenantId)).toBe(true);
        await expect(questions.remove(tenantId, question.id, lead)).rejects.toMatchObject(inactive);
        await expect(questions.remove(tenantId, randomUUID(), lead)).rejects.toMatchObject(
          inactive,
        );
      }
    });

    it("refuses a second question under the same key, per tenant", async () => {
      const { id: tenantId } = await w.tenant();
      const { id: otherTenantId } = await w.tenant();
      await questions.create(tenantId, fit, lead);
      await expect(
        questions.create(tenantId, { ...skin, attributeKey: "fit" }, lead),
      ).rejects.toMatchObject({
        code: "command_conflict",
        detail: { reason: "attribute_key_taken" },
      });
      await expect(questions.create(otherTenantId, fit, lead)).resolves.toMatchObject({
        attributeKey: "fit",
      });
    });

    it("refuses gating fields and text that names the star rating", async () => {
      const { id: tenantId } = await w.tenant();
      await expect(
        questions.create(tenantId, { ...fit, label: "Star rating", minRating: 4 }, lead),
      ).rejects.toMatchObject({
        code: "invalid_command",
        detail: {
          reason: "invalid_question",
          issues: [
            { field: "minRating", code: "unknown_field" },
            { field: "label", code: "forbidden_signal" },
          ],
        },
      });
      expect(await questions.list(tenantId)).toEqual([]);
    });

    it("holds 25 enabled and 100 total questions, also under concurrent creates", async () => {
      const { id: tenantId } = await w.tenant();
      const make = (i: number, enabled = true) =>
        questions.create(tenantId, { ...skin, attributeKey: `q-${i}`, enabled }, lead);
      for (let i = 0; i < 23; i++) await make(i);
      const racing = await Promise.allSettled([23, 24, 25, 26].map((i) => make(i)));
      expect(racing.filter((r) => r.status === "fulfilled")).toHaveLength(2);
      for (const result of racing.filter((r) => r.status === "rejected")) {
        expect(result.reason).toMatchObject({
          code: "invalid_command",
          detail: { reason: "too_many_active_questions" },
        });
      }

      const disabled = await make(100, false);
      await expect(
        questions.update(tenantId, disabled.id, { enabled: true }, lead),
      ).rejects.toMatchObject({ detail: { reason: "too_many_active_questions" } });
      const first = (await questions.list(tenantId)).find((q) => q.enabled);
      await questions.update(tenantId, first!.id, { enabled: false }, lead);
      await expect(
        questions.update(tenantId, disabled.id, { enabled: true }, lead),
      ).resolves.toMatchObject({ enabled: true });

      for (let i = 101; i < 175; i++) await make(i, false);
      expect(await questions.list(tenantId)).toHaveLength(100);
      await expect(make(175, false)).rejects.toMatchObject({
        code: "invalid_command",
        detail: { reason: "too_many_questions" },
      });
    });

    it("keeps definitions behind FORCE row level security, so one tenant never sees another's", async () => {
      const { rows } = await w.pool.query<{ rls: boolean; force: boolean }>(
        `select relrowsecurity as rls, relforcerowsecurity as force from pg_class
         where relname = 'custom_question_definition' and relnamespace = 'public'::regnamespace`,
      );
      expect(rows).toEqual([{ rls: true, force: true }]);

      const { id: a } = await w.tenant();
      const { id: b } = await w.tenant();
      await questions.create(a, fit, lead);
      expect(await questions.list(b)).toEqual([]);
      const client = await app.connect();
      try {
        await client.query("begin");
        await client.query("select set_config('app.workspace_id', $1, true)", [b]);
        const seen = await client.query(
          "select count(*)::int as n from custom_question_definition where tenant_id = $1",
          [a],
        );
        expect(seen.rows).toEqual([{ n: 0 }]);
        await expect(
          client.query(
            `insert into custom_question_definition
               (tenant_id, attribute_key, kind, label, options, created_at, updated_at)
             values ($1, 'x', 'single_choice', 'X', '{A,B}', now(), now())`,
            [a],
          ),
        ).rejects.toMatchObject({ code: "42501" });
      } finally {
        await client.query("rollback");
        client.release();
      }
    });
  });

  describe("submitAnswersByToken", () => {
    it("accepts answers on a 1-star and on a 5-star review alike", async () => {
      const tenantId = await tenantWithQuestions();
      const token = await seedOrder(tenantId, "ord-stars");
      for (const rating of [1, 5]) {
        const reviewId = await orderReview(tenantId, "ord-stars", { rating });
        const result = await questions.submitAnswersByToken(token, reviewId, {
          fit: 4,
          "skin-type": "oily",
          used_for: ["Gym", "work"],
        });
        expect(result).toEqual({
          reviewId,
          attributes: [
            {
              attributeKey: "fit",
              attributeLabel: "Fit",
              valueText: "True to Size – Runs Large",
              numericScale: 4,
            },
            { attributeKey: "skin-type", attributeLabel: "Skin type", valueText: "Oily" },
            { attributeKey: "used_for", attributeLabel: "Used for", valueText: '["Work","Gym"]' },
          ],
        });
        expect(await storedAttributes(reviewId)).toEqual([
          { key: "fit", value: "True to Size – Runs Large", scale: 4 },
          { key: "skin-type", value: "Oily", scale: null },
          { key: "used_for", value: '["Work","Gym"]', scale: null },
        ]);
      }
    });

    it("names every refused answer and writes nothing", async () => {
      const tenantId = await tenantWithQuestions();
      const token = await seedOrder(tenantId, "ord-bad");
      const reviewId = await orderReview(tenantId, "ord-bad");
      await expect(
        questions.submitAnswersByToken(token, reviewId, {
          fit: 6,
          size: "M",
          used_for: ["Hiking"],
        }),
      ).rejects.toMatchObject({
        code: "invalid_command",
        detail: {
          reason: "invalid_answers",
          errors: [
            { attributeKey: "size", code: "unknown_attribute_key" },
            { attributeKey: "fit", code: "scale_out_of_range" },
            { attributeKey: "skin-type", code: "required_answer_missing" },
            { attributeKey: "used_for", code: "invalid_option" },
          ],
        },
      });
      await expect(
        questions.submitAnswersByToken(token, reviewId, { "skin-type": "Normal" }),
      ).rejects.toMatchObject({
        detail: { errors: [{ attributeKey: "skin-type", code: "invalid_option" }] },
      });
      await expect(questions.submitAnswersByToken(token, reviewId, ["fit"])).rejects.toMatchObject({
        code: "invalid_command",
        detail: { field: "answers" },
      });
      expect(await storedAttributes(reviewId)).toEqual([]);
    });

    it("asks a product-scoped question only on its products", async () => {
      const { id: tenantId } = await w.tenant();
      await questions.create(
        tenantId,
        { ...fit, scope: "products", productIds: ["gid://shopify/Product/1"] },
        lead,
      );
      const token = await seedOrder(tenantId, "ord-scope");
      const listed = await orderReview(tenantId, "ord-scope", {
        productId: "gid://shopify/Product/1",
      });
      const other = await orderReview(tenantId, "ord-scope", { productId: "prod-2" });
      await expect(
        questions.submitAnswersByToken(token, listed, { fit: 3 }),
      ).resolves.toMatchObject({ attributes: [{ attributeKey: "fit", numericScale: 3 }] });
      await expect(questions.submitAnswersByToken(token, other, { fit: 3 })).rejects.toMatchObject({
        detail: { errors: [{ attributeKey: "fit", code: "unknown_attribute_key" }] },
      });
    });

    it("refuses a review of another order, a dead order, an erased review and a bad link", async () => {
      const tenantId = await tenantWithQuestions();
      const answers = { "skin-type": "Dry" };
      const mine = await seedOrder(tenantId, "ord-mine");
      const theirs = await orderReview(tenantId, "ord-theirs");
      await expect(questions.submitAnswersByToken(mine, theirs, answers)).rejects.toMatchObject({
        code: "not_found",
      });
      for (const [orderId, order] of [
        ["ord-cancelled", { cancelled: true }],
        ["ord-revoked", { revoked: true }],
        ["ord-test", { test: true }],
      ] as const) {
        const token = await seedOrder(tenantId, orderId, order);
        const reviewId = await orderReview(tenantId, orderId);
        await expect(
          questions.submitAnswersByToken(token, reviewId, answers),
        ).rejects.toMatchObject({ code: "not_found" });
      }
      const erased = await orderReview(tenantId, "ord-mine");
      await w.core.eraseReview(tenantId, erased);
      await expect(questions.submitAnswersByToken(mine, erased, answers)).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(
        questions.submitAnswersByToken(`${mine}x`, erased, answers),
      ).rejects.toMatchObject({ code: "actor_not_allowed" });
    });

    it("takes answers on pending and published reviews only, and writes nothing on the others", async () => {
      const tenantId = await tenantWithQuestions();
      const token = await seedOrder(tenantId, "ord-states");
      const answers = { "skin-type": "Dry" };
      const evidence = { kind: "span", quote: "tea" } as const;

      const pending = await orderReview(tenantId, "ord-states");
      const published = await orderReview(tenantId, "ord-states", { publish: true });
      const rejected = await orderReview(tenantId, "ord-states");
      await w.decide(
        tenantId,
        rejected,
        { action: "reject", reason: "unrelated", evidence },
        lead,
        `r-${rejected}`,
      );
      const unpublished = await orderReview(tenantId, "ord-states", { publish: true });
      await w.decide(
        tenantId,
        unpublished,
        { action: "unpublish", reason: "unrelated", evidence },
        lead,
        `u-${unpublished}`,
      );
      const erased = await orderReview(tenantId, "ord-states");
      await w.core.eraseReview(tenantId, erased);

      for (const reviewId of [rejected, unpublished, erased]) {
        await expect(
          questions.submitAnswersByToken(token, reviewId, answers),
        ).rejects.toMatchObject({ code: "not_found" });
        expect(await storedAttributes(reviewId)).toEqual([]);
      }
      for (const reviewId of [pending, published]) {
        await expect(
          questions.submitAnswersByToken(token, reviewId, answers),
        ).resolves.toMatchObject({ attributes: [{ attributeKey: "skin-type", valueText: "Dry" }] });
        expect(await storedAttributes(reviewId)).toEqual([
          { key: "skin-type", value: "Dry", scale: null },
        ]);
      }
    });

    it("refuses an uninstalled tenant and a tenant awaiting redaction, and writes nothing", async () => {
      for (const redact of [false, true]) {
        const tenantId = await tenantWithQuestions();
        const token = await seedOrder(tenantId, `ord-gone-${redact}`);
        const reviewId = await orderReview(tenantId, `ord-gone-${redact}`, { publish: true });
        await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
          tenantId,
          w.clock.now(),
        ]);
        if (redact) expect(await w.core.requestTenantRedaction(tenantId)).toBe(true);
        await expect(
          questions.submitAnswersByToken(token, reviewId, { "skin-type": "Dry" }),
        ).rejects.toMatchObject({ code: "not_found" });
        expect(await storedAttributes(reviewId)).toEqual([]);
      }
    });

    it("replaces the question keys and keeps every other key, within 10 rows", async () => {
      const tenantId = await tenantWithQuestions();
      const token = await seedOrder(tenantId, "ord-replace");
      const reviewId = await orderReview(tenantId, "ord-replace");
      await w.pool.query(
        `insert into review_attribute
           (tenant_id, review_id, attribute_key, attribute_label, value_text, created_at)
         values ($1, $2, 'material', 'Material', 'Cotton', $3)`,
        [tenantId, reviewId, w.clock.now()],
      );
      await questions.submitAnswersByToken(token, reviewId, { fit: 1, "skin-type": "Dry" });
      await questions.submitAnswersByToken(token, reviewId, { "skin-type": "Combination" });
      expect(await storedAttributes(reviewId)).toEqual([
        { key: "material", value: "Cotton", scale: null },
        { key: "skin-type", value: "Combination", scale: null },
      ]);

      for (let i = 0; i < 8; i++) {
        await w.pool.query(
          `insert into review_attribute
             (tenant_id, review_id, attribute_key, attribute_label, value_text, created_at)
           values ($1, $2, $3, 'Imported', 'Yes', $4)`,
          [tenantId, reviewId, `imported_${i}`, w.clock.now()],
        );
      }
      await expect(
        questions.submitAnswersByToken(token, reviewId, { "skin-type": "Dry", fit: 2 }),
      ).rejects.toMatchObject({
        detail: { errors: [{ attributeKey: "*", code: "too_many_answers" }] },
      });
      await expect(
        questions.submitAnswersByToken(token, reviewId, { "skin-type": "Dry" }),
      ).resolves.toMatchObject({ attributes: [{ attributeKey: "skin-type", valueText: "Dry" }] });
      expect(await storedAttributes(reviewId)).toHaveLength(10);
    });
  });

  describe("public reads", () => {
    it("serves the applicable questions and a rollup over published reviews only", async () => {
      const { id: tenantId } = await w.tenant();
      await questions.create(tenantId, { ...fit, sortOrder: 1 }, lead);
      await questions.create(tenantId, { ...skin, sortOrder: 2 }, lead);
      await questions.create(
        tenantId,
        { ...uses, scope: "products", productIds: ["prod-other"], sortOrder: 3 },
        lead,
      );
      await questions.create(
        tenantId,
        { ...skin, attributeKey: "hidden", enabled: false, sortOrder: 0 },
        lead,
      );

      const shown = await questions.publicQuestions(tenantId, "prod-1");
      expect(shown).toEqual({
        productId: "prod-1",
        questions: [
          { ...fit, required: false, sortOrder: 1 },
          { ...skin, helpText: null, required: false, sortOrder: 2 },
        ],
      });

      const token = await seedOrder(tenantId, "ord-rollup");
      for (const [fitAnswer, skinAnswer] of [
        [1, "Dry"],
        [3, "Dry"],
        [5, "Oily"],
      ] as const) {
        const reviewId = await orderReview(tenantId, "ord-rollup", { publish: true });
        await questions.submitAnswersByToken(token, reviewId, {
          fit: fitAnswer,
          "skin-type": skinAnswer,
        });
      }
      const pending = await orderReview(tenantId, "ord-rollup");
      await questions.submitAnswersByToken(token, pending, { fit: 5, "skin-type": "Oily" });

      expect(await questions.productRollup(tenantId, "prod-1")).toEqual({
        productId: "prod-1",
        questions: [
          {
            attributeKey: "fit",
            label: "Fit",
            kind: "scale_1_5",
            scaleLabels: { low: "Runs Small", mid: "True to Size", high: "Runs Large" },
            totalResponses: 3,
            averageScale: 3,
            scaleHistogram: [1, 0, 1, 0, 1],
          },
          {
            attributeKey: "skin-type",
            label: "Skin type",
            kind: "single_choice",
            options: ["Dry", "Oily", "Combination"],
            totalResponses: 3,
            optionCounts: [
              { option: "Dry", count: 2, percent: 67 },
              { option: "Oily", count: 1, percent: 33 },
              { option: "Combination", count: 0, percent: 0 },
            ],
          },
        ],
      });
      expect(await questions.productRollup(tenantId, "prod-none")).toMatchObject({
        questions: [{ totalResponses: 0 }, { totalResponses: 0 }],
      });
    });
  });

  describe("shop/redact", () => {
    it("deletes the redacted tenant's definitions and keeps another tenant's", async () => {
      const gone = await w.tenant();
      const kept = await w.tenant();
      await questions.create(gone.id, fit, lead);
      await questions.create(kept.id, fit, lead);

      await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
        gone.id,
        w.clock.now(),
      ]);
      expect(await w.core.requestTenantRedaction(gone.id)).toBe(true);
      const appCore = createReviewCore({ pool: app, clock: w.clock, keyring });
      expect(
        await appCore.processTenantRedaction(gone.id, {
          drainCacheInvalidations: () => settleOutbox(appCore, gone.id),
        }),
      ).toMatchObject({ completed: true });

      const count = async (tenantId: string) =>
        (
          await w.pool.query<{ n: number }>(
            "select count(*)::int as n from custom_question_definition where tenant_id = $1",
            [tenantId],
          )
        ).rows[0]?.n;
      expect(await count(gone.id)).toBe(0);
      expect(await count(kept.id)).toBe(1);
    });
  });
});
