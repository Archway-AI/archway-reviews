import type pg from "pg";
import type { Actor } from "../domain/actor.ts";
import type { Clock } from "../domain/deadline.ts";
import { emailHmac } from "../domain/email.ts";
import { ReviewError } from "../domain/errors.ts";
import type { Keyring } from "../domain/keyring.ts";
import {
  hashSummaryInputs,
  redactPiiForAi,
  safeText,
  validateAiDraftReply,
  validateAnswerBody,
  validateBalancedAiSummary,
  validateQuestionBody,
  validateReviewAttributes,
  type SummaryOutput,
  type SummaryReview,
} from "../domain/qa-and-ai.ts";
import { isUuid } from "../domain/uuid.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import { assertTenantActive } from "../store/tenants.ts";
import * as store from "../store/qa-and-ai.ts";

export type SummarizeProvider = (reviews: readonly SummaryReview[]) => Promise<SummaryOutput>;
export type DraftProvider = (review: SummaryReview) => Promise<string>;
export type QaAndAiService = ReturnType<typeof createQaAndAiService>;

interface AuthoredText {
  body: string;
  authorDisplayName?: string;
}

function person(actor: Actor): asserts actor is Extract<Actor, { kind: "person" }> {
  if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
}

function checkId(id: string) {
  if (!isUuid(id)) throw new ReviewError("not_found");
}

function displayName(input: AuthoredText) {
  return input.authorDisplayName === undefined ? null : safeText(input.authorDisplayName, 1, 100);
}

export type QaLifecycleEvent =
  | {
      readonly kind: "question.submitted";
      readonly tenantId: string;
      readonly questionId: string;
      readonly productId: string;
      readonly body: string;
    }
  | {
      readonly kind: "question.published";
      readonly tenantId: string;
      readonly questionId: string;
      readonly productId: string;
    }
  | {
      readonly kind: "answer.published";
      readonly tenantId: string;
      readonly questionId: string;
      readonly answerId: string;
      readonly authorKind: "merchant" | "verified_buyer";
    };

export function createQaAndAiService({
  pool,
  keyring,
  clock,
  onQaEvent,
}: {
  pool: pg.Pool;
  keyring: Keyring;
  clock: Clock;
  onQaEvent?: (event: QaLifecycleEvent) => void | Promise<void>;
}) {
  function run<T>(tenant: string, fn: (db: Db) => Promise<T>) {
    return withTenantTransaction(pool, tenant, fn);
  }
  return {
    async submitQuestion(
      tenant: string,
      input: AuthoredText & { productId: string; email?: string },
    ) {
      const product = safeText(input.productId, 1, 512);
      const body = validateQuestionBody(input.body);
      const name = displayName(input);
      const email = input.email === undefined ? null : emailHmac(keyring, tenant, input.email);
      const created = await run(tenant, async (db) => {
        await assertTenantActive(db, tenant);
        return store.insertQuestion(db, tenant, product, name, email, body, clock.now());
      });
      if (onQaEvent) {
        await Promise.resolve(
          onQaEvent({
            kind: "question.submitted",
            tenantId: tenant,
            questionId: created.id,
            productId: created.productId,
            body: created.body,
          }),
        ).catch(() => {});
      }
      return created;
    },
    async moderateQuestion(
      tenant: string,
      id: string,
      state: "published" | "hidden",
      actor: Actor,
    ) {
      person(actor);
      checkId(id);
      if (state !== "published" && state !== "hidden") throw new ReviewError("invalid_command");
      const updated = await run(tenant, (db) => store.moderate(db, tenant, id, state, clock.now()));
      if (onQaEvent && updated.state === "published") {
        await Promise.resolve(
          onQaEvent({
            kind: "question.published",
            tenantId: tenant,
            questionId: updated.id,
            productId: updated.productId,
          }),
        ).catch(() => {});
      }
      return updated;
    },
    async answerQuestion(
      tenant: string,
      id: string,
      input: AuthoredText & { authorKind: "merchant" | "verified_buyer"; leadOverride?: boolean },
      actor: Actor,
    ) {
      person(actor);
      checkId(id);
      if ((input.authorKind === "verified_buyer") !== (actor.role === "verified_buyer"))
        throw new ReviewError("actor_not_allowed");
      const body = validateAnswerBody(input.body, input.authorKind, actor, input);
      const name = displayName(input);
      const author = safeText(actor.id, 1, 512);
      const created = await run(tenant, async (db) => {
        await assertTenantActive(db, tenant);
        return store.insertAnswer(
          db,
          tenant,
          id,
          input.authorKind,
          author,
          name,
          body,
          clock.now(),
        );
      });
      if (onQaEvent) {
        await Promise.resolve(
          onQaEvent({
            kind: "answer.published",
            tenantId: tenant,
            questionId: id,
            answerId: created.id,
            authorKind: created.authorKind,
          }),
        ).catch(() => {});
      }
      return created;
    },
    async listPublishedQa(
      tenant: string,
      product: string,
      { limit = 50, offset = 0 }: { limit?: number; offset?: number } = {},
    ) {
      if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 100 ||
        !Number.isSafeInteger(offset) ||
        offset < 0
      )
        throw new ReviewError("invalid_command");
      return run(tenant, (db) => store.publishedQa(db, tenant, product, limit, offset));
    },
    async listAdminQuestions(
      tenant: string,
      {
        state = "pending",
        productId,
        limit = 50,
        offset = 0,
      }: {
        state?: "pending" | "published" | "hidden";
        productId?: string;
        limit?: number;
        offset?: number;
      } = {},
      actor: Actor,
    ) {
      person(actor);
      if (state !== "pending" && state !== "published" && state !== "hidden") {
        throw new ReviewError("invalid_command");
      }
      if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 100 ||
        !Number.isSafeInteger(offset) ||
        offset < 0
      ) {
        throw new ReviewError("invalid_command");
      }
      const normalizedProduct = productId === undefined ? undefined : safeText(productId, 1, 512);
      return run(tenant, (db) =>
        store.listQuestionsForAdmin(db, tenant, {
          state,
          ...(normalizedProduct !== undefined ? { productId: normalizedProduct } : {}),
          limit,
          offset,
        }),
      );
    },
    async eraseQaForEmail(tenant: string, email: string) {
      return run(tenant, async (db) => {
        const keys = await store.emailKeys(db, tenant);
        return store.eraseQuestions(
          db,
          tenant,
          keys.map(({ key }) => emailHmac(keyring, tenant, email, key).hmac),
        );
      });
    },
    async eraseQaForCustomer(tenant: string, customerId: string) {
      const normalized = customerId.trim();
      if (!normalized) return 0;
      return run(tenant, (db) => store.eraseAnswersByAuthor(db, tenant, normalized));
    },
    async setReviewAttributes(tenant: string, id: string, attributes: unknown) {
      checkId(id);
      const attrs = validateReviewAttributes(attributes);
      return run(tenant, (db) => store.replaceAttributes(db, tenant, id, attrs, clock.now()));
    },
    getProductAttributeSummary(tenant: string, product: string) {
      return run(tenant, (db) => store.attributeSummary(db, tenant, product));
    },
    async generateProductSummary(tenant: string, product: string, provider: SummarizeProvider) {
      const reviews = await run(tenant, (db) => store.publishedReviews(db, tenant, product));
      const sourceReviewCount = reviews.length;
      if (sourceReviewCount < 3)
        throw new ReviewError("invalid_content", { reason: "insufficient_reviews" });
      const inputHash = hashSummaryInputs(reviews);
      let minRatingSeen = 5,
        maxRatingSeen = 1,
        criticalCount = 0;
      for (const { rating } of reviews) {
        minRatingSeen = Math.min(minRatingSeen, rating);
        maxRatingSeen = Math.max(maxRatingSeen, rating);
        if (rating <= 3) criticalCount++;
      }
      const scrubbedReviews: SummaryReview[] = reviews.map((review) => ({
        ...review,
        title: review.title === null ? null : redactPiiForAi(review.title),
        body: review.body === null ? null : redactPiiForAi(review.body),
      }));
      const output = validateBalancedAiSummary(await provider(scrubbedReviews), {
        sourceReviewCount,
        criticalCount,
        positiveCount: sourceReviewCount - criticalCount,
      });
      const summary = {
        ...output,
        productId: product,
        sourceReviewCount,
        minRatingSeen,
        maxRatingSeen,
        inputHash,
        generatedAt: clock.now(),
      };
      return run(tenant, async (db) => {
        if ((await store.publishedInputHash(db, tenant, product)) !== inputHash)
          throw new ReviewError("stale_revision");
        await store.saveSummary(db, tenant, summary);
        return summary;
      });
    },
    getProductAiSummary(tenant: string, product: string) {
      return run(tenant, async (db) => {
        const summary = await store.findSummary(db, tenant, product);
        if (!summary) return null;
        const current = await store.publishedInputHash(db, tenant, product);
        return current === summary.inputHash ? summary : null;
      });
    },
    async draftReplyForReview(tenant: string, id: string, provider: DraftProvider, actor: Actor) {
      person(actor);
      checkId(id);
      const { effectiveReason, ...review } = await run(tenant, (db) =>
        store.decidedReview(db, tenant, id),
      );
      if (effectiveReason === "personal_info") {
        throw new ReviewError("invalid_content", { reason: "personal_info_redacted" });
      }
      const scrubbed: SummaryReview = {
        ...review,
        title: review.title === null ? null : redactPiiForAi(review.title),
        body: review.body === null ? null : redactPiiForAi(review.body),
      };
      return validateAiDraftReply(await provider(scrubbed));
    },
  };
}
