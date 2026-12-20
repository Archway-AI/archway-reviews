import { readFileSync } from "node:fs";
import type { request as httpsRequest } from "node:https";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createMcpHttpHandler, createReviewsMcpServer } from "../../src/api/mcp.ts";
import { createAdminQaAndAiHandler } from "../../src/api/qa-and-ai.ts";
import {
  createRateWindows,
  keyedRateLimiterAll,
  type RateWindow,
  type SharedRateLimit,
} from "../../src/api/rate-limit.ts";
import type { Actor } from "../../src/domain/actor.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import {
  AiProviderError,
  createOpenAiAiProviders,
  createPinnedAiFetch,
} from "../../src/service/ai-providers.ts";
import { createQaAndAiService, type SummarizeProvider } from "../../src/service/qa-and-ai.ts";
import { agent, createWorld, lead, moderator, reviewInput, type World } from "../support/world.ts";

const productId = "prod-ai";
const summary = {
  summaryText: "Customers like the shape but some find the cup too small.",
  criticalThemes: ["Too small"],
  positiveThemes: ["Good shape"],
  modelId: "test-model",
};

const leadB: Extract<Actor, { kind: "person" }> = { ...lead, id: "person-lead-b" };
const leadOf = (name: string): Extract<Actor, { kind: "person" }> => ({
  ...lead,
  id: `person-lead-${name}`,
});

function counting(): { provider: SummarizeProvider; calls: () => number } {
  let calls = 0;
  return {
    provider: async () => {
      const call = ++calls;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { ...summary, modelId: `test-model-${call}` };
    },
    calls: () => calls,
  };
}

function held(...heldCalls: number[]) {
  let calls = 0;
  const releases = new Map<number, () => void>();
  const failures = new Map<number, () => void>();
  const gates = new Map(
    heldCalls.map((call) => [
      call,
      new Promise<void>((resolve, reject) => {
        releases.set(call, resolve);
        failures.set(call, () => reject(new AiProviderError("transport_failed")));
      }),
    ]),
  );
  const provider: SummarizeProvider = async () => {
    const call = ++calls;
    await gates.get(call);
    return { ...summary, modelId: `test-model-${call}` };
  };
  return {
    provider,
    calls: () => calls,
    release: (call: number) => releases.get(call)?.(),
    fail: (call: number) => failures.get(call)?.(),
  };
}

function inProcessSharedRateLimit(now: () => number): SharedRateLimit {
  const decide = createRateWindows(now);
  return Object.assign(
    async (scope: string, key: string, limitPerMinute: number, window: RateWindow = "exact") =>
      decide([{ scope, key, limitPerMinute, window }]),
    { checkAll: async (checks: Parameters<SharedRateLimit["checkAll"]>[0]) => decide(checks) },
  );
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

function countedSharedRateLimit(now: () => number) {
  const shared = inProcessSharedRateLimit(now);
  let checks = 0;
  const limit: SharedRateLimit = Object.assign(
    (...args: Parameters<SharedRateLimit>) => shared(...args),
    {
      checkAll: (requested: Parameters<SharedRateLimit["checkAll"]>[0]) => {
        checks++;
        return shared.checkAll(requested);
      },
    },
  );
  return { limit, checks: () => checks };
}

/** A pool whose first summary write waits until released, after its freshness check ran. */
function holdingFirstSummaryWrite(pool: pg.Pool) {
  let holding = false;
  let reach!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  const connect = async () => {
    const client = await pool.connect();
    return new Proxy(client, {
      get(target, prop) {
        if (prop === "query") {
          return async (text: string, values?: unknown[]) => {
            if (!holding && text.trimStart().startsWith("insert into product_ai_summary")) {
              holding = true;
              reach();
              await released;
            }
            return target.query(text, values);
          };
        }
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  return { pool: { connect } as unknown as pg.Pool, reached, release };
}

/**
 * A pool that holds the commit of the next transaction whose summary read comes back empty, or
 * whose summary read finds a row too when asked. It counts summary reads per tenant and product.
 */
function holdingSummaryReads(pool: pg.Pool) {
  let next: { reach: () => void; released: Promise<void>; found: boolean } | undefined;
  const reads = new Map<string, number>();
  const hold = ({ found = false } = {}) => {
    let reach!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    next = { reach, released, found };
    return { reached, release };
  };
  const connect = async () => {
    const client = await pool.connect();
    let waiting: typeof next;
    return new Proxy(client, {
      get(target, prop) {
        if (prop === "query") {
          return async (text: string, values?: unknown[]) => {
            if (waiting && text === "commit") {
              const { reach, released } = waiting;
              waiting = undefined;
              reach();
              await released;
            }
            const result = await target.query(text, values);
            if (/from product_ai_summary where/.test(text)) {
              const read = `${String(values?.[0])}\n${String(values?.[1])}`;
              reads.set(read, (reads.get(read) ?? 0) + 1);
              if (next && (next.found || result.rowCount === 0)) {
                waiting = next;
                next = undefined;
              }
            }
            return result;
          };
        }
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  return {
    pool: { connect } as unknown as pg.Pool,
    hold,
    reads: (tenant: string, product: string) => reads.get(`${tenant}\n${product}`) ?? 0,
  };
}

describe("AI summary cache, single flight and budget", () => {
  let w: World;
  const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function publishReview(tenant: string, product: string, rating: number) {
    const { reviewId } = await w.core.submitReview(
      tenant,
      reviewInput({
        subject: { kind: "product", productId: product },
        content: { rating, body: `Review at ${rating} stars` },
      }),
    );
    await w.decide(tenant, reviewId, { action: "publish" }, lead, `publish-${reviewId}`);
    return reviewId;
  }

  async function tenantWithReviews(ratings: readonly number[], products = [productId]) {
    const { id } = await w.tenant();
    for (const product of products) {
      for (const rating of ratings) await publishReview(id, product, rating);
    }
    return id;
  }

  it("refuses agents and lets only a lead force a fresh summary", async () => {
    const qa = createQaAndAiService({ pool: w.pool, keyring, clock: w.clock });
    const tenant = await tenantWithReviews([1, 3, 5]);
    const { provider } = counting();
    await expect(
      qa.generateProductSummary(tenant, productId, provider, agent),
    ).rejects.toMatchObject({ code: "actor_not_allowed" });
    await expect(
      qa.generateProductSummary(tenant, productId, provider, moderator, { force: true }),
    ).rejects.toMatchObject({ code: "actor_not_allowed" });
  });

  it("shares one completion between concurrent calls and reuses a current summary", async () => {
    const qa = createQaAndAiService({ pool: w.pool, keyring, clock: w.clock });
    const tenant = await tenantWithReviews([1, 3, 5]);
    const { provider, calls } = counting();
    const [a, b] = await Promise.all([
      qa.generateProductSummary(tenant, productId, provider, lead),
      qa.generateProductSummary(tenant, productId, provider, moderator),
    ]);
    expect(calls()).toBe(1);
    expect(a.inputHash).toBe(b.inputHash);
    await qa.generateProductSummary(tenant, productId, provider, moderator);
    expect(calls()).toBe(1);
    await qa.generateProductSummary(tenant, productId, provider, lead, { force: true });
    expect(calls()).toBe(2);
  });

  function budgeted(
    actorLimit: number,
    tenantLimit: number,
    {
      now = () => w.clock.now().getTime(),
      shared,
      pool = w.pool,
    }: { now?: () => number; shared?: SharedRateLimit; pool?: pg.Pool } = {},
  ) {
    const limitAiGeneration = keyedRateLimiterAll(
      [
        { scope: "ai-generation-actor", limitPerMinute: actorLimit },
        { scope: "ai-generation-tenant", limitPerMinute: tenantLimit },
      ],
      shared,
      now,
    );
    return createQaAndAiService({
      pool,
      keyring,
      clock: w.clock,
      ...(limitAiGeneration ? { limitAiGeneration } : {}),
    });
  }

  it("lets a forced refresh call the model even while a cached read is in flight", async () => {
    const qa = createQaAndAiService({ pool: w.pool, keyring, clock: w.clock });
    const tenant = await tenantWithReviews([1, 3, 5]);
    const { provider, calls } = counting();
    await qa.generateProductSummary(tenant, productId, provider, lead);
    const [cached, forced] = await Promise.all([
      qa.generateProductSummary(tenant, productId, provider, moderator),
      qa.generateProductSummary(tenant, productId, provider, lead, { force: true }),
    ]);
    expect(calls()).toBe(2);
    expect(cached.modelId).toBe("test-model-1");
    expect(forced.modelId).toBe("test-model-2");
    expect((await qa.getProductAiSummary(tenant, productId))?.modelId).toBe("test-model-2");
  });

  it("keeps one lead's refusal from failing another lead in the same flight", async () => {
    const qa = budgeted(1, 10);
    const tenant = await tenantWithReviews([1, 3, 5]);
    const { provider, calls } = counting();
    await qa.generateProductSummary(tenant, productId, provider, lead, { force: true });
    const [a, b] = await Promise.allSettled([
      qa.generateProductSummary(tenant, productId, provider, lead, { force: true }),
      qa.generateProductSummary(tenant, productId, provider, leadB, { force: true }),
    ]);
    expect(a).toMatchObject({ status: "rejected", reason: { code: "rate_limited" } });
    expect(b).toMatchObject({ status: "fulfilled", value: { modelId: "test-model-2" } });
    expect(calls()).toBe(2);
  });

  it("serves a cached summary without spending an exhausted budget", async () => {
    const qa = budgeted(1, 1);
    const tenant = await tenantWithReviews([1, 3, 5]);
    const { provider, calls } = counting();
    await qa.generateProductSummary(tenant, productId, provider, lead);
    await expect(
      qa.generateProductSummary(tenant, productId, provider, lead, { force: true }),
    ).rejects.toMatchObject({ code: "rate_limited" });
    await qa.generateProductSummary(tenant, productId, provider, moderator);
    expect(calls()).toBe(1);
  });

  it("caps two leads in one tenant by the tenant total", async () => {
    const qa = budgeted(1, 1);
    const tenant = await tenantWithReviews([1, 3, 5]);
    const { provider, calls } = counting();
    await qa.generateProductSummary(tenant, productId, provider, lead, { force: true });
    await expect(
      qa.generateProductSummary(tenant, productId, provider, leadB, { force: true }),
    ).rejects.toMatchObject({ code: "rate_limited" });
    expect(calls()).toBe(1);
  });

  it("charges the tenant total only after the actor's own allowance passes", async () => {
    const qa = budgeted(1, 2);
    const tenant = await tenantWithReviews([1, 3, 5]);
    const { provider, calls } = counting();
    await qa.generateProductSummary(tenant, productId, provider, lead, { force: true });
    await expect(
      qa.generateProductSummary(tenant, productId, provider, lead, { force: true }),
    ).rejects.toMatchObject({ code: "rate_limited" });
    await qa.generateProductSummary(tenant, productId, provider, leadB, { force: true });
    await expect(
      qa.generateProductSummary(tenant, productId, provider, leadB, { force: true }),
    ).rejects.toMatchObject({ code: "rate_limited" });
    expect(calls()).toBe(2);
  });

  it("gives a second tenant its own full allowance", async () => {
    const qa = budgeted(1, 1);
    const first = await tenantWithReviews([1, 3, 5]);
    const second = await tenantWithReviews([1, 3, 5]);
    const { provider, calls } = counting();
    await qa.generateProductSummary(first, productId, provider, lead, { force: true });
    await expect(
      qa.generateProductSummary(first, productId, provider, leadB, { force: true }),
    ).rejects.toMatchObject({ code: "rate_limited" });
    await qa.generateProductSummary(second, productId, provider, lead, { force: true });
    await qa.generateProductSummary(second, productId, provider, leadB, {
      force: false,
    });
    expect(calls()).toBe(2);
  });

  it("charges a joined generation once, so the joining actor keeps its allowance", async () => {
    const qa = budgeted(1, 8);
    const tenant = await tenantWithReviews([1, 3, 5]);
    const { provider, calls, release } = held(1);
    const first = qa.generateProductSummary(tenant, productId, provider, lead);
    await vi.waitFor(() => expect(calls()).toBe(1));
    const second = qa.generateProductSummary(tenant, productId, provider, leadB);
    await settle();
    release(1);
    expect((await first).modelId).toBe("test-model-1");
    expect((await second).modelId).toBe("test-model-1");
    const forced = await qa.generateProductSummary(tenant, productId, provider, leadB, {
      force: true,
    });
    expect(forced.modelId).toBe("test-model-2");
    expect(calls()).toBe(2);
  });

  it("charges a joined generation once against the tenant total", async () => {
    const qa = budgeted(8, 2);
    const tenant = await tenantWithReviews([1, 3, 5]);
    const { provider, calls, release } = held(1);
    const first = qa.generateProductSummary(tenant, productId, provider, lead);
    await vi.waitFor(() => expect(calls()).toBe(1));
    const second = qa.generateProductSummary(tenant, productId, provider, moderator);
    await settle();
    release(1);
    expect((await first).modelId).toBe("test-model-1");
    expect((await second).modelId).toBe("test-model-1");
    const forced = await qa.generateProductSummary(tenant, productId, provider, leadOf("c"), {
      force: true,
    });
    expect(forced.modelId).toBe("test-model-2");
    expect(calls()).toBe(2);
  });

  it("keeps a refused caller's reservation from blocking an eligible caller", async () => {
    const shared = inProcessSharedRateLimit(() => w.clock.now().getTime());
    let asked = 0;
    let answer: (() => void) | undefined;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const slow: SharedRateLimit = Object.assign(
      (...args: Parameters<SharedRateLimit>) => shared(...args),
      {
        checkAll: async (checks: Parameters<SharedRateLimit["checkAll"]>[0]) => {
          if (++asked === 2) await answered;
          return shared.checkAll(checks);
        },
      },
    );
    const qa = budgeted(1, 10, { shared: slow });
    const tenant = await tenantWithReviews([1, 3, 5], [productId, "prod-other"]);
    const { provider, calls } = counting();
    await qa.generateProductSummary(tenant, "prod-other", provider, lead);
    const refused = qa
      .generateProductSummary(tenant, productId, provider, lead)
      .catch((error: unknown) => error);
    await vi.waitFor(() => expect(asked).toBe(2));
    const admitted = qa.generateProductSummary(tenant, productId, provider, leadB);
    await settle();
    answer?.();
    expect(await refused).toMatchObject({ code: "rate_limited" });
    expect((await admitted).modelId).toBe("test-model-2");
    expect(asked).toBe(3);
    expect(calls()).toBe(2);
  });

  it.each(["local counters", "a shared limiter"])(
    "charges neither window when the other refuses, with %s",
    async (mode) => {
      let time = Date.parse("2026-12-01T09:00:00.000Z");
      const now = () => time;
      const qa = budgeted(1, 2, {
        now,
        ...(mode === "a shared limiter" ? { shared: inProcessSharedRateLimit(now) } : {}),
      });
      const tenant = await tenantWithReviews([1, 3, 5]);
      const { provider, calls } = counting();
      const generate = (name: string) =>
        qa.generateProductSummary(tenant, productId, provider, leadOf(name), { force: true });
      await generate("a");
      await expect(generate("a")).rejects.toMatchObject({ code: "rate_limited" });
      await generate("b");
      time += 61_000;
      await generate("c");
      await expect(generate("d")).rejects.toMatchObject({ code: "rate_limited" });
      time += 31_000;
      await generate("d");
      expect(calls()).toBe(4);
    },
  );

  it("keeps a completed forced refresh when an earlier generation finishes later", async () => {
    const qa = createQaAndAiService({ pool: w.pool, keyring, clock: w.clock });
    const tenant = await tenantWithReviews([1, 3, 5]);
    const { provider, calls, release } = held(1);
    const normal = qa.generateProductSummary(tenant, productId, provider, moderator);
    await vi.waitFor(() => expect(calls()).toBe(1));
    const forced = await qa.generateProductSummary(tenant, productId, provider, lead, {
      force: true,
    });
    expect(forced.modelId).toBe("test-model-2");
    release(1);
    await normal;
    expect((await qa.getProductAiSummary(tenant, productId))?.modelId).toBe("test-model-2");
    expect(calls()).toBe(2);
  });

  it("keeps a forced refresh that finishes after an earlier generation", async () => {
    const qa = createQaAndAiService({ pool: w.pool, keyring, clock: w.clock });
    const tenant = await tenantWithReviews([1, 3, 5]);
    const { provider, calls, release } = held(2);
    const normal = qa.generateProductSummary(tenant, productId, provider, moderator);
    await vi.waitFor(() => expect(calls()).toBe(1));
    const forced = qa.generateProductSummary(tenant, productId, provider, lead, { force: true });
    await vi.waitFor(() => expect(calls()).toBe(2));
    expect((await normal).modelId).toBe("test-model-1");
    release(2);
    expect((await forced).modelId).toBe("test-model-2");
    expect((await qa.getProductAiSummary(tenant, productId))?.modelId).toBe("test-model-2");
    expect(calls()).toBe(2);
  });

  it("keeps an admitted generation joinable when a forced refresh is refused", async () => {
    const qa = budgeted(1, 10);
    const tenant = await tenantWithReviews([1, 3, 5], [productId, "prod-other"]);
    const { provider, calls, release } = held(2);
    await qa.generateProductSummary(tenant, "prod-other", provider, lead);
    const first = qa.generateProductSummary(tenant, productId, provider, moderator);
    await vi.waitFor(() => expect(calls()).toBe(2));
    await expect(
      qa.generateProductSummary(tenant, productId, provider, lead, { force: true }),
    ).rejects.toMatchObject({ code: "rate_limited" });
    const second = qa.generateProductSummary(tenant, productId, provider, leadB);
    await settle();
    release(2);
    expect((await first).modelId).toBe("test-model-2");
    expect((await second).modelId).toBe("test-model-2");
    expect(calls()).toBe(2);
  });

  const workers = () => [
    createQaAndAiService({ pool: w.pool, keyring, clock: w.clock }),
    createQaAndAiService({ pool: w.pool, keyring, clock: w.clock }),
  ];

  describe("with two workers on one database", () => {
    it("keeps a forced refresh when an earlier call on another worker finishes later", async () => {
      const [first, second] = workers();
      const tenant = await tenantWithReviews([1, 3, 5]);
      const { provider, calls, release } = held(1);
      const normal = first!.generateProductSummary(tenant, productId, provider, moderator);
      await vi.waitFor(() => expect(calls()).toBe(1));
      const forced = await second!.generateProductSummary(tenant, productId, provider, lead, {
        force: true,
      });
      expect(forced.modelId).toBe("test-model-2");
      release(1);
      expect((await normal).modelId).toBe("test-model-1");
      expect((await first!.getProductAiSummary(tenant, productId))?.modelId).toBe("test-model-2");
      expect(
        (await first!.generateProductSummary(tenant, productId, provider, moderator)).modelId,
      ).toBe("test-model-2");
      expect(calls()).toBe(2);
    });

    it("keeps a forced refresh on another worker that finishes after an earlier call", async () => {
      const [first, second] = workers();
      const tenant = await tenantWithReviews([1, 3, 5]);
      const { provider, calls, release } = held(2);
      const normal = first!.generateProductSummary(tenant, productId, provider, moderator);
      await vi.waitFor(() => expect(calls()).toBe(1));
      const forced = second!.generateProductSummary(tenant, productId, provider, lead, {
        force: true,
      });
      await vi.waitFor(() => expect(calls()).toBe(2));
      expect((await normal).modelId).toBe("test-model-1");
      release(2);
      expect((await forced).modelId).toBe("test-model-2");
      expect((await first!.getProductAiSummary(tenant, productId))?.modelId).toBe("test-model-2");
      expect(calls()).toBe(2);
    });

    it("saves an earlier call when a forced refresh on another worker fails", async () => {
      const [first, second] = workers();
      const tenant = await tenantWithReviews([1, 3, 5]);
      const { provider, calls, release, fail } = held(1, 2);
      const normal = first!.generateProductSummary(tenant, productId, provider, moderator);
      await vi.waitFor(() => expect(calls()).toBe(1));
      const forced = second!.generateProductSummary(tenant, productId, provider, lead, {
        force: true,
      });
      await vi.waitFor(() => expect(calls()).toBe(2));
      fail(2);
      await expect(forced).rejects.toMatchObject({ code: "transport_failed" });
      release(1);
      expect((await normal).modelId).toBe("test-model-1");
      expect((await second!.getProductAiSummary(tenant, productId))?.modelId).toBe("test-model-1");
      expect(calls()).toBe(2);
    });
  });

  it.each([
    ["normal", false],
    ["forced", true],
  ])(
    "answers 409 stale_revision when reviews change under a call and a %s call saves first",
    async (_label, force) => {
      const qa = createQaAndAiService({ pool: w.pool, keyring, clock: w.clock });
      const tenantId = await tenantWithReviews([1, 3, 5]);
      const { provider, calls, release } = held(1);
      const http = createAdminQaAndAiHandler({
        qaAndAi: qa,
        summarizeProvider: provider,
        authenticate: async () => ({ tenantId, actor: moderator }),
      });
      const first = http(
        new Request(`https://reviews.example.org/v1/admin/ai/products/${productId}/summary`, {
          method: "POST",
          body: JSON.stringify({}),
        }),
      );
      await vi.waitFor(() => expect(calls()).toBe(1));
      await publishReview(tenantId, productId, 4);
      const second = await qa.generateProductSummary(tenantId, productId, provider, lead, {
        force,
      });
      expect(second).toMatchObject({ modelId: "test-model-2", sourceReviewCount: 4 });
      release(1);
      const response = await first;
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: "stale_revision" });
      expect(await qa.getProductAiSummary(tenantId, productId)).toMatchObject({
        modelId: "test-model-2",
        sourceReviewCount: 4,
      });
    },
  );

  it.each([
    ["normal", false],
    ["forced", true],
  ])(
    "answers 409 stale_revision when a %s call saves while an older call waits to write",
    async (_label, force) => {
      const write = holdingFirstSummaryWrite(w.pool);
      const qa = createQaAndAiService({ pool: write.pool, keyring, clock: w.clock });
      const tenantId = await tenantWithReviews([1, 3, 5]);
      const { provider } = counting();
      const http = createAdminQaAndAiHandler({
        qaAndAi: qa,
        summarizeProvider: provider,
        authenticate: async () => ({ tenantId, actor: moderator }),
      });
      const first = http(
        new Request(`https://reviews.example.org/v1/admin/ai/products/${productId}/summary`, {
          method: "POST",
          body: JSON.stringify({}),
        }),
      );
      await write.reached;
      await publishReview(tenantId, productId, 4);
      const second = await qa.generateProductSummary(tenantId, productId, provider, lead, {
        force,
      });
      expect(second).toMatchObject({ modelId: "test-model-2", sourceReviewCount: 4 });
      write.release();
      const response = await first;
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: "stale_revision" });
      expect(await qa.getProductAiSummary(tenantId, productId)).toMatchObject({
        modelId: "test-model-2",
        sourceReviewCount: 4,
      });
    },
  );

  it("replaces a later summary of reviews that are no longer published", async () => {
    const qa = createQaAndAiService({ pool: w.pool, keyring, clock: w.clock });
    const tenant = await tenantWithReviews([1, 3, 5]);
    const { provider, calls, release } = held(1);
    const earlier = qa.generateProductSummary(tenant, productId, provider, moderator);
    await vi.waitFor(() => expect(calls()).toBe(1));
    const fourth = await publishReview(tenant, productId, 4);
    await qa.generateProductSummary(tenant, productId, provider, lead);
    await w.decide(
      tenant,
      fourth,
      { action: "unpublish", reason: "unrelated", evidence: { kind: "span", quote: "stars" } },
      lead,
      `unpublish-${fourth}`,
    );
    expect(await qa.getProductAiSummary(tenant, productId)).toBeNull();
    release(1);
    expect((await earlier).modelId).toBe("test-model-1");
    expect(await qa.getProductAiSummary(tenant, productId)).toMatchObject({
      modelId: "test-model-1",
      sourceReviewCount: 3,
    });
  });

  describe.each([2, 3])("with tenant limit %i", (tenantLimit) => {
    it.each([
      ["a forced refresh fails while a normal call runs", 2, 1],
      ["a normal call fails while a forced refresh runs", 1, 2],
    ])(
      "lets a new reader join the surviving call for free when %s",
      async (_label, failing, surviving) => {
        const { limit, checks } = countedSharedRateLimit(() => w.clock.now().getTime());
        const qa = budgeted(8, tenantLimit, { shared: limit });
        const tenant = await tenantWithReviews([1, 3, 5]);
        const { provider, calls, release, fail } = held(1, 2);
        const normal = qa.generateProductSummary(tenant, productId, provider, moderator);
        await vi.waitFor(() => expect(calls()).toBe(1));
        const forced = qa.generateProductSummary(tenant, productId, provider, lead, {
          force: true,
        });
        await vi.waitFor(() => expect(calls()).toBe(2));
        const [failed, survivor] = failing === 1 ? [normal, forced] : [forced, normal];
        fail(failing);
        await expect(failed).rejects.toMatchObject({ code: "transport_failed" });
        const reader = qa.generateProductSummary(tenant, productId, provider, leadB);
        await settle();
        release(surviving);
        expect((await survivor).modelId).toBe(`test-model-${surviving}`);
        expect((await reader).modelId).toBe(`test-model-${surviving}`);
        expect(checks()).toBe(2);
        expect(calls()).toBe(2);
        expect((await qa.getProductAiSummary(tenant, productId))?.modelId).toBe(
          `test-model-${surviving}`,
        );
      },
    );

    it.each([
      ["a forced refresh fails while a normal call runs", 2, 1],
      ["a normal call fails while a forced refresh runs", 1, 2],
    ])(
      "serves the surviving call's summary for free when %s and it settles during a new reader's cache miss",
      async (_label, failing, surviving) => {
        const { limit, checks } = countedSharedRateLimit(() => w.clock.now().getTime());
        const reads = holdingSummaryReads(w.pool);
        const qa = budgeted(8, tenantLimit, { shared: limit, pool: reads.pool });
        const tenant = await tenantWithReviews([1, 3, 5]);
        const { provider, calls, release, fail } = held(1, 2);
        const normal = qa.generateProductSummary(tenant, productId, provider, moderator);
        await vi.waitFor(() => expect(calls()).toBe(1));
        const forced = qa.generateProductSummary(tenant, productId, provider, lead, {
          force: true,
        });
        await vi.waitFor(() => expect(calls()).toBe(2));
        const [failed, survivor] = failing === 1 ? [normal, forced] : [forced, normal];
        fail(failing);
        await expect(failed).rejects.toMatchObject({ code: "transport_failed" });
        const read = reads.hold();
        const reader = qa.generateProductSummary(tenant, productId, provider, leadB);
        await read.reached;
        release(surviving);
        expect((await survivor).modelId).toBe(`test-model-${surviving}`);
        read.release();
        expect((await reader).modelId).toBe(`test-model-${surviving}`);
        expect(checks()).toBe(2);
        expect(calls()).toBe(2);
        expect((await qa.getProductAiSummary(tenant, productId))?.modelId).toBe(
          `test-model-${surviving}`,
        );
      },
    );
  });

  it.each([
    ["a forced refresh fails while a normal call runs", 2, 1],
    ["a normal call fails while a forced refresh runs", 1, 2],
  ])(
    "serves a summary saved during a reader's cache miss when %s and a later forced refresh fails",
    async (_label, failing, surviving) => {
      const { limit, checks } = countedSharedRateLimit(() => w.clock.now().getTime());
      const reads = holdingSummaryReads(w.pool);
      const qa = budgeted(8, 3, { shared: limit, pool: reads.pool });
      const tenant = await tenantWithReviews([1, 3, 5]);
      const { provider, calls, release, fail } = held(1, 2, 3);
      const normal = qa.generateProductSummary(tenant, productId, provider, moderator);
      await vi.waitFor(() => expect(calls()).toBe(1));
      const forced = qa.generateProductSummary(tenant, productId, provider, lead, { force: true });
      await vi.waitFor(() => expect(calls()).toBe(2));
      const [failed, survivor] = failing === 1 ? [normal, forced] : [forced, normal];
      fail(failing);
      await expect(failed).rejects.toMatchObject({ code: "transport_failed" });
      const read = reads.hold();
      const reader = qa.generateProductSummary(tenant, productId, provider, leadB);
      await read.reached;
      release(surviving);
      expect((await survivor).modelId).toBe(`test-model-${surviving}`);
      const refresh = qa.generateProductSummary(tenant, productId, provider, leadOf("c"), {
        force: true,
      });
      await vi.waitFor(() => expect(calls()).toBe(3));
      read.release();
      await settle();
      fail(3);
      await expect(refresh).rejects.toMatchObject({ code: "transport_failed" });
      expect((await reader).modelId).toBe(`test-model-${surviving}`);
      expect(checks()).toBe(3);
      expect(calls()).toBe(3);
      expect((await qa.getProductAiSummary(tenant, productId))?.modelId).toBe(
        `test-model-${surviving}`,
      );
    },
  );

  it("makes one cache read for a cold reader while other tenants and products save", async () => {
    const reads = holdingSummaryReads(w.pool);
    const qa = budgeted(8, 8, { pool: reads.pool });
    const other = "prod-ai-other";
    const tenant = await tenantWithReviews([1, 3, 5]);
    const otherTenant = await tenantWithReviews([1, 3, 5], [productId, other]);
    const { provider, calls } = counting();
    const read = reads.hold();
    const reader = qa.generateProductSummary(tenant, productId, provider, moderator);
    await read.reached;
    for (const [saveTenant, saveProduct] of [
      [otherTenant, productId],
      [otherTenant, other],
      [otherTenant, productId],
      [otherTenant, other],
      [otherTenant, productId],
    ] as const) {
      await qa.generateProductSummary(saveTenant, saveProduct, provider, lead, { force: true });
    }
    read.release();
    expect((await reader).modelId).toBe("test-model-6");
    expect(reads.reads(tenant, productId)).toBe(1);
    expect(calls()).toBe(6);
  });

  it("lets a reader rechecking the cache join a call that started during its recheck", async () => {
    const { limit, checks } = countedSharedRateLimit(() => w.clock.now().getTime());
    const reads = holdingSummaryReads(w.pool);
    const qa = budgeted(8, 8, { shared: limit, pool: reads.pool });
    const tenant = await tenantWithReviews([1, 3, 5]);
    const { provider, calls, release } = held(2);
    const firstRead = reads.hold();
    const rechecking = qa.generateProductSummary(tenant, productId, provider, moderator);
    await firstRead.reached;
    const fourth = await publishReview(tenant, productId, 4);
    await qa.generateProductSummary(tenant, productId, provider, lead, { force: true });
    await w.decide(
      tenant,
      fourth,
      { action: "unpublish", reason: "unrelated", evidence: { kind: "span", quote: "stars" } },
      lead,
      `unpublish-${fourth}`,
    );
    const recheck = reads.hold({ found: true });
    firstRead.release();
    await recheck.reached;
    const started = qa.generateProductSummary(tenant, productId, provider, leadB);
    await vi.waitFor(() => expect(calls()).toBe(2));
    recheck.release();
    release(2);
    expect((await rechecking).modelId).toBe("test-model-2");
    expect((await started).modelId).toBe("test-model-2");
    expect(checks()).toBe(2);
    expect(calls()).toBe(2);
  });

  it("orders saves as reviews_app under FORCE row level security", async () => {
    await w.pool.query(`
      do $$
      begin
        if not exists (select 1 from pg_roles where rolname = 'reviews_app') then
          create role reviews_app nologin nosuperuser nocreatedb nocreaterole nobypassrls;
        end if;
      end $$`);
    await w.pool.query(
      readFileSync(new URL("../../scripts/grant-app-role.sql", import.meta.url), "utf8"),
    );
    const app = new pg.Pool({
      connectionString: w.pool.options.connectionString,
      options: "-c role=reviews_app",
      max: 2,
    });
    try {
      const qa = createQaAndAiService({ pool: app, keyring, clock: w.clock });
      const tenant = await tenantWithReviews([1, 3, 5]);
      const { provider, calls, release } = held(1);
      const normal = qa.generateProductSummary(tenant, productId, provider, moderator);
      await vi.waitFor(() => expect(calls()).toBe(1));
      await qa.generateProductSummary(tenant, productId, provider, lead, { force: true });
      release(1);
      await normal;
      expect((await qa.getProductAiSummary(tenant, productId))?.modelId).toBe("test-model-2");
    } finally {
      await app.end();
    }
  });

  it("shares one lead's allowance across HTTP and MCP", async () => {
    const qa = budgeted(1, 10);
    const tenantId = await tenantWithReviews([1, 3, 5]);
    const { provider, calls } = counting();
    const http = createAdminQaAndAiHandler({
      qaAndAi: qa,
      summarizeProvider: provider,
      authenticate: async () => ({ tenantId, actor: lead }),
    });
    const mcp = createMcpHttpHandler({
      mcp: createReviewsMcpServer({
        core: w.core,
        cro: {} as never,
        requests: {} as never,
        replies: {} as never,
        importer: {} as never,
        outboundWebhooks: {} as never,
        qaAndAi: qa,
        aiSummarizeProvider: provider,
      }),
      authenticate: async () => ({ tenantId, actor: lead }),
    });
    const viaHttp = await http(
      new Request(`https://reviews.example.org/v1/admin/ai/products/${productId}/summary`, {
        method: "POST",
        body: JSON.stringify({ force: true }),
      }),
    );
    expect(viaHttp.status).toBe(200);
    const viaMcp = (await (
      await mcp(
        new Request("https://reviews.example.org/v1/mcp", {
          method: "POST",
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "reviews_ai_summary_generate",
              arguments: { productId, force: true },
            },
          }),
        }),
      )
    ).json()) as { error?: { message: string } };
    expect(viaMcp.error?.message).toBe("rate_limited");
    expect(calls()).toBe(1);
  });
});

describe("AI provider deadline", () => {
  it("covers DNS resolution and sends nothing when the resolver answers late", async () => {
    const answers: ((ips: readonly string[]) => void)[] = [];
    const dns = new Promise<readonly string[]>((resolve) => answers.push(resolve));
    let requests = 0;
    const request = (() => {
      requests++;
      throw new Error("no HTTPS request expected");
    }) as unknown as typeof httpsRequest;
    const providers = createOpenAiAiProviders({
      apiKey: "sk-test-0123456789",
      model: "gpt-test",
      timeoutMs: 50,
      fetchImpl: createPinnedAiFetch(() => dns, request),
    });
    const started = Date.now();
    await expect(
      providers.draftProvider({ id: "r", revision: 1, rating: 2, title: null, body: "Bad" }),
    ).rejects.toMatchObject({ code: "transport_failed" });
    expect(Date.now() - started).toBeLessThan(1_000);
    for (const answer of answers) answer(["93.184.216.34"]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(requests).toBe(0);
  });
});
