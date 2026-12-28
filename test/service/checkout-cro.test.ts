import { assignCheckoutVariant, refreshStoreRatingSummary } from "../../src/store/checkout-cro.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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
    join(import.meta.dirname, "..", "..", "examples", "magic-story-pilot.reviews-profile.json"),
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

    // Verify rating_plus_trust_grid matches Magic Story parity fixture with LIVE verified score (4.5 from 5 & 4)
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
      await db.query("select set_config('app.tenant_id',$1,true)", [id]);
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
      await client.query("select set_config('app.tenant_id', $1, true)", [otherTenant.id]);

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
