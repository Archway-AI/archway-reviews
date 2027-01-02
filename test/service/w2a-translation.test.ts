// Wave 2-A: review language capture and filtering, cached AI review translation (migration 0041),
// its FTC 16 CFR 465 disclosure on public reads, and its erasure.
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createPublicReadHandler } from "../../src/api/public-read.ts";
import { createAdminQaAndAiHandler } from "../../src/api/qa-and-ai.ts";
import { createStoreReviewsHandler } from "../../src/api/store-reviews.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import type { Locale } from "../../src/domain/locales.ts";
import { DEFAULT_REVIEWS_PROFILE } from "../../src/domain/reviews-profile.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createAnthropicAiProviders } from "../../src/service/ai-providers.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { createStoreReviews } from "../../src/service/store-reviews.ts";
import {
  createTranslationService,
  validateTranslationOutput,
  type TranslateProvider,
  type TranslationRequest,
} from "../../src/service/translation.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { insertProfileRevision } from "../../src/store/profiles.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, lead, moderator, reviewInput, type World } from "../support/world.ts";

const secret = () => randomBytes(32).toString("base64");

/** Background jobs for reviews that do not exist: they run and find nothing to translate. */
const jobs = (n: number) =>
  Array.from({ length: n }, () => ({ reviewId: crypto.randomUUID(), revision: 1 }));

const SPANISH = {
  title: "Muy decepcionante",
  body: "La taza es muy mala y se rompió el primer día. No la compren. Escríbanme a ana@example.com",
  rating: 1,
};

/** A fake model: marks the text so a test can tell translated from original, keeps its length. */
function fakeProvider(calls: TranslationRequest[]): TranslateProvider {
  return async (input) => {
    calls.push(input);
    return {
      sourceLang: input.sourceLang ?? "es",
      title: input.title === null ? null : `[${input.targetLang}] ${input.title}`,
      body: `[${input.targetLang}] ${input.body}`,
      modelId: "fake-model-1",
    };
  };
}

describe("cached AI review translation", () => {
  let w: World;
  let appPool: pg.Pool;
  const calls: TranslationRequest[] = [];

  async function publishedReview(
    tenantId: string,
    content: { title: string | null; body: string; rating: number },
    extra: { language?: string; productId?: string; store?: boolean } = {},
  ): Promise<string> {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: extra.store
          ? { kind: "store" }
          : { kind: "product", productId: extra.productId ?? "prod-1" },
        content,
        ...(extra.language !== undefined ? { language: extra.language } : {}),
      }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${reviewId}`);
    return reviewId;
  }

  async function setWidgets(tenantId: string, widgets: Record<string, unknown>): Promise<void> {
    await withTenantTransaction(w.pool, tenantId, (db) =>
      insertProfileRevision(db, {
        tenantId,
        profile: {
          ...DEFAULT_REVIEWS_PROFILE,
          widgets: { ...DEFAULT_REVIEWS_PROFILE.widgets, ...widgets },
        },
        approvedById: "o-1",
        approvedByRole: "owner",
        now: w.clock.now(),
      }),
    );
  }

  async function translationRows(tenantId: string): Promise<number> {
    const { rows } = await w.pool.query<{ n: number }>(
      "select count(*)::int as n from review_translation where tenant_id = $1",
      [tenantId],
    );
    return rows[0]?.n ?? -1;
  }

  async function leaseRows(tenantId: string): Promise<number> {
    const { rows } = await w.pool.query<{ n: number }>(
      "select count(*)::int as n from review_translation_lease where tenant_id = $1",
      [tenantId],
    );
    return rows[0]?.n ?? -1;
  }

  beforeAll(async () => {
    w = await createWorld();
    appPool = await reviewsAppPool(w.pool);
  });

  afterAll(async () => {
    await appPool.end();
    await w.close();
  });

  describe("migration 0041", () => {
    it("forces row level security on review_translation and its lease and grants the app role CRUD", async () => {
      for (const table of ["review_translation", "review_translation_lease"]) {
        const { rows } = await w.pool.query<{ enabled: boolean; forced: boolean }>(
          `select relrowsecurity as enabled, relforcerowsecurity as forced
           from pg_class where oid = $1::regclass`,
          [`public.${table}`],
        );
        expect(rows[0], table).toEqual({ enabled: true, forced: true });
        const grants = await w.pool.query<{ privilege_type: string }>(
          `select privilege_type from information_schema.role_table_grants
           where grantee = 'reviews_app' and table_name = $1 order by 1`,
          [table],
        );
        const privileges = grants.rows.map((r) => r.privilege_type);
        expect(privileges, table).toEqual(["DELETE", "INSERT", "SELECT", "UPDATE"]);
      }
      const role = await w.pool.query<{ bypass: boolean }>(
        "select rolbypassrls as bypass from pg_roles where rolname = 'reviews_app'",
      );
      expect(role.rows[0]?.bypass).toBe(false);
    });

    it("hides one tenant's translations from another under the app role", async () => {
      const a = await w.tenant();
      const b = await w.tenant();
      const reviewId = await publishedReview(a.id, SPANISH, { language: "es" });
      const service = createTranslationService({ pool: appPool, provider: fakeProvider([]) });
      await service.translateReview(a.id, reviewId, "en", lead);
      const seenByA = await withTenantTransaction(appPool, a.id, (db) =>
        db.query("select 1 from review_translation"),
      );
      const seenByB = await withTenantTransaction(appPool, b.id, (db) =>
        db.query("select 1 from review_translation"),
      );
      expect(seenByA.rowCount).toBe(1);
      expect(seenByB.rowCount).toBe(0);
      await expect(
        withTenantTransaction(appPool, b.id, (db) =>
          db.query(
            `insert into review_translation (tenant_id, review_id, revision_n, target_lang,
               source_lang, body_translated, provider) values ($1, $2, 1, 'de', 'es', 'x', 'm')`,
            [a.id, reviewId],
          ),
        ),
      ).rejects.toThrow(/row-level security/);
    });

    it("refuses a translation into the source language or outside the 18 locales", async () => {
      const t = await w.tenant();
      const reviewId = await publishedReview(t.id, SPANISH, { language: "es" });
      for (const [target, source] of [
        ["es", "es"],
        ["ru", "es"],
      ]) {
        await expect(
          w.pool.query(
            `insert into review_translation (tenant_id, review_id, revision_n, target_lang,
               source_lang, body_translated, provider) values ($1, $2, 1, $3, $4, 'x', 'm')`,
            [t.id, reviewId, target, source],
          ),
        ).rejects.toThrow(/check constraint/);
      }
    });
  });

  describe("translation service", () => {
    it("translates once per revision and locale, then serves the cache", async () => {
      const t = await w.tenant();
      const reviewId = await publishedReview(t.id, SPANISH, { language: "es" });
      const local: TranslationRequest[] = [];
      const service = createTranslationService({ pool: w.pool, provider: fakeProvider(local) });

      const first = await service.translateReview(t.id, reviewId, "en", lead);
      const second = await service.translateReview(t.id, reviewId, "en", moderator);
      expect(first).toMatchObject({ status: "translated", cached: false });
      expect(second).toMatchObject({ status: "translated", cached: true });
      expect(local).toHaveLength(1);
      expect(await translationRows(t.id)).toBe(1);

      await service.translateReview(t.id, reviewId, "de", lead);
      expect(local).toHaveLength(2);
      expect(await translationRows(t.id)).toBe(2);
    });

    it("redacts PII and never sends the star rating to the provider (FTC 16 CFR 465)", async () => {
      const t = await w.tenant();
      const reviewId = await publishedReview(t.id, SPANISH, { language: "es" });
      const local: TranslationRequest[] = [];
      const service = createTranslationService({ pool: w.pool, provider: fakeProvider(local) });
      await service.translateReview(t.id, reviewId, "en", lead);
      expect(local).toHaveLength(1);
      expect(local[0]?.body).not.toContain("ana@example.com");
      expect(local[0]).toMatchObject({ targetLang: "en", sourceLang: "es" });
      expect(Object.keys(local[0] ?? {}).sort()).toEqual([
        "body",
        "sourceLang",
        "targetLang",
        "title",
      ]);

      // What the configured model provider sends: the user message carries no rating either.
      const userMessages: string[] = [];
      const anthropic = createAnthropicAiProviders({
        apiKey: "test-key-not-real",
        model: "claude-test",
        fetchImpl: async (_url, init) => {
          const sent = JSON.parse(typeof init.body === "string" ? init.body : "{}") as {
            messages: { content: string }[];
          };
          const user = sent.messages[0]?.content ?? "";
          userMessages.push(user);
          const { review } = JSON.parse(user) as {
            review: { title: string | null; body: string };
          };
          const text = JSON.stringify({
            sourceLang: "es",
            title: review.title === null ? null : `[fr] ${review.title}`,
            body: `[fr] ${review.body}`,
          });
          return new Response(
            JSON.stringify({
              model: "claude-test",
              stop_reason: "end_turn",
              content: [{ type: "text", text }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      });
      const viaModel = createTranslationService({
        pool: w.pool,
        provider: anthropic.translateProvider,
      });
      expect(await viaModel.translateReview(t.id, reviewId, "fr", lead)).toMatchObject({
        status: "translated",
        cached: false,
      });
      expect(userMessages).toHaveLength(1);
      const message = userMessages[0] ?? "";
      expect(message).not.toMatch(/rating/i);
      expect(JSON.parse(message)).not.toHaveProperty("rating");
      expect(message).not.toContain("ana@example.com");
    });

    it("never translates or caches a pending or rejected review (FTC 16 CFR 465)", async () => {
      const t = await w.tenant();
      const { reviewId: pendingId } = await w.core.submitReview(
        t.id,
        reviewInput({ content: SPANISH, language: "es" }),
      );
      const { reviewId: rejectedId } = await w.core.submitReview(
        t.id,
        reviewInput({ content: SPANISH, language: "es" }),
      );
      await w.decide(
        t.id,
        rejectedId,
        {
          action: "reject",
          reason: "personal_info",
          evidence: { kind: "span", quote: "ana@example.com" },
        },
        lead,
        `rej-${rejectedId}`,
      );
      const { rows } = await w.pool.query<{ id: string; state: string }>(
        "select id, state from review where tenant_id = $1",
        [t.id],
      );
      expect(Object.fromEntries(rows.map((r) => [r.id, r.state]))).toEqual({
        [pendingId]: "pending",
        [rejectedId]: "rejected",
      });
      const local: TranslationRequest[] = [];
      const service = createTranslationService({ pool: w.pool, provider: fakeProvider(local) });
      for (const id of [pendingId, rejectedId]) {
        await expect(service.translateReview(t.id, id, "en", lead)).rejects.toMatchObject({
          code: "not_found",
        });
      }
      // The storefront worker skips them too, even when asked for their only revision.
      expect(
        service.schedule(t.id, "en", [
          { reviewId: pendingId, revision: 1 },
          { reviewId: rejectedId, revision: 1 },
        ]),
      ).toBe(2);
      await service.idle();
      expect(local).toHaveLength(0);
      expect(await translationRows(t.id)).toBe(0);
      expect(await leaseRows(t.id)).toBe(0);
    });

    it("holds no database connection while the provider works", async () => {
      const t = await w.tenant();
      const reviewId = await publishedReview(t.id, SPANISH, { language: "es" });
      const checkedOut: number[] = [];
      const service = createTranslationService({
        pool: appPool,
        provider: async (input) => {
          checkedOut.push(appPool.totalCount - appPool.idleCount);
          return fakeProvider([])(input);
        },
      });
      expect(await service.translateReview(t.id, reviewId, "en", lead)).toMatchObject({
        status: "translated",
        cached: false,
      });
      expect(checkedOut).toEqual([0]);
      expect(await translationRows(t.id)).toBe(1);
      expect(await leaseRows(t.id)).toBe(0);
    });

    it("calls no provider and caches nothing for an uninstalled tenant", async () => {
      const t = await w.tenant();
      const before = await publishedReview(t.id, SPANISH, { language: "es" });
      const during = await publishedReview(t.id, SPANISH, { language: "es" });
      const uninstall = () =>
        w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [t.id, w.clock.now()]);
      const local: TranslationRequest[] = [];
      // Uninstalled while the provider works: the result is not stored.
      const racing = createTranslationService({
        pool: w.pool,
        provider: async (input) => {
          await uninstall();
          return fakeProvider(local)(input);
        },
      });
      await expect(racing.translateReview(t.id, during, "en", lead)).rejects.toMatchObject({
        code: "not_found",
      });
      expect(local).toHaveLength(1);
      // Uninstalled before: no provider call from the admin path or the storefront worker.
      const service = createTranslationService({ pool: w.pool, provider: fakeProvider(local) });
      await expect(service.translateReview(t.id, before, "en", lead)).rejects.toMatchObject({
        code: "not_found",
      });
      expect(service.schedule(t.id, "de", [{ reviewId: before, revision: 1 }])).toBe(1);
      await service.idle();
      expect(local).toHaveLength(1);
      expect(await translationRows(t.id)).toBe(0);
      expect(await leaseRows(t.id)).toBe(0);
    });

    it("does not call the provider for a review already in the target language", async () => {
      const t = await w.tenant();
      const reviewId = await publishedReview(t.id, {
        title: "Great mug",
        body: "This is the best mug and it keeps the tea warm.",
        rating: 5,
      });
      const local: TranslationRequest[] = [];
      const service = createTranslationService({ pool: w.pool, provider: fakeProvider(local) });
      expect(await service.translateReview(t.id, reviewId, "en", lead)).toEqual({
        status: "same_language",
        sourceLang: "en",
      });
      expect(local).toHaveLength(0);
    });

    it("records the language the provider identified, filling or correcting the stored one", async () => {
      const t = await w.tenant();
      const unknown = await publishedReview(t.id, { title: null, body: "ok ok", rating: 3 });
      const mislabelled = await publishedReview(
        t.id,
        { title: null, body: "Bardzo dobry kubek.", rating: 5 },
        { language: "es" },
      );
      const languageOf = async (id: string) =>
        (await w.pool.query("select language from review where id = $1", [id])).rows[0]?.language;
      expect(await languageOf(unknown)).toBeNull();
      const service = createTranslationService({
        pool: w.pool,
        provider: async (input) => ({
          sourceLang: "pl",
          title: null,
          body: input.body,
          modelId: "m",
        }),
      });
      await service.translateReview(t.id, unknown, "en", lead);
      await service.translateReview(t.id, mislabelled, "en", lead);
      expect(await languageOf(unknown)).toBe("pl");
      expect(await languageOf(mislabelled)).toBe("pl");
    });

    it("calls the provider once when two requests in one process translate the same key", async () => {
      const t = await w.tenant();
      const reviewId = await publishedReview(t.id, SPANISH, { language: "es" });
      const local: TranslationRequest[] = [];
      const service = createTranslationService({ pool: w.pool, provider: fakeProvider(local) });
      const [a, b] = await Promise.all([
        service.translateReview(t.id, reviewId, "en", lead),
        service.translateReview(t.id, reviewId, "en", moderator),
      ]);
      expect(a).toMatchObject({ status: "translated" });
      expect(b).toMatchObject({
        status: "translated",
        translation: (a as { translation: unknown }).translation,
      });
      expect(local).toHaveLength(1);
      expect(await translationRows(t.id)).toBe(1);
    });

    it("lets only one app instance call the provider for a key at a time", async () => {
      const t = await w.tenant();
      const reviewId = await publishedReview(t.id, SPANISH, { language: "es" });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let started!: () => void;
      const providerStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      const slowCalls: TranslationRequest[] = [];
      const instanceA = createTranslationService({
        pool: w.pool,
        provider: async (input) => {
          started();
          await gate;
          return fakeProvider(slowCalls)(input);
        },
      });
      const otherCalls: TranslationRequest[] = [];
      const instanceB = createTranslationService({
        pool: w.pool,
        provider: fakeProvider(otherCalls),
      });
      const first = instanceA.translateReview(t.id, reviewId, "en", lead);
      await providerStarted;
      await expect(instanceB.translateReview(t.id, reviewId, "en", lead)).rejects.toMatchObject({
        code: "ai_unavailable",
        detail: { reason: "in_progress" },
      });
      release();
      expect(await first).toMatchObject({ status: "translated", cached: false });
      expect(await instanceB.translateReview(t.id, reviewId, "en", lead)).toMatchObject({
        status: "translated",
        cached: true,
      });
      expect(slowCalls).toHaveLength(1);
      expect(otherCalls).toHaveLength(0);
    });

    it("stores nothing when the review is erased while the provider is working", async () => {
      const t = await w.tenant();
      const reviewId = await publishedReview(t.id, SPANISH, { language: "es" });
      const service = createTranslationService({
        pool: w.pool,
        provider: async (input) => {
          await w.core.eraseReview(t.id, reviewId);
          return fakeProvider([])(input);
        },
      });
      await expect(service.translateReview(t.id, reviewId, "en", lead)).rejects.toMatchObject({
        code: "not_found",
      });
      expect(await translationRows(t.id)).toBe(0);
    });

    it("caps the background jobs one tenant may queue", () => {
      const service = createTranslationService({
        pool: w.pool,
        provider: fakeProvider([]),
        backgroundConcurrency: 1,
        maxQueuedPerTenant: 2,
      });
      const tenantA = crypto.randomUUID();
      const tenantB = crypto.randomUUID();
      // Two jobs fit under the cap; then one starts and leaves the queue, freeing one place.
      expect(service.schedule(tenantA, "en", jobs(10))).toBe(2);
      expect(service.schedule(tenantA, "en", jobs(10))).toBe(1);
      expect(service.schedule(tenantA, "en", jobs(10))).toBe(0);
      // Another tenant still gets in.
      expect(service.schedule(tenantB, "en", jobs(1))).toBe(1);
      return service.idle();
    });

    it("caches nothing when the provider fails or the output looks like a summary", async () => {
      const t = await w.tenant();
      const reviewId = await publishedReview(t.id, SPANISH, { language: "es" });
      const failing = createTranslationService({
        pool: w.pool,
        provider: async () => {
          throw Object.assign(new Error("boom"), { code: "http_error" });
        },
      });
      await expect(failing.translateReview(t.id, reviewId, "en", lead)).rejects.toMatchObject({
        code: "ai_unavailable",
        detail: { reason: "http_error" },
      });
      const summarizing = createTranslationService({
        pool: w.pool,
        provider: async () => ({ sourceLang: "es", title: "Bad", body: "Bad.", modelId: "m" }),
      });
      await expect(summarizing.translateReview(t.id, reviewId, "en", lead)).rejects.toMatchObject({
        code: "ai_unavailable",
        detail: { reason: "implausible_length" },
      });
      expect(await translationRows(t.id)).toBe(0);
    });

    it("spends the tenant AI budget and refuses when it is used up", async () => {
      const t = await w.tenant();
      const reviewId = await publishedReview(t.id, SPANISH, { language: "es" });
      const keys: (readonly string[])[] = [];
      const service = createTranslationService({
        pool: w.pool,
        provider: fakeProvider([]),
        limitAiGeneration: (k) => {
          keys.push(k);
          return { allowed: false, retryAfterSec: 42 };
        },
      });
      await expect(service.translateReview(t.id, reviewId, "fr", lead)).rejects.toMatchObject({
        code: "rate_limited",
        detail: { retryAfterSec: 42 },
      });
      expect(keys).toEqual([[`ai:actor:${t.id}:${lead.id}`, `ai:tenant:${t.id}`]]);
    });

    it("rejects model output with a missing title, an extra title or a bad language", () => {
      const input = { title: "Hola", body: "Una taza muy mala." };
      const ok = { sourceLang: "es", title: "Hi", body: "A very bad mug.", modelId: "m" };
      expect(validateTranslationOutput(ok, input)).toEqual({
        sourceLang: "es",
        title: "Hi",
        body: "A very bad mug.",
      });
      expect(() => validateTranslationOutput({ ...ok, title: null }, input)).toThrow();
      expect(() =>
        validateTranslationOutput({ ...ok, title: "x" }, { ...input, title: null }),
      ).toThrow();
      expect(() => validateTranslationOutput({ ...ok, sourceLang: "spanish" }, input)).toThrow();
    });
  });

  describe("public reads", () => {
    let tenant: { id: string; publicKey: string };
    let spanishId: string;
    let englishId: string;
    let handle: (request: Request) => Promise<Response>;

    beforeAll(async () => {
      tenant = await w.tenant();
      englishId = await publishedReview(tenant.id, {
        title: "Great mug",
        body: "This is the best mug and it keeps the tea warm.",
        rating: 5,
      });
      spanishId = await publishedReview(tenant.id, SPANISH, { language: "es-MX" });
      const service = createTranslationService({ pool: w.pool, provider: fakeProvider(calls) });
      await service.translateReview(tenant.id, spanishId, "en", lead);
      handle = createPublicReadHandler({
        pool: w.pool,
        reads: createPublicReads(w.pool, { cacheTtlMs: 0 }),
      });
    });

    const get = (path: string) => handle(new Request(`https://reviews.example${path}`));

    it("leaves every review as written when no translation is asked for", async () => {
      const body = (await (
        await get(`/v1/${tenant.publicKey}/products/prod-1/reviews`)
      ).json()) as {
        reviews: Record<string, unknown>[];
      };
      const spanish = body.reviews.find((r) => r.id === spanishId);
      expect(spanish).toMatchObject({ body: SPANISH.body, language: "es" });
      expect(spanish).not.toHaveProperty("isTranslated");
      expect(spanish).not.toHaveProperty("originalBody");
    });

    it("discloses a cached translation and carries the unaltered original (FTC 16 CFR 465)", async () => {
      const res = await get(`/v1/${tenant.publicKey}/products/prod-1/reviews?translateTo=en-US`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { reviews: Record<string, unknown>[] };
      const spanish = body.reviews.find((r) => r.id === spanishId);
      expect(spanish).toMatchObject({
        isTranslated: true,
        translatedFrom: "es",
        translatedTo: "en",
        originalTitle: SPANISH.title,
        originalBody: SPANISH.body,
      });
      expect(String(spanish?.body)).toMatch(/^\[en\] /);
      const english = body.reviews.find((r) => r.id === englishId);
      expect(english).not.toHaveProperty("isTranslated");
      expect(english?.body).toBe("This is the best mug and it keeps the tea warm.");
    });

    it("applies the translation and the language filter on the all-reviews feed too", async () => {
      const translated = (await (
        await get(`/v1/${tenant.publicKey}/reviews?translateTo=en`)
      ).json()) as { reviews: Record<string, unknown>[] };
      expect(translated.reviews.find((r) => r.id === spanishId)).toMatchObject({
        isTranslated: true,
        translatedFrom: "es",
        originalBody: SPANISH.body,
      });
      expect(translated.reviews.find((r) => r.id === englishId)).not.toHaveProperty("isTranslated");
      const es = (await (await get(`/v1/${tenant.publicKey}/reviews?language=es`)).json()) as {
        reviews: { id: string }[];
      };
      expect(es.reviews.map((r) => r.id)).toEqual([spanishId]);
      expect((await get(`/v1/${tenant.publicKey}/reviews?language=xx1`)).status).toBe(400);
    });

    it("applies the translation on the single review route too", async () => {
      const body = (await (
        await get(`/v1/${tenant.publicKey}/reviews/${spanishId}?translateTo=en`)
      ).json()) as { review: Record<string, unknown> };
      expect(body.review).toMatchObject({ isTranslated: true, originalBody: SPANISH.body });
    });

    it("filters by review language and refuses a malformed tag", async () => {
      const es = (await (
        await get(`/v1/${tenant.publicKey}/products/prod-1/reviews?language=es`)
      ).json()) as { reviews: { id: string }[] };
      expect(es.reviews.map((r) => r.id)).toEqual([spanishId]);
      const en = (await (
        await get(`/v1/${tenant.publicKey}/products/prod-1/reviews?language=EN-gb`)
      ).json()) as { reviews: { id: string }[] };
      expect(en.reviews.map((r) => r.id)).toEqual([englishId]);
      expect(
        (await get(`/v1/${tenant.publicKey}/products/prod-1/reviews?language=xx1`)).status,
      ).toBe(400);
      expect(
        (await get(`/v1/${tenant.publicKey}/products/prod-1/reviews?translateTo=%3Cx%3E`)).status,
      ).toBe(400);
    });

    it("asks for nothing when translateTo is a well-formed tag outside the 18 locales", async () => {
      const body = (await (
        await get(`/v1/${tenant.publicKey}/products/prod-1/reviews?translateTo=ru`)
      ).json()) as { reviews: Record<string, unknown>[] };
      expect(body.reviews.every((r) => r.isTranslated === undefined)).toBe(true);
    });

    it("never translates on a read when autoTranslate is off", async () => {
      const t = await w.tenant();
      const id = await publishedReview(t.id, SPANISH, { language: "es" });
      const local: TranslationRequest[] = [];
      const service = createTranslationService({ pool: w.pool, provider: fakeProvider(local) });
      const reads = createPublicReads(w.pool, { cacheTtlMs: 0, translations: service });
      const page = await reads.productPage(t.id, "prod-1", { translateTo: "de" });
      await service.idle();
      expect(page.translationPending).toBeUndefined();
      expect(page.reviews.find((r) => r.id === id)?.isTranslated).toBeUndefined();
      expect(local).toHaveLength(0);
    });

    it("with autoTranslate, queues missing translations in the background and serves them next", async () => {
      const t = await w.tenant();
      await setWidgets(t.id, { autoTranslate: true, defaultLocale: "de" });
      const id = await publishedReview(t.id, SPANISH, { language: "es" });
      const local: TranslationRequest[] = [];
      const service = createTranslationService({ pool: w.pool, provider: fakeProvider(local) });
      const reads = createPublicReads(w.pool, { cacheTtlMs: 0, translations: service });
      const handler = createPublicReadHandler({ pool: w.pool, reads });

      const single = await handler(
        new Request(`https://reviews.example/v1/${t.publicKey}/reviews/${id}?translateTo=de`),
      );
      expect(single.headers.get("cache-control")).toBe("public, max-age=10, s-maxage=15");
      await service.idle();
      await w.pool.query("delete from review_translation where tenant_id = $1", [t.id]);
      local.length = 0;

      const first = await handler(
        new Request(
          `https://reviews.example/v1/${t.publicKey}/products/prod-1/reviews?translateTo=de`,
        ),
      );
      expect(first.headers.get("cache-control")).toBe("public, max-age=10, s-maxage=15");
      const firstBody = (await first.json()) as {
        translationPending?: boolean;
        config: Record<string, unknown>;
        reviews: Record<string, unknown>[];
      };
      expect(firstBody.translationPending).toBe(true);
      expect(firstBody.config).toMatchObject({ autoTranslate: true, defaultLocale: "de" });
      expect(firstBody.reviews[0]?.isTranslated).toBeUndefined();

      await service.idle();
      const second = await reads.productPage(t.id, "prod-1", { translateTo: "de" });
      expect(second.translationPending).toBeUndefined();
      expect(second.reviews.find((r) => r.id === id)).toMatchObject({
        isTranslated: true,
        translatedFrom: "es",
        originalBody: SPANISH.body,
      });
      // A third read and a concurrent duplicate never call the model again.
      await reads.productPage(t.id, "prod-1", { translateTo: "de" });
      await service.idle();
      expect(local).toHaveLength(1);
    });

    it("asks the model once about a review whose stored language is wrong", async () => {
      const t = await w.tenant();
      await setWidgets(t.id, { autoTranslate: true });
      // Labelled Spanish, written in German: the model says it needs no German translation.
      await publishedReview(
        t.id,
        { title: null, body: "Die Tasse ist sehr gut und nicht teuer.", rating: 5 },
        { language: "es" },
      );
      let asked = 0;
      const service = createTranslationService({
        pool: w.pool,
        provider: async (input) => {
          asked += 1;
          return { sourceLang: "de", title: null, body: input.body, modelId: "m" };
        },
      });
      const reads = createPublicReads(w.pool, { cacheTtlMs: 0, translations: service });
      for (let i = 0; i < 3; i++) {
        await reads.productPage(t.id, "prod-1", { translateTo: "de" });
        await service.idle();
      }
      expect(asked).toBe(1);
      expect(await translationRows(t.id)).toBe(0);
      const { rows } = await w.pool.query("select language from review where tenant_id = $1", [
        t.id,
      ]);
      expect(rows[0]?.language).toBe("de");
    });

    it("spends nothing on storefront translation for a plan without AI", async () => {
      const t = await w.tenant();
      await setWidgets(t.id, { autoTranslate: true });
      await publishedReview(t.id, SPANISH, { language: "es" });
      const local: TranslationRequest[] = [];
      let planChecks = 0;
      const service = createTranslationService({
        pool: w.pool,
        provider: fakeProvider(local),
        allowBackground: async () => {
          planChecks += 1;
          return false;
        },
      });
      const reads = createPublicReads(w.pool, { cacheTtlMs: 0, translations: service });
      expect(
        (await reads.productPage(t.id, "prod-1", { translateTo: "de" })).translationPending,
      ).toBe(true);
      await service.idle();
      // Paused for the tenant: nothing is queued, so the page is not marked pending either.
      expect(
        (await reads.productPage(t.id, "prod-1", { translateTo: "fr" })).translationPending,
      ).toBeUndefined();
      await service.idle();
      expect(local).toHaveLength(0);
      expect(planChecks).toBe(1);
      expect(await translationRows(t.id)).toBe(0);
    });

    it("filters and translates store reviews and captures their language on POST", async () => {
      const t = await w.tenant();
      await setWidgets(t.id, { autoTranslate: true });
      const service = createTranslationService({ pool: w.pool, provider: fakeProvider([]) });
      const storeReviews = createStoreReviews(w.pool, w.core, {
        translations: service,
        autoTranslate: async () => true,
      });
      const handler = createStoreReviewsHandler({
        reads: createPublicReads(w.pool, { cacheTtlMs: 0 }),
        storeReviews,
      });
      const post = (body: Record<string, unknown>) =>
        handler(
          new Request(`https://reviews.example/v1/${t.publicKey}/store-reviews`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.9" },
            body: JSON.stringify(body),
          }),
        );
      const created = await post({ rating: 2, body: SPANISH.body, language: "pt-BR" });
      expect(created.status).toBe(201);
      const { reviewId } = (await created.json()) as { reviewId: string };
      const { rows } = await w.pool.query("select language from review where id = $1", [reviewId]);
      expect(rows[0]?.language).toBe("pt");
      // A malformed language is ignored, as before languages were captured.
      expect((await post({ rating: 2, body: "x", language: "not a tag" })).status).toBe(201);

      await w.decide(t.id, reviewId, { action: "publish" }, lead, `pub-${reviewId}`);
      const read = (query: string) =>
        handler(new Request(`https://reviews.example/v1/${t.publicKey}/store-reviews${query}`));
      expect(((await (await read("?language=en")).json()) as { reviews: [] }).reviews).toEqual([]);
      await read("?translateTo=fr");
      await service.idle();
      const translated = (await (await read("?language=pt&translateTo=fr")).json()) as {
        reviews: Record<string, unknown>[];
      };
      expect(translated.reviews[0]).toMatchObject({
        isTranslated: true,
        translatedFrom: "pt",
        originalBody: SPANISH.body,
      });
    });
  });

  describe("language capture", () => {
    it("normalizes a sent tag and detects it from the text otherwise, or for a malformed one", async () => {
      const t = await w.tenant();
      const sent = await w.core.submitReview(t.id, reviewInput({ language: "zh_Hant_TW" }));
      const detected = await w.core.submitReview(
        t.id,
        reviewInput({
          content: { title: null, body: "Die Tasse ist sehr gut und nicht teuer.", rating: 5 },
        }),
      );
      const language = async (id: string) =>
        (await w.pool.query("select language from review where id = $1", [id])).rows[0]?.language;
      expect(await language(sent.reviewId)).toBe("zh");
      expect(await language(detected.reviewId)).toBe("de");
      const malformed = await w.core.submitReview(
        t.id,
        reviewInput({
          language: "deutsch",
          content: { title: null, body: "Die Tasse ist sehr gut und nicht teuer.", rating: 5 },
        }),
      );
      expect(await language(malformed.reviewId)).toBe("de");
    });
  });

  describe("admin endpoint", () => {
    it("POST /v1/admin/ai/reviews/:id/translate translates, caches and validates targetLang", async () => {
      const t = await w.tenant();
      const reviewId = await publishedReview(t.id, SPANISH, { language: "es" });
      const local: TranslationRequest[] = [];
      const qaAndAi = createQaAndAiService({
        pool: w.pool,
        keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
        clock: w.clock,
      });
      const handler = createAdminQaAndAiHandler({
        qaAndAi,
        authenticate: async () => ({ tenantId: t.id, actor: moderator }),
        translations: createTranslationService({ pool: w.pool, provider: fakeProvider(local) }),
      });
      const post = (targetLang: unknown) =>
        handler(
          new Request(`https://reviews.example/v1/admin/ai/reviews/${reviewId}/translate`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ targetLang }),
          }),
        );
      const first = await post("ja");
      expect(first.status).toBe(200);
      expect(await first.json()).toMatchObject({
        reviewId,
        status: "translated",
        cached: false,
        translation: { isTranslated: true, translatedFrom: "es", translatedTo: "ja", revision: 1 },
      });
      expect(await (await post("ja")).json()).toMatchObject({ cached: true });
      expect(local).toHaveLength(1);
      expect((await post("klingon")).status).toBe(400);

      const off = createAdminQaAndAiHandler({
        qaAndAi,
        authenticate: async () => ({ tenantId: t.id, actor: moderator }),
      });
      const notConfigured = await off(
        new Request(`https://reviews.example/v1/admin/ai/reviews/${reviewId}/translate`, {
          method: "POST",
          body: JSON.stringify({ targetLang: "ja" satisfies Locale }),
        }),
      );
      expect(notConfigured.status).toBe(404);
    });

    it("bounds concurrent provider calls and answers 503 with retry-after when they are full", async () => {
      const t = await w.tenant();
      const ids: string[] = [];
      for (let i = 0; i < 20; i++)
        ids.push(await publishedReview(t.id, SPANISH, { language: "es" }));
      let running = 0;
      let most = 0;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const service = createTranslationService({
        pool: w.pool,
        maxConcurrentProviderCalls: 3,
        provider: async (input) => {
          running += 1;
          most = Math.max(most, running);
          await gate;
          running -= 1;
          return fakeProvider([])(input);
        },
      });
      const handler = createAdminQaAndAiHandler({
        qaAndAi: createQaAndAiService({
          pool: w.pool,
          keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
          clock: w.clock,
        }),
        authenticate: async () => ({ tenantId: t.id, actor: moderator }),
        translations: service,
      });
      const settled: Response[] = [];
      const calls = ids.map(async (id) => {
        const res = await handler(
          new Request(`https://reviews.example/v1/admin/ai/reviews/${id}/translate`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ targetLang: "en" }),
          }),
        );
        settled.push(res);
        return res;
      });
      try {
        // Three calls wait in the provider; the other seventeen are refused at once.
        await vi.waitFor(
          () => {
            expect(settled).toHaveLength(17);
            expect(running).toBe(3);
          },
          { timeout: 10_000 },
        );
      } finally {
        release();
      }
      const responses = await Promise.all(calls);
      expect(most).toBe(3);
      expect(responses.filter((r) => r.status === 200)).toHaveLength(3);
      const busy = responses.filter((r) => r.status === 503);
      expect(busy).toHaveLength(17);
      for (const res of busy) {
        expect(res.headers.get("retry-after")).toBe("5");
        expect(await res.json()).toEqual({ error: "ai_unavailable" });
      }
      expect(await translationRows(t.id)).toBe(3);
      // A refused call holds no lease, so a retry can translate at once.
      expect(await leaseRows(t.id)).toBe(0);
    });
  });

  describe("erasure", () => {
    it("deletes a review's translations when the review is erased", async () => {
      const t = await w.tenant();
      const keep = await publishedReview(t.id, SPANISH, { language: "es" });
      const erase = await publishedReview(t.id, SPANISH, { language: "es" });
      const service = createTranslationService({ pool: w.pool, provider: fakeProvider([]) });
      await service.translateReview(t.id, keep, "en", lead);
      await service.translateReview(t.id, erase, "en", lead);
      await service.translateReview(t.id, erase, "fr", lead);
      expect(await translationRows(t.id)).toBe(3);
      await w.core.eraseReview(t.id, erase);
      const { rows } = await w.pool.query<{ review_id: string }>(
        "select review_id from review_translation where tenant_id = $1",
        [t.id],
      );
      expect(rows.map((r) => r.review_id)).toEqual([keep]);
    });

    it("clears translations by trigger when an older release scrubs the review", async () => {
      const t = await w.tenant();
      const id = await publishedReview(t.id, SPANISH, { language: "es" });
      const service = createTranslationService({ pool: w.pool, provider: fakeProvider([]) });
      await service.translateReview(t.id, id, "en", lead);
      // What a process without the explicit delete writes: the tombstone, nothing else.
      await w.pool.query(
        `update review set state = 'erased', author_customer_id = null, author_display_name = null,
           author_email_hmac = null, author_email_key_id = null, order_id = null,
           line_item_id = null, variant_id = null, erased_at = now(), scrubbed_at = now()
         where id = $1`,
        [id],
      );
      expect(await translationRows(t.id)).toBe(0);
    });

    it("deletes every translation and lease of the shop on shop/redact (runtime wiring)", async () => {
      const config = parseRuntimeConfig({
        DATABASE_URL: "postgresql://localhost/reviews",
        APP_BASE_URL: "https://reviews.example.org",
        KEYRING_JSON: JSON.stringify({ primary: secret() }),
        KEYRING_PRIMARY_KEY_ID: "primary",
        CHECKOUT_SIGNING_SECRET: secret(),
        SENDER_HMAC_SECRET: secret(),
        ADMIN_HMAC_SECRET: secret(),
      });
      expect(composeReviewsApp(w.pool, config, w.clock).translations).toBeUndefined();
      const deps = composeReviewsApp(w.pool, config, w.clock, {
        aiTranslateProvider: fakeProvider([]),
      });
      const translations = deps.translations;
      if (!translations) throw new Error("an AI translate provider must enable translations");
      const tenant = await deps.core.createTenant({
        host: "shopify",
        shopKey: "w2a-redact.myshopify.com",
      });
      const { reviewId } = await deps.core.submitReview(
        tenant.id,
        reviewInput({ content: SPANISH, language: "es" }),
      );
      await w.decide(tenant.id, reviewId, { action: "publish" }, lead, `pub-${reviewId}`);
      await translations.translateReview(tenant.id, reviewId, "en", lead);
      await translations.translateReview(tenant.id, reviewId, "de", lead);
      expect(await translationRows(tenant.id)).toBe(2);
      // A lease left by a worker that is still calling the model.
      await w.pool.query(
        `insert into review_translation_lease
           (tenant_id, review_id, revision_n, target_lang, owner_token, expires_at)
         values ($1, $2, 1, 'fr', gen_random_uuid(), now() + interval '1 hour')`,
        [tenant.id, reviewId],
      );
      await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
        tenant.id,
        w.clock.now(),
      ]);
      expect(await deps.core.requestTenantRedaction(tenant.id)).toBe(true);
      const redaction = await deps.core.processTenantRedaction(tenant.id);
      expect(redaction, JSON.stringify(redaction)).toMatchObject({ completed: true });
      expect(await translationRows(tenant.id)).toBe(0);
      expect(await leaseRows(tenant.id)).toBe(0);
    });
  });
});
