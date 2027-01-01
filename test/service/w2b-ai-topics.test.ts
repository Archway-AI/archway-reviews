import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPublicReadHandler } from "../../src/api/public-read.ts";
import { createPublicQaAndAiHandler } from "../../src/api/qa-and-ai.ts";
import { resolveEntitlements } from "../../src/domain/billing.ts";
import { INSIGHT_REFRESH } from "../../src/domain/ai-topics.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createQaAndAiService, type AiGenerationLimiter } from "../../src/service/qa-and-ai.ts";
import { createReviewCore, type ReviewCore } from "../../src/service/review-core.ts";
import { createReviewsWorkerRunner } from "../../src/service/worker-runner.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const productId = "prod-1";
const summary = {
  summaryText: "Buyers praise the quality; several say it runs small.",
  criticalThemes: ["Runs small"],
  positiveThemes: ["Quality"],
  modelId: "test-model",
};
const MINUTE = 60_000;

describe("Wave 2-B AI topics and background refresh", () => {
  let w: World;
  let budget: { allowed: boolean };
  const limiter: AiGenerationLimiter = () => ({ allowed: budget.allowed, retryAfterSec: 30 });
  let qa: ReturnType<typeof createQaAndAiService>;

  beforeAll(async () => {
    w = await createWorld();
    qa = createQaAndAiService({
      pool: w.pool,
      keyring,
      clock: w.clock,
      limitAiGeneration: limiter,
    });
  });
  afterAll(() => w.close());

  async function waitForLockWaiter(): Promise<void> {
    for (let attempt = 0; attempt < 250; attempt++) {
      const { rows } = await w.pool.query<{ n: number }>(
        `select count(*)::int as n from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()`,
      );
      if ((rows[0]?.n ?? 0) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("no backend ever waited on a lock");
  }

  async function review(tenantId: string, rating: number, body: string, product = productId) {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId: product },
        content: { rating, body },
      }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, "publish-" + reviewId);
    return reviewId;
  }

  async function seed(tenantId: string) {
    return {
      small: await review(tenantId, 2, "Runs small, I had to size up."),
      mixed: await review(tenantId, 4, "Great quality, but it runs small."),
      color: await review(tenantId, 5, "Lovely color and great quality."),
      comfy: await review(tenantId, 5, "Comfortable and the quality is superb."),
    };
  }

  const slugs = async (tenantId: string) =>
    (await qa.getProductTopics(tenantId, productId)).map((t) => [
      t.slug,
      t.sentiment,
      t.mentionCount,
    ]);

  it("counts keyword topics without a model, serves them as stale until the paced recount", async () => {
    budget = { allowed: true };
    const { id } = await w.tenant();
    const ids = await seed(id);
    expect(await qa.getProductTopics(id, productId)).toEqual([]);
    expect(await qa.refreshDueInsights(id, { provider: null })).toEqual({
      refreshed: [productId],
      modelCalls: 0,
      failed: 0,
      rateLimited: false,
    });
    expect(await slugs(id)).toEqual([
      ["quality", "positive", 3],
      ["runs-small", "mixed", 2],
      ["color", "positive", 1],
      ["comfort", "positive", 1],
    ]);
    const [, runsSmall] = await qa.getProductTopics(id, productId);
    expect(runsSmall?.sampleReviewIds.toSorted()).toEqual([ids.small, ids.mixed].toSorted());
    expect(runsSmall?.label).toBe("Runs small");
    // Nothing changed: a second pass makes no new save.
    expect((await qa.refreshDueInsights(id, { provider: null })).refreshed).toEqual([]);

    // One new review makes the stored topics stale. Readers keep the last set, marked stale.
    w.clock.advance(MINUTE);
    await review(id, 1, "Far too small and the quality is poor.");
    const stale = await qa.getProductTopics(id, productId);
    expect(stale.map((t) => [t.slug, t.stale])).toEqual([
      ["quality", true],
      ["runs-small", true],
      ["color", true],
      ["comfort", true],
    ]);
    // Delta 1 is below the threshold and the change is not yet quiet: wait.
    expect((await qa.refreshDueInsights(id, { provider: null })).refreshed).toEqual([]);
    // Quiet, but still inside the cooldown from the last refresh: wait.
    w.clock.advance(INSIGHT_REFRESH.quietMs + MINUTE);
    expect((await qa.refreshDueInsights(id, { provider: null })).refreshed).toEqual([]);
    w.clock.advance(INSIGHT_REFRESH.cooldownMs);
    expect((await qa.refreshDueInsights(id, { provider: null })).refreshed).toEqual([productId]);
    expect((await qa.getProductTopics(id, productId)).some((t) => t.stale)).toBe(false);
    expect(await slugs(id)).toEqual([
      // 3 of 4 quality mentions are 4-5 stars: the 75% bar for positive.
      ["quality", "positive", 4],
      ["runs-small", "negative", 3],
      ["color", "positive", 1],
      ["comfort", "positive", 1],
    ]);
  });

  it("ignores products with fewer than three published reviews", async () => {
    const { id } = await w.tenant();
    await review(id, 5, "Great quality.");
    await review(id, 1, "Runs small.");
    expect((await qa.refreshDueInsights(id, { provider: null })).refreshed).toEqual([]);
    expect(await qa.getProductTopics(id, productId)).toEqual([]);
  });

  it("saves model topics with the summary, with counts and sentiment from the ratings", async () => {
    budget = { allowed: true };
    const { id } = await w.tenant();
    await seed(id);
    let calls = 0;
    const result = await qa.refreshDueInsights(id, {
      provider: async (reviews) => {
        calls += 1;
        expect(reviews.map((r) => r.rating).toSorted()).toEqual([2, 4, 5, 5]);
        return {
          ...summary,
          topics: [
            // The model calls sizing positive. One of two mentions is 2 stars: the server says mixed.
            { label: "Sizing", keywords: ["runs small", "size up"], sentiment: "positive" },
            { label: "Build quality", keywords: ["quality"], sentiment: "positive" },
            { label: "Never mentioned", keywords: ["teleport"], sentiment: "positive" },
          ],
        };
      },
    });
    expect(result).toEqual({
      refreshed: [productId],
      modelCalls: 1,
      failed: 0,
      rateLimited: false,
    });
    expect(calls).toBe(1);
    expect(await qa.getProductAiSummary(id, productId)).toMatchObject({
      summaryText: summary.summaryText,
      criticalThemes: ["Runs small"],
    });
    expect(await slugs(id)).toEqual([
      ["build-quality", "positive", 3],
      // The keyword list's sizing complaint stays in next to the model's own sizing topic.
      ["runs-small", "mixed", 2],
      ["sizing", "mixed", 2],
    ]);
    // Both are fresh now: no second model call.
    expect((await qa.refreshDueInsights(id, { provider: async () => summary })).modelCalls).toBe(0);
  });

  it("falls back to the keyword lexicon when the model topics are unusable", async () => {
    budget = { allowed: true };
    const { id } = await w.tenant();
    await seed(id);
    await qa.refreshDueInsights(id, {
      provider: async () => ({ ...summary, topics: [{ label: "<b>Fit</b>", keywords: ["a|b"] }] }),
    });
    expect(await qa.getProductAiSummary(id, productId)).not.toBeNull();
    expect((await slugs(id)).map(([slug]) => slug)).toEqual([
      "quality",
      "runs-small",
      "color",
      "comfort",
    ]);
  });

  it("keeps the chips current when the AI budget refuses, and makes the call later", async () => {
    budget = { allowed: false };
    const { id } = await w.tenant();
    await seed(id);
    let calls = 0;
    const provider = async () => {
      calls += 1;
      return summary;
    };
    expect(await qa.refreshDueInsights(id, { provider })).toEqual({
      refreshed: [productId],
      modelCalls: 0,
      failed: 0,
      rateLimited: true,
    });
    expect(calls).toBe(0);
    expect(await qa.getProductAiSummary(id, productId)).toBeNull();
    expect((await slugs(id)).length).toBe(4);
    budget = { allowed: true };
    // The topics refresh just now starts the cooldown.
    expect((await qa.refreshDueInsights(id, { provider })).modelCalls).toBe(0);
    w.clock.advance(INSIGHT_REFRESH.cooldownMs + MINUTE);
    expect(await qa.refreshDueInsights(id, { provider })).toMatchObject({
      modelCalls: 1,
      failed: 0,
    });
    expect(calls).toBe(1);
    expect(await qa.getProductAiSummary(id, productId)).not.toBeNull();
  });

  it("stops at the per-pass model call cap", async () => {
    budget = { allowed: true };
    const { id } = await w.tenant();
    for (const product of ["p-a", "p-b", "p-c"]) {
      await review(id, 2, "Runs small.", product);
      await review(id, 5, "Great quality.", product);
      await review(id, 4, "Good quality.", product);
    }
    let calls = 0;
    const result = await qa.refreshDueInsights(id, {
      provider: async () => {
        calls += 1;
        return summary;
      },
      maxModelCalls: 2,
    });
    expect(calls).toBe(2);
    expect(result.modelCalls).toBe(2);
    // The third product still gets its topics.
    expect(result.refreshed.toSorted()).toEqual(["p-a", "p-b", "p-c"]);
  });

  it("backs off after a provider failure but still recounts the topics", async () => {
    budget = { allowed: true };
    const { id } = await w.tenant();
    await seed(id);
    let calls = 0;
    const failing = async (): Promise<typeof summary> => {
      calls += 1;
      throw new Error("provider down");
    };
    expect(await qa.refreshDueInsights(id, { provider: failing })).toMatchObject({
      modelCalls: 1,
      failed: 1,
      refreshed: [productId],
    });
    expect((await slugs(id)).length).toBe(4);
    const state = async () =>
      (
        await w.pool.query<{ failures: number; next: Date }>(
          `select failure_count as failures, next_attempt_at as next
             from product_ai_refresh_state where tenant_id = $1 and product_id = $2`,
          [id, productId],
        )
      ).rows[0];
    expect(await state()).toMatchObject({ failures: 1 });
    expect((await state())?.next.getTime()).toBe(
      w.clock.now().getTime() + INSIGHT_REFRESH.backoffBaseMs,
    );
    // Inside the backoff: the product is not a candidate.
    expect((await qa.refreshDueInsights(id, { provider: failing })).modelCalls).toBe(0);
    expect(calls).toBe(1);
    w.clock.advance(INSIGHT_REFRESH.cooldownMs + MINUTE);
    expect(await qa.refreshDueInsights(id, { provider: async () => summary })).toMatchObject({
      modelCalls: 1,
      failed: 0,
    });
    expect(await state()).toMatchObject({ failures: 0 });
  });

  it("serves topics publicly behind the qaAndAi entitlement and filters reviews by topic", async () => {
    const { id, publicKey } = await w.tenant();
    const ids = await seed(id);
    await qa.refreshDueInsights(id, { provider: null });
    const base = "https://reviews.example/v1/";
    const topicsUrl = base + "public/" + publicKey + "/products/prod-1/topics";
    const open = createPublicQaAndAiHandler({ pool: w.pool, qaAndAi: qa });
    const response = await open(new Request(topicsUrl));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { topics: Record<string, unknown>[] };
    expect(body.topics.map((t) => t.slug)).toEqual(["quality", "runs-small", "color", "comfort"]);
    expect(Object.keys(body.topics[0] ?? {}).toSorted()).toEqual([
      "label",
      "mentionCount",
      "sampleReviewIds",
      "sentiment",
      "slug",
    ]);
    const gated = createPublicQaAndAiHandler({
      pool: w.pool,
      qaAndAi: qa,
      getEntitlements: async () => resolveEntitlements({ planTier: "starter", status: "active" }),
    });
    expect((await gated(new Request(topicsUrl))).status).toBe(404);

    const read = createPublicReadHandler({ pool: w.pool });
    const page = async (topic: string) =>
      read(
        new Request(
          base + publicKey + "/products/prod-1/reviews?topic=" + encodeURIComponent(topic),
        ),
      );
    const filtered = await page("runs-small");
    expect(filtered.status).toBe(200);
    const json = (await filtered.json()) as {
      reviews: { id: string }[];
      topic: string;
      summary: { reviewCount?: number; count?: number };
    };
    expect(json.topic).toBe("runs-small");
    // The chip says 2, and the filtered list has the same 2 reviews.
    expect(json.reviews.map((r) => r.id).toSorted()).toEqual([ids.small, ids.mixed].toSorted());
    expect((await page("Runs Small")).status).toBe(400);
    const unknown = await page("battery-life");
    expect(unknown.status).toBe(200);
    expect(((await unknown.json()) as { reviews: unknown[] }).reviews).toEqual([]);
  });

  it("drops the product's topics when one of its reviews is erased", async () => {
    const { id } = await w.tenant();
    const ids = await seed(id);
    await qa.refreshDueInsights(id, { provider: null });
    const stored = async () =>
      Number(
        (
          await w.pool.query<{ n: string }>(
            "select count(*) as n from product_ai_topic where tenant_id = $1",
            [id],
          )
        ).rows[0]?.n,
      );
    expect(await stored()).toBe(4);
    await w.core.eraseReview(id, ids.small);
    // The input hash changed, so readers see no topics at once.
    expect(await qa.getProductTopics(id, productId)).toEqual([]);
    const open = await w.core.outbox(id, { open: true });
    await w.core.markOutboxDone(
      id,
      open.map((job) => job.id),
    );
    await w.core.finalizeErasure(id, ids.small);
    // Labels and samples may come from the erased text: finalizing deletes the rows.
    expect(await stored()).toBe(0);
    // A later pass rebuilds them from the reviews still published.
    w.clock.advance(INSIGHT_REFRESH.cooldownMs + MINUTE);
    expect((await qa.refreshDueInsights(id, { provider: null })).refreshed).toEqual([productId]);
    expect((await qa.getProductTopics(id, productId)).map((t) => t.slug)).toContain("quality");
  });

  it("locks the tenant before the AI rows when it finalizes an erasure, also during shop/redact", async () => {
    const { id } = await w.tenant();
    const ids = await seed(id);
    await qa.refreshDueInsights(id, { provider: null });
    await w.core.eraseReview(id, ids.small);
    const open = await w.core.outbox(id, { open: true });
    await w.core.markOutboxDone(
      id,
      open.map((job) => job.id),
    );
    await uninstall(id);
    expect(await w.core.requestTenantRedaction(id)).toBe(true);

    // The last step of shop/redact locks the tenant row, then deletes the AI rows.
    const redaction = await w.pool.connect();
    let finalized: Promise<void> | undefined;
    try {
      await redaction.query("begin");
      await redaction.query("select 1 from tenant where id = $1 for update", [id]);
      finalized = w.core.finalizeErasure(id, ids.small);
      await waitForLockWaiter();
      // The waiting finalization holds no AI row yet, so shop/redact takes them all: no deadlock.
      for (const table of ["product_ai_summary", "product_ai_refresh_state", "product_ai_topic"]) {
        await redaction.query(`select 1 from ${table} where tenant_id = $1 for update nowait`, [
          id,
        ]);
      }
      await redaction.query("rollback");
    } finally {
      await redaction.query("rollback").catch(() => {});
      redaction.release();
    }
    await finalized;
    const { rows } = await w.pool.query<{ scrubbed: boolean }>(
      "select scrubbed_at is not null as scrubbed from review where id = $1",
      [ids.small],
    );
    expect(rows[0]?.scrubbed).toBe(true);
  });

  it("keeps complaint chips when the model names no complaint", async () => {
    budget = { allowed: true };
    const { id } = await w.tenant();
    await review(id, 1, "Runs small and too tight.");
    await review(id, 2, "Too small, had to size up.");
    await review(id, 5, "Love the color.");
    await qa.refreshDueInsights(id, {
      provider: async () => ({
        ...summary,
        topics: [{ label: "Color", keywords: ["color"], sentiment: "positive" }],
      }),
    });
    expect(await slugs(id)).toEqual([
      ["runs-small", "negative", 2],
      ["color", "positive", 1],
    ]);
  });

  const uninstall = (tenantId: string) =>
    w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [tenantId, w.clock.now()]);

  it("calls no model and writes no topic or refresh state for an uninstalled tenant", async () => {
    budget = { allowed: true };
    const { id } = await w.tenant();
    await seed(id);
    await uninstall(id);
    let calls = 0;
    const provider = async () => {
      calls += 1;
      return summary;
    };
    expect(await qa.refreshDueInsights(id, { provider })).toEqual({
      refreshed: [],
      modelCalls: 0,
      failed: 0,
      rateLimited: false,
    });
    await expect(qa.generateProductSummary(id, productId, provider, lead)).rejects.toMatchObject({
      code: "illegal_transition",
    });
    expect(calls).toBe(0);
    const { rows } = await w.pool.query<{ topics: number; states: number; summaries: number }>(
      `select (select count(*)::int from product_ai_topic where tenant_id = $1) as topics,
              (select count(*)::int from product_ai_refresh_state where tenant_id = $1) as states,
              (select count(*)::int from product_ai_summary where tenant_id = $1) as summaries`,
      [id],
    );
    expect(rows[0]).toEqual({ topics: 0, states: 0, summaries: 0 });
  });

  it("saves nothing and queues nothing when the shop uninstalls during the model call", async () => {
    budget = { allowed: true };
    const { id } = await w.tenant();
    await seed(id);
    const counts = async () =>
      (
        await w.pool.query<{ topics: number; states: number; summaries: number; jobs: number }>(
          `select (select count(*)::int from product_ai_topic where tenant_id = $1) as topics,
                  (select count(*)::int from product_ai_refresh_state where tenant_id = $1) as states,
                  (select count(*)::int from product_ai_summary where tenant_id = $1) as summaries,
                  (select count(*)::int from outbox where tenant_id = $1) as jobs`,
          [id],
        )
      ).rows[0]!;
    const before = await counts();

    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calling: () => void = () => {};
    const called = new Promise<void>((resolve) => {
      calling = resolve;
    });
    const refreshing = qa.refreshDueInsights(id, {
      provider: async () => {
        calling();
        await gate;
        return summary;
      },
    });
    await called;
    await uninstall(id);
    release();

    expect(await refreshing).toEqual({
      refreshed: [],
      modelCalls: 1,
      failed: 0,
      rateLimited: false,
    });
    expect(await counts()).toEqual(before);
    expect(before).toMatchObject({ topics: 0, states: 0, summaries: 0 });
  });

  it("hides stored topics once the tenant is uninstalled", async () => {
    const { id } = await w.tenant();
    await seed(id);
    await qa.refreshDueInsights(id, { provider: null });
    expect(await qa.getProductTopics(id, productId)).toHaveLength(4);
    await uninstall(id);
    expect(await qa.getProductTopics(id, productId)).toEqual([]);
  });

  it("filters reviews by a topic only while the topic matches the published reviews", async () => {
    const { id, publicKey } = await w.tenant();
    const ids = await seed(id);
    await qa.refreshDueInsights(id, { provider: null });
    const read = createPublicReadHandler({ pool: w.pool });
    const filtered = async () => {
      const response = await read(
        new Request(
          "https://reviews.example/v1/" + publicKey + "/products/prod-1/reviews?topic=runs-small",
        ),
      );
      expect(response.status).toBe(200);
      return ((await response.json()) as { reviews: { id: string }[] }).reviews.map((r) => r.id);
    };
    expect((await filtered()).toSorted()).toEqual([ids.small, ids.mixed].toSorted());
    // A new published review makes the stored keywords stale until the next recount.
    await review(id, 1, "Runs small, sending it back.");
    expect(await filtered()).toEqual([]);
  });

  it("shop/redact removes topics, refresh state and every attribution table as reviews_app", async () => {
    const gone = await w.tenant();
    const kept = await w.tenant();
    for (const tenant of [gone, kept]) {
      await seed(tenant.id);
      await qa.refreshDueInsights(tenant.id, { provider: null });
      const now = w.clock.now();
      await w.pool.query(
        `insert into review_engagement_event
           (tenant_id, day, session_token_hash, product_id, kind, first_at, last_at, received_at)
         values ($1, $2::date, $3, 'prod-1', 'filter_used', $2, $2, $2)`,
        [tenant.id, now, "a".repeat(64)],
      );
      await w.pool.query(
        `insert into review_attributed_order (tenant_id, order_id, ordered_at, matched_by, influenced,
           influenced_revenue_cents, currency_code, product_ids, attributed_at)
         values ($1, 'order-9', $2, 'session_attribute', true, 1200, 'USD', '{prod-1}', $2)`,
        [tenant.id, now],
      );
      await w.pool.query(
        `insert into review_attribution_daily_rollup (tenant_id, day, influenced_orders, refreshed_at)
         values ($1, $2::date, 1, $2)`,
        [tenant.id, now],
      );
      await w.pool.query(
        "insert into attribution_rollup_state (tenant_id, watermark_at) values ($1, $2)",
        [tenant.id, now],
      );
    }
    const tables = [
      "product_ai_topic",
      "product_ai_refresh_state",
      "review_engagement_event",
      "review_attributed_order",
      "review_attribution_daily_rollup",
      "attribution_rollup_state",
    ];
    const counts = async (tenantId: string) => {
      const out: Record<string, number> = {};
      for (const table of tables) {
        const { rows } = await w.pool.query<{ n: string }>(
          `select count(*) as n from ${table} where tenant_id = $1`,
          [tenantId],
        );
        out[table] = Number(rows[0]?.n);
      }
      return out;
    };
    expect(Object.values(await counts(gone.id)).every((n) => n > 0)).toBe(true);
    const app = await reviewsAppPool(w.pool);
    try {
      const appCore: ReviewCore = createReviewCore({ pool: app, clock: w.clock, keyring });
      await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
        gone.id,
        w.clock.now(),
      ]);
      expect(await w.core.requestTenantRedaction(gone.id)).toBe(true);
      expect(
        await appCore.processTenantRedaction(gone.id, {
          drainCacheInvalidations: async () => {
            const open = await appCore.outbox(gone.id, { open: true });
            await appCore.markOutboxDone(
              gone.id,
              open.map((job) => job.id),
            );
          },
        }),
      ).toMatchObject({ completed: true });
    } finally {
      await app.end();
    }
    expect(Object.values(await counts(gone.id))).toEqual(tables.map(() => 0));
    expect(Object.values(await counts(kept.id)).every((n) => n > 0)).toBe(true);
  });

  it("worker ticks share one model call budget and purge attribution once a day", async () => {
    const solo = await createWorld();
    try {
      const tenants = [await solo.tenant(), await solo.tenant(), await solo.tenant()];
      const budgets: number[] = [];
      const rollups: string[] = [];
      const purges: string[] = [];
      let failFirst = true;
      const runner = createReviewsWorkerRunner({
        pool: solo.pool,
        clock: solo.clock,
        core: solo.core,
        cro: { refreshDailyRollups: async () => ({ upsertedRows: 0 }) },
        requests: null,
        aiModelCallsPerTick: 2,
        aiInsights: {
          refreshDue: async (_tenantId, { maxModelCalls }) => {
            budgets.push(maxModelCalls);
            if (failFirst) {
              failFirst = false;
              throw new Error("model down");
            }
            return { refreshed: 1, modelCalls: Math.min(1, maxModelCalls) };
          },
        },
        attribution: {
          refreshDailyRollups: async (tenantId) => rollups.push(tenantId),
          purgeExpired: async (tenantId) => purges.push(tenantId),
        },
      });
      const first = await runner.runTick();
      // One failure does not stop the other tenants or the attribution stages.
      expect(first).toMatchObject({ errors: 1, aiInsightsRefreshed: 2, aiModelCalls: 2 });
      expect(budgets).toEqual([2, 2, 1]);
      expect(rollups.toSorted()).toEqual(tenants.map((t) => t.id).toSorted());
      expect(purges).toHaveLength(3);
      budgets.length = 0;
      await runner.runTick();
      // A new tick has a fresh budget. The purge waits for the next UTC day.
      expect(budgets).toEqual([2, 1, 0]);
      expect(rollups).toHaveLength(6);
      expect(purges).toHaveLength(3);
      solo.clock.advance(24 * 60 * MINUTE);
      await runner.runTick();
      expect(purges).toHaveLength(6);
    } finally {
      await solo.close();
    }
  });

  it("forces RLS on the new tables so the app role sees only its tenant", async () => {
    const { rows } = await w.pool.query<{ name: string; rls: boolean; forced: boolean }>(
      `select relname as name, relrowsecurity as rls, relforcerowsecurity as forced
         from pg_class
        where relname = any($1) order by relname`,
      [
        [
          "product_ai_refresh_state",
          "product_ai_topic",
          "review_attributed_order",
          "review_attribution_daily_rollup",
          "review_engagement_event",
        ],
      ],
    );
    expect(rows).toHaveLength(5);
    for (const row of rows) expect(row).toMatchObject({ rls: true, forced: true });
    const one = await w.tenant();
    const other = await w.tenant();
    await seed(one.id);
    await qa.refreshDueInsights(one.id, { provider: null });
    const app = await reviewsAppPool(w.pool);
    try {
      const appQa = createQaAndAiService({ pool: app, keyring, clock: w.clock });
      expect((await appQa.getProductTopics(one.id, productId)).length).toBe(4);
      expect(await appQa.getProductTopics(other.id, productId)).toEqual([]);
      const client = await app.connect();
      try {
        // No tenant setting: the policy hides every row even without a predicate.
        expect(
          (await client.query("select count(*)::int as n from product_ai_topic")).rows[0],
        ).toEqual({
          n: 0,
        });
        await expect(
          client.query("update review_attributed_order set influenced = false"),
        ).rejects.toThrow(/permission denied/);
      } finally {
        client.release();
      }
    } finally {
      await app.end();
    }
  });
});
