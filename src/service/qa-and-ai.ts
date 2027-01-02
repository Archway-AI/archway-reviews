import { createHash } from "node:crypto";
import type { SenderPort } from "@archwayai/sender-port";
import type { FitLanguage } from "../domain/fit-evidence.ts";
import { importYotpoQa, type QaImportCommand } from "./yotpo-qa.ts";
import { productFit } from "../store/fit-evidence.ts";
import type pg from "pg";
import { requireLead, type Actor } from "../domain/actor.ts";
import {
  decideInsightRefresh,
  INSIGHT_REFRESH,
  KEYWORD_TOPICS,
  parseModelTopics,
  publicTopic,
  rankTopics,
  refreshBackoffMs,
  topicPattern,
  withCriticalKeywordTopics,
  type PublicProductTopic,
  type TopicCandidate,
} from "../domain/ai-topics.ts";
import type { Clock } from "../domain/deadline.ts";
import {
  emailHmac,
  emailHmacsForAllKeys,
  emailHmacsForKeys,
  isSingleEmailAddress,
} from "../domain/email.ts";
import { escapeHtml } from "../domain/email-template.ts";
import { ReviewError } from "../domain/errors.ts";
import { decryptTenantText, encryptTenantText, type Keyring } from "../domain/keyring.ts";
import { isRecord } from "../domain/policy.ts";
import {
  redactPiiForAi,
  safeText,
  type AnswerAuthorKind,
  validateAiDraftReply,
  validateAnswerBody,
  validateBalancedAiSummary,
  validateQuestionBody,
  validateReviewAttributes,
  type SummaryModelOutput,
  type SummaryReview,
} from "../domain/qa-and-ai.ts";
import { assertReplySource, type ReplySource } from "../domain/reply-source.ts";
import { canonicalUuid, isUuid } from "../domain/uuid.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import {
  assertTenantActive,
  bumpMatchingOpenRedactionJobsInTx,
  lockTenantLifecycle,
  lockActiveTenantGeneration,
  lockTenantRedactionGateExclusive,
  lockTenantRedactionGateShared,
} from "../store/tenants.ts";
import * as store from "../store/qa-and-ai.ts";
import type { SealedAskerEmail, StoredSummary } from "../store/qa-and-ai.ts";
import { isSuppressedInDb } from "../store/requests.ts";
import { MailDeliveryError, sendSupportEmail } from "./mail-providers.ts";
import { UNCONFIGURED_SENDER_DOMAIN, readPolicy } from "./requests.ts";

export type SummarizeProvider = (reviews: readonly SummaryReview[]) => Promise<SummaryModelOutput>;

/** How far back the refresh pass looks for review changes. Older products wait for a new change. */
const REFRESH_CHANGE_LOOKBACK_MS = 7 * 24 * 60 * 60_000;

/** How long a question keeps the asker's sealed address while it waits for an answer. */
export const ASKER_EMAIL_RETENTION_MS = 30 * 24 * 60 * 60_000;

/**
 * The asker's address is sealed under `order_pii`, the purpose integration deliveries already
 * seal the same address under. The `email` purpose keys the address HMACs and must not double
 * as an encryption key.
 */
const ASKER_EMAIL_PURPOSE = "order_pii";

/** Shown on a storefront while the refresh pass rebuilds it. Never a summary of erased text. */
export type ServedSummary = StoredSummary & { readonly stale?: true };
export type ServedTopic = PublicProductTopic & { readonly stale?: true };

export type InsightFreshness = "fresh" | "stale" | "hidden";

/**
 * Reads in one statement how a product's stored AI summary or topic set may show now. A set of
 * the reviews now published is fresh. While the refresh pass owes a rebuild it is stale, unless a
 * review was erased, or taken down after the set was generated: it may quote removed text, so it
 * hides, as it does when no rebuild is owed.
 */
export async function readInsightFreshness(db: Db, tenant: string, product: string, now: Date) {
  const { inputHash, refreshPending, lastTakedownAt } = await store.insightReadState(
    db,
    tenant,
    product,
    new Date(now.getTime() - REFRESH_CHANGE_LOOKBACK_MS),
    INSIGHT_REFRESH.minPublishedReviews,
  );
  return (
    stored: readonly { readonly inputHash: string; readonly generatedAt: Date }[],
  ): InsightFreshness => {
    if (stored.every((set) => set.inputHash === inputHash)) return "fresh";
    const takenDown =
      lastTakedownAt !== null && stored.some((set) => set.generatedAt <= lastTakedownAt);
    return refreshPending && !takenDown ? "stale" : "hidden";
  };
}

const htmlLines = (text: string) => escapeHtml(text).replace(/\r?\n/g, "<br>");

function answerNotice(input: {
  readonly storeName: string | null;
  readonly productName: string | null;
  readonly question: string;
  readonly answer: string;
}) {
  const about = input.productName ? ` about ${input.productName}` : "";
  const intro = `${input.storeName ?? "The store"} answered your question${about}.`;
  return {
    subject: "Your question was answered",
    text: `${intro}\n\nYour question:\n${input.question}\n\nThe answer:\n${input.answer}\n`,
    html:
      `<p>${htmlLines(intro)}</p>` +
      `<p><strong>Your question:</strong><br>${htmlLines(input.question)}</p>` +
      `<p><strong>The answer:</strong><br>${htmlLines(input.answer)}</p>`,
  };
}

export interface InsightRefreshResult {
  /** Products whose topics, and maybe summary, were saved. Their widget metafields need a rewrite. */
  readonly refreshed: readonly string[];
  readonly modelCalls: number;
  readonly failed: number;
  /** The tenant's AI budget refused a model call. No more model calls ran for it this pass. */
  readonly rateLimited: boolean;
}

/**
 * Recounts `candidates` (or the keyword lexicon when the model offered none, or none of its
 * topics is mentioned) over the published corpus and saves the set under `generationSeq`.
 */
async function saveTopicSet(
  db: Db,
  tenant: string,
  product: string,
  modelCandidates: readonly TopicCandidate[] | null,
  inputHash: string,
  generationSeq: string,
  now: Date,
): Promise<void> {
  const rank = async (candidates: readonly TopicCandidate[]) =>
    rankTopics(
      candidates,
      await store.topicStats(
        db,
        tenant,
        product,
        candidates.map((c) => ({ slug: c.slug, pattern: topicPattern(c.keywords) })),
      ),
    );
  const modelTopics = modelCandidates ? await rank(modelCandidates) : [];
  const keywordTopics = await rank(KEYWORD_TOPICS);
  const topics =
    modelTopics.length === 0
      ? keywordTopics
      : withCriticalKeywordTopics(modelTopics, keywordTopics);
  await store.saveTopics(db, tenant, product, topics, inputHash, generationSeq, now);
}
export type DraftReview = SummaryReview & { readonly sourceLangHint?: string };
export type DraftProvider = (review: DraftReview) => Promise<string>;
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

/** What `assertTenantActive` throws for a missing, uninstalled or redacting tenant. */
function isTenantInactive(error: unknown): boolean {
  return (
    error instanceof ReviewError &&
    (error.code === "not_found" ||
      (error.code === "illegal_transition" &&
        isRecord(error.detail) &&
        error.detail.reason === "tenant_inactive"))
  );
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
      readonly authorKind: AnswerAuthorKind;
    };

export function createQaAndAiService({
  pool,
  keyring,
  clock,
  onQaEvent,
  onQuestionSubmittedInTx,
  limitAiGeneration,
  sender,
  defaultSenderDomain,
  defaultSupportEmail,
}: {
  pool: pg.Pool;
  keyring: Keyring;
  clock: Clock;
  onQaEvent?: (event: QaLifecycleEvent) => void | Promise<void>;
  /** Runs inside `submitQuestion`'s transaction so outbox rows commit with the new question. */
  onQuestionSubmittedInTx?: (
    db: Db,
    event: Extract<QaLifecycleEvent, { kind: "question.submitted" }>,
  ) => Promise<void>;
  /** Budget for model calls per actor and per tenant. Default: unlimited. */
  limitAiGeneration?: AiGenerationLimiter;
  /** Emails an asker when a merchant answer is published. Without it no address is kept. */
  sender?: Pick<SenderPort, "send">;
  /** `DEFAULT_SENDER_DOMAIN`. Defaults to `UNCONFIGURED_SENDER_DOMAIN`. */
  defaultSenderDomain?: string;
  /** `DEFAULT_SUPPORT_EMAIL`: the From address when the tenant names no `senderDomain`. */
  defaultSupportEmail?: string;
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
      const { summary, topics } = await summarize(tenant, product, provider, reviews, inputHash);
      await run(tenant, async (db) => {
        // The tenant row first (FOR SHARE), then the summary, refresh state and topic rows.
        await assertTenantActive(db, tenant);
        if ((await store.publishedInputHash(db, tenant, product)) !== inputHash)
          throw new ReviewError("stale_revision");
        await store.saveSummary(db, tenant, summary, generationSeq);
        await saveTopicSet(db, tenant, product, topics, inputHash, generationSeq, clock.now());
        if ((await store.publishedInputHash(db, tenant, product)) !== inputHash)
          throw new ReviewError("stale_revision");
      });
      activity.saves += 1;
      return summary;
    });
  }

  /** Reuse model topics only if they describe the current reviews. Otherwise use the lexicon. */
  async function refreshTopics(tenant: string, product: string, inputHash: string) {
    const generationSeq = await run(tenant, store.nextSummaryGenerationSeq);
    await run(tenant, async (db) => {
      await assertTenantActive(db, tenant);
      if ((await store.publishedInputHash(db, tenant, product)) !== inputHash)
        throw new ReviewError("stale_revision");
      const model = await store.modelTopicDefinitions(db, tenant, product, inputHash);
      await saveTopicSet(
        db,
        tenant,
        product,
        model.length > 0 ? model : null,
        inputHash,
        generationSeq,
        clock.now(),
      );
    });
  }

  async function summarize(
    tenant: string,
    product: string,
    provider: SummarizeProvider,
    reviews: readonly SummaryReview[],
    inputHash: string,
  ): Promise<{ summary: StoredSummary; topics: TopicCandidate[] | null }> {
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
    const raw = await provider(scrubbedReviews);
    const output = validateBalancedAiSummary(raw, {
      sourceReviewCount,
      criticalCount,
      positiveCount: sourceReviewCount - criticalCount,
    });
    return {
      summary: {
        ...output,
        productId: product,
        sourceReviewCount,
        minRatingSeen,
        maxRatingSeen,
        inputHash,
        generatedAt: clock.now(),
      },
      topics: parseModelTopics(raw.topics),
    };
  }

  /**
   * Emails the asker once, after a merchant answer is published, then drops their address. An
   * expired, suppressed or refused address is dropped unsent. An unknown outcome keeps it, so a
   * later publish retries under the same idempotency key until it expires. Never throws.
   */
  async function notifyAsker(tenant: string, questionId: string, answer: string) {
    if (!sender) return;
    try {
      const notice = await run(tenant, async (db) => {
        if ((await lockTenantLifecycle(db, tenant)) !== "active") return undefined;
        const question = await store.askerNotice(db, tenant, questionId);
        if (!question) return undefined;
        const { sealed } = question;
        if (
          sealed.expiresAt <= clock.now() ||
          (question.emailHmac !== null &&
            (await isSuppressedInDb(db, tenant, question.emailHmac, null)))
        ) {
          await store.clearAskerEmail(db, tenant, questionId, sealed.ciphertext);
          return undefined;
        }
        const { senderName, senderDomain } = (await readPolicy(db, tenant)).config;
        return { question, sealed, senderName, senderDomain };
      });
      if (!notice) return;
      const { question, sealed, senderName, senderDomain } = notice;
      const message = answerNotice({
        storeName: senderName ?? null,
        productName: question.productName,
        question: question.body,
        answer,
      });
      let settled: boolean;
      try {
        const result = await sendSupportEmail(sender, {
          idempotencyKey: `qa-answer-notice:${questionId}`,
          workspaceId: tenant,
          tenantKey: tenant,
          stream: "transactional",
          toEmail: decryptTenantText(
            keyring,
            tenant,
            ASKER_EMAIL_PURPOSE,
            sealed.keyId,
            sealed.ciphertext,
          ),
          fromName: senderName ?? "Store Support",
          fromEmail: senderDomain
            ? `support@${senderDomain}`
            : (defaultSupportEmail ??
              `support@${defaultSenderDomain ?? UNCONFIGURED_SENDER_DOMAIN}`),
          ...message,
          metadata: { sourceApp: "reviews" },
        });
        settled = result.status !== "unknown" && result.status !== "paused_deliverability";
      } catch (error) {
        settled = error instanceof MailDeliveryError && error.outcome === "refused";
      }
      if (settled) {
        await run(tenant, (db) => store.clearAskerEmail(db, tenant, questionId, sealed.ciphertext));
      }
    } catch {
      console.error("Could not email the asker about an answer");
    }
  }

  return {
    importYotpoQa(tenant: string, actor: Actor, batch: unknown, command: QaImportCommand) {
      return importYotpoQa(pool, keyring, clock, tenant, actor, batch, command);
    },
    async submitQuestion(
      tenant: string,
      input: AuthoredText & { productId: string; email?: string; submissionId?: string },
    ) {
      const { submissionId } = input;
      if (submissionId !== undefined && !isUuid(submissionId))
        throw new ReviewError("invalid_command");
      const digest =
        submissionId === undefined
          ? null
          : createHash("sha256")
              .update(canonicalUuid(tenant) + ":" + canonicalUuid(submissionId))
              .digest("hex");
      const product = safeText(input.productId, 1, 512);
      const body = validateQuestionBody(input.body);
      const name = displayName(input);
      const email = input.email === undefined ? null : emailHmac(keyring, tenant, input.email);
      const rawEmail = input.email;
      const notifiable =
        sender !== undefined && rawEmail !== undefined && isSingleEmailAddress(rawEmail);
      const { created, replay } = await run(tenant, async (db) => {
        await assertTenantActive(db, tenant);
        await lockTenantRedactionGateShared(db, tenant);
        const now = clock.now();
        const askerEmail: SealedAskerEmail | null =
          notifiable &&
          !(await isSuppressedInDb(
            db,
            tenant,
            emailHmacsForAllKeys(keyring, tenant, rawEmail).map((h) => h.hmac),
            null,
          ))
            ? {
                ...encryptTenantText(keyring, tenant, ASKER_EMAIL_PURPOSE, rawEmail),
                expiresAt: new Date(now.getTime() + ASKER_EMAIL_RETENTION_MS),
              }
            : null;
        const row = await store.insertQuestion(
          db,
          tenant,
          product,
          name,
          email,
          body,
          now,
          digest,
          askerEmail,
        );
        if (!row) {
          const prior = digest && (await store.submittedQuestion(db, tenant, digest));
          if (
            !prior ||
            prior.productId !== product ||
            prior.authorDisplayName !== name ||
            prior.body !== body
          )
            throw new ReviewError("command_conflict");
          const { emailHmac: hash, emailKeyId, ...receipt } = prior;
          const sameEmail =
            input.email === undefined
              ? hash === null && emailKeyId === null
              : emailKeyId !== null &&
                emailHmacsForKeys(keyring, tenant, input.email, [emailKeyId]).some(
                  (e) => e.hmac === hash,
                );
          if (!sameEmail) throw new ReviewError("command_conflict");
          return { created: receipt, replay: true };
        }
        if (email && rawEmail !== undefined) {
          await bumpMatchingOpenRedactionJobsInTx(db, tenant, {
            emailHmacs: [{ hmac: email.hmac, keyId: email.keyId }],
            hmacForKeyId: (keyId: string) => emailHmac(keyring, tenant, rawEmail, keyId).hmac,
            fallbackKeyIds: keyring.keyIds(),
            now,
          });
        }
        if (onQuestionSubmittedInTx) {
          await onQuestionSubmittedInTx(db, {
            kind: "question.submitted",
            tenantId: tenant,
            questionId: row.id,
            productId: row.productId,
            body: row.body,
            ...(input.email !== undefined ? { email: input.email } : {}),
          });
        }
        return { created: row, replay: false };
      });
      if (!replay && onQaEvent) {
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
      const updated = await run(tenant, async (db) => {
        await assertTenantActive(db, tenant);
        return store.moderate(db, tenant, id, state, clock.now());
      });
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
        await lockTenantRedactionGateShared(db, tenant);
        const now = clock.now();
        const row = await store.insertAnswer(
          db,
          tenant,
          id,
          input.authorKind,
          author,
          name,
          body,
          now,
        );
        if (input.authorKind === "verified_buyer") {
          await bumpMatchingOpenRedactionJobsInTx(db, tenant, {
            customerId: author,
            now,
          });
        }
        return row;
      });
      if (created.authorKind === "merchant") await notifyAsker(tenant, id, created.body);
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
        if (patch.state === "published") await store.lockPublishedParent(db, tenant, id);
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
      if (
        before !== "published" &&
        updated.state === "published" &&
        updated.authorKind === "merchant"
      )
        await notifyAsker(tenant, updated.questionId, updated.body);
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
        // Tenant row first, without asserting active: erasure runs for an uninstalled tenant.
        await lockTenantLifecycle(db, tenant);
        await lockTenantRedactionGateExclusive(db, tenant);
        const keys = await store.emailKeys(db, tenant);
        return store.eraseQuestions(
          db,
          tenant,
          emailHmacsForKeys(
            keyring,
            tenant,
            email,
            keys.map(({ key }) => key),
          ).map((h) => h.hmac),
          clock.now(),
        );
      });
    },
    /** Drops up to 500 sealed asker addresses past their 30 days. Run it from a periodic worker. */
    async purgeExpiredAskerEmails(tenant: string) {
      return run(tenant, (db) => store.clearExpiredAskerEmails(db, tenant, clock.now()));
    },
    async eraseQaForEmailHmacs(tenant: string, emailHmacs: readonly string[]) {
      const hashes = [...new Set(emailHmacs.map((h) => h.trim()).filter(Boolean))];
      if (hashes.length === 0) return 0;
      return run(tenant, async (db) => {
        await lockTenantLifecycle(db, tenant);
        await lockTenantRedactionGateExclusive(db, tenant);
        return store.eraseQuestions(db, tenant, hashes, clock.now());
      });
    },
    async eraseQaForCustomer(tenant: string, customerId: string) {
      const normalized = customerId.trim();
      if (!normalized) return 0;
      return run(tenant, async (db) => {
        await lockTenantLifecycle(db, tenant);
        await lockTenantRedactionGateExclusive(db, tenant);
        return store.eraseAnswersByAuthor(db, tenant, normalized);
      });
    },
    async setReviewAttributes(tenant: string, id: string, attributes: unknown) {
      checkId(id);
      const attrs = validateReviewAttributes(attributes);
      return run(tenant, async (db) => {
        await assertTenantActive(db, tenant);
        return store.replaceAttributes(db, tenant, id, attrs, clock.now());
      });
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
        // No model call for an uninstalled or redacting tenant.
        const { reviews, inputHash } = await run(tenant, async (db) => {
          await assertTenantActive(db, tenant);
          return store.publishedReviews(db, tenant, product);
        });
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
    /** The stored summary while it describes the published reviews, or stale while one is due. */
    getProductAiSummary(tenant: string, product: string): Promise<ServedSummary | null> {
      return run(tenant, async (db) => {
        const summary = await store.findSummary(db, tenant, product);
        if (!summary) return null;
        const freshness = (await readInsightFreshness(db, tenant, product, clock.now()))([summary]);
        if (freshness === "hidden") return null;
        return freshness === "stale" ? { ...summary, stale: true } : summary;
      });
    },
    getFitEvidence(
      tenant: string,
      product: string,
      variant: string | null = null,
      audience: "public" | "merchant" = "public",
      language: FitLanguage = "en",
    ) {
      return run(tenant, (db) =>
        productFit(db, tenant, product, variant, clock.now(), audience, language),
      );
    },
    /** The stored topics while they describe the published reviews, or stale while a recount is due. */
    getProductTopics(tenant: string, product: string): Promise<ServedTopic[]> {
      return run(tenant, async (db) => {
        const topics = await store.findTopics(db, tenant, product);
        if (topics.length === 0) return [];
        const freshness = (await readInsightFreshness(db, tenant, product, clock.now()))(topics);
        if (freshness === "hidden") return [];
        return topics.map((t) =>
          freshness === "stale" ? { ...publicTopic(t), stale: true as const } : publicTopic(t),
        );
      });
    },
    /**
     * One bounded background pass for a tenant: products with 3+ published reviews whose
     * reviews changed get their topics recounted and, with a `provider`, a new summary. Pacing
     * is `decideInsightRefresh`. Each model call spends the tenant's AI budget. A refused call
     * stops model calls for the tenant until the next pass, and that product keeps its change
     * unseen so a later pass makes the call.
     */
    async refreshDueInsights(
      tenant: string,
      {
        provider,
        maxProducts = 20,
        maxModelCalls = 2,
      }: {
        readonly provider: SummarizeProvider | null;
        readonly maxProducts?: number;
        readonly maxModelCalls?: number;
      },
    ): Promise<InsightRefreshResult> {
      const now = clock.now();
      const candidates = await run(tenant, async (db) =>
        (await lockTenantLifecycle(db, tenant)) === "active"
          ? store.refreshCandidates(
              db,
              tenant,
              now,
              new Date(now.getTime() - REFRESH_CHANGE_LOOKBACK_MS),
              maxProducts,
            )
          : [],
      );
      const refreshed: string[] = [];
      let modelCalls = 0;
      let failed = 0;
      let rateLimited = false;
      for (const candidate of candidates) {
        const product = candidate.productId;
        const seen = () =>
          run(tenant, async (db) => {
            if ((await lockTenantLifecycle(db, tenant)) !== "active") return;
            await store.markRefreshSeen(db, tenant, product, candidate.lastChangeAt, clock.now());
          });
        try {
          const { inputHash, summaryInputHash } = await run(tenant, async (db) => ({
            inputHash: await store.publishedInputHash(db, tenant, product),
            summaryInputHash: (await store.findSummary(db, tenant, product))?.inputHash ?? null,
          }));
          const decision = decideInsightRefresh({
            now,
            publishedCount: candidate.publishedCount,
            inputHash,
            lastChangeAt: candidate.lastChangeAt,
            state: candidate.state,
            summaryInputHash,
            summaryAvailable: provider !== null,
          });
          if (decision.kind === "wait") continue;
          if (decision.kind === "settled") {
            await seen();
            continue;
          }
          let summaryDone = !decision.summary;
          let summaryError: unknown;
          if (decision.summary && provider && !rateLimited && modelCalls < maxModelCalls) {
            // The model reads only the reviews the decision was made on, and only enough of them.
            // Checked again here: an uninstall during the pass must stop review text reaching the
            // model, not only the save after it.
            const { reviews, inputHash: reviewsHash } = await run(tenant, async (db) => {
              await assertTenantActive(db, tenant);
              return store.publishedReviews(db, tenant, product);
            });
            if (reviewsHash !== inputHash) throw new ReviewError("stale_revision");
            if (reviews.length < INSIGHT_REFRESH.minPublishedReviews) {
              summaryError = new ReviewError("invalid_content", { reason: "insufficient_reviews" });
            } else {
              const budget = limitAiGeneration
                ? await limitAiGeneration([`ai:worker:${tenant}`, `ai:tenant:${tenant}`])
                : { allowed: true };
              if (budget.allowed) {
                modelCalls += 1;
                try {
                  await generate(tenant, product, provider, reviews, inputHash);
                  summaryDone = true;
                } catch (error) {
                  if (error instanceof ReviewError && error.code === "stale_revision") throw error;
                  if (isTenantInactive(error)) throw error;
                  summaryError = error;
                }
              } else {
                rateLimited = true;
              }
            }
          }
          if (!summaryDone) {
            // Keep the chips current while the summary waits for budget or after a failed model
            // call. The save counts as a refresh, so the cooldown paces the retry.
            if (candidate.state?.topicsInputHash !== inputHash) {
              await refreshTopics(tenant, product, inputHash);
              refreshed.push(product);
            }
            if (summaryError !== undefined) throw summaryError;
            continue;
          }
          if (!decision.summary) await refreshTopics(tenant, product, inputHash);
          await seen();
          refreshed.push(product);
        } catch (error) {
          // Reviews changed during the pass: the next pass sees the new change.
          if (error instanceof ReviewError && error.code === "stale_revision") continue;
          // The tenant was uninstalled or asked to redact during the pass: write nothing more.
          if (isTenantInactive(error)) break;
          failed += 1;
          const failures = (candidate.state?.failureCount ?? 0) + 1;
          await run(tenant, async (db) => {
            if ((await lockTenantLifecycle(db, tenant)) !== "active") return;
            await store.markRefreshFailed(
              db,
              tenant,
              product,
              new Date(clock.now().getTime() + refreshBackoffMs(failures)),
            );
          }).catch(() => {});
        }
      }
      return { refreshed, modelCalls, failed, rateLimited };
    },
    async draftReplyForReview(
      tenant: string,
      id: string,
      provider: DraftProvider,
      actor: Actor,
      expectedSource?: ReplySource,
    ) {
      person(actor);
      checkId(id);
      const readSource = () =>
        run(tenant, async (db) => {
          const generation = await lockActiveTenantGeneration(db, tenant);
          const source = await store.decidedReview(db, tenant, id);
          if (source.effectiveReason === "personal_info") {
            throw new ReviewError("invalid_content", { reason: "personal_info_redacted" });
          }
          return { generation, source };
        });
      const { generation, source: review } = await readSource();
      if (expectedSource !== undefined) assertReplySource(expectedSource, review);
      const checkSource = async () => {
        const current = await readSource();
        if (current.generation !== generation)
          throw new ReviewError("illegal_transition", { reason: "tenant_inactive" });
        assertReplySource(review, current.source);
        // Translation may correct the stored language without a new revision.
        if (current.source.language !== review.language) throw new ReviewError("stale_revision");
      };
      // Shared budget admission and generation can each outlive the source or the installation.
      if (limitAiGeneration) {
        await spendAiBudget(tenant, actor);
        await checkSource();
      }
      const scrubbed: DraftReview = {
        ...(review.language ? { sourceLangHint: review.language } : {}),
        id: review.id,
        revision: review.revision,
        rating: review.rating,
        title: review.title === null ? null : redactPiiForAi(review.title),
        body: review.body === null ? null : redactPiiForAi(review.body),
      };
      const draft = validateAiDraftReply(await provider(scrubbed));
      await checkSource();
      return draft;
    },
  };
}
