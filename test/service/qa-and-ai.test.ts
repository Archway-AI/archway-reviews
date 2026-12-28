import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createPublicQaAndAiHandler, createAdminQaAndAiHandler } from "../../src/api/qa-and-ai.ts";
import { emailHmac } from "../../src/domain/email.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import {
  hashSummaryInputs,
  validateQuestionBody,
  validateReviewAttributes,
} from "../../src/domain/qa-and-ai.ts";
import { createQaAndAiService, type DraftProvider } from "../../src/service/qa-and-ai.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import * as qaStore from "../../src/store/qa-and-ai.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createQueryCounter } from "../support/query-counter.ts";
import { agent, createWorld, lead, moderator, reviewInput, type World } from "../support/world.ts";

const post = (url: string, input: unknown) =>
  new Request(url, { method: "POST", body: JSON.stringify(input) });

const productId = "prod-1";
const question = {
  productId,
  body: "Does it fit a travel cup holder?",
  authorDisplayName: "Sam",
  email: "sam@example.com",
};
const answer = { authorKind: "merchant" as const, body: "Yes, it fits." };
const questionUrl = (key: string) =>
  "https://reviews.example/v1/public/" + key + "/products/prod-1/questions";
const fit = { attributeKey: "fit", attributeLabel: "Fit", valueText: "Small", numericScale: 2 };
const summary = {
  summaryText: "Customers like the shape but some find the cup too small.",
  criticalThemes: ["Too small"],
  positiveThemes: ["Good shape"],
  modelId: "test-model",
};

describe("Product Q&A, buyer attributes and governed AI", () => {
  let w: World;
  let qa: ReturnType<typeof createQaAndAiService>;
  const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
  beforeAll(async () => {
    w = await createWorld();
    qa = createQaAndAiService({ pool: w.pool, keyring, clock: w.clock });
  });
  afterAll(() => w.close());

  async function review(tenantId: string, rating: number, publish = true) {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({ content: { rating, body: "Review at " + rating + " stars" } }),
    );
    if (publish)
      await w.decide(tenantId, reviewId, { action: "publish" }, lead, "publish-" + reviewId);
    return reviewId;
  }

  it("validates questions and attribute limits and hashes canonical revisions", () => {
    expect(validateQuestionBody("  12345678  ")).toBe("12345678");
    for (const body of ["1234567", "x".repeat(1001), "hidden\u0001control"]) {
      expect(() => validateQuestionBody(body)).toThrow();
    }
    for (const attrs of [
      [fit, fit],
      [{ ...fit, attributeKey: "-fit" }],
      [{ ...fit, numericScale: 1.5 }],
      [{ ...fit, numericScale: 6 }],
      [{ ...fit, valueText: " " }],
      [{ ...fit, attributeLabel: "x".repeat(61) }],
      Array.from({ length: 11 }, (_, i) => ({ ...fit, attributeKey: "fit_" + i })),
    ])
      expect(() => validateReviewAttributes(attrs)).toThrow();
    const a = { id: "a", revision: 1, rating: 2, title: null, body: "Small" };
    const b = { ...a, id: "b", rating: 4 };
    expect(hashSummaryInputs([a, b])).toBe(hashSummaryInputs([b, a]));
    expect(hashSummaryInputs([a, b])).not.toBe(hashSummaryInputs([a, { ...b, revision: 2 }]));
  });

  it("keeps pending, hidden and erased Q&A private and requires an explicit lead override", async () => {
    const { id } = await w.tenant();
    const q = await qa.submitQuestion(id, question);
    const list = () => qa.listPublishedQa(id, productId);
    expect(q.state).toBe("pending");
    expect(await list()).toEqual([]);
    const stored = async () =>
      (await w.pool.query("select * from product_question where id=$1", [q.id])).rows[0];
    const { hmac, keyId } = emailHmac(keyring, id, question.email);
    expect(await stored()).toMatchObject({ author_email_hmac: hmac, author_email_key_id: keyId });
    expect(JSON.stringify(await stored())).not.toContain(question.email);
    await expect(qa.moderateQuestion(id, q.id, "published", agent)).rejects.toMatchObject({
      code: "actor_not_allowed",
    });
    await qa.moderateQuestion(id, q.id, "published", moderator);
    for (const body of ["We will sue you.", "Change your review for a coupon."]) {
      await expect(qa.answerQuestion(id, q.id, { ...answer, body }, lead)).rejects.toMatchObject({
        code: "invalid_content",
      });
      await expect(
        qa.answerQuestion(id, q.id, { ...answer, body, leadOverride: true }, moderator),
      ).rejects.toMatchObject({ code: "invalid_content" });
    }
    const overridden = await qa.answerQuestion(
      id,
      q.id,
      { ...answer, body: "We will sue you.", leadOverride: true },
      lead,
    );
    await w.pool.query("update product_answer set state='hidden' where id=$1", [overridden.id]);
    await qa.answerQuestion(id, q.id, answer, moderator);
    const published = await list();
    expect(published).toMatchObject([{ id: q.id, body: question.body, answers: [answer] }]);
    expect(JSON.stringify(published)).not.toMatch(/email|hmac|sam@|[0-9a-f]{64}/i);
    await qa.moderateQuestion(id, q.id, "hidden", lead);
    expect(await list()).toEqual([]);
    await qa.moderateQuestion(id, q.id, "published", lead);
    await qa.eraseQaForEmail(id, " SAM@EXAMPLE.COM ");
    expect(await stored()).toMatchObject({
      state: "erased",
      author_display_name: null,
      author_email_hmac: null,
      body: "[erased]",
    });
    expect(await list()).toEqual([]);
    await expect(qa.moderateQuestion(id, q.id, "published", lead)).rejects.toThrow();
  });

  it("checks buyer identity against the product and erases questions across email key rotations", async () => {
    const { id } = await w.tenant();
    const q = await qa.submitQuestion(id, question);
    await qa.moderateQuestion(id, q.id, "published", lead);
    const buyer = { kind: "person" as const, id: "cust-1", role: "verified_buyer" };
    const response = { ...answer, authorKind: "verified_buyer" as const };
    await expect(qa.answerQuestion(id, q.id, response, moderator)).rejects.toMatchObject({
      code: "actor_not_allowed",
    });
    await expect(qa.answerQuestion(id, q.id, response, buyer)).rejects.toMatchObject({
      code: "not_found",
    });
    await w.core.submitReview(
      id,
      reviewInput({ verification: { status: "verified_buyer", method: "order_match" } }),
    );
    await expect(qa.answerQuestion(id, q.id, response, buyer)).resolves.toMatchObject(response);
    const rotated = createQaAndAiService({
      pool: w.pool,
      clock: w.clock,
      keyring: derivedKeyring(
        {
          k1: new Uint8Array(32).fill(7),
          k2: new Uint8Array(32).fill(8),
        },
        "k2",
      ),
    });
    await rotated.submitQuestion(id, question);
    expect(await rotated.eraseQaForEmail(id, question.email)).toBe(2);
    expect(await rotated.eraseQaForEmail(id, question.email)).toBe(0);
    expect(await rotated.listPublishedQa(id, productId)).toEqual([]);
  });

  it("replaces attributes atomically and averages only published scaled responses", async () => {
    const { id } = await w.tenant();
    const first = await review(id, 1);
    const second = await review(id, 5);
    const third = await review(id, 4);
    const pending = await review(id, 2, false);
    await qa.setReviewAttributes(id, first, [{ ...fit, attributeKey: "old" }]);
    await qa.setReviewAttributes(id, first, [fit]);
    await qa.setReviewAttributes(id, second, [{ ...fit, valueText: "Large", numericScale: 5 }]);
    await qa.setReviewAttributes(id, third, [
      { attributeKey: "fit", attributeLabel: "Fit", valueText: "Small" },
    ]);
    await qa.setReviewAttributes(id, pending, [{ ...fit, valueText: "Private" }]);
    await expect(qa.setReviewAttributes(id, first, [fit, fit])).rejects.toThrow();
    expect(await qa.getProductAttributeSummary(id, productId)).toMatchObject([
      {
        attributeKey: "fit",
        label: "Fit",
        totalResponses: 3,
        averageScale: 3.5,
        valueCounts: expect.arrayContaining([
          { value: "Small", count: 2 },
          { value: "Large", count: 1 },
        ]),
      },
    ]);
  });

  it("balances the full published corpus, serves validated output and suppresses stale summaries", async () => {
    const { id, publicKey } = await w.tenant();
    const first = await review(id, 1);
    await review(id, 5);
    await review(id, 3, false);
    let calls = 0;
    await expect(
      qa.generateProductSummary(
        id,
        productId,
        async () => {
          calls++;
          return summary;
        },
        lead,
      ),
    ).rejects.toThrow();
    expect(calls).toBe(0);
    for (const rating of [2, 3, 4]) await review(id, rating);
    for (const bad of [
      { criticalThemes: [] },
      { criticalThemes: ["  "] },
      { positiveThemes: [] },
      { summaryText: "Great <b>shape</b> but too small." },
      { summaryText: "Contact sam@example.com with feedback." },
    ]) {
      await expect(
        qa.generateProductSummary(id, productId, async () => ({ ...summary, ...bad }), lead),
      ).rejects.toMatchObject({ code: "invalid_content" });
    }
    expect(await qa.getProductAiSummary(id, productId)).toBeNull();
    await qa.generateProductSummary(
      id,
      productId,
      async (reviews) => {
        expect(reviews.map((r) => r.rating).toSorted()).toEqual([1, 2, 3, 4, 5]);
        expect(JSON.stringify(reviews)).not.toMatch(/email|customerId|author/i);
        return summary;
      },
      lead,
    );
    expect(await qa.getProductAiSummary(id, productId)).toMatchObject({
      ...summary,
      sourceReviewCount: 5,
      minRatingSeen: 1,
      maxRatingSeen: 5,
    });
    const handle = createPublicQaAndAiHandler({ pool: w.pool, qaAndAi: qa });
    const get = (key: string) =>
      handle(
        new Request("https://reviews.example/v1/public/" + key + "/products/prod-1/summary-ai"),
      );
    expect((await get("unknown")).status).toBe(404);
    const bodies = vi.spyOn(qaStore, "publishedReviews");
    const response = await get(publicKey);
    expect(bodies).not.toHaveBeenCalled();
    bodies.mockRestore();
    const { fromSql, fromRows } = await withTenantTransaction(w.pool, id, async (db) => ({
      fromSql: await qaStore.publishedInputHash(db, id, productId),
      fromRows: hashSummaryInputs((await qaStore.publishedReviews(db, id, productId)).reviews),
    }));
    expect(fromSql).toBe(fromRows);
    expect((await qa.getProductAiSummary(id, productId))?.inputHash).toBe(fromSql);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await response.json()).toMatchObject({
      summaryText: summary.summaryText,
      criticalThemes: summary.criticalThemes,
    });
    await w.core.eraseReview(id, first);
    expect(await qa.getProductAiSummary(id, productId)).toBeNull();
  });

  it("samples every star group proportionally and invalidates on changes outside the sample", async () => {
    const { id } = await w.tenant();
    const ids = new Set<string>();
    for (const [rating, count] of [
      [1, 1],
      [2, 19],
      [3, 40],
      [4, 60],
      [5, 280],
    ] as const) {
      for (let i = 0; i < count; i++) ids.add(await review(id, rating));
    }
    const saved = await qa.generateProductSummary(
      id,
      productId,
      async (reviews) => {
        expect(reviews).toHaveLength(200);
        const counts = [1, 2, 3, 4, 5].map(
          (stars) => reviews.filter((r) => r.rating === stars).length,
        );
        expect(counts[0]).toBe(1);
        for (const [i, target] of [0.5, 9.5, 20, 30, 140].entries()) {
          expect(Math.abs(Number(counts[i]) - target)).toBeLessThanOrEqual(1);
        }
        for (const item of reviews) ids.delete(item.id);
        return summary;
      },
      lead,
    );
    expect(saved).toMatchObject({ sourceReviewCount: 200, minRatingSeen: 1, maxRatingSeen: 5 });
    expect(await qa.getProductAiSummary(id, productId)).toEqual(saved);
    const [unsampled] = ids;
    if (!unsampled) throw new Error("Expected more reviews than the sample size");
    await w.core.eraseReview(id, unsampled);
    expect(await qa.getProductAiSummary(id, productId)).toBeNull();
  });

  it("refuses a stale provider result and keeps undecided revisions private", async () => {
    const { id } = await w.tenant();
    const first = await review(id, 1);
    await review(id, 4);
    await review(id, 5);
    const pending = await review(id, 3, false);
    let calls = 0;
    await expect(
      qa.draftReplyForReview(
        id,
        pending,
        async () => {
          calls++;
          return "Thanks!";
        },
        lead,
      ),
    ).rejects.toThrow();
    expect(calls).toBe(0);
    await w.core.submitRevision(id, first, { body: "Unmoderated edit", rating: 5 });
    await expect(
      qa.generateProductSummary(
        id,
        productId,
        async (reviews) => {
          expect(reviews.find((r) => r.id === first)).toMatchObject({
            rating: 1,
            body: "Review at 1 stars",
          });
          await w.decide(id, pending, { action: "publish" }, lead, "publish-" + pending);
          return summary;
        },
        lead,
      ),
    ).rejects.toMatchObject({ code: "stale_revision" });
    expect(await qa.getProductAiSummary(id, productId)).toBeNull();
  });

  function draftEndpoint(id: string, reviewId: string) {
    const url = "https://reviews.example/v1/admin/ai/reviews/" + reviewId + "/draft-reply";
    const limitAiGeneration = vi.fn(async () => ({ allowed: true, retryAfterSec: 0 }));
    const draftProvider = vi.fn<DraftProvider>(async () => "Thank you.");
    const handle = createAdminQaAndAiHandler({
      qaAndAi: createQaAndAiService({ pool: w.pool, keyring, clock: w.clock, limitAiGeneration }),
      authenticate: async () => ({ tenantId: id, actor: moderator }),
      draftProvider,
    });
    return { url, handle, draftProvider, limitAiGeneration };
  }

  it.each(["shopify", "commerce"] as const)(
    "rejects a stale Studio source on %s before budget admission or generation",
    async (host) => {
      const { id } = await w.core.createTenant({ host, shopKey: "draft-source.example.org" });
      const reviewId = await review(id, 2);
      const { url, handle, draftProvider, limitAiGeneration } = draftEndpoint(id, reviewId);
      const source = async () => {
        const item = await w.core.decidedReview(id, reviewId);
        return { revision: item.revision.n, decisionId: item.decision.id };
      };
      const stale = async (expectedSource: Awaited<ReturnType<typeof source>>) => {
        const response = await handle(post(url, { expectedSource }));
        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({ error: "stale_revision" });
        expect(limitAiGeneration).not.toHaveBeenCalled();
        expect(draftProvider).not.toHaveBeenCalled();
      };

      const original = await source();
      await w.core.submitRevision(id, reviewId, { body: "The replacement works.", rating: 4 });
      await w.decide(id, reviewId, { action: "publish" }, lead, "publish-edit");
      const updated = await source();
      expect(updated.revision).toBe(original.revision + 1);
      await stale(original);
      await stale({ ...updated, revision: original.revision });
      await w.decide(
        id,
        reviewId,
        { action: "unpublish", reason: "unrelated", evidence: { kind: "span", quote: "works" } },
        lead,
        "withdraw-edit",
      );
      const current = await source();
      expect(current.revision).toBe(updated.revision);
      expect(current.decisionId).not.toBe(updated.decisionId);
      await stale(updated);

      const response = await handle(
        post(url, {
          expectedSource: { ...current, decisionId: current.decisionId.toUpperCase() },
        }),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ requiresHumanApproval: true });
      expect(limitAiGeneration).toHaveBeenCalledTimes(1);
      expect(draftProvider).toHaveBeenCalledExactlyOnceWith({
        id: reviewId,
        revision: current.revision,
        title: null,
        rating: 4,
        body: "The replacement works.",
      });
      expect(
        (await w.pool.query("select id from reply where review_id=$1", [reviewId])).rows,
      ).toEqual([]);
    },
  );

  it.each(["shopify", "commerce"] as const)(
    "drafts in the reviewed language on %s and discards a stale language hint",
    async (host) => {
      const { id } = await w.core.createTenant({ host, shopKey: "draft-language.example.org" });
      const { reviewId } = await w.core.submitReview(
        id,
        reviewInput({
          language: "es-MX",
          content: {
            rating: 2,
            title: "El tamaño",
            body: "Quedó muy pequeño. Escribí a soporte@example.org.",
          },
        }),
      );
      await w.decide(id, reviewId, { action: "publish" }, lead, "publish-" + reviewId);
      const { handle, draftProvider, url, limitAiGeneration } = draftEndpoint(id, reviewId);
      const body = "Gracias por contarnos cómo le quedó.";
      draftProvider.mockResolvedValue(body);
      const res = await handle(post(url, {}));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ draftBody: body, requiresHumanApproval: true });
      expect(draftProvider).toHaveBeenCalledExactlyOnceWith({
        id: reviewId,
        revision: 1,
        rating: 2,
        title: "El tamaño",
        body: expect.stringContaining("Quedó muy pequeño."),
        sourceLangHint: "es",
      });
      expect(JSON.stringify(draftProvider.mock.calls)).not.toContain("example.org");
      const setLanguage = async (language: string) => {
        await w.pool.query("update review set language=$3 where tenant_id=$1 and id=$2", [
          id,
          reviewId,
          language,
        ]);
      };
      limitAiGeneration.mockImplementationOnce(async () => {
        await setLanguage("pt");
        return { allowed: true, retryAfterSec: 0 };
      });
      expect((await handle(post(url, {}))).status).toBe(409);
      expect(draftProvider).toHaveBeenCalledTimes(1);
      draftProvider.mockImplementationOnce(async () => {
        await setLanguage("es");
        return body;
      });
      expect((await handle(post(url, {}))).status).toBe(409);
      expect(draftProvider).toHaveBeenCalledTimes(2);
      expect(
        (await w.pool.query("select id from reply where review_id=$1", [reviewId])).rows,
      ).toEqual([]);
    },
  );

  it("rejects malformed draft sources without treating them as legacy requests", async () => {
    const { id } = await w.tenant();
    const reviewId = await review(id, 2);
    const { decision } = await w.core.decidedReview(id, reviewId);
    const expectedSource = { revision: 1, decisionId: decision.id };
    const { url, handle, draftProvider, limitAiGeneration } = draftEndpoint(id, reviewId);
    for (const payload of [
      null,
      [],
      { expectedSource: null },
      { expectedSource: {} },
      { expectedSource: { ...expectedSource, revision: 0 } },
      { expectedSource: { ...expectedSource, revision: "1" } },
      { expectedSource: { ...expectedSource, decisionId: "invalid" } },
      { expectedSource: { ...expectedSource, email: "must-not-leak@example.org" } },
      { expectedSource, reviewId },
      { expectedRevision: 1 },
    ]) {
      const response = await handle(post(url, payload));
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "invalid_command" });
    }
    expect((await handle(new Request(url, { method: "POST", body: "{" }))).status).toBe(400);
    expect(limitAiGeneration).not.toHaveBeenCalled();
    expect(draftProvider).not.toHaveBeenCalled();

    expect((await handle(post(url, {}))).status).toBe(200);
    expect((await handle(new Request(url, { method: "POST" }))).status).toBe(200);
    expect(limitAiGeneration).toHaveBeenCalledTimes(2);
    expect(draftProvider).toHaveBeenCalledTimes(2);
  });

  it.each(["shopify", "commerce"] as const)(
    "checks the source again before returning a late AI draft on %s",
    async (host) => {
      for (const change of [
        "pending",
        "publish",
        "unpublish",
        "erase",
        "uninstall",
        "reinstall",
      ] as const) {
        const { id } = await w.core.createTenant({ host, shopKey: `draft-${change}.example.org` });
        const reviewId = await review(id, 2);
        const provider = vi.fn(async (source) => {
          expect(source).toEqual({
            id: reviewId,
            revision: 1,
            rating: 2,
            title: null,
            body: "Review at 2 stars",
          });
          if (change === "erase") await w.core.eraseReview(id, reviewId);
          else if (change === "uninstall" || change === "reinstall") {
            await w.pool.query("update tenant set uninstalled_at = now() where id = $1", [id]);
            if (change === "reinstall")
              await w.pool.query("update tenant set uninstalled_at = null where id = $1", [id]);
          } else if (change === "unpublish") {
            await w.decide(
              id,
              reviewId,
              {
                action: "unpublish",
                reason: "unrelated",
                evidence: { kind: "span", quote: "stars" },
              },
              lead,
              "unpublish-" + reviewId,
            );
          } else {
            await w.core.submitRevision(id, reviewId, { body: "Updated review", rating: 5 });
            if (change === "publish")
              await w.decide(id, reviewId, { action: "publish" }, lead, "edit-" + reviewId);
          }
          return "Thank you for your feedback.";
        });
        const result = qa.draftReplyForReview(id, reviewId, provider, lead);
        if (change === "pending") {
          await expect(result).resolves.toMatchObject({ requiresHumanApproval: true });
        } else {
          const codes = {
            publish: "stale_revision",
            unpublish: "stale_revision",
            erase: "not_found",
            uninstall: "illegal_transition",
            reinstall: "illegal_transition",
          };
          await expect(result).rejects.toMatchObject({ code: codes[change] });
        }
        expect(provider).toHaveBeenCalledTimes(1);
        expect(
          (await w.pool.query("select id from reply where review_id=$1", [reviewId])).rows,
        ).toEqual([]);
      }
    },
  );

  it("withholds a late AI draft source erased during budget admission", async () => {
    const { id } = await w.tenant();
    const reviewId = await review(id, 2);
    const limitAiGeneration = vi.fn(async () => {
      await w.core.eraseReview(id, reviewId);
      return { allowed: true, retryAfterSec: 0 };
    });
    const limited = createQaAndAiService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      limitAiGeneration,
    });
    const provider = vi.fn(async () => "Thank you.");
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(limited.draftReplyForReview(id, reviewId, provider, lead)).rejects.toMatchObject(
        { code: "not_found" },
      );
    }
    expect(limitAiGeneration).toHaveBeenCalledTimes(1);
    expect(provider).not.toHaveBeenCalled();
  });

  it.runIf(process.env.REVIEWS_DRAFT_BENCH === "1").each([
    { host: "shopify", budget: false, language: null },
    { host: "shopify", budget: true, language: null },
    { host: "shopify", budget: true, language: "es" },
    { host: "commerce", budget: true, language: "es" },
  ] as const)(
    "measures draft round trips on $host in $language with a local provider and budget enabled $budget",
    async ({ budget, host, language }) => {
      const { id } = await w.core.createTenant({
        host,
        shopKey: "draft-bench-" + host + "-" + language + "-" + budget + ".example.org",
      });
      const { reviewId } = await w.core.submitReview(
        id,
        reviewInput({
          ...(language ? { language } : {}),
          content: {
            rating: 2,
            body: language ? "No me quedó bien el tamaño." : "Review at 2 stars",
          },
        }),
      );
      await w.decide(id, reviewId, { action: "publish" }, lead, "publish-" + reviewId);
      const limiter = vi.fn(async () => ({ allowed: true, retryAfterSec: 0 }));
      const service = budget
        ? createQaAndAiService({
            pool: w.pool,
            keyring,
            clock: w.clock,
            limitAiGeneration: limiter,
          })
        : qa;
      const { revision, decision } = await w.core.decidedReview(id, reviewId);
      const expectedSource = { revision: revision.n, decisionId: decision.id };
      let matched = 0;
      const provider: DraftProvider = async (source) => {
        if (language && source.sourceLangHint === language) matched++;
        return language ? "Gracias por compartir su experiencia." : "Thank you.";
      };
      const generate = () =>
        service.draftReplyForReview(id, reviewId, provider, lead, expectedSource);
      await generate();
      const samples = [];
      const cpu = process.cpuUsage();
      for (let i = 0; i < 101; i++) {
        const start = performance.now();
        const result = await generate();
        samples.push(performance.now() - start);
        expect(result.requiresHumanApproval).toBe(true);
      }
      const { user, system } = process.cpuUsage(cpu);
      expect(limiter).toHaveBeenCalledTimes(budget ? 102 : 0);
      expect(matched).toBe(language ? 102 : 0);
      console.info(
        JSON.stringify({
          phase: language ? "draft-es" : "draft-local",
          host,
          matched,
          budget,
          samples,
          cpuMs: (user + system) / 1000,
          rssKiB: process.resourceUsage().maxRSS,
        }),
      );
    },
  );

  it("provides linted, approval-only drafts without posting replies or leaking PII", async () => {
    const { id } = await w.tenant();
    const reviewId = await review(id, 2);
    await w.core.submitRevision(id, reviewId, { body: "Private pending edit", rating: 5 });
    const draftBody = "We will sue you.";
    await expect(
      qa.draftReplyForReview(id, reviewId, async () => draftBody, agent),
    ).rejects.toMatchObject({ code: "actor_not_allowed" });
    const handle = createAdminQaAndAiHandler({
      qaAndAi: qa,
      authenticate: async () => ({ tenantId: id, actor: moderator }),
      draftProvider: async (source) => {
        expect(source.body).toBe("Review at 2 stars");
        return draftBody;
      },
    });
    const response = await handle(
      new Request("https://reviews.example/v1/admin/ai/reviews/" + reviewId + "/draft-reply", {
        method: "POST",
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      draftBody,
      lint: { clean: false, hits: [{ rule: "legal_threat" }] },
      requiresHumanApproval: true,
    });
    for (const pii of ["sam@example.com", "+1 (312) 555-0199"]) {
      await expect(
        qa.draftReplyForReview(id, reviewId, async () => "Please contact " + pii, lead),
      ).rejects.toThrow();
    }
    expect(
      (await w.pool.query("select id from reply where review_id=$1", [reviewId])).rows,
    ).toEqual([]);
  });

  it.each(["shopify", "commerce"] as const)(
    "returns one private receipt across overlapping question retries on %s",
    async (host) => {
      const { id, publicKey } = await w.core.createTenant({
        host,
        shopKey: "retry-questions.example.org",
      });
      const events = vi.fn();
      const pool = await reviewsAppPool(w.pool);
      try {
        const service = createQaAndAiService({
          pool,
          keyring,
          clock: w.clock,
          onQaEvent: events,
        });
        const route = createPublicQaAndAiHandler({
          pool,
          qaAndAi: service,
          publicRateLimitPerMinute: 30,
        });
        const url = questionUrl(publicKey);
        const input = { ...question, submissionId: "bc594697-dcd8-48fb-9f89-7364a52bd9ef" };
        const responses = await Promise.all([route(post(url, input)), route(post(url, input))]);
        expect(responses.map((r) => r.status)).toEqual([201, 201]);
        const receipt = (await responses[0]!.json()) as { id: string };
        expect(await responses[1]!.json()).toEqual(receipt);
        expect(events).toHaveBeenCalledTimes(1);
        expect(Object.keys(receipt).toSorted()).toEqual([
          "authorDisplayName",
          "body",
          "id",
          "productId",
          "publishedAt",
          "state",
          "submittedAt",
        ]);
        expect(receipt).toMatchObject({ state: "pending", publishedAt: null });
        await service.moderateQuestion(id, receipt.id, "hidden", moderator);
        const replay = await route(
          post(url, { ...input, submissionId: input.submissionId.toUpperCase() }),
        );
        expect(await replay.json()).toEqual(receipt);
        for (const change of [
          { body: "A different question?" },
          { authorDisplayName: "Pat" },
          { email: "other@example.com" },
          { email: undefined },
        ]) {
          const refusal = await route(post(url, { ...input, ...change }));
          expect(refusal.status).toBe(409);
          expect(await refusal.json()).toEqual({ error: "command_conflict" });
        }
        expect((await route(post(url.replace("prod-1", "prod-2"), input))).status).toBe(409);
        for (const submissionId of ["", null, 42, "bad"]) {
          expect((await route(post(url, { ...input, submissionId }))).status).toBe(400);
        }
        const other = await w.tenant();
        const different = await route(post(questionUrl(other.publicKey), input));
        expect(different.status).toBe(201);
        expect(await different.json()).not.toMatchObject({ id: receipt.id });
        expect(await service.eraseQaForEmail(id, question.email)).toBe(1);
        expect((await route(post(url, input))).status).toBe(409);
        expect(
          events.mock.calls.filter(([event]) => event.kind === "question.submitted"),
        ).toHaveLength(2);
        expect(await service.eraseQaForEmail(id, question.email)).toBe(0);
      } finally {
        await pool.end();
      }
    },
  );

  it("recognizes the original email key across rotation and keeps legacy questions distinct", async () => {
    const { id } = await w.tenant();
    const input = { ...question, submissionId: "e4fdc6ab-f9f2-4b35-a682-d906c3af2183" };
    const receipt = await qa.submitQuestion(id, input);
    const rotated = createQaAndAiService({
      pool: w.pool,
      clock: w.clock,
      keyring: derivedKeyring(
        { k1: new Uint8Array(32).fill(7), k2: new Uint8Array(32).fill(8) },
        "k2",
      ),
    });
    expect(await rotated.submitQuestion(id, { ...input, email: "SAM@example.com" })).toEqual(
      receipt,
    );
    const anonymous = {
      body: question.body,
      productId,
      submissionId: "b5f9b27c-4622-40c1-b6e2-35f9d90d83bd",
    };
    const other = await qa.submitQuestion(id, anonymous);
    expect(await rotated.submitQuestion(id, anonymous)).toEqual(other);
    expect((await rotated.submitQuestion(id, question)).id).not.toBe(receipt.id);
    expect(await rotated.eraseQaForEmail(id, question.email)).toBe(2);
  });

  it.runIf(process.env.REVIEWS_QA_BENCH === "1").each(["shopify", "commerce"] as const)(
    "measures fresh and repeated question commits on %s",
    async (host) => {
      const { id } = await w.core.createTenant({ host, shopKey: "question-timing.example.org" });
      const counter = createQueryCounter(w.pool);
      const service = createQaAndAiService({ pool: counter.pool, keyring, clock: w.clock });
      const prior = await Promise.all([
        service.submitQuestion(id, question),
        service.submitQuestion(id, {
          ...question,
          submissionId: "44937a1a-b3f7-4452-802a-64bd049d0a7a",
        }),
      ]);
      expect(prior[0].id).not.toBe(prior[1].id);
      const modes = ["legacy", "fresh", "replay"] as const;
      const runs = { legacy: [] as number[], fresh: [] as number[], replay: [] as number[] };
      const calls = {
        legacy: new Set<number>(),
        fresh: new Set<number>(),
        replay: new Set<number>(),
      };
      const cpu = process.cpuUsage();
      for (let index = 0; index < 101; index++) {
        const fresh = "e70de16d-ac23-4371-9341-" + String(index).padStart(12, "0");
        for (let n = 0; n < modes.length; n++) {
          const mode = modes[(index + n) % modes.length]!;
          const input =
            mode === "legacy"
              ? question
              : {
                  ...question,
                  submissionId: mode === "fresh" ? fresh : "44937a1a-b3f7-4452-802a-64bd049d0a7a",
                };
          counter.reset();
          const start = performance.now();
          const receipt = await service.submitQuestion(id, input);
          runs[mode].push(performance.now() - start);
          calls[mode].add(counter.sqlCount());
          expect(receipt.id === prior[1].id).toBe(mode === "replay");
        }
      }
      const { user, system } = process.cpuUsage(cpu);
      const sql = Object.fromEntries(modes.map((mode) => [mode, [...calls[mode]]]));
      expect(calls.fresh).toEqual(calls.legacy);
      expect(calls.fresh.size).toBe(1);
      expect(calls.replay.size).toBe(1);
      console.log(
        JSON.stringify({
          phase: "question-receipts",
          host,
          runs,
          sql,
          cpuUs: user + system,
          rssKiB: process.resourceUsage().maxRSS,
        }),
      );
    },
  );

  it("takes the tenant and actor from the route and authentication context", async () => {
    const { id, publicKey } = await w.tenant();
    const shop = createPublicQaAndAiHandler({ pool: w.pool, qaAndAi: qa });
    const admin = createAdminQaAndAiHandler({
      qaAndAi: qa,
      authenticate: async () => ({ tenantId: id, actor: moderator }),
      summarizeProvider: async () => summary,
    });
    const base = "https://reviews.example/v1/";
    const product = base + "public/" + publicKey + "/products/prod-1/";
    const created = await shop(post(product + "questions", { ...question, state: "published" }));
    expect(created.status).toBe(201);
    const q = (await created.json()) as { id: string };
    expect(q).toMatchObject({ state: "pending" });
    expect(JSON.stringify(q)).not.toMatch(/email|hmac|sam@/i);
    const path = base + "admin/qa/questions/" + q.id + "/";
    expect((await admin(post(path + "moderate", { state: "published" }))).status).toBe(200);
    expect(
      (
        await admin(
          post(path + "answers", { body: "We will sue you.", actor: lead, leadOverride: true }),
        )
      ).status,
    ).toBe(422);
    expect((await admin(post(path + "answers", answer))).status).toBe(201);
    expect(await (await shop(new Request(product + "qa"))).json()).toMatchObject([
      { id: q.id, answers: [answer] },
    ]);
    const reviewId = await review(id, 2);
    const attributes = base + "admin/reviews/" + reviewId + "/attributes";
    expect(
      (
        await admin(
          new Request(attributes, { method: "PUT", body: JSON.stringify({ attributes: [fit] }) }),
        )
      ).status,
    ).toBe(200);
    expect(await (await shop(new Request(product + "attributes"))).json()).toMatchObject([
      { attributeKey: "fit", averageScale: 2 },
    ]);
    await review(id, 4);
    await review(id, 5);
    expect((await admin(post(base + "admin/ai/products/prod-1/summary", {}))).status).toBe(200);
  });

  it("forces RLS on every table and isolates data even without query predicates", async () => {
    const { id } = await w.tenant();
    const other = await w.tenant();
    const q = await qa.submitQuestion(id, question);
    await qa.moderateQuestion(id, q.id, "published", lead);
    await qa.answerQuestion(id, q.id, answer, moderator);
    const reviewId = await review(id, 2);
    await qa.setReviewAttributes(id, reviewId, [fit]);
    await review(id, 4);
    await review(id, 5);
    await qa.generateProductSummary(id, productId, async () => summary, lead);

    await expect(qa.setReviewAttributes(other.id, reviewId, [])).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(qa.answerQuestion(other.id, q.id, answer, lead)).rejects.toMatchObject({
      code: "not_found",
    });
    expect(await qa.listPublishedQa(other.id, productId)).toEqual([]);
    expect(await qa.getProductAttributeSummary(other.id, productId)).toEqual([]);
    expect(await qa.getProductAiSummary(other.id, productId)).toBeNull();

    const tables = ["product_question", "product_answer", "review_attribute", "product_ai_summary"];
    const db = await w.pool.connect();
    const role = "qa_test_" + id.replaceAll("-", "");
    try {
      await db.query("begin");
      expect(
        (
          await db.query(
            "select relname from pg_class where relnamespace='public'::regnamespace and relname=any($1) and relrowsecurity and relforcerowsecurity",
            [tables],
          )
        ).rowCount,
      ).toBe(tables.length);
      await db.query(`create role ${role} nosuperuser nobypassrls`);
      await db.query(`grant usage on schema public to ${role}`);
      await db.query(`grant select,insert on ${tables.join(",")} to ${role}`);
      await db.query(`set local role ${role}`);
      for (const tenantId of [id, "", other.id]) {
        await db.query("select set_config('app.workspace_id',$1,true)", [tenantId]);
        for (const table of tables) {
          expect((await db.query(`select tenant_id from ${table}`)).rows).toEqual(
            tenantId === id ? [{ tenant_id: id }] : [],
          );
        }
      }
      await expect(
        db.query(
          "insert into product_question (tenant_id,product_id,body,state,submitted_at) values ($1,$2,$3,'pending',now())",
          [id, productId, question.body],
        ),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await db.query("rollback");
      db.release();
    }
  });

  it("deletes review_attribute rows during finalizeErasure and rejects phone numbers in AI summaries", async () => {
    const { id } = await w.tenant();
    const r1 = await review(id, 2);
    const r2 = await review(id, 4);
    const r3 = await review(id, 5);
    await qa.setReviewAttributes(id, r1, [fit]);
    await qa.setReviewAttributes(id, r2, [{ ...fit, valueText: "True to size", numericScale: 3 }]);

    await expect(
      qa.generateProductSummary(
        id,
        productId,
        async () => ({
          ...summary,
          summaryText: "Call +1 (312) 555-0199 for replacement sleeves if stitching loosens.",
        }),
        lead,
      ),
    ).rejects.toMatchObject({ code: "invalid_content", detail: { reason: "phone_not_allowed" } });

    await expect(
      qa.generateProductSummary(
        id,
        productId,
        async () => ({
          ...summary,
          criticalThemes: ["Call 312-555-0199 for support"],
        }),
        lead,
      ),
    ).rejects.toMatchObject({ code: "invalid_content", detail: { reason: "phone_not_allowed" } });

    const saved = await qa.generateProductSummary(
      id,
      productId,
      async () => ({
        ...summary,
        modelId: "claude-sonnet-20261215",
      }),
      lead,
    );
    expect(saved.modelId).toBe("claude-sonnet-20261215");

    await w.core.eraseReview(id, r1);
    await w.core.markOutboxDone(
      id,
      (await w.core.outbox(id, { open: true })).map((j) => j.id),
    );
    await w.core.finalizeErasure(id, r1);
    const remaining = await qa.getProductAttributeSummary(id, productId);
    expect(remaining).toEqual([
      {
        attributeKey: "fit",
        label: "Fit",
        totalResponses: 1,
        averageScale: 3,
        valueCounts: [{ value: "True to size", count: 1 }],
      },
    ]);
    const rawCount = await w.pool.query<{ n: string }>(
      "select count(*)::text as n from review_attribute where review_id = $1",
      [r1],
    );
    expect(Number(rawCount.rows[0]!.n)).toBe(0);
    expect(r3).toBeTruthy();
  });
});
