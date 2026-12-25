// Cached AI review translation. A review revision is translated into a locale at most once: the
// result is stored in `review_translation` (migration 0041) and every later read reuses it.
//
// FTC 16 CFR 465: a translation is shown only with its disclosure (`isTranslated`, `translatedFrom`)
// and the unaltered original (`originalTitle`, `originalBody`). Only a published review's
// published revision is translated. The provider prompt forbids softening or intensifying; the
// text sent out is PII-redacted and carries no star rating; every call spends the tenant's AI
// budget.
//
// No database connection is held while the model works. A call claims a lease in one short
// transaction, commits, calls the provider, then saves in a second short transaction that checks
// it still owns the lease. One limit bounds the provider calls of admin requests and storefront
// background jobs together.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { Actor } from "../domain/actor.ts";
import { ReviewError } from "../domain/errors.ts";
import { detectLanguage, normalizeLanguageTag, type Locale } from "../domain/locales.ts";
import { redactPiiForAi } from "../domain/qa-and-ai.ts";
import { isUuid } from "../domain/uuid.ts";
import { withTenantTransaction } from "../store/db.ts";
import { lockTenantLifecycle } from "../store/tenants.ts";
import {
  claimTranslationLease,
  findTranslations,
  holdsTranslationLease,
  releaseTranslationLease,
  saveTranslation,
  setReviewLanguage,
  translationSource,
  type TranslationKey,
  type TranslationRow,
  type TranslationSource,
} from "../store/translations.ts";
import type { AiGenerationLimiter } from "./qa-and-ai.ts";

/** Everything the provider sees. Never the star rating: review text must not be able to leak it. */
export interface TranslationRequest {
  readonly targetLang: Locale;
  /** The review's known language, or null when unknown. A hint only; the model reports the truth. */
  readonly sourceLang: string | null;
  readonly title: string | null;
  readonly body: string;
}

/** Raw model output. Every field is untrusted until `validateTranslationOutput` accepts it. */
export interface TranslationModelOutput {
  readonly sourceLang: unknown;
  readonly title: unknown;
  readonly body: unknown;
  readonly modelId: string;
}

export type TranslateProvider = (input: TranslationRequest) => Promise<TranslationModelOutput>;

export type TranslationOutcome =
  | {
      readonly status: "translated";
      readonly cached: boolean;
      readonly translation: TranslationRow;
    }
  | { readonly status: "same_language"; readonly sourceLang: string };

const MAX_TRANSLATED_BODY = 20_000;
const MAX_TRANSLATED_TITLE = 1000;

function reject(reason: string): never {
  throw new ReviewError("ai_unavailable", { reason });
}

/**
 * Accepts model output only when it has the input's shape: a language code, a title exactly when
 * the input had one, and a body whose length is plausible for a full translation (a summary or a
 * truncated answer fails). Throws `ai_unavailable` otherwise, so nothing is cached or shown.
 */
export function validateTranslationOutput(
  output: TranslationModelOutput,
  input: Pick<TranslationRequest, "title" | "body">,
): { readonly sourceLang: string; readonly title: string | null; readonly body: string } {
  const sourceLang = normalizeLanguageTag(output.sourceLang) ?? reject("bad_source_lang");
  let title: string | null = null;
  if (input.title === null) {
    if (output.title !== null && output.title !== undefined && output.title !== "") {
      reject("unexpected_title");
    }
  } else {
    if (typeof output.title !== "string") return reject("missing_title");
    title = output.title.trim();
    if (title.length === 0 || title.length > MAX_TRANSLATED_TITLE) reject("bad_title");
  }
  if (typeof output.body !== "string") return reject("missing_body");
  const body = output.body.trim();
  const sourceChars = input.body.trim().length;
  if (body.length === 0 || body.length > MAX_TRANSLATED_BODY) reject("bad_body");
  // Wide bounds: CJK text is far shorter than its Latin translation, and the reverse.
  if (body.length < Math.floor(sourceChars * 0.15) || body.length > sourceChars * 6 + 40) {
    reject("implausible_length");
  }
  return { sourceLang, title, body };
}

export interface TranslationServiceDeps {
  readonly pool: pg.Pool;
  readonly provider?: TranslateProvider | undefined;
  readonly limitAiGeneration?: AiGenerationLimiter | undefined;
  readonly now?: () => Date;
  /** Background failures are dropped after this call; nothing is retried until the backoff ends. */
  readonly onBackgroundError?: (error: unknown) => void;
  /**
   * Whether the tenant's plan pays for storefront translation. Checked before each background
   * provider call, so a downgrade stops spending at once. Absent means allowed (tests, self-host).
   */
  readonly allowBackground?: (tenantId: string) => Promise<boolean>;
  readonly backgroundConcurrency?: number;
  readonly maxBackgroundQueue?: number;
  /** One tenant may hold at most this many queued jobs, so it cannot starve the others. */
  readonly maxQueuedPerTenant?: number;
  /**
   * Most provider calls this process runs at once, admin requests and background jobs together.
   * Over it an admin request fails as busy (`isTranslationBusy`) and a background job waits for a
   * later read. Default 4.
   */
  readonly maxConcurrentProviderCalls?: number;
}

/** The limiter's "actor" key for storefront-triggered translations; the tenant key is shared. */
const STOREFRONT_ACTOR = "storefront-translation";
/** `ai_unavailable` reason when another request or process is translating the same key. */
const IN_PROGRESS = "in_progress";
/** `ai_unavailable` reason when every provider call slot of this process is taken. */
const BUSY = "busy";
/** How long a client should wait before it retries a busy translation. */
export const TRANSLATION_BUSY_RETRY_AFTER_SEC = 5;
/** Longer than the longest provider call (120 s), so a live holder keeps its lease. */
const LEASE_TTL_SEC = 150;
const FAILURE_BACKOFF_MS = 10 * 60_000;
const IN_PROGRESS_SKIP_MS = 60_000;
const BUSY_SKIP_MS = 30_000;
const PLAN_RECHECK_MS = 10 * 60_000;
const SAME_LANGUAGE_SKIP_MS = 24 * 60 * 60_000;
const MAX_REMEMBERED_SKIPS = 10_000;

/** Whether `error` means every provider call slot was taken; the request may be retried soon. */
export function isTranslationBusy(error: unknown): boolean {
  return (
    error instanceof ReviewError &&
    error.code === "ai_unavailable" &&
    (error.detail as { reason?: unknown } | undefined)?.reason === BUSY
  );
}

function translationKey(
  tenantId: string,
  reviewId: string,
  revision: number,
  targetLang: Locale,
): string {
  return `${tenantId}:${reviewId}:${revision}:${targetLang}`;
}

/** The skip-map key that pauses all background work for a tenant whose plan does not allow it. */
const planKey = (tenantId: string) => `plan:${tenantId}`;

export type TranslationService = ReturnType<typeof createTranslationService>;

export function createTranslationService(deps: TranslationServiceDeps) {
  const now = deps.now ?? (() => new Date());
  const concurrency = Math.max(1, deps.backgroundConcurrency ?? 2);
  const maxQueue = Math.max(0, deps.maxBackgroundQueue ?? 500);
  const maxPerTenant = Math.max(0, deps.maxQueuedPerTenant ?? 100);
  const maxProviderCalls = Math.max(1, deps.maxConcurrentProviderCalls ?? 4);
  /** Provider calls running now, admin and background together. */
  let providerCalls = 0;

  async function spend(tenantId: string, actorKey: string): Promise<void> {
    if (!deps.limitAiGeneration) return;
    const result = await deps.limitAiGeneration([
      `ai:actor:${tenantId}:${actorKey}`,
      `ai:tenant:${tenantId}`,
    ]);
    if (!result.allowed) {
      throw new ReviewError("rate_limited", { retryAfterSec: result.retryAfterSec });
    }
  }

  /** One provider call per key at a time: in this process by sharing the promise, across processes by the lease. */
  const inFlight = new Map<string, Promise<TranslationOutcome>>();

  async function translateSource(
    tenantId: string,
    source: TranslationSource,
    targetLang: Locale,
    actorKey: string,
  ): Promise<TranslationOutcome> {
    const flightKey = translationKey(tenantId, source.reviewId, source.revision, targetLang);
    const joined = inFlight.get(flightKey);
    if (joined) return joined;
    const flight = translateOnce(tenantId, source, targetLang, actorKey);
    inFlight.set(flightKey, flight);
    try {
      return await flight;
    } finally {
      inFlight.delete(flightKey);
    }
  }

  async function translateOnce(
    tenantId: string,
    source: TranslationSource,
    targetLang: Locale,
    actorKey: string,
  ): Promise<TranslationOutcome> {
    const key: TranslationKey = {
      reviewId: source.reviewId,
      revision: source.revision,
      targetLang,
    };
    const known = source.language ?? detectLanguage(`${source.title ?? ""}\n${source.body}`);
    const ownerToken = randomUUID();
    let holdsSlot = false;
    try {
      // Tenant first, then the review, the cache and the lease, in one short transaction. It
      // commits and returns its connection before the provider is called.
      const done = await withTenantTransaction(
        deps.pool,
        tenantId,
        async (db): Promise<TranslationOutcome | undefined> => {
          if ((await lockTenantLifecycle(db, tenantId)) !== "active") {
            throw new ReviewError("not_found");
          }
          const live = await translationSource(db, tenantId, source.reviewId, source.revision);
          if (!live) throw new ReviewError("not_found");
          const cached = (await findTranslations(db, tenantId, targetLang, [key])).get(
            source.reviewId,
          );
          if (cached) return { status: "translated", cached: true, translation: cached };
          if (known === targetLang) return { status: "same_language", sourceLang: known };
          if (!deps.provider) throw new ReviewError("ai_unavailable", { reason: "not_configured" });
          if (providerCalls >= maxProviderCalls) {
            throw new ReviewError("ai_unavailable", {
              reason: BUSY,
              retryAfterSec: TRANSLATION_BUSY_RETRY_AFTER_SEC,
            });
          }
          providerCalls += 1;
          holdsSlot = true;
          if (!(await claimTranslationLease(db, tenantId, key, ownerToken, LEASE_TTL_SEC))) {
            throw new ReviewError("ai_unavailable", { reason: IN_PROGRESS });
          }
          return undefined;
        },
      );
      if (done) return done;
      return await translateClaimed(tenantId, source, known, key, ownerToken, actorKey);
    } finally {
      if (holdsSlot) providerCalls -= 1;
    }
  }

  /** Runs with the key's lease claimed and committed, and no database connection held. */
  async function translateClaimed(
    tenantId: string,
    source: TranslationSource,
    known: string | null,
    key: TranslationKey,
    ownerToken: string,
    actorKey: string,
  ): Promise<TranslationOutcome> {
    const provider = deps.provider;
    if (!provider) throw new ReviewError("ai_unavailable", { reason: "not_configured" });
    let saveCommitted = false;
    try {
      await spend(tenantId, actorKey);
      const request: TranslationRequest = {
        targetLang: key.targetLang,
        sourceLang: known,
        title: source.title === null ? null : redactPiiForAi(source.title),
        body: redactPiiForAi(source.body),
      };
      let output: TranslationModelOutput;
      try {
        output = await provider(request);
      } catch (error) {
        if (error instanceof ReviewError) throw error;
        const code =
          error instanceof Error && "code" in error && typeof error.code === "string"
            ? error.code
            : "provider_failed";
        throw new ReviewError("ai_unavailable", { reason: code });
      }
      const valid = validateTranslationOutput(output, request);
      const saved = await withTenantTransaction(
        deps.pool,
        tenantId,
        async (db): Promise<TranslationOutcome | undefined> => {
          const active = (await lockTenantLifecycle(db, tenantId)) === "active";
          // The review row before the lease row, as an erasure takes them, so the two never deadlock.
          await db.query(
            "select 1 from review where tenant_id = $1 and id = $2 for no key update",
            [tenantId, source.reviewId],
          );
          // Another worker took over an expired lease, or an erasure or shop/redact removed it.
          if (!(await holdsTranslationLease(db, tenantId, key, ownerToken))) {
            if (
              !active ||
              !(await translationSource(db, tenantId, source.reviewId, key.revision))
            ) {
              return undefined;
            }
            throw new ReviewError("ai_unavailable", { reason: IN_PROGRESS });
          }
          await releaseTranslationLease(db, tenantId, key, ownerToken);
          if (!active) return undefined;
          if (valid.sourceLang === key.targetLang) {
            await setReviewLanguage(db, tenantId, source.reviewId, valid.sourceLang);
            return { status: "same_language", sourceLang: valid.sourceLang };
          }
          const row = await saveTranslation(
            db,
            tenantId,
            {
              reviewId: key.reviewId,
              revision: key.revision,
              targetLang: key.targetLang,
              sourceLang: valid.sourceLang,
              title: valid.title,
              body: valid.body,
              provider: output.modelId.slice(0, 200) || "unknown",
            },
            now(),
          );
          if (!row) return undefined;
          await setReviewLanguage(db, tenantId, source.reviewId, valid.sourceLang);
          return { status: "translated", cached: !row.inserted, translation: row.row };
        },
      );
      saveCommitted = true;
      // Unpublished, erased or scrubbed, or the tenant left, while the provider was working.
      if (!saved) throw new ReviewError("not_found");
      return saved;
    } finally {
      if (!saveCommitted) {
        // Best effort: an unreleased lease expires on its own.
        await withTenantTransaction(deps.pool, tenantId, (db) =>
          releaseTranslationLease(db, tenantId, key, ownerToken),
        ).catch(() => {});
      }
    }
  }

  // Background work for storefront reads: bounded queue, bounded concurrency, one job per key.
  type Job = { readonly tenantId: string; readonly reviewId: string; readonly revision: number };
  const queue: { readonly job: Job; readonly targetLang: Locale; readonly key: string }[] = [];
  const pending = new Set<string>();
  const queuedByTenant = new Map<string, number>();
  /** Keys not to queue again before the given time: failures, and reviews needing no translation. */
  const skipUntil = new Map<string, number>();
  const idleWaiters: (() => void)[] = [];
  let active = 0;
  let stopped = false;

  function skip(key: string, forMs: number): void {
    if (skipUntil.size >= MAX_REMEMBERED_SKIPS) {
      const oldest = skipUntil.keys().next().value;
      if (oldest !== undefined) skipUntil.delete(oldest);
    }
    skipUntil.set(key, now().getTime() + forMs);
  }

  function pausedForPlan(tenantId: string, nowMs: number): boolean {
    const until = skipUntil.get(planKey(tenantId));
    if (until === undefined) return false;
    if (until > nowMs) return true;
    skipUntil.delete(planKey(tenantId));
    return false;
  }

  function idle(): Promise<void> {
    if (active === 0 && queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => idleWaiters.push(resolve));
  }

  function drain(): void {
    while (active < concurrency && queue.length > 0) {
      const next = queue.shift();
      if (!next) break;
      const { tenantId } = next.job;
      const left = (queuedByTenant.get(tenantId) ?? 1) - 1;
      if (left > 0) queuedByTenant.set(tenantId, left);
      else queuedByTenant.delete(tenantId);
      active += 1;
      void (async () => {
        try {
          if (pausedForPlan(tenantId, now().getTime())) return;
          if (deps.allowBackground && !(await deps.allowBackground(tenantId))) {
            skip(planKey(tenantId), PLAN_RECHECK_MS);
            return;
          }
          const source = await withTenantTransaction(deps.pool, tenantId, (db) =>
            translationSource(db, tenantId, next.job.reviewId, next.job.revision),
          );
          const outcome = source
            ? await translateSource(tenantId, source, next.targetLang, STOREFRONT_ACTOR)
            : undefined;
          // A wrong stored language makes every read ask again; the model already answered.
          if (outcome?.status === "same_language") skip(next.key, SAME_LANGUAGE_SKIP_MS);
        } catch (error) {
          const detail =
            error instanceof ReviewError
              ? (error.detail as { retryAfterSec?: unknown; reason?: unknown } | undefined)
              : undefined;
          const retryAfterSec =
            error instanceof ReviewError && error.code === "rate_limited"
              ? Number(detail?.retryAfterSec)
              : NaN;
          if (detail?.reason === IN_PROGRESS) {
            // Another process holds the lease and will store the result; look again shortly.
            skip(next.key, IN_PROGRESS_SKIP_MS);
            return;
          }
          if (detail?.reason === BUSY) {
            // Admin requests hold every provider slot; a later read queues it again.
            skip(next.key, BUSY_SKIP_MS);
            return;
          }
          if (error instanceof ReviewError && error.code === "not_found") return;
          skip(
            next.key,
            Number.isFinite(retryAfterSec) ? retryAfterSec * 1000 : FAILURE_BACKOFF_MS,
          );
          deps.onBackgroundError?.(error);
        } finally {
          pending.delete(next.key);
          active -= 1;
          drain();
          if (active === 0 && queue.length === 0) {
            for (const resolve of idleWaiters.splice(0)) resolve();
          }
        }
      })();
    }
  }

  return {
    /**
     * Admin: translate the review's published revision into `targetLang`, or return the cached
     * translation. Reviews that are not published, and reviews of an inactive tenant, are not
     * found. Throws a busy `ai_unavailable` (`isTranslationBusy`) when every provider slot is taken.
     */
    async translateReview(
      tenantId: string,
      reviewId: string,
      targetLang: Locale,
      actor: Actor,
    ): Promise<TranslationOutcome> {
      if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
      if (!isUuid(reviewId)) throw new ReviewError("not_found");
      const source = await withTenantTransaction(deps.pool, tenantId, (db) =>
        translationSource(db, tenantId, reviewId),
      );
      if (!source) throw new ReviewError("not_found");
      return translateSource(tenantId, source, targetLang, actor.id);
    },

    /** Cached translations for these published revisions. Never calls the provider. */
    async cached(
      tenantId: string,
      targetLang: Locale,
      keys: readonly { readonly reviewId: string; readonly revision: number }[],
    ): Promise<Map<string, TranslationRow>> {
      if (keys.length === 0) return new Map();
      return withTenantTransaction(deps.pool, tenantId, (db) =>
        findTranslations(db, tenantId, targetLang, keys),
      );
    },

    /**
     * Queues missing translations without waiting for them. Returns how many of `jobs` are now
     * queued or running; 0 when no provider is configured, the service is stopped, the queue is
     * full or all recently failed.
     */
    schedule(
      tenantId: string,
      targetLang: Locale,
      jobs: readonly { readonly reviewId: string; readonly revision: number }[],
    ): number {
      if (!deps.provider || stopped) return 0;
      const nowMs = now().getTime();
      if (pausedForPlan(tenantId, nowMs)) return 0;
      let waiting = 0;
      for (const { reviewId, revision } of jobs) {
        const key = translationKey(tenantId, reviewId, revision, targetLang);
        if (pending.has(key)) {
          waiting += 1;
          continue;
        }
        const retryAt = skipUntil.get(key);
        if (retryAt !== undefined) {
          if (retryAt > nowMs) continue;
          skipUntil.delete(key);
        }
        const queuedForTenant = queuedByTenant.get(tenantId) ?? 0;
        if (queue.length >= maxQueue || queuedForTenant >= maxPerTenant) break;
        pending.add(key);
        queuedByTenant.set(tenantId, queuedForTenant + 1);
        queue.push({ job: { tenantId, reviewId, revision }, targetLang, key });
        waiting += 1;
      }
      drain();
      return waiting;
    },

    /** Resolves when no background translation is queued or running. Tests use it. */
    idle,

    /**
     * Shutdown: drops queued background jobs, takes no new ones, and resolves when the running
     * ones finish (each is bounded by the provider timeout). Await it before closing the pool.
     */
    stop(): Promise<void> {
      stopped = true;
      for (const item of queue.splice(0)) pending.delete(item.key);
      queuedByTenant.clear();
      return idle();
    },
  };
}
