import type pg from "pg";
import { requireLead, type Actor } from "../domain/actor.ts";
import type { Clock } from "../domain/deadline.ts";
import { emailHmac } from "../domain/email.ts";
import { ReviewError } from "../domain/errors.ts";
import type { Keyring } from "../domain/keyring.ts";
import {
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
import type { StoredSummary } from "../store/qa-and-ai.ts";

export type SummarizeProvider = (reviews: readonly SummaryReview[]) => Promise<SummaryOutput>;
export type DraftProvider = (review: SummaryReview) => Promise<string>;
/**
 * Counts one model call against the actor key and the tenant key together, or against neither.
 * A system call has no actor, so it passes only the tenant key.
 */
export type AiGenerationLimiter = (
  keys: readonly [actor: string, tenant: string] | readonly [tenant: string],
) =>
  | { readonly allowed: boolean; readonly retryAfterSec: number }
  | Promise<{ readonly allowed: boolean; readonly retryAfterSec: number }>;
export type QaAndAiService = ReturnType<typeof createQaAndAiService>;

interface AuthoredText {
  body: string;
  authorDisplayName?: string;
}

function person(actor: Actor): asserts actor is Extract<Actor, { kind: "person" }> {
  if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
}

const MAX_OFFSET = 10_000;

function checkPage(limit: number, offset: number) {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > MAX_OFFSET
  ) {
    throw new ReviewError("invalid_command");
  }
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
      /**
       * The asker's address, in memory only: the question stores just its HMAC. Integrations
       * seal it on the pending delivery and drop it once that delivery finishes.
       */
      readonly email?: string;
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
  limitAiGeneration,
}: {
  pool: pg.Pool;
  keyring: Keyring;
  clock: Clock;
  onQaEvent?: (event: QaLifecycleEvent) => void | Promise<void>;
  /** Budget for model calls per actor and per tenant. Default: unlimited. */
  limitAiGeneration?: AiGenerationLimiter;
}) {
  function run<T>(tenant: string, fn: (db: Db) => Promise<T>) {
    return withTenantTransaction(pool, tenant, fn);
  }
  async function spendAiBudget(
    tenant: string,
    actor: Extract<Actor, { kind: "person" | "system" }>,
  ) {
    if (!limitAiGeneration) return;
    const result = await limitAiGeneration(
      actor.kind === "person"
        ? [`ai:actor:${tenant}:${actor.id}`, `ai:tenant:${tenant}`]
        : [`ai:tenant:${tenant}`],
    );
    if (!result.allowed)
      throw new ReviewError("rate_limited", { retryAfterSec: result.retryAfterSec });
  }
  /** Every admitted generation for one input, oldest first. A refused normal call resolves null. */
  const summariesInFlight = new Map<string, Promise<StoredSummary | null>[]>();
  /** Saves per product, kept only while a reader or generation for that product runs. */
  const summaryActivity = new Map<string, { active: number; saves: number }>();

  async function withSummaryActivity<T>(
    tenant: string,
    product: string,
    fn: (activity: { saves: number }) => Promise<T>,
  ): Promise<T> {
    const key = `${tenant}\n${product}`;
    const activity = summaryActivity.get(key) ?? { active: 0, saves: 0 };
    activity.active += 1;
    summaryActivity.set(key, activity);
    try {
      return await fn(activity);
    } finally {
      activity.active -= 1;
      if (activity.active === 0) summaryActivity.delete(key);
    }
  }

  function generate(
    tenant: string,
    product: string,
    provider: SummarizeProvider,
    reviews: readonly SummaryReview[],
    inputHash: string,
  ): Promise<StoredSummary> {
    return withSummaryActivity(tenant, product, async (activity) => {
      const generationSeq = await run(tenant, store.nextSummaryGenerationSeq);
      const summary = await summarize(tenant, product, provider, reviews, inputHash);
      await run(tenant, async (db) => {
        if ((await store.publishedInputHash(db, tenant, product)) !== inputHash)
          throw new ReviewError("stale_revision");
        await store.saveSummary(db, tenant, summary, generationSeq);
        if ((await store.publishedInputHash(db, tenant, product)) !== inputHash)
          throw new ReviewError("stale_revision");
      });
      activity.saves += 1;
      return summary;
    });
  }

  async function summarize(
    tenant: string,
    product: string,
    provider: SummarizeProvider,
    reviews: readonly SummaryReview[],
    inputHash: string,
  ): Promise<StoredSummary> {
    const sourceReviewCount = reviews.length;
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
    return {
      ...output,
      productId: product,
      sourceReviewCount,
      minRatingSeen,
      maxRatingSeen,
      inputHash,
      generatedAt: clock.now(),
    };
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
            ...(input.email !== undefined ? { email: input.email } : {}),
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
    async updateAnswer(
      tenant: string,
      id: string,
      patch: { body?: string; state?: "published" | "hidden" },
      actor: Actor,
    ) {
      person(actor);
      checkId(id);
      if (patch.body === undefined && patch.state === undefined) {
        throw new ReviewError("invalid_command");
      }
      if (patch.state !== undefined && patch.state !== "published" && patch.state !== "hidden") {
        throw new ReviewError("invalid_command");
      }
      const { before, updated } = await run(tenant, async (db) => {
        await assertTenantActive(db, tenant);
        const current = await store.lockAnswer(db, tenant, id);
        if (current.state === "erased") throw new ReviewError("not_found");
        let body: string | undefined;
        if (patch.body !== undefined) {
          if (current.authorKind !== "merchant") {
            throw new ReviewError("illegal_transition", { reason: "answer_body_not_editable" });
          }
          body = validateAnswerBody(patch.body, "merchant", actor);
        }
        return {
          before: current.state,
          updated: await store.updateAnswer(db, tenant, id, {
            ...(body !== undefined ? { body } : {}),
            ...(patch.state !== undefined ? { state: patch.state } : {}),
          }),
        };
      });
      if (onQaEvent && before !== "published" && updated.state === "published") {
        await Promise.resolve(
          onQaEvent({
            kind: "answer.published",
            tenantId: tenant,
            questionId: updated.questionId,
            answerId: updated.id,
            authorKind: updated.authorKind,
          }),
        ).catch(() => {});
      }
      return updated;
    },
    async listPublishedQa(
      tenant: string,
      product: string,
      { limit = 50, offset = 0 }: { limit?: number; offset?: number } = {},
    ) {
      checkPage(limit, offset);
      return store.publishedQa(pool, tenant, product, limit, offset);
    },
    async listAdminQuestions(
      tenant: string,
      {
        state = "pending",
        productId,
        limit = 50,
        offset = 0,
      }: {
        state?: "pending" | "published" | "hidden" | "all";
        productId?: string;
        limit?: number;
        offset?: number;
      } = {},
      actor: Actor,
    ) {
      person(actor);
      if (state !== "pending" && state !== "published" && state !== "hidden" && state !== "all") {
        throw new ReviewError("invalid_command");
      }
      checkPage(limit, offset);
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
          clock.now(),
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
    async generateProductSummary(
      tenant: string,
      product: string,
      provider: SummarizeProvider,
      actor: Actor,
      { force = false }: { force?: boolean } = {},
    ): Promise<StoredSummary> {
      if (actor.kind !== "system") person(actor);
      if (force) requireLead(actor);
      return withSummaryActivity(tenant, product, async (activity) => {
        let savesBeforeRead = activity.saves;
        const { reviews, inputHash } = await run(tenant, (db) =>
          store.publishedReviews(db, tenant, product),
        );
        if (!force) {
          const existing = await run(tenant, (db) => store.findSummary(db, tenant, product));
          if (existing?.inputHash === inputHash) return existing;
        }
        if (reviews.length < 3)
          throw new ReviewError("invalid_content", { reason: "insufficient_reviews" });
        const key = `${tenant}\n${product}\n${inputHash}`;
        const track = <T extends StoredSummary | null>(flight: Promise<T>): Promise<T> => {
          const flights = summariesInFlight.get(key) ?? [];
          const tracked = flight.finally(() => {
            flights.splice(flights.indexOf(tracked), 1);
            if (flights.length === 0) summariesInFlight.delete(key);
          });
          flights.push(tracked);
          summariesInFlight.set(key, flights);
          return tracked;
        };
        if (force) {
          await spendAiBudget(tenant, actor);
          return track(generate(tenant, product, provider, reviews, inputHash));
        }
        for (;;) {
          if (activity.saves !== savesBeforeRead) {
            savesBeforeRead = activity.saves;
            const saved = await run(tenant, (db) => store.findSummary(db, tenant, product));
            if (saved?.inputHash === inputHash) return saved;
            continue;
          }
          const flight = summariesInFlight.get(key)?.[0];
          if (!flight) break;
          const joined = await flight.catch(async (error: unknown) => {
            if (activity.saves === savesBeforeRead) throw error;
            savesBeforeRead = activity.saves;
            const saved = await run(tenant, (db) => store.findSummary(db, tenant, product));
            if (saved?.inputHash === inputHash) return saved;
            throw error;
          });
          if (joined) return joined;
        }
        let refusal: unknown;
        const result = await track(
          spendAiBudget(tenant, actor).then(
            () => generate(tenant, product, provider, reviews, inputHash),
            (error: unknown) => {
              refusal = error;
              return null;
            },
          ),
        );
        if (!result) throw refusal;
        return result;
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
      await spendAiBudget(tenant, actor);
      return validateAiDraftReply(await provider(scrubbed));
    },
  };
}
