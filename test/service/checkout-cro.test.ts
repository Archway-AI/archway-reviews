import { withTenantTransaction } from "../../src/store/db.ts";
import { lockTenantState } from "../../src/store/tenants.ts";
import { reviewsAppPool } from "../support/db.ts";
import {
  assignCheckoutVariant,
  refreshStoreRatingSummary,
  removeCheckoutOrders,
} from "../../src/store/checkout-cro.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { extractCheckoutAttribution } from "../../src/service/order-webhook-payload.ts";
import { parseProfile } from "../../src/domain/reviews-profile.ts";
import { defaultTsExperimentKernel } from "../../src/domain/experiment-kernel.ts";
import { createCheckoutCroService } from "../../src/service/checkout-cro.ts";
import {
  createWorld,
  DAY,
  lead,
  MINUTE,
  reviewInput,
  TestClock,
  type World,
} from "../support/world.ts";

const pilotProfile = JSON.parse(
  readFileSync(
    join(import.meta.dirname, "..", "..", "examples", "northwind-goods.reviews-profile.json"),
    "utf8",
  ),
) as Record<string, unknown>;

describe("Checkout CRO service: live rollups, cart-matched quotes, attribution & PG18 RLS", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function seedPublishedVerifiedReview(
    tenantId: string,
    opts: { productId: string; rating: number; body: string; authorName: string },
    cmdId: string,
  ) {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        incentive: { kind: "coupon", disclosed: true },
        subject: { kind: "product", productId: opts.productId },
        content: { title: "Loved it", body: opts.body, rating: opts.rating },
        author: {
          customerId: `cust-${cmdId}`,
          displayName: opts.authorName,
          email: `${cmdId}@example.com`,
        },
        verification: {
          status: "verified_buyer",
          method: "signed_link",
          verifiedAt: w.clock.now(),
        },
      }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, cmdId);
    return reviewId;
  }

  it("renders live verified rating_banner + trust_grid + product-matched quote_card within 50ms DB budget and ignores pending/rejected reviews", async () => {
    const { id: tenantId } = await w.core.createTenant({
      host: "commerce",
      shopKey: "cro-pilot.example.com",
    });
    const plan = await w.core.planProfile(tenantId, pilotProfile);
    await w.core.applyProfile(tenantId, pilotProfile, plan, lead);

    // Seed 2 published verified reviews + 1 pending review (pending must NEVER leak into checkout!)
    await seedPublishedVerifiedReview(
      tenantId,
      {
        productId: "book-hero-1",
        rating: 5,
        body: "My daughter cried happy tears seeing herself as the hero in this hardcover book!",
        authorName: "Jordan M.",
      },
      "pub-1",
    );
    await seedPublishedVerifiedReview(
      tenantId,
      {
        productId: "book-other-2",
        rating: 4,
        body: "Great print quality and fast shipping.",
        authorName: "Alex K.",
      },
      "pub-2",
    );
    // Pending 5-star review on book-hero-1 that MUST NOT appear on checkout
    await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId: "book-hero-1" },
        order: { orderId: "pending-order", lineItemId: "pending-line" },
        content: { title: "Pending", body: "SECRET PENDING REVIEW TEXT", rating: 5 },
        verification: { status: "verified_buyer", method: "signed_link" },
      }),
    );

    const emittedEvents: unknown[] = [];
    const cro = createCheckoutCroService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      tenantSecret: () => "pilot-checkout-signing-secret-32b",
      onEvent: (event) => {
        emittedEvents.push(event);
      },
    });

    // Find a cartToken that deterministically hits `product_quote`, `rating_plus_trust_grid`, and `control`
    let quoteResp;
    let gridResp;
    let gridCartToken: string | undefined;
    let controlResp;
    for (let i = 0; i < 100 && (!quoteResp || !gridResp || !controlResp); i++) {
      const cartToken = `cart_probe_${i}`;
      const resp = await cro.renderBlocks(tenantId, {
        slot: "before_express_checkout",
        cartToken,
        cartLines: [{ productId: "book-hero-1", quantity: 1 }],
        subtotal: 4999,
        currencyCode: "USD",
      });
      const vKey = resp.meta.experiment?.variantKey;
      if (vKey === "product_quote" && !quoteResp) quoteResp = resp;
      if (vKey === "rating_plus_trust_grid" && !gridResp) {
        gridResp = resp;
        gridCartToken = cartToken;
      }
      if (vKey === "control" && !controlResp) controlResp = resp;
    }

    expect(quoteResp).toBeDefined();
    expect(gridResp).toBeDefined();
    expect(controlResp).toBeDefined();

    // Verify `<50ms` in-DB read performance on a warm render of the assigned cart
    const warmGridResp = await cro.renderBlocks(tenantId, {
      slot: "before_express_checkout",
      cartToken: gridCartToken!,
      cartLines: [{ productId: "book-hero-1", quantity: 1 }],
      subtotal: 4999,
      currencyCode: "USD",
    });
    expect(warmGridResp.meta.renderMs).toBeLessThan(50);

    // Verify rating_plus_trust_grid matches the Northwind Goods example profile with LIVE verified score (4.5 from 5 & 4)
    expect(gridResp!.blocks).toHaveLength(2);
    expect(gridResp!.blocks[0]).toMatchObject({
      type: "rating_banner",
      score: "4.5",
      maxStars: 5,
      starStyle: "trustpilot",
      starColor: "#00B67A",
      label: "Average Rating | 2 Verified Reviews",
      backgroundColor: "#162447",
      experiment: {
        experimentId: "exp_checkout_reviews_banner_v1",
        variantKey: "rating_plus_trust_grid",
        sourceApp: "archway-reviews",
      },
    });
    expect(gridResp!.blocks[1]).toMatchObject({
      type: "trust_grid",
      columns: 2,
      experiment: {
        experimentId: "exp_checkout_reviews_banner_v1",
        variantKey: "rating_plus_trust_grid",
        sourceApp: "archway-reviews",
      },
    });

    // Verify product_quote matched exact cart product `book-hero-1` and NEVER leaked pending text
    const quoteBlock = quoteResp!.blocks.find((b) => b.type === "quote_card");
    expect(quoteBlock).toMatchObject({
      type: "quote_card",
      matchedProductId: "book-hero-1",
      rating: 5,
      authorName: "Jordan M.",
      verifiedBuyer: true,
      incentiveDisclosed: true,
    });
    expect(JSON.stringify(quoteResp)).not.toContain("SECRET PENDING REVIEW TEXT");

    // Verify control_holdout renders invisible control block with symmetric experiment metadata
    expect(controlResp!.blocks).toEqual([
      {
        id: "exp-control-holdout",
        slot: "before_express_checkout",
        order: 1,
        type: "control_holdout",
        experiment: {
          experimentId: "exp_checkout_reviews_banner_v1",
          variantKey: "control",
          sourceApp: "archway-reviews",
        },
      },
    ]);

    // Verify canonical archway.event.v1 events were emitted
    expect(emittedEvents.length).toBeGreaterThan(0);
    expect(emittedEvents[0]).toMatchObject({
      protocol_version: "archway.event.v1",
      tenant_id: tenantId,
      event_name: "checkout_block_viewed",
    });
  });

  it("holds the summary lock until the publishing transaction ends", async () => {
    const { id } = await w.tenant();
    const db = await w.pool.connect();
    try {
      await db.query("begin");
      await db.query("select set_config('app.workspace_id',$1,true)", [id]);
      await refreshStoreRatingSummary(db, id, w.clock.now());
      const lock = await w.pool.query(
        "select pg_try_advisory_xact_lock(hashtextextended($1::text || ':store_rating_summary', 0)) as acquired",
        [id],
      );
      expect(lock.rows[0].acquired).toBe(false);
    } finally {
      await db.query("rollback");
      db.release();
    }
  });

  it("keeps the first assignment across kernel changes, reconciles orders and compares against a named holdout", async () => {
    const { id } = await w.core.createTenant({
      host: "commerce",
      shopKey: "cro-baseline.example.com",
    });
    const base = parseProfile(pilotProfile);
    const profile = {
      ...base,
      checkoutCro: {
        ...base.checkoutCro,
        experiments: base.checkoutCro.experiments.map((exp) => ({
          ...exp,
          variants: exp.variants.map((v) =>
            v.variantKey === "control" ? { ...v, variantKey: "baseline" } : v,
          ),
        })),
      },
    };
    await w.core.applyProfile(id, profile, await w.core.planProfile(id, profile), lead);
    const experimentId = "exp_checkout_reviews_banner_v1";
    const computeBucket = vi.fn(() => 0);
    const racing = new pg.Pool({ connectionString: w.pool.options.connectionString, max: 4 });
    const query = racing.query.bind(racing) as (...args: unknown[]) => Promise<unknown>;
    const held: (() => void)[] = [];
    let holding = true;
    racing.query = ((...args: unknown[]) => {
      if (!holding || !String(args[0]).includes("public.assign_checkout_cro_variant(")) {
        return query(...args);
      }
      return new Promise<void>((release) => {
        held.push(release);
        if (held.length < 2) return;
        holding = false;
        for (const go of held) go();
      }).then(() => query(...args));
    }) as typeof racing.query;
    const viewed: unknown[] = [];
    const cro = createCheckoutCroService({
      pool: racing,
      clock: w.clock,
      core: w.core,
      tenantSecret: () => "secret",
      kernel: { ...defaultTsExperimentKernel, computeBucket },
      onEvent: (event) => {
        viewed.push(event);
      },
    });
    const req = {
      slot: "before_express_checkout",
      cartToken: "first",
      cartLines: [],
      subtotal: 5000,
      currencyCode: "USD",
    };
    try {
      await cro.refreshStoreSummary(id);
      const [first, repeat] = await Promise.all([
        cro.renderBlocks(id, req),
        cro.renderBlocks(id, req),
      ]);
      expect(held).toHaveLength(2);
      expect(computeBucket).toHaveBeenCalledTimes(2);
      expect(first.meta.experiment?.variantKey).toBe("baseline");
      expect(repeat.meta.experiment).toEqual(first.meta.experiment);
      const stored = await w.pool.query<{ variantKey: string }>(
        `select variant_key as "variantKey" from checkout_cro_exposure
         where tenant_id = $1 and experiment_id = $2 and cart_token = 'first'`,
        [id, experimentId],
      );
      expect(stored.rows).toEqual([{ variantKey: "baseline" }]);
      expect(viewed).toMatchObject([{ event_name: "checkout_block_viewed" }]);

      computeBucket.mockReturnValue(99);
      expect((await cro.renderBlocks(id, req)).meta.experiment).toEqual(first.meta.experiment);
      expect(computeBucket).toHaveBeenCalledTimes(2);
      expect(viewed).toHaveLength(1);

      computeBucket.mockReturnValue(0);
      await cro.renderBlocks(id, { ...req, cartToken: "second" });
      computeBucket.mockReturnValue(99);
      await cro.renderBlocks(id, { ...req, cartToken: "third" });
      const order = {
        orderId: "one",
        totalCents: 100,
        currencyCode: "USD",
        checkoutExperiments: { [experimentId]: "product_quote", unseen: "control" },
      };
      expect(await cro.recordOrderAttribution(id, order)).toEqual({ recorded: 0 });
      expect(await cro.recordOrderAttribution(id, { ...order, cartToken: "unseen" })).toEqual({
        recorded: 0,
      });
      expect(await cro.recordOrderAttribution(id, { ...order, cartToken: "first" })).toEqual({
        recorded: 1,
      });
      await cro.recordOrderAttribution(id, {
        ...order,
        cartToken: "first",
        orderId: "two",
        totalCents: 300,
      });
      const report = await cro.experimentLiftReport(id, experimentId);
      expect(report.controlVariantKey).toBe("baseline");
      expect(report.variants.find((v) => v.variantKey === "baseline")).toMatchObject({
        sessions: 2,
        orders: 2,
        completionRate: 0.5,
        aovCents: 200,
      });
      expect(
        report.variants.find((v) => v.variantKey !== "baseline")?.liftVsControl
          ?.completionRateAbsolute,
      ).toBe(-0.5);
    } finally {
      await racing.end();
    }
  });

  it("parses commerce minor units separately from decimal order prices and skips excluded orders", () => {
    const base = {
      checkout_experiments: { banner: "control" },
      currency: "USD",
      total_price: "21.005",
    };
    for (const [currency, total_price, expected] of [
      ["USD", "21.005", 2101],
      ["JPY", "1500", 1500],
      ["KWD", "1.355", 1355],
      ["USD", 22, 2200],
    ] as const) {
      expect(extractCheckoutAttribution({ ...base, currency, total_price }, "order")).toMatchObject(
        { totalCents: expected, currencyCode: currency },
      );
    }
    for (const total_price_cents of [2100, "2100"]) {
      expect(extractCheckoutAttribution({ ...base, total_price_cents }, "order")?.totalCents).toBe(
        2100,
      );
    }
    for (const excluded of [
      { test: true },
      { cancelled_at: "now" },
      { cancel_reason: "customer" },
      { financial_status: "voided" },
      { total_price: "12x" },
      { total_price_cents: "1.5" },
      { total_price_cents: -5 },
      { currency: "invalid" },
      { currency: undefined },
      { total_price: undefined },
    ]) {
      expect(extractCheckoutAttribution({ ...base, ...excluded }, "order")).toBeNull();
    }
  });

  for (const host of ["shopify", "commerce"] as const) {
    it(`keeps completion lift separate from mixed currencies and squares cart totals for ${host}`, async () => {
      const { id } = await w.core.createTenant({ host, shopKey: `lift-${host}.example.com` });
      const computeLift = vi.fn(defaultTsExperimentKernel.computeLift);
      const cro = createCheckoutCroService({
        pool: w.pool,
        clock: w.clock,
        core: w.core,
        tenantSecret: () => "test",
        kernel: { ...defaultTsExperimentKernel, computeLift },
      });
      const experimentId = "checkout-test";
      await w.pool.query(
        `insert into checkout_cro_exposure
       (tenant_id,experiment_id,cart_token,variant_key,slot,currency_code,subtotal_cents,exposed_at)
       select $1,$2,'cart-'||n,case when n<=2 then 'control' else 'test' end,'before_express_checkout','EUR',1000,$3
       from generate_series(1,4) n`,
        [id, experimentId, w.clock.now()],
      );
      async function order(
        orderId: string,
        cart: number,
        totalCents: number,
        currencyCode: string,
      ) {
        return cro.recordOrderAttribution(id, {
          orderId,
          cartToken: "cart-" + cart,
          totalCents,
          currencyCode,
          checkoutExperiments: { [experimentId]: "untrusted" },
        });
      }
      await order("one", 1, 100, "EUR");
      await order("two", 1, 300, "EUR");
      expect(await order("two", 1, 300, "EUR")).toEqual({ recorded: 0 });
      await order("three", 3, 200, "EUR");
      const report = await cro.experimentLiftReport(id, experimentId);
      expect(computeLift.mock.calls[0]?.[2][0]).toMatchObject({
        orders: 2,
        convertedSessions: 1,
        revenueCents: 400,
        revenueSqSumCents: 160000,
      });
      expect(report).toMatchObject({
        currencyCode: "EUR",
        variants: [
          { orders: 2, completionRate: 0.5, aovCents: 200 },
          { orders: 1, liftVsControl: { completionRateAbsolute: 0, rpsDeltaCents: -100 } },
        ],
      });
      expect(report.variants[1]?.liftVsControl?.rpsZScore).toBeCloseTo(-100 / Math.sqrt(50000));
      await cro.refreshDailyRollups(id);
      const daily = async () =>
        (
          await w.pool.query(
            `select orders,amount_in_minor_units,currency_code,revenue_cents,revenue_sq_sum from checkout_cro_daily_rollup where tenant_id=$1 and variant_key='control'`,
            [id],
          )
        ).rows;
      expect(await daily()).toEqual([
        {
          orders: 2,
          amount_in_minor_units: true,
          currency_code: "EUR",
          revenue_cents: "400",
          revenue_sq_sum: "160000",
        },
      ]);
      await order("four", 2, 900, "JPY");
      await cro.refreshDailyRollups(id);
      expect(await daily()).toEqual([
        {
          orders: 3,
          amount_in_minor_units: false,
          currency_code: null,
          revenue_cents: null,
          revenue_sq_sum: null,
        },
      ]);
      const mixed = await cro.experimentLiftReport(id, experimentId);
      expect(mixed).toMatchObject({
        currencyCode: null,
        variants: [
          {
            orders: 3,
            completionRate: 1,
            revenueCents: null,
            aovCents: null,
            revenuePerSessionCents: null,
          },
          {
            orders: 1,
            completionRate: 0.5,
            revenueCents: null,
            aovCents: null,
            revenuePerSessionCents: null,
            liftVsControl: {
              completionRateAbsolute: -0.5,
              rpsDeltaCents: null,
              rpsRelative: null,
              aovRelative: null,
              aovDeltaCents: null,
              rpsZScore: null,
              rpsPValue: null,
            },
          },
        ],
      });
    });
  }

  it("retains historical conversions but withholds legacy amounts after upgrade", async () => {
    const { id } = await w.core.createTenant({
      host: "shopify",
      shopKey: "legacy-cro.example.com",
    });
    const cro = createCheckoutCroService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      tenantSecret: () => "test",
    });
    await w.pool.query(
      `insert into checkout_cro_exposure
      (tenant_id,experiment_id,cart_token,variant_key,slot,currency_code,subtotal_cents,exposed_at)
      values ($1,'legacy','one','control','before_express_checkout','JPY',1500,$2)`,
      [id, w.clock.now()],
    );
    await w.pool.query(
      `insert into checkout_cro_order_attribution
      (tenant_id,experiment_id,order_id,variant_key,cart_token,currency_code,order_total_cents,attributed_at)
      values ($1,'legacy','old','control','one','JPY',150000,$2)`,
      [id, w.clock.now()],
    );
    expect(await cro.experimentLiftReport(id, "legacy")).toMatchObject({
      currencyCode: null,
      variants: [{ orders: 1, completionRate: 1, revenueCents: null }],
    });
  });

  it.runIf(process.env.REVIEWS_LIFT_PROFILE === "1")(
    "measures repeat-order lift with 10000 exposed carts",
    async () => {
      const { id } = await w.core.createTenant({
        host: "commerce",
        shopKey: "lift-bench.example.com",
      });
      const cro = createCheckoutCroService({
        pool: w.pool,
        clock: w.clock,
        core: w.core,
        tenantSecret: () => "test",
      });
      await w.pool.query(
        `insert into checkout_cro_exposure
      (tenant_id,experiment_id,cart_token,variant_key,slot,currency_code,subtotal_cents,exposed_at)
      select $1,'bench',n::text,case when n%2=0 then 'control' else 'test' end,'before_express_checkout','EUR',1000,$2
      from generate_series(1,10000) n`,
        [id, w.clock.now()],
      );
      await w.pool.query(
        `insert into checkout_cro_order_attribution
      (tenant_id,experiment_id,order_id,variant_key,cart_token,currency_code,order_total_cents,attributed_at,amount_in_minor_units)
      select tenant_id,experiment_id,cart_token||'-'||k,variant_key,cart_token,currency_code,100*k,$2,true
      from checkout_cro_exposure cross join generate_series(1,2) k where tenant_id=$1 and cart_token::int<=2500`,
        [id, w.clock.now()],
      );
      const elapsed: number[] = [];
      for (let i = -3; i < 101; i++) {
        const t = performance.now();
        const report = await cro.experimentLiftReport(id, "bench");
        if (i >= 0) elapsed.push(performance.now() - t);
        expect(report.currencyCode).toBe("EUR");
        expect(report.variants).toHaveLength(2);
        for (const arm of report.variants)
          expect(arm).toMatchObject({
            sessions: 5000,
            orders: 2500,
            completionRate: 0.25,
            aovCents: 150,
            revenuePerSessionCents: 75,
          });
      }
      elapsed.sort((a, b) => a - b);
      console.log(
        JSON.stringify({
          phase: "checkout-lift",
          carts: 10000,
          orders: 5000,
          ms: elapsed,
          p50: elapsed[50],
          p95: elapsed[95],
          p99: elapsed[99],
        }),
      );
    },
    60000,
  );

  it("waits for a cancellation or erasure to commit before taking a fresh attribution or daily snapshot", async () => {
    const { id } = await w.core.createTenant({
      host: "commerce",
      shopKey: "checkout-locks.example.com",
    });
    const pool = await reviewsAppPool(w.pool);
    const cro = createCheckoutCroService({
      pool,
      clock: w.clock,
      core: w.core,
      tenantSecret: () => "test",
    });
    try {
      const now = w.clock.now();
      await w.pool.query(
        `insert into checkout_cro_exposure
        (tenant_id,experiment_id,cart_token,variant_key,slot,currency_code,subtotal_cents,exposed_at)
        values ($1,'exp','cart','control','before_express_checkout','USD',100,$2)`,
        [id, now],
      );
      await w.pool.query(
        `insert into review_request_order(tenant_id,order_id,created_at,updated_at) values ($1,'first',$2,$2)`,
        [id, now],
      );
      const record = (orderId: string) =>
        cro.recordOrderAttribution(id, {
          orderId,
          cartToken: "cart",
          totalCents: 100,
          currencyCode: "USD",
          checkoutExperiments: { exp: "control" },
        });
      expect(await record("second")).toEqual({ recorded: 1 });
      await cro.refreshDailyRollups(id);
      for (const reason of ["cancelled", "erased"] as const) {
        let pending: Promise<unknown> | undefined;
        await withTenantTransaction(pool, id, async (db) => {
          await lockTenantState(db, id);
          if (reason === "cancelled")
            await db.query(
              "update review_request_order set cancelled_at=$2 where tenant_id=$1 and order_id='first'",
              [id, now],
            );
          await removeCheckoutOrders(
            db,
            id,
            [reason === "cancelled" ? "first" : "second"],
            reason,
            now,
          );
          pending =
            reason === "cancelled"
              ? record("first")
              : cro.refreshDailyRollups(id, { fullBackfill: true });
          await expect
            .poll(
              async () =>
                (
                  await db.query(
                    "select 1 from pg_locks where not granted and locktype='advisory' and pg_backend_pid()=any(pg_blocking_pids(pid)) limit 1",
                  )
                ).rowCount,
            )
            .toBe(1);
        });
        expect(await pending).toEqual(
          reason === "cancelled" ? { recorded: 0 } : { upsertedRows: 0 },
        );
      }
      expect((await cro.experimentLiftReport(id, "exp")).variants).toEqual([]);
      expect(
        (await w.pool.query("select 1 from checkout_cro_daily_rollup where tenant_id=$1", [id]))
          .rowCount,
      ).toBe(0);
    } finally {
      await pool.end();
    }
  });

  it("replaces a stored variant that is no longer valid, and reports a new exposure only when it writes", async () => {
    const { id: tenantId } = await w.core.createTenant({
      host: "commerce",
      shopKey: "cro-stale-variant.example.com",
    });
    const assign = (candidateVariantKey: string | null, validVariantKeys: readonly string[]) =>
      assignCheckoutVariant(w.pool, {
        tenantId,
        experimentId: "exp-stale",
        cartToken: "cart-stale",
        candidateVariantKey,
        validVariantKeys,
        slot: "before_express_checkout",
        currencyCode: "USD",
        subtotalCents: 1250,
        exposedAt: w.clock.now(),
        expectedLifecycleGeneration: "1",
        shopDomain: null,
        quoteReviewIds: [],
        quoteRevisions: [],
      });
    const stored = async () => {
      const { rows } = await w.pool.query<{ variantKey: string; exposedAt: Date }>(
        `select variant_key as "variantKey", exposed_at as "exposedAt" from checkout_cro_exposure
         where tenant_id = $1 and experiment_id = 'exp-stale'`,
        [tenantId],
      );
      return rows;
    };

    expect(await assign(null, ["a", "b"])).toEqual({
      variantKey: null,
      newlyExposed: false,
      installationActive: true,
      quotesCurrent: true,
    });
    expect(await stored()).toEqual([]);
    const firstExposure = w.clock.now();
    expect(await assign("a", ["a", "b"])).toEqual({
      variantKey: "a",
      newlyExposed: true,
      installationActive: true,
      quotesCurrent: true,
    });
    w.clock.advance(MINUTE);
    expect(await assign("b", ["a", "b"])).toEqual({
      variantKey: "a",
      newlyExposed: false,
      installationActive: true,
      quotesCurrent: true,
    });
    expect(await stored()).toEqual([{ variantKey: "a", exposedAt: firstExposure }]);

    expect(await assign(null, ["b", "c"])).toEqual({
      variantKey: null,
      newlyExposed: false,
      installationActive: true,
      quotesCurrent: true,
    });
    expect(await stored()).toEqual([{ variantKey: "a", exposedAt: firstExposure }]);
    const reassigned = w.clock.now();
    expect(await assign("b", ["b", "c"])).toEqual({
      variantKey: "b",
      newlyExposed: true,
      installationActive: true,
      quotesCurrent: true,
    });
    expect(await stored()).toEqual([{ variantKey: "b", exposedAt: reassigned }]);
    expect(await assign(null, ["b", "c"])).toEqual({
      variantKey: "b",
      newlyExposed: false,
      installationActive: true,
      quotesCurrent: true,
    });
    expect(await assign("c", ["b", "c"])).toEqual({
      variantKey: "b",
      newlyExposed: false,
      installationActive: true,
      quotesCurrent: true,
    });
    expect(await stored()).toEqual([{ variantKey: "b", exposedAt: reassigned }]);
  });

  it("uses the injected kernel for assignment and lift over the recorded exposure", async () => {
    const { id: tenantId } = await w.core.createTenant({
      host: "commerce",
      shopKey: "cro-kernel.example.com",
    });
    const plan = await w.core.planProfile(tenantId, pilotProfile);
    await w.core.applyProfile(tenantId, pilotProfile, plan, lead);

    const experimentId = "exp_checkout_reviews_banner_v1";
    const computeBucket = vi.fn(() => 0);
    const computeLift = vi.fn(defaultTsExperimentKernel.computeLift);
    const cro = createCheckoutCroService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      tenantSecret: () => "kernel-test-secret",
      kernel: { ...defaultTsExperimentKernel, id: "test", computeBucket, computeLift },
    });

    const response = await cro.renderBlocks(tenantId, {
      slot: "before_express_checkout",
      cartToken: "cart_kernel",
      cartLines: [],
      subtotal: 5000,
      currencyCode: "USD",
    });
    expect(computeBucket).toHaveBeenCalledWith(
      "kernel-test-secret",
      tenantId,
      experimentId,
      "cart_kernel",
    );
    expect(response.meta.experiment?.variantKey).toBe("control");

    const report = await cro.experimentLiftReport(tenantId, experimentId);
    expect(computeLift).toHaveBeenCalledWith(experimentId, "control", [
      {
        variantKey: "control",
        sessions: 1,
        convertedSessions: 0,
        orders: 0,
        revenueCents: 0,
        revenueSqSumCents: 0,
      },
    ]);
    expect(report).toBe(computeLift.mock.results[0]?.value);

    // A retired key must be replaced once so later orders match the newly shown variant.
    await w.pool.query(
      "update checkout_cro_exposure set variant_key='retired' where tenant_id=$1",
      [tenantId],
    );
    const reload = {
      slot: "before_express_checkout",
      cartToken: "cart_kernel",
      cartLines: [],
      subtotal: 5000,
      currencyCode: "USD",
    };
    expect((await cro.renderBlocks(tenantId, reload)).meta.experiment?.variantKey).toBe("control");
    computeBucket.mockReturnValue(99);
    expect((await cro.renderBlocks(tenantId, reload)).meta.experiment?.variantKey).toBe("control");
  });

  it("refreshes whole UTC days in the rolling window and backfills older days on request", async () => {
    const { id } = await w.core.createTenant({
      host: "commerce",
      shopKey: "cro-window.example.com",
    });
    const clock = new TestClock("2026-12-01T00:01:00Z");
    const cro = createCheckoutCroService({
      pool: w.pool,
      clock,
      core: w.core,
      tenantSecret: () => "test",
    });
    const plan = await w.core.planProfile(id, pilotProfile);
    await w.core.applyProfile(id, pilotProfile, plan, lead);
    const cartToken = "rollup-window";
    const rendered = await cro.renderBlocks(id, {
      slot: "before_express_checkout",
      cartToken,
      cartLines: [],
      subtotal: 5000,
      currencyCode: "USD",
    });
    const experiment = rendered.meta.experiment;
    if (!experiment) throw new Error("Expected pilot experiment");
    await cro.recordOrderAttribution(id, {
      orderId: "window-order",
      cartToken,
      totalCents: 5000,
      currencyCode: "USD",
      checkoutExperiments: { [experiment.experimentId]: experiment.variantKey },
    });
    clock.advance(14 * DAY + DAY / 2);
    expect(await cro.refreshDailyRollups(id)).toEqual({ upsertedRows: 1 });
    clock.advance(DAY);
    expect(await cro.refreshDailyRollups(id)).toEqual({ upsertedRows: 0 });
    expect(await cro.refreshDailyRollups(id, { fullBackfill: true })).toEqual({ upsertedRows: 1 });
    const report = await cro.experimentLiftReport(id, experiment.experimentId);
    expect(report.variants).toContainEqual(
      expect.objectContaining({ variantKey: experiment.variantKey, sessions: 1, orders: 1 }),
    );
  });

  it("attributes orders/create idempotently, computes daily lift rollups, and enforces PG18 FORCE RLS", async () => {
    const { id: tenantId } = await w.core.createTenant({
      host: "commerce",
      shopKey: "cro-lift.example.com",
    });
    const otherTenant = await w.core.createTenant({
      host: "commerce",
      shopKey: "cro-other.example.com",
    });
    const plan = await w.core.planProfile(tenantId, pilotProfile);
    await w.core.applyProfile(tenantId, pilotProfile, plan, lead);

    const cro = createCheckoutCroService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      tenantSecret: () => "lift-secret-key",
    });

    // Render 40 sessions (with duplicate reload for session 0 to verify exposure dedup!)
    const sessionsByVariant = new Map<string, string[]>();
    for (let i = 0; i < 40; i++) {
      const cartToken = `cart_lift_${i}`;
      const r = await cro.renderBlocks(tenantId, {
        slot: "before_express_checkout",
        cartToken,
        cartLines: [],
        subtotal: 5000,
        currencyCode: "USD",
      });
      const vKey = r.meta.experiment!.variantKey;
      sessionsByVariant.set(vKey, [...(sessionsByVariant.get(vKey) ?? []), cartToken]);
    }
    // Reload cart_lift_0 twice: must NOT inflate session count!
    await cro.renderBlocks(tenantId, {
      slot: "before_express_checkout",
      cartToken: "cart_lift_0",
      cartLines: [],
      subtotal: 5000,
      currencyCode: "USD",
    });

    // Attribute orders/create for control (1 order) and rating_plus_trust_grid (all its sessions)
    const controlCarts = sessionsByVariant.get("control") ?? [];
    const gridCarts = sessionsByVariant.get("rating_plus_trust_grid") ?? [];
    expect(controlCarts.length).toBeGreaterThan(0);
    expect(gridCarts.length).toBeGreaterThan(0);

    const firstOrder = {
      orderId: "ord_ctrl_1",
      cartToken: controlCarts[0]!,
      totalCents: 5000,
      currencyCode: "USD",
      checkoutExperiments: { exp_checkout_reviews_banner_v1: "control" },
    };
    // Deliver same orders/create twice to verify idempotency!
    await cro.recordOrderAttribution(tenantId, firstOrder);
    await cro.recordOrderAttribution(tenantId, firstOrder);

    for (let i = 0; i < gridCarts.length; i++) {
      await cro.recordOrderAttribution(tenantId, {
        orderId: `ord_grid_${i}`,
        cartToken: gridCarts[i]!,
        totalCents: 6500,
        currencyCode: "USD",
        checkoutExperiments: { exp_checkout_reviews_banner_v1: "rating_plus_trust_grid" },
      });
    }

    await cro.refreshDailyRollups(tenantId);
    const report = await cro.experimentLiftReport(tenantId, "exp_checkout_reviews_banner_v1");

    const totalSessions = report.variants.reduce((acc, v) => acc + v.sessions, 0);
    expect(totalSessions).toBe(40);
    const ctrlRow = report.variants.find((v) => v.variantKey === "control")!;
    expect(ctrlRow.orders).toBe(1);
    expect(ctrlRow.revenueCents).toBe(5000);

    const gridRow = report.variants.find((v) => v.variantKey === "rating_plus_trust_grid")!;
    expect(gridRow.orders).toBe(gridCarts.length);
    expect(gridRow.aovCents).toBe(6500);
    expect(gridRow.liftVsControl!.rpsRelative).toBeGreaterThan(0);

    // PG18 FORCE ROW LEVEL SECURITY check across all new CRO tables
    const client = await w.pool.connect();
    try {
      await client.query(`
        do $$
        begin
          if not exists (select 1 from pg_roles where rolname = 'reviews_cro_rls_tester') then
            create role reviews_cro_rls_tester nosuperuser nocreatedb nocreaterole nobypassrls;
          end if;
        end $$;
      `);
      await client.query("grant usage on schema public to reviews_cro_rls_tester");
      await client.query(
        `grant select, insert, update, delete on
           store_rating_summary, checkout_cro_exposure,
           checkout_cro_order_attribution, checkout_cro_daily_rollup
         to reviews_cro_rls_tester`,
      );
      await client.query("begin");
      await client.query("set local role reviews_cro_rls_tester");
      await client.query("select set_config('app.workspace_id', $1, true)", [otherTenant.id]);

      const leakedExposures = await client.query("select * from checkout_cro_exposure");
      const leakedOrders = await client.query("select * from checkout_cro_order_attribution");
      const leakedRollups = await client.query("select * from checkout_cro_daily_rollup");
      expect(leakedExposures.rows).toEqual([]);
      expect(leakedOrders.rows).toEqual([]);
      expect(leakedRollups.rows).toEqual([]);
      await client.query("rollback");
    } finally {
      client.release();
    }
  });
});
