import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_WIDGET_THEME, publicWidgetTheme } from "../../src/domain/widget-theme.ts";
import {
  REVIEWS_CONFIG_SCHEMA_ID,
  REVIEWS_CONFIG_SCHEMA_VERSION,
} from "../../src/domain/config-v1.ts";
import { createAdminQaAndAiHandler } from "../../src/api/qa-and-ai.ts";
import { DEFAULT_REVIEWS_PROFILE } from "../../src/domain/reviews-profile.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import {
  MAX_WIDGET_PAYLOAD_BYTES,
  createPublicReads,
  fitWidgetBundleToBudget,
  type PublicReads,
  type WidgetBundle,
} from "../../src/service/public-reads.ts";
import { createRatingSyncService } from "../../src/service/rating-sync.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { insertProfileRevision } from "../../src/store/profiles.ts";
import { agent, createWorld, lead, reviewInput, type World } from "../support/world.ts";

const secret = () => randomBytes(32).toString("base64");
const config = parseRuntimeConfig({
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: "https://reviews.example.org",
  KEYRING_JSON: JSON.stringify({ primary: secret() }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: secret(),
  SENDER_HMAC_SECRET: secret(),
});

const mediaUrlFor = (id: string) => `https://reviews.example.org/media/${id}`;
const fit = { attributeKey: "fit", attributeLabel: "Fit", valueText: "Small", numericScale: 2 };
const summary = {
  summaryText: "Customers like the shape but some find the cup too small.",
  criticalThemes: ["Too small"],
  positiveThemes: ["Good shape"],
  modelId: "test-model",
};

const patch = (resources: Record<string, unknown>) => ({
  schema: REVIEWS_CONFIG_SCHEMA_ID,
  schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
  resources,
});

let counter = 0;

function bytes(value: unknown) {
  return Buffer.byteLength(JSON.stringify(value));
}

const review = (n: number) => ({
  id: randomUUID(),
  subjectKind: "product" as const,
  productId: "p",
  rating: 5,
  title: `Title ${n}`,
  body: `${n}:`.padEnd(3000, "x"),
  authorName: "Sam",
  verifiedBuyer: true,
  insiderLabel: null,
  incentiveDisclosed: false,
  language: "en",
  submittedAt: new Date(Date.UTC(2026, 0, 30 - n)).toISOString(),
  replies: [],
  media: [],
  helpfulYesCount: 0,
  helpfulNoCount: 0,
  attributes: [],
});

const decode = (cursor: string | null) =>
  JSON.parse(Buffer.from(cursor ?? "", "base64url").toString("utf8")) as {
    t: string;
    id: string;
  };

describe("widget payload budget", () => {
  const bundle: WidgetBundle = {
    reviews: Array.from({ length: 25 }, (_, n) => review(n)),
    summary: { count: 25, average: 5, histogram: { "1": 0, "2": 0, "3": 0, "4": 0, "5": 25 } },
    nextCursor: "original-cursor",
    aiSummary: {
      summaryText: "A".repeat(600),
      sourceReviewCount: 25,
      minRatingSeen: 5,
      maxRatingSeen: 5,
      positiveThemes: ["good"],
      criticalThemes: ["none"],
      generatedAt: "2026-01-01T00:00:00.000Z",
    },
    attributes: Array.from({ length: 10 }, (_, n) => ({
      attributeKey: `attr_${n}`,
      label: `Attribute ${n}`,
      totalResponses: 3,
      averageScale: 2,
      valueCounts: [{ value: "Small".padEnd(200, "s"), count: 3 }],
    })),
    qa: Array.from({ length: 10 }, (_, n) => ({
      id: randomUUID(),
      state: "published",
      body: `Question ${n}`.padEnd(400, "q"),
      authorDisplayName: "Pat",
      answers: [{ authorKind: "merchant" as const, authorDisplayName: null, body: "Yes" }],
    })),
    config: {
      pageSize: 25,
      showVerifiedBadge: true,
      showPhotos: true,
      richSnippetsProductJsonLd: true,
      theme: publicWidgetTheme(DEFAULT_WIDGET_THEME),
    },
  };

  it("returns a bundle that fits unchanged", () => {
    const small = { ...bundle, reviews: bundle.reviews.slice(0, 2) };
    expect(fitWidgetBundleToBudget(small)).toBe(small);
    expect("truncated" in small).toBe(false);
  });

  it("cuts an oversized bundle under the 60 KiB budget and keeps summary, config and paging", () => {
    expect(MAX_WIDGET_PAYLOAD_BYTES).toBe(60 * 1024);
    expect(bytes(bundle)).toBeGreaterThan(MAX_WIDGET_PAYLOAD_BYTES);
    const cut = fitWidgetBundleToBudget(bundle);
    expect(bytes(cut)).toBeLessThanOrEqual(MAX_WIDGET_PAYLOAD_BYTES);
    expect(cut.truncated).toBe(true);
    expect(cut.summary).toEqual(bundle.summary);
    expect(cut.config).toEqual(bundle.config);
    expect(cut.reviews.length).toBeGreaterThan(0);
    expect(cut.reviews.length).toBeLessThan(bundle.reviews.length);
    // Q&A, attributes and the AI summary went before any review did.
    expect(cut.qa).toEqual([]);
    expect(cut.attributes).toEqual([]);
    expect(cut.aiSummary).toBeNull();
  });

  const without = (parts: Partial<WidgetBundle>) => ({ ...bundle, ...parts, truncated: true });

  it("drops Q&A first, from the end", () => {
    const budget = bytes(without({ qa: bundle.qa.slice(0, 4) }));
    const cut = fitWidgetBundleToBudget(bundle, budget);
    expect(cut.qa).toEqual(bundle.qa.slice(0, 4));
    expect(cut.attributes).toEqual(bundle.attributes);
    expect(cut.aiSummary).toEqual(bundle.aiSummary);
    expect(cut.reviews).toEqual(bundle.reviews);
    expect(cut.nextCursor).toBe("original-cursor");
    expect(cut.truncated).toBe(true);
  });

  it("drops attributes after all Q&A, from the end", () => {
    const budget = bytes(without({ qa: [], attributes: bundle.attributes.slice(0, 6) }));
    const cut = fitWidgetBundleToBudget(bundle, budget);
    expect(cut.qa).toEqual([]);
    expect(cut.attributes).toEqual(bundle.attributes.slice(0, 6));
    expect(cut.aiSummary).toEqual(bundle.aiSummary);
    expect(cut.reviews).toEqual(bundle.reviews);
  });

  it("drops the AI summary after all attributes, and before any review", () => {
    const keepsSummary = fitWidgetBundleToBudget(
      bundle,
      bytes(without({ qa: [], attributes: [] })),
    );
    expect(keepsSummary.aiSummary).toEqual(bundle.aiSummary);
    const dropsSummary = fitWidgetBundleToBudget(
      bundle,
      bytes(without({ qa: [], attributes: [], aiSummary: null })),
    );
    expect(dropsSummary.aiSummary).toBeNull();
    expect(dropsSummary.reviews).toEqual(bundle.reviews);
    expect(dropsSummary.nextCursor).toBe("original-cursor");
  });

  it("drops reviews last, from the end, and points nextCursor after the last kept one", () => {
    const kept = bundle.reviews[9]!;
    const keptCursor = Buffer.from(JSON.stringify({ t: kept.submittedAt, id: kept.id })).toString(
      "base64url",
    );
    const budget = bytes(
      without({
        qa: [],
        attributes: [],
        aiSummary: null,
        reviews: bundle.reviews.slice(0, 10),
        nextCursor: keptCursor,
      }),
    );
    const cut = fitWidgetBundleToBudget(bundle, budget);
    expect(cut.reviews).toEqual(bundle.reviews.slice(0, 10));
    expect(cut.nextCursor).toBe(keptCursor);
    expect(decode(cut.nextCursor)).toEqual({ t: kept.submittedAt, id: kept.id });
    expect(cut.summary).toEqual(bundle.summary);
    expect(cut.config).toEqual(bundle.config);
  });

  it("keeps the first review when nothing else fits", () => {
    const cut = fitWidgetBundleToBudget(bundle, 1);
    expect(cut.reviews).toEqual(bundle.reviews.slice(0, 1));
    expect(cut.truncated).toBe(true);
    expect(decode(cut.nextCursor)).toEqual({
      t: bundle.reviews[0]!.submittedAt,
      id: bundle.reviews[0]!.id,
    });
    expect(cut.summary).toEqual(bundle.summary);
    expect(cut.config).toEqual(bundle.config);
  });
});

describe("product widget bundle and widget-aware public page", () => {
  let w: World;
  let reads: PublicReads;
  let deps: ReturnType<typeof composeReviewsApp>;
  beforeAll(async () => {
    w = await createWorld();
    reads = createPublicReads(w.pool);
    deps = composeReviewsApp(w.pool, config, w.clock, {});
  });
  afterAll(() => w.close());

  async function publish(tenantId: string, productId: string, rating: number, tag?: string) {
    const label = tag ?? `r${(counter += 1)}`;
    w.clock.advance(1000);
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId },
        author: { customerId: `c-${label}`, displayName: label, email: `${label}@example.com` },
        order: { orderId: `o-${label}`, lineItemId: `li-${label}` },
        content: { title: `Review ${label}`, body: `Body of ${label}`, rating },
      }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${label}`);
    return reviewId;
  }

  const setWidgets = (tenantId: string, widgets: Partial<typeof DEFAULT_REVIEWS_PROFILE.widgets>) =>
    withTenantTransaction(w.pool, tenantId, (db) =>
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

  it("carries the AI summary, attributes, Q&A with at most 3 answers, and the widget config", async () => {
    const { id } = await w.tenant();
    const product = "p-bundle";
    const ids: string[] = [];
    for (const rating of [1, 2, 3, 4, 5]) ids.push(await publish(id, product, rating));
    await deps.qaAndAi.setReviewAttributes(id, ids[0]!, [fit]);
    const question = await deps.qaAndAi.submitQuestion(id, {
      productId: product,
      body: "Does it fit a cup holder?",
      authorDisplayName: "Sam",
      email: "sam@example.com",
    });
    await deps.qaAndAi.moderateQuestion(id, question.id, "published", lead);
    for (const body of [
      "Yes, it fits.",
      "Also in the car.",
      "Works in a bike mount.",
      "Not in a pram.",
    ]) {
      w.clock.advance(1000);
      await deps.qaAndAi.answerQuestion(id, question.id, { authorKind: "merchant", body }, lead);
    }
    // A pending question is not published, so it is not carried.
    await deps.qaAndAi.submitQuestion(id, { productId: product, body: "Is this one pending?" });
    const stored = await deps.qaAndAi.generateProductSummary(
      id,
      product,
      async () => summary,
      lead,
    );

    const bundle = await reads.productWidgetBundle(id, product, { mediaUrlFor });
    expect(bundle.truncated).toBeUndefined();
    expect(bundle.reviews).toHaveLength(5);
    expect(bundle.summary).toMatchObject({ count: 5, average: 3 });
    expect(bundle.nextCursor).toBeNull();
    expect(bundle.config).toEqual({
      pageSize: 10,
      showVerifiedBadge: true,
      showPhotos: true,
      richSnippetsProductJsonLd: true,
      theme: publicWidgetTheme(DEFAULT_WIDGET_THEME),
    });
    expect(bundle.aiSummary).toEqual({
      summaryText: summary.summaryText,
      sourceReviewCount: 5,
      minRatingSeen: 1,
      maxRatingSeen: 5,
      positiveThemes: summary.positiveThemes,
      criticalThemes: summary.criticalThemes,
      generatedAt: stored.generatedAt.toISOString(),
    });
    expect(JSON.stringify(bundle)).not.toMatch(/modelId|test-model|inputHash/);
    expect(bundle.attributes).toMatchObject([
      { attributeKey: "fit", label: "Fit", totalResponses: 1, averageScale: 2 },
    ]);
    expect(bundle.qa).toHaveLength(1);
    expect(bundle.qa[0]).toEqual({
      id: question.id,
      state: "published",
      body: "Does it fit a cup holder?",
      authorDisplayName: "Sam",
      answers: [
        { authorKind: "merchant", authorDisplayName: null, body: "Yes, it fits." },
        { authorKind: "merchant", authorDisplayName: null, body: "Also in the car." },
        { authorKind: "merchant", authorDisplayName: null, body: "Works in a bike mount." },
      ],
    });
    expect(JSON.stringify(bundle.qa)).not.toMatch(/email|hmac|sam@/i);
  });

  it("has no AI summary once the published reviews differ from the ones it summarized", async () => {
    const { id } = await w.tenant();
    const product = "p-stale";
    for (const rating of [1, 3, 5]) await publish(id, product, rating);
    await deps.qaAndAi.generateProductSummary(id, product, async () => summary, lead);
    expect((await reads.productWidgetBundle(id, product, {})).aiSummary).not.toBeNull();
    await publish(id, product, 4);
    expect((await reads.productWidgetBundle(id, product, {})).aiSummary).toBeNull();
  });

  it("uses the default config and an empty bundle for a product with nothing published", async () => {
    const { id } = await w.tenant();
    const bundle = await reads.productWidgetBundle(id, "p-none", {});
    expect(bundle).toMatchObject({
      reviews: [],
      nextCursor: null,
      aiSummary: null,
      attributes: [],
      qa: [],
      config: { pageSize: 10, showPhotos: true },
    });
  });

  it("strips media when showPhotos is off, in the bundle and in the public page", async () => {
    const { id } = await w.tenant();
    const product = "p-photos";
    const reviewId = await publish(id, product, 5);
    await w.pool.query(
      `insert into review_media (id, tenant_id, review_id, kind, status, storage_key, width, height)
       values ($1, $2, $3, 'image', 'published', 'k/1', 640, 480)`,
      [randomUUID(), id, reviewId],
    );
    const on = await reads.productWidgetBundle(id, product, { mediaUrlFor });
    expect(on.reviews[0]!.media).toHaveLength(1);
    expect(
      (await createPublicReads(w.pool).productPage(id, product, { mediaUrlFor })).reviews[0]!.media,
    ).toHaveLength(1);

    await setWidgets(id, { showPhotos: false });
    const off = await reads.productWidgetBundle(id, product, { mediaUrlFor });
    expect(off.reviews[0]!.media).toEqual([]);
    expect(off.config.showPhotos).toBe(false);
    const page = await createPublicReads(w.pool).productPage(id, product, { mediaUrlFor });
    expect(page.reviews[0]!.media).toEqual([]);
    expect(page.config).toMatchObject({ showPhotos: false });
  });

  it("sizes the first page by pageSize, up to 25 for the bundle, and honors it in the public page", async () => {
    const { id } = await w.tenant();
    const product = "p-paging";
    for (let n = 0; n < 30; n++) await publish(id, product, 1 + (n % 5), `pg${n}`);

    await setWidgets(id, { pageSize: 3 });
    const small = await reads.productWidgetBundle(id, product, {});
    expect(small.reviews).toHaveLength(3);
    expect(small.nextCursor).not.toBeNull();
    expect(small.summary.count).toBe(30);
    const smallPage = await createPublicReads(w.pool).productPage(id, product, {});
    expect(smallPage.reviews).toHaveLength(3);
    expect(smallPage.nextCursor).not.toBeNull();
    // An explicit limit still wins for the public read API.
    expect(
      (await createPublicReads(w.pool).productPage(id, product, { limit: 5 })).reviews,
    ).toHaveLength(5);

    await setWidgets(id, { pageSize: 50 });
    const large = await reads.productWidgetBundle(id, product, {});
    expect(large.reviews).toHaveLength(25);
    expect(large.nextCursor).not.toBeNull();
    expect((await createPublicReads(w.pool).productPage(id, product, {})).reviews).toHaveLength(30);

    // The cursor of a cut page continues where the page stopped.
    const next = await createPublicReads(w.pool).productPage(id, product, {
      limit: 50,
      cursor: large.nextCursor!,
    });
    expect(next.reviews).toHaveLength(5);
    expect(new Set([...large.reviews, ...next.reviews].map((r) => r.id)).size).toBe(30);
  });

  it("serves widget settings from memory for the TTL and reads them every time with a TTL of 0", async () => {
    const { id } = await w.tenant();
    const product = "p-cache";
    for (let n = 0; n < 4; n++) await publish(id, product, 5);
    let now = 1_000;
    const cached = createPublicReads(w.pool, { now: () => now });
    const uncached = createPublicReads(w.pool, { cacheTtlMs: 0, now: () => now });
    expect((await cached.productPage(id, product, {})).reviews).toHaveLength(4);
    await setWidgets(id, { pageSize: 2 });
    expect((await cached.productPage(id, product, {})).reviews).toHaveLength(4);
    expect((await uncached.productPage(id, product, {})).reviews).toHaveLength(2);
    now += 61_000;
    expect((await cached.productPage(id, product, {})).reviews).toHaveLength(2);
  });
});

describe("widget refresh triggers and the bundle at the host write", () => {
  let w: World;
  let deps: ReturnType<typeof composeReviewsApp>;
  let reads: PublicReads;
  beforeAll(async () => {
    w = await createWorld();
    deps = composeReviewsApp(w.pool, config, w.clock, {});
    reads = createPublicReads(w.pool);
  });
  afterAll(() => w.close());

  async function publish(tenantId: string, productId: string, rating: number, tag?: string) {
    const label = tag ?? `t${(counter += 1)}`;
    w.clock.advance(1000);
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId },
        author: { customerId: `c-${label}`, displayName: label, email: `${label}@example.com` },
        order: { orderId: `o-${label}`, lineItemId: `li-${label}` },
        content: { body: `Body of ${label}`, rating },
      }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${label}`);
    return reviewId;
  }

  /** Publishing queues its own jobs. Close them so a test sees only the refresh it caused. */
  const closeAllJobs = (tenantId: string) =>
    w.pool.query("update outbox set done_at = $2 where tenant_id = $1 and done_at is null", [
      tenantId,
      w.clock.now(),
    ]);
  const refreshJobs = async (tenantId: string, productId?: string) =>
    (
      await w.pool.query<{
        review_id: string;
        product_id: string;
        cause: string;
        payload: Record<string, unknown>;
      }>(
        `select review_id, product_id, cause, payload from outbox
         where tenant_id = $1 and kind = 'rewrite_widget_metafield' and done_at is null
           and payload ? 'refresh' and ($2::text is null or product_id = $2)
         order by id`,
        [tenantId, productId ?? null],
      )
    ).rows;
  const publishedQuestion = async (tenantId: string, productId: string, email?: string) => {
    const question = await deps.qaAndAi.submitQuestion(tenantId, {
      productId,
      body: `Question about ${productId}?`,
      authorDisplayName: "Sam",
      ...(email ? { email } : {}),
    });
    await deps.qaAndAi.moderateQuestion(tenantId, question.id, "published", lead);
    return question;
  };

  it("queues one refresh on the newest published review when a question is moderated, and no second while it is open", async () => {
    const { id } = await w.tenant();
    await publish(id, "p-mod", 4);
    const newest = await publish(id, "p-mod", 5);
    await closeAllJobs(id);
    const question = await deps.qaAndAi.submitQuestion(id, {
      productId: "p-mod",
      body: "Will this fit?",
    });
    expect(await refreshJobs(id)).toEqual([]);

    await deps.qaAndAi.moderateQuestion(id, question.id, "published", lead);
    const jobs = await refreshJobs(id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      review_id: newest,
      product_id: "p-mod",
      cause: "publish",
      payload: {
        reviewId: newest,
        productId: "p-mod",
        cause: "publish",
        decisionId: null,
        refresh: "question_moderated",
      },
    });

    await deps.qaAndAi.moderateQuestion(id, question.id, "hidden", lead);
    expect(await refreshJobs(id)).toHaveLength(1);
  });

  it("queues nothing for a product with no published review", async () => {
    const { id } = await w.tenant();
    const question = await deps.qaAndAi.submitQuestion(id, {
      productId: "p-empty",
      body: "Anyone here?",
    });
    await deps.qaAndAi.moderateQuestion(id, question.id, "published", lead);
    expect(await refreshJobs(id)).toEqual([]);
  });

  it("does not fail the action when the refresh cannot be queued", async () => {
    const { id } = await w.tenant();
    await publish(id, "p-fail", 5);
    const question = await deps.qaAndAi.submitQuestion(id, {
      productId: "p-fail",
      body: "Still works?",
    });
    await closeAllJobs(id);
    await w.pool.query(
      `create function w0c_refuse_refresh() returns trigger language plpgsql as
       $$ begin raise exception 'refresh refused'; end $$`,
    );
    await w.pool.query(
      `create trigger w0c_refuse_refresh before insert on outbox
       for each row when (new.payload ? 'refresh') execute function w0c_refuse_refresh()`,
    );
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        deps.qaAndAi.moderateQuestion(id, question.id, "published", lead),
      ).resolves.toMatchObject({ state: "published" });
      expect(logged).toHaveBeenCalledWith("Widget metafield refresh enqueue failed");
      expect(JSON.stringify(logged.mock.calls)).not.toContain("refused");
      expect(await refreshJobs(id)).toEqual([]);
    } finally {
      logged.mockRestore();
      await w.pool.query("drop trigger w0c_refuse_refresh on outbox");
      await w.pool.query("drop function w0c_refuse_refresh()");
    }
  });

  it("queues a refresh for the question's product when it is answered", async () => {
    const { id } = await w.tenant();
    await publish(id, "p-ans", 5);
    const question = await publishedQuestion(id, "p-ans");
    await closeAllJobs(id);
    await deps.qaAndAi.answerQuestion(
      id,
      question.id,
      { authorKind: "merchant", body: "Yes." },
      lead,
    );
    const jobs = await refreshJobs(id);
    expect(jobs.map((j) => [j.product_id, j.payload.refresh])).toEqual([["p-ans", "answer_added"]]);
  });

  it("queues a refresh when PATCH /v1/admin/qa/answers/:id edits or hides an answer", async () => {
    const { id } = await w.tenant();
    await publish(id, "p-edit-ans", 5);
    const question = await publishedQuestion(id, "p-edit-ans");
    const answer = await deps.qaAndAi.answerQuestion(
      id,
      question.id,
      { authorKind: "merchant", body: "Yes." },
      lead,
    );
    const admin = createAdminQaAndAiHandler({
      qaAndAi: deps.qaAndAi,
      authenticate: async () => ({ tenantId: id, actor: lead }),
    });
    const patchAnswer = (body: unknown) =>
      admin(
        new Request(`https://reviews.example.org/v1/admin/qa/answers/${answer.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );

    for (const body of [{ body: "Yes, it fits most holders." }, { state: "hidden" }]) {
      await closeAllJobs(id);
      const res = await patchAnswer(body);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ id: answer.id, questionId: question.id });
      const jobs = await refreshJobs(id);
      expect(jobs.map((j) => [j.product_id, j.payload.refresh])).toEqual([
        ["p-edit-ans", "answer_updated"],
      ]);
    }
  });

  it("queues a refresh for the review's product when attributes change", async () => {
    const { id } = await w.tenant();
    const reviewId = await publish(id, "p-attr", 5);
    await publish(id, "p-other", 5);
    await closeAllJobs(id);
    await deps.qaAndAi.setReviewAttributes(id, reviewId, [fit]);
    const jobs = await refreshJobs(id);
    expect(jobs.map((j) => [j.product_id, j.payload.refresh])).toEqual([
      ["p-attr", "attributes_changed"],
    ]);
  });

  it("queues a refresh for the product when an AI summary is generated", async () => {
    const { id } = await w.tenant();
    for (const rating of [1, 3, 5]) await publish(id, "p-ai", rating);
    await closeAllJobs(id);
    await deps.qaAndAi.generateProductSummary(id, "p-ai", async () => summary, lead);
    const jobs = await refreshJobs(id);
    expect(jobs.map((j) => [j.product_id, j.payload.refresh])).toEqual([
      ["p-ai", "ai_summary_generated"],
    ]);
  });

  it("refuses an agent without queuing anything", async () => {
    const { id } = await w.tenant();
    await publish(id, "p-agent", 5);
    const question = await deps.qaAndAi.submitQuestion(id, {
      productId: "p-agent",
      body: "Hello there?",
    });
    await closeAllJobs(id);
    await expect(
      deps.qaAndAi.moderateQuestion(id, question.id, "published", agent),
    ).rejects.toMatchObject({
      code: "actor_not_allowed",
    });
    expect(await refreshJobs(id)).toEqual([]);
  });

  it("queues refreshes for the products whose Q&A is erased, by email and by customer", async () => {
    const { id } = await w.tenant();
    await publish(id, "p-erase-a", 5);
    await publish(id, "p-erase-b", 5);
    await publish(id, "p-erase-c", 5);
    await publishedQuestion(id, "p-erase-a", "sam@example.com");
    await publishedQuestion(id, "p-erase-b", "someone-else@example.com");
    await closeAllJobs(id);

    await deps.qaAndAi.eraseQaForEmail(id, " SAM@example.com ");
    expect((await refreshJobs(id)).map((j) => [j.product_id, j.payload.refresh])).toEqual([
      ["p-erase-a", "qa_erased"],
    ]);

    // A verified buyer's answer: erasing the customer refreshes the answered question's product.
    const question = await publishedQuestion(id, "p-erase-c");
    await w.core.submitReview(
      id,
      reviewInput({
        subject: { kind: "product", productId: "p-erase-c" },
        author: { customerId: "buyer-9", displayName: "Bo", email: "bo@example.com" },
        order: { orderId: "o-buyer-9", lineItemId: "li-buyer-9" },
        verification: { status: "verified_buyer", method: "order_match" },
      }),
    );
    await deps.qaAndAi.answerQuestion(
      id,
      question.id,
      { authorKind: "verified_buyer", body: "It fits well." },
      { kind: "person", id: "buyer-9", role: "verified_buyer" },
    );
    await closeAllJobs(id);
    await deps.qaAndAi.eraseQaForCustomer(id, " buyer-9 ");
    expect((await refreshJobs(id)).map((j) => [j.product_id, j.payload.refresh])).toEqual([
      ["p-erase-c", "qa_erased"],
    ]);
  });

  it.each([
    ["uninstalled", "uninstalled_at = $2"],
    ["redacting", "uninstalled_at = $2, redact_requested_at = $2"],
    ["redacted", "uninstalled_at = $2, redact_requested_at = $2, redacted_at = $2"],
  ])(
    "customers/redact on a %s shop erases Q&A but queues no widget refresh",
    async (_state, set) => {
      const { id } = await w.tenant();
      await publish(id, "p-ended", 5);
      await publishedQuestion(id, "p-ended", "sam@example.com");
      await closeAllJobs(id);
      await w.pool.query(`update tenant set ${set} where id = $1`, [id, w.clock.now()]);

      await deps.qaAndAi.eraseQaForEmail(id, "sam@example.com");
      await deps.qaAndAi.eraseQaForCustomer(id, "buyer-9");
      expect(await refreshJobs(id)).toEqual([]);
    },
  );

  it("queues a refresh to scrub erased Q&A on a product with no published review left", async () => {
    const { id } = await w.tenant();
    const hidden = await publish(id, "p-gdpr-hidden", 5, "gdpr-hidden");
    const gone = await publish(id, "p-gdpr-gone", 5, "gdpr-gone");
    await publishedQuestion(id, "p-gdpr-hidden", "pat@example.com");
    await publishedQuestion(id, "p-gdpr-gone", "pat@example.com");
    await w.decide(
      id,
      hidden,
      { action: "unpublish", reason: "unrelated", evidence: { kind: "span", quote: "Body" } },
      lead,
      "unpub-gdpr-hidden",
    );
    await w.pool.query("update review set state = 'erased', erased_at = $2 where id = $1", [
      gone,
      w.clock.now(),
    ]);
    await closeAllJobs(id);

    await deps.qaAndAi.eraseQaForEmail(id, "pat@example.com");
    const jobs = await refreshJobs(id);
    expect(jobs.map((j) => [j.product_id, j.review_id, j.payload.refresh])).toEqual([
      ["p-gdpr-gone", gone, "qa_erased"],
      ["p-gdpr-hidden", hidden, "qa_erased"],
    ]);
  });

  it("queues refreshes for reviewed products when the widget settings change, and none when they do not", async () => {
    const { id } = await w.tenant();
    await publish(id, "p-set-a", 5);
    await publish(id, "p-set-b", 4);
    const newestPublished = await publish(id, "p-set-b", 4);
    await closeAllJobs(id);

    const base = await deps.core.exportProfile(id);
    const unchanged = {
      schemaVersion: base.profile.schemaVersion,
      publishPolicy: { deadline_days: 9 },
    };
    await deps.core.applyProfile(id, unchanged, await deps.core.planProfile(id, unchanged), lead);
    expect((await deps.core.exportProfile(id)).profile.publishPolicy.deadline_days).toBe(9);
    expect(await refreshJobs(id)).toEqual([]);

    const changed = {
      ...(await deps.core.exportProfile(id)).profile,
    };
    const proposal = {
      ...changed,
      widgets: { ...changed.widgets, pageSize: 4, showPhotos: false },
    };
    await deps.core.applyProfile(id, proposal, await deps.core.planProfile(id, proposal), lead);
    const jobs = await refreshJobs(id);
    expect(jobs.map((j) => j.product_id).toSorted()).toEqual(["p-set-a", "p-set-b"]);
    expect(jobs.every((j) => j.payload.refresh === "widget_settings_changed")).toBe(true);
    expect(jobs.find((j) => j.product_id === "p-set-b")?.review_id).toBe(newestPublished);

    // The same change again queues no duplicates.
    const again = { ...proposal, widgets: { ...proposal.widgets, pageSize: 6 } };
    await deps.core.applyProfile(id, again, await deps.core.planProfile(id, again), lead);
    expect(await refreshJobs(id)).toHaveLength(2);
  });

  it("queues refreshes when Config as Code changes the widget settings, and not for a dry run or other settings", async () => {
    const { id } = await w.tenant();
    await publish(id, "p-cac", 5);
    await closeAllJobs(id);
    const apply = async (resources: Record<string, unknown>, dryRun: boolean) => {
      const plan = await deps.configV1.diffConfigV1(id, patch(resources));
      return deps.configV1.applyConfigV1(id, lead, patch(resources), {
        dryRun,
        expectedRevision: plan.base_revision,
        planHash: plan.plan_hash,
      });
    };

    await apply({ widgets: { page_size: 25 } }, true);
    expect(await refreshJobs(id)).toEqual([]);
    await apply({ publish_policy: { deadline_days: 11 } }, false);
    expect(await refreshJobs(id)).toEqual([]);
    expect((await apply({ widgets: { page_size: 25 } }, false)).applied).toBe(true);
    expect((await refreshJobs(id)).map((j) => [j.product_id, j.payload.refresh])).toEqual([
      ["p-cac", "widget_settings_changed"],
    ]);
  });

  it("writes the published Q&A in the host payload, and drops erased Q&A from the next one", async () => {
    const { id } = await w.tenant();
    await publish(id, "p-e2e", 5);
    const question = await publishedQuestion(id, "p-e2e", "sam@example.com");
    await deps.qaAndAi.answerQuestion(
      id,
      question.id,
      { authorKind: "merchant", body: "Yes." },
      lead,
    );
    const written: WidgetBundle[] = [];
    const sync = createRatingSyncService({
      pool: w.pool,
      clock: w.clock,
      core: deps.core,
      writeWidgetMetafield: async ({ tenantId, productId }) => {
        written.push(await reads.productWidgetBundle(tenantId, productId, { mediaUrlFor }));
      },
    });

    await sync.drainOutbox(id);
    // Only the widget jobs are carried here, and all of them are closed.
    expect(
      (await w.core.outbox(id, { open: true })).filter(
        (j) => j.kind === "rewrite_widget_metafield",
      ),
    ).toEqual([]);
    expect(written.at(-1)?.qa).toMatchObject([
      { body: "Question about p-e2e?", answers: [{ authorKind: "merchant", body: "Yes." }] },
    ]);
    expect(written.at(-1)?.reviews).toHaveLength(1);

    await deps.qaAndAi.eraseQaForEmail(id, "sam@example.com");
    expect(await refreshJobs(id, "p-e2e")).toHaveLength(1);
    const before = written.length;
    await sync.drainOutbox(id);
    expect(written.length).toBe(before + 1);
    expect(written.at(-1)?.qa).toEqual([]);
    expect(JSON.stringify(written.at(-1))).not.toContain("Question about p-e2e?");
    // The refresh job is closed, so it cannot hold an erasure back.
    expect(await refreshJobs(id)).toEqual([]);
  });
});
