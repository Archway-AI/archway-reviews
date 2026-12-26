import type pg from "pg";
import type { Actor } from "../domain/actor.ts";
import { verifyCollectionLinkToken } from "../domain/collection-link.ts";
import {
  buildAttributeRollups,
  isApplicable,
  parseAnswers,
  parseCustomQuestionCreate,
  parseCustomQuestionPatch,
  questionLimitReason,
  questionsForReview,
  toPublicQuestion,
  type AttributeRollup,
  type CustomQuestion,
  type PublicQuestion,
  type QuestionIssue,
} from "../domain/custom-questions.ts";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import type { Keyring } from "../domain/keyring.ts";
import { isRecord } from "../domain/policy.ts";
import type { ReviewAttribute } from "../domain/review-attributes.ts";
import { isUuid } from "../domain/uuid.ts";
import * as store from "../store/custom-questions.ts";
import {
  withRepeatableReadTenantTransaction,
  withTenantTransaction,
  type Db,
} from "../store/db.ts";
import { assertTenantActive, lockTenantLifecycle } from "../store/tenants.ts";
import { reviewableOrder } from "./reviewable-order.ts";

export type CustomQuestionService = ReturnType<typeof createCustomQuestionService>;

/** Leads and moderators edit questions; agents and other actors only read them. */
function requireEditor(actor: Actor): void {
  if (actor.kind !== "person" || (actor.role !== "lead" && actor.role !== "moderator")) {
    throw new ReviewError("actor_not_allowed");
  }
}

function invalidQuestion(issues: readonly QuestionIssue[]): ReviewError {
  return new ReviewError("invalid_command", { reason: "invalid_question", issues });
}

/**
 * The enabled questions asked on `productId`, in display order. None once the tenant is
 * uninstalled or being redacted, so public reads stop with the shop.
 */
async function applicableQuestions(db: Db, tenantId: string, productId: string) {
  return (await store.listActiveCustomQuestions(db, tenantId)).filter((question) =>
    isApplicable(question, productId),
  );
}

export function createCustomQuestionService({
  pool,
  clock,
  keyring,
}: {
  pool: pg.Pool;
  clock: Clock;
  keyring: Keyring;
}) {
  function verifyToken(token: string) {
    const res = verifyCollectionLinkToken(keyring, token, Math.floor(clock.now().getTime() / 1000));
    if (!res.ok) {
      throw new ReviewError(
        res.error === "expired_token" ? "stale_revision" : "actor_not_allowed",
        { reason: res.error },
      );
    }
    return res;
  }

  return {
    list(tenantId: string): Promise<CustomQuestion[]> {
      return withTenantTransaction(pool, tenantId, (db) => store.listCustomQuestions(db, tenantId));
    },

    async create(tenantId: string, raw: unknown, actor: Actor): Promise<CustomQuestion> {
      requireEditor(actor);
      const parsed = parseCustomQuestionCreate(raw);
      if (!parsed.ok) throw invalidQuestion(parsed.error);
      return withTenantTransaction(pool, tenantId, async (db) => {
        await assertTenantActive(db, tenantId);
        await store.lockCustomQuestions(db, tenantId);
        const reason = questionLimitReason(await store.countCustomQuestions(db, tenantId), {
          addsQuestion: true,
          enablesQuestion: parsed.value.enabled,
        });
        if (reason) throw new ReviewError("invalid_command", { reason });
        return store.insertCustomQuestion(db, tenantId, parsed.value, clock.now());
      });
    },

    async update(
      tenantId: string,
      id: string,
      raw: unknown,
      actor: Actor,
    ): Promise<CustomQuestion> {
      requireEditor(actor);
      if (!isUuid(id)) throw new ReviewError("not_found");
      return withTenantTransaction(pool, tenantId, async (db) => {
        await assertTenantActive(db, tenantId);
        await store.lockCustomQuestions(db, tenantId);
        const existing = await store.findCustomQuestion(db, tenantId, id);
        if (!existing) throw new ReviewError("not_found");
        const parsed = parseCustomQuestionPatch(existing, raw);
        if (!parsed.ok) throw invalidQuestion(parsed.error);
        const reason = questionLimitReason(await store.countCustomQuestions(db, tenantId), {
          addsQuestion: false,
          enablesQuestion: !existing.enabled && parsed.value.enabled,
        });
        if (reason) throw new ReviewError("invalid_command", { reason });
        const updated = await store.updateCustomQuestion(
          db,
          tenantId,
          id,
          parsed.value,
          clock.now(),
        );
        if (!updated) throw new ReviewError("not_found");
        return updated;
      });
    },

    async remove(
      tenantId: string,
      id: string,
      actor: Actor,
    ): Promise<{ readonly deleted: true; readonly id: string }> {
      requireEditor(actor);
      if (!isUuid(id)) throw new ReviewError("not_found");
      return withTenantTransaction(pool, tenantId, async (db) => {
        await assertTenantActive(db, tenantId);
        await store.lockCustomQuestions(db, tenantId);
        if (!(await store.deleteCustomQuestion(db, tenantId, id))) {
          throw new ReviewError("not_found");
        }
        return { deleted: true, id };
      });
    },

    /** Enabled questions asked on `productId`, for the storefront form. */
    publicQuestions(
      tenantId: string,
      productId: string,
    ): Promise<{ readonly productId: string; readonly questions: PublicQuestion[] }> {
      return withRepeatableReadTenantTransaction(pool, tenantId, async (db) => ({
        productId,
        questions: questionsForReview(
          await store.listActiveCustomQuestions(db, tenantId),
          productId,
        ).questions.map(toPublicQuestion),
      }));
    },

    /** One rollup per applicable question over the product's published reviews. */
    productRollup(
      tenantId: string,
      productId: string,
    ): Promise<{ readonly productId: string; readonly questions: AttributeRollup[] }> {
      return withRepeatableReadTenantTransaction(pool, tenantId, async (db) => {
        const questions = await applicableQuestions(db, tenantId, productId);
        const counts =
          questions.length === 0
            ? []
            : await store.attributeValueCounts(
                db,
                tenantId,
                productId,
                questions.map((question) => question.attributeKey),
              );
        return { productId, questions: buildAttributeRollups(questions, counts) };
      });
    },

    /**
     * A verified buyer answers the questions on one of the link order's reviews. The answers
     * replace rows for the questions asked on this review and leave other keys alone.
     * The star rating is never read.
     */
    async submitAnswersByToken(
      token: string,
      reviewId: string,
      answers: unknown,
    ): Promise<{ readonly reviewId: string; readonly attributes: ReviewAttribute[] }> {
      const claims = verifyToken(token);
      const { tenantId, orderId } = claims;
      if (!isUuid(reviewId)) throw new ReviewError("not_found");
      if (!isRecord(answers)) throw new ReviewError("invalid_command", { field: "answers" });
      return withTenantTransaction(pool, tenantId, async (db) => {
        // An uninstalled or redacting tenant takes no new buyer data; the link alone is not enough.
        if ((await lockTenantLifecycle(db, tenantId)) !== "active")
          throw new ReviewError("not_found");
        const { order, variants } = await reviewableOrder(db, claims, "share");
        const review = await store.lockOrderReview(db, tenantId, reviewId, orderId);
        if (!review) throw new ReviewError("not_found");
        if (
          review.variantId !== null &&
          (review.productId === null ||
            !order.items.some((item) => item.productId === review.productId) ||
            variants.get(review.productId) !== review.variantId)
        )
          throw new ReviewError("not_found");
        const { questions, otherRows } = questionsForReview(
          await store.listCustomQuestions(db, tenantId),
          review.productId,
          review.variantId ?? undefined,
          (await store.reviewAttributeKeys(db, tenantId, [reviewId])).get(reviewId),
        );
        const keys = questions.map((question) => question.attributeKey);
        const parsed = parseAnswers(questions, answers, otherRows);
        if (!parsed.ok) {
          throw new ReviewError("invalid_command", {
            reason: "invalid_answers",
            errors: parsed.error,
          });
        }
        await store.replaceQuestionAttributes(
          db,
          tenantId,
          reviewId,
          questions,
          parsed.value,
          clock.now(),
        );
        return { reviewId, attributes: parsed.value };
      });
    },
  };
}
