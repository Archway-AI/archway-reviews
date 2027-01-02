import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import checkoutBlocks, {
  buildShopifyCheckoutViewModel,
  fetchShopifyCheckoutBlocks,
} from "../../extensions/checkout-ui-extension/src/CheckoutBlocks.ts";
import { createShopifyCheckoutBlocksHandler } from "../../src/api/shopify-checkout-blocks.ts";
import { allowsCapability, type TenantEntitlements } from "../../src/domain/billing.ts";
import { assignExperimentVariant } from "../../src/domain/checkout-cro.ts";
import { parseProfile } from "../../src/domain/reviews-profile.ts";
import {
  signShopifySessionToken,
  verifyShopifySessionToken,
} from "../../src/domain/shopify-session-token.ts";
import {
  createCheckoutCroService,
  type CheckoutCroService,
} from "../../src/service/checkout-cro.ts";
import { createBillingService } from "../../src/service/webhooks-and-billing.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const apiBaseUrl = "https://reviews.invalid";
const endpoint = apiBaseUrl + "/v1/checkout-blocks/shopify-render";
const shop = "pilot.myshopify.com";
const origin = "https://extensions.shopifycdn.com";
const clientId = "test-client";
const clientSecret = "test-client-secret";
const tenantSecret = "pilot-checkout-signing-secret-32b";
const cart = {
  slot: "before_express_checkout",
  cartToken: "checkout-1",
  cartLines: [{ productId: "book", quantity: 1 }],
  subtotal: 4999,
  currencyCode: "USD",
} as const;
const base = parseProfile(
  JSON.parse(
    readFileSync(
      new URL("../../examples/northwind-goods.reviews-profile.json", import.meta.url),
      "utf8",
    ),
  ),
);
const pilot = { ...base, host: { ...base.host, kind: "shopify", shopDomain: shop } };
const experiment = pilot.checkoutCro.experiments[0]!;

function noop() {}

function deferred() {
  let resolve: () => void = noop;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("Shopify checkout render bridge", () => {
  let w: World;
  let tenantId: string;
  let cro: CheckoutCroService;
  let handler: ReturnType<typeof createShopifyCheckoutBlocksHandler>;
  let now: number;

  function token(overrides: Record<string, unknown> = {}, secret = clientSecret) {
    return signShopifySessionToken(
      {
        aud: clientId,
        dest: "https://PILOT.myshopify.com/",
        exp: now + 120,
        iat: now,
        ...overrides,
      },
      secret,
    );
  }

  function post(authorization = "Bearer " + token(), body = JSON.stringify(cart)) {
    return handler(
      new Request(endpoint, { method: "POST", headers: { origin, authorization }, body }),
    );
  }

  async function install(id: string, domain: string, removed = false) {
    await withTenantTransaction(w.pool, id, (db) =>
      db.query(
        `insert into host_install (tenant_id, host, shop_domain, installed_at, updated_at, uninstalled_at)
       values ($1, 'shopify', $2, now(), now(), $3)`,
        [id, domain, removed ? w.clock.now() : null],
      ),
    );
  }

  /**
   * An installed shop on the Scale plan whose checkout profile runs no experiment: the pilot's
   * rating banner and trust grid, and a quote card. It has one published verified review with
   * `quoteBody`, and so a store summary: its renders are warm.
   */
  async function staticShop(shopKey: string, quoteBody: string) {
    const quoteCard = pilot.checkoutCro.experiments
      .flatMap((running) => running.variants)
      .flatMap((variant) => variant.blocks)
      .flatMap((entry) => (entry.block.type === "quote_card" ? [entry.block] : []))[0];
    if (!quoteCard) throw new Error("The pilot profile has no quote card.");
    const { id } = await w.core.createTenant({ host: "shopify", shopKey });
    await install(id, shopKey);
    const profile = {
      ...pilot,
      host: { ...pilot.host, shopDomain: shopKey },
      checkoutCro: {
        experiments: [],
        blocks: [
          ...pilot.checkoutCro.blocks,
          { id: "static-quote", slot: cart.slot, order: 3, enabled: true, block: quoteCard },
        ],
      },
    };
    await w.core.applyProfile(id, profile, await w.core.planProfile(id, profile), lead);
    const { reviewId } = await w.core.submitReview(
      id,
      reviewInput({
        subject: { kind: "product", productId: "book" },
        content: { title: "Great", body: quoteBody, rating: 5 },
        author: { displayName: "Jordan" },
        verification: {
          status: "verified_buyer",
          method: "signed_link",
          verifiedAt: w.clock.now(),
        },
      }),
    );
    await w.decide(id, reviewId, { action: "publish" }, lead, "publish-" + shopKey);
    const billing = createBillingService({ pool: w.pool, clock: w.clock });
    await billing.recordSubscriptionUpdate(id, { planTier: "scale", status: "active" });
    return { id, reviewId, billing };
  }

  /** A handler for `service` that also records what each `renderShopifyBlocks` resolved to. */
  function recordingHandler(service: CheckoutCroService) {
    const rendered: unknown[] = [];
    const gated = createShopifyCheckoutBlocksHandler({
      cro: {
        ...service,
        renderShopifyBlocks: async (domain, request) => {
          const out = await service.renderShopifyBlocks(domain, request);
          rendered.push(out);
          return out;
        },
      },
      pool: w.pool,
      clock: w.clock,
      shopifyClientId: clientId,
      shopifyClientSecret: clientSecret,
    });
    const render = (shopKey: string, cartToken: string) =>
      gated(
        new Request(endpoint, {
          method: "POST",
          headers: { origin, authorization: "Bearer " + token({ dest: "https://" + shopKey }) },
          body: JSON.stringify({ ...cart, cartToken }),
        }),
      );
    return { rendered, render };
  }

  async function uninstallShop(id: string) {
    await w.pool.query(
      `update host_install set install_state = 'uninstalled', uninstalled_at = $2, updated_at = $2
       where tenant_id = $1`,
      [id, w.clock.now()],
    );
    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [id, w.clock.now()]);
  }

  /** Runs `shop/redact` to completion and confirms that it erased the review. */
  async function redactShop(id: string, reviewId: string) {
    expect(await w.core.requestTenantRedaction(id)).toBe(true);
    const { completed } = await w.core.processTenantRedaction(id, {
      deleteHostGrant: () => Promise.resolve(true),
      drainCacheInvalidations: async () => {
        const open = await w.core.outbox(id, { open: true });
        await w.core.markOutboxDone(
          id,
          open.map((job) => job.id),
        );
      },
    });
    expect(completed).toBe(true);
    const revisions = await w.pool.query<{ body: string | null }>(
      "select body from review_revision where review_id = $1",
      [reviewId],
    );
    expect(revisions.rows).toEqual([{ body: null }]);
  }

  /** Replays the statements of a reinstall: the tenant's flags are cleared and its shop is installed. */
  async function reinstallShop(id: string) {
    await w.pool.query(
      `update tenant set uninstalled_at = null, redact_requested_at = null, redacted_at = null
       where id = $1`,
      [id],
    );
    await w.pool.query(
      `update host_install set install_state = 'installed', uninstalled_at = null, updated_at = $2
       where tenant_id = $1`,
      [id, w.clock.now()],
    );
  }

  async function exposuresOf(id: string) {
    const { rows } = await w.pool.query(
      "select 1 from checkout_cro_exposure where tenant_id = $1",
      [id],
    );
    return rows;
  }

  beforeAll(async () => {
    w = await createWorld();
    now = Math.floor(w.clock.now().getTime() / 1000);
    tenantId = (await w.core.createTenant({ host: "shopify", shopKey: shop })).id;
    await install(tenantId, shop);
    const plan = await w.core.planProfile(tenantId, pilot);
    await w.core.applyProfile(tenantId, pilot, plan, lead);
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId: "book" },
        content: { title: "Great", body: "My daughter loved her book.", rating: 5 },
        author: { displayName: "Jordan" },
        verification: {
          status: "verified_buyer",
          method: "signed_link",
          verifiedAt: w.clock.now(),
        },
      }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, "publish-book");
    cro = createCheckoutCroService({ ...w, tenantSecret: () => tenantSecret });
    handler = createShopifyCheckoutBlocksHandler({
      cro,
      pool: w.pool,
      clock: w.clock,
      shopifyClientId: clientId,
      shopifyClientSecret: clientSecret,
      allowedOrigins: ["https://preview.example.com"],
    });
  });
  afterAll(() => w.close());

  it.each(["rating_plus_trust_grid", "product_quote", "control"])(
    "renders and attributes %s",
    async (variant) => {
      const { experimentId, variants } = experiment;
      const cartToken = Array.from({ length: 256 }, (_, i) => "cart-" + i).find(
        (candidate) =>
          assignExperimentVariant(tenantSecret, tenantId, experimentId, candidate, variants) ===
          variant,
      );
      if (!cartToken) throw new Error("Missing cart for " + variant);
      const result = await fetchShopifyCheckoutBlocks({
        ...cart,
        cartToken,
        apiBaseUrl,
        allowedOrigins: [apiBaseUrl],
        sessionToken: token(),
        fetchImpl: (input, init) => handler(new Request(input, init)),
      });
      expect(result.ok).toBe(true);
      const nodes = buildShopifyCheckoutViewModel(result);
      if (variant === "control") {
        expect(result.blocks).toMatchObject([{ type: "control_holdout" }]);
        expect(nodes).toEqual([]);
      } else {
        expect(result.blocks[0]).toMatchObject({ type: "rating_banner", score: "5.0" });
        expect(nodes[0]).toMatchObject({ type: "rating_banner", stars: "★★★★★" });
        if (variant === "product_quote") {
          expect(result.blocks[1]).toMatchObject({
            type: "quote_card",
            matchedProductId: "book",
            verifiedBuyer: true,
          });
          expect(nodes[1]).toMatchObject({
            type: "quote_card",
            verifiedBuyer: true,
            stars: "★★★★★",
          });
          expect(JSON.stringify(nodes)).toContain("My daughter loved her book.");
        } else {
          expect(nodes[1]).toMatchObject({ type: "trust_grid" });
          expect(JSON.stringify(nodes)).toContain("Built to Last");
        }
      }
      expect(result.cartAttributes).toEqual({
        checkout_experiments: JSON.stringify({ [experimentId]: variant }),
      });
      const attribution = await cro.recordOrderAttribution(tenantId, {
        orderId: "order-" + variant,
        cartToken,
        totalCents: cart.subtotal,
        currencyCode: cart.currencyCode,
        checkoutExperiments: JSON.parse(result.cartAttributes.checkout_experiments!),
      });
      expect(attribution.recorded).toBe(1);
    },
  );

  it("omits attribution for slots without experiments and never caches checkout responses", async () => {
    const response = await post(undefined, JSON.stringify({ ...cart, slot: "before_pay_button" }));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("access-control-allow-origin")).toBe(origin);
    expect(await response.json()).toMatchObject({ cartAttributes: {} });
  });

  it("renders a warm cart in one statement and a cold cart in two, without waiting on the plan's row lock", async () => {
    const pool = new pg.Pool({ connectionString: w.pool.options.connectionString, max: 2 });
    const holder = await w.pool.connect();
    try {
      const billing = createBillingService({ pool, clock: w.clock });
      await billing.recordSubscriptionUpdate(tenantId, { planTier: "scale", status: "active" });
      const gated = createShopifyCheckoutBlocksHandler({
        cro: createCheckoutCroService({
          ...w,
          pool,
          tenantSecret: () => tenantSecret,
          entitlementsForSubscription: billing.entitlementsForSubscription,
        }),
        pool,
        clock: w.clock,
        shopifyClientId: clientId,
        shopifyClientSecret: clientSecret,
      });
      const { experimentId, variants } = experiment;
      const cartToken = Array.from({ length: 256 }, (_, i) => "warm-" + i).find(
        (candidate) =>
          assignExperimentVariant(tenantSecret, tenantId, experimentId, candidate, variants) ===
          "product_quote",
      );
      const render = () =>
        gated(
          new Request(endpoint, {
            method: "POST",
            headers: { origin, authorization: "Bearer " + token() },
            body: JSON.stringify({ ...cart, cartToken }),
          }),
        );
      expect((await render()).status).toBe(200);

      const statements: string[] = [];
      let checkouts = 0;
      const recorded = new WeakSet<pg.PoolClient>();
      pool.on("acquire", (client) => {
        checkouts += 1;
        if (recorded.has(client)) return;
        recorded.add(client);
        const query = client.query.bind(client) as (...args: unknown[]) => unknown;
        client.query = ((...args: unknown[]) => {
          statements.push(String(args[0]));
          return query(...args);
        }) as typeof client.query;
      });
      await holder.query("begin");
      await holder.query(
        "select 1 from tenant_billing_subscription where tenant_id = $1 for update",
        [tenantId],
      );
      const response = await render();
      await holder.query("rollback");

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        blocks: [{ type: "rating_banner" }, { type: "quote_card", matchedProductId: "book" }],
      });
      expect(checkouts).toBe(1);
      expect(statements).toEqual([
        expect.stringContaining("public.read_shopify_checkout_cro_bundle("),
      ]);

      statements.length = 0;
      const coldRender = await gated(
        new Request(endpoint, {
          method: "POST",
          headers: { origin, authorization: "Bearer " + token() },
          body: JSON.stringify({ ...cart, cartToken: "cold-" + cartToken }),
        }),
      );
      expect(coldRender.status).toBe(200);
      expect(await coldRender.json()).toMatchObject({
        cartAttributes: { checkout_experiments: expect.stringContaining(experimentId) },
      });
      expect(statements).toEqual([
        expect.stringContaining("public.read_shopify_checkout_cro_bundle("),
        expect.stringContaining("public.assign_checkout_cro_variant("),
      ]);

      await billing.recordSubscriptionUpdate(tenantId, { planTier: "scale", status: "cancelled" });
      expect(await (await render()).json()).toMatchObject({ blocks: [], cartAttributes: {} });

      const oneClientPool = new pg.Pool({
        connectionString: w.pool.options.connectionString,
        max: 1,
        connectionTimeoutMillis: 1500,
      });
      try {
        const oneClientBilling = createBillingService({ pool: oneClientPool, clock: w.clock });
        await oneClientBilling.recordSubscriptionUpdate(tenantId, {
          planTier: "scale",
          status: "active",
        });
        const hookChoices = [
          {
            getEntitlements: async (id: string) =>
              (await oneClientBilling.getSubscription(id)).entitlements,
          },
          {
            getEntitlementsInTx: (db: pg.PoolClient, id: string) =>
              oneClientBilling.entitlementsReadOnlyInTx(db, id),
          },
          { entitlementsForSubscription: oneClientBilling.entitlementsForSubscription },
        ];
        for (const [first, second] of [
          [0, 1],
          [0, 2],
          [1, 2],
        ] as const) {
          expect(() =>
            createCheckoutCroService({
              ...w,
              pool: oneClientPool,
              tenantSecret: () => tenantSecret,
              ...hookChoices[first],
              ...hookChoices[second],
            }),
          ).toThrow("checkout_cro_entitlements_hook_conflict");
        }

        for (const hooks of hookChoices) {
          const singlePoolCro = createCheckoutCroService({
            ...w,
            pool: oneClientPool,
            tenantSecret: () => tenantSecret,
            ...hooks,
          });
          const out = await singlePoolCro.renderBlocks(tenantId, { ...cart, cartToken });
          expect(out.blocks).toHaveLength(2);
        }
      } finally {
        await oneClientPool.end();
      }
    } finally {
      await holder.query("rollback").catch(() => {});
      holder.release();
      await withTenantTransaction(w.pool, tenantId, (db) =>
        db.query("delete from tenant_billing_subscription where tenant_id = $1", [tenantId]),
      );
      await pool.end();
    }
  });

  it.each(["renderBlocks", "renderShopifyBlocks"] as const)(
    "%s with a locking plan check renders from the profile committed while the check waited",
    async (method) => {
      const shopKey = `locked-${method.toLowerCase()}.myshopify.com`;
      const { id } = await w.core.createTenant({ host: "shopify", shopKey });
      await install(id, shopKey);
      const profile = { ...pilot, host: { ...pilot.host, shopDomain: shopKey } };
      await w.core.applyProfile(id, profile, await w.core.planProfile(id, profile), lead);
      const billing = createBillingService({ pool: w.pool, clock: w.clock });
      await billing.recordSubscriptionUpdate(id, { planTier: "scale", status: "active" });
      await billing.recordSubscriptionUpdate(id, { planTier: "scale", status: "cancelled" });
      const events: unknown[] = [];
      const locking = createCheckoutCroService({
        ...w,
        tenantSecret: () => tenantSecret,
        getEntitlementsInTx: (db, tenant) => billing.entitlementsInTx(db, tenant),
        onEvent: (event) => {
          events.push(event);
        },
      });
      const lockedCart = { ...cart, cartToken: "locked-cart" };
      expect(await locking.renderBlocks(id, lockedCart)).toMatchObject({ blocks: [] });

      const writer = await w.pool.connect();
      try {
        await writer.query("begin");
        await writer.query("select set_config('app.workspace_id', $1, true)", [id]);
        await writer.query(
          "update tenant_billing_subscription set status = 'active' where tenant_id = $1",
          [id],
        );
        await writer.query(
          `insert into tenant_profile_revision
             (tenant_id, version, profile, profile_sha256, approved_by_id, approved_by_role,
              created_at)
           select tenant_id, version + 1,
             jsonb_set(profile, '{checkoutCro,experiments}', '[]'::jsonb),
             'experiment-removed', approved_by_id, approved_by_role, created_at
           from tenant_profile_revision where tenant_id = $1
           order by version desc limit 1`,
          [id],
        );

        const rendering =
          method === "renderBlocks"
            ? locking.renderBlocks(id, lockedCart)
            : locking.renderShopifyBlocks(shopKey, lockedCart);
        await vi.waitFor(
          async () => {
            const waiting = await w.pool.query(
              `select 1 from pg_stat_activity
               where datname = current_database() and wait_event_type = 'Lock'
                 and query like '%tenant_billing_subscription%for update%'`,
            );
            expect(waiting.rows).toHaveLength(1);
          },
          { timeout: 15_000, interval: 20 },
        );
        await writer.query("commit");

        const rendered = await rendering;
        expect(rendered?.meta.experiment).toBeUndefined();
        expect(rendered?.blocks.length).toBeGreaterThan(0);
        expect(JSON.stringify(rendered)).not.toContain(experiment.experimentId);
      } finally {
        await writer.query("rollback").catch(() => {});
        writer.release();
      }
      const exposures = await w.pool.query(
        "select 1 from checkout_cro_exposure where tenant_id = $1",
        [id],
      );
      expect(exposures.rows).toEqual([]);
      expect(JSON.stringify(events)).not.toContain(experiment.experimentId);
    },
  );

  it("answers 401 and renders nothing when the shop is uninstalled while a locking plan check waits", async () => {
    const shopKey = "uninstalled-while-locked.myshopify.com";
    const quoteBody = "Shown until the shop is uninstalled.";
    const { id, billing } = await staticShop(shopKey, quoteBody);
    await billing.recordSubscriptionUpdate(id, { planTier: "scale", status: "cancelled" });
    const events: unknown[] = [];
    const { rendered, render } = recordingHandler(
      createCheckoutCroService({
        ...w,
        tenantSecret: () => tenantSecret,
        getEntitlementsInTx: (db, tenant) => billing.entitlementsInTx(db, tenant),
        onEvent: (event) => {
          events.push(event);
        },
      }),
    );

    const activating = await w.pool.connect();
    try {
      await activating.query("begin");
      await activating.query("select set_config('app.workspace_id', $1, true)", [id]);
      await activating.query(
        "update tenant_billing_subscription set status = 'active' where tenant_id = $1",
        [id],
      );

      const responding = render(shopKey, "uninstalled-while-locked");
      await vi.waitFor(
        async () => {
          const waiting = await w.pool.query(
            `select 1 from pg_stat_activity
             where datname = current_database() and wait_event_type = 'Lock'
               and query like '%tenant_billing_subscription%for update%'`,
          );
          expect(waiting.rows).toHaveLength(1);
        },
        { timeout: 15_000, interval: 20 },
      );

      await uninstallShop(id);
      await activating.query("commit");

      const response = await responding;
      expect(response.status).toBe(401);
      expect(JSON.stringify(await response.json())).not.toContain(quoteBody);
      expect(rendered).toEqual([null]);
    } finally {
      await activating.query("rollback").catch(() => {});
      activating.release();
    }
    expect(await exposuresOf(id)).toEqual([]);
    expect(events).toEqual([]);
  });

  it.each([
    ["redacted", false],
    ["redacted and then reinstalled", true],
  ] as const)(
    "answers 401 and shows no erased quote when the shop is %s while getEntitlements is pending",
    async (lifecycle, reinstalled) => {
      const shopKey = `pending-plan-${lifecycle.length}.myshopify.com`;
      const quoteBody = "Erased while the plan lookup was pending.";
      const { id, reviewId, billing } = await staticShop(shopKey, quoteBody);
      const allowed = (await billing.getSubscription(id)).entitlements;
      expect(allowsCapability(allowed, "checkoutCro")).toBe(true);
      const lookups: string[] = [];
      const planAnswers = deferred();
      const events: unknown[] = [];
      const pending = createCheckoutCroService({
        ...w,
        tenantSecret: () => tenantSecret,
        getEntitlements: async (tenant) => {
          lookups.push(tenant);
          await planAnswers.promise;
          return allowed;
        },
        onEvent: (event) => {
          events.push(event);
        },
      });
      const { rendered, render } = recordingHandler(pending);

      const responding = render(shopKey, "pending-plan");
      const renderingByTenant = pending.renderBlocks(id, { ...cart, cartToken: "pending-plan" });
      await vi.waitFor(() => expect(lookups).toEqual([id, id]));
      await uninstallShop(id);
      await redactShop(id, reviewId);
      if (reinstalled) await reinstallShop(id);
      planAnswers.resolve();

      const response = await responding;
      expect(response.status).toBe(401);
      expect(JSON.stringify(await response.json())).not.toContain(quoteBody);
      expect(rendered).toEqual([null]);
      expect(await renderingByTenant).toMatchObject({ blocks: [], meta: { slot: cart.slot } });
      expect(await exposuresOf(id)).toEqual([]);
      expect(events).toEqual([]);
    },
  );

  it("answers 401 when the shop is redacted and reinstalled after a read-only plan check read the previous installation's plan", async () => {
    const shopKey = "previous-plan.myshopify.com";
    const { id, reviewId, billing } = await staticShop(shopKey, "Shown to the first installation.");
    const plansRead: TenantEntitlements[] = [];
    const planRead = deferred();
    const planAnswers = deferred();
    const events: unknown[] = [];
    const { rendered, render } = recordingHandler(
      createCheckoutCroService({
        ...w,
        tenantSecret: () => tenantSecret,
        getEntitlementsInTx: async (db, tenant) => {
          const entitlements = await billing.entitlementsReadOnlyInTx(db, tenant);
          plansRead.push(entitlements);
          planRead.resolve();
          await planAnswers.promise;
          return entitlements;
        },
        onEvent: (event) => {
          events.push(event);
        },
      }),
    );

    const responding = render(shopKey, "previous-plan");
    await planRead.promise;
    await uninstallShop(id);
    await redactShop(id, reviewId);
    await reinstallShop(id);
    const replacementPlan = (await billing.getSubscription(id)).entitlements;
    planAnswers.resolve();

    const response = await responding;
    expect(plansRead.map((plan) => allowsCapability(plan, "checkoutCro"))).toEqual([true]);
    expect(allowsCapability(replacementPlan, "checkoutCro")).toBe(false);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
    expect(rendered).toEqual([null]);
    expect(await exposuresOf(id)).toEqual([]);
    expect(events).toEqual([]);
  });

  it.each([
    ["malformed JSON", () => "{"],
    ["a body over 256 KiB", () => "x".repeat(257 * 1024)],
    ["invalid render fields", () => JSON.stringify({ ...cart, slot: "not-a-slot" })],
  ])(
    "answers 500 as JSON with its headers when the installed-shop lookup fails on %s",
    async (_case, body) => {
      const failing = new pg.Pool({ connectionString: w.pool.options.connectionString, max: 1 });
      failing.query = (() =>
        Promise.reject(new Error("installed shop lookup failed"))) as typeof failing.query;
      try {
        const refusing = createShopifyCheckoutBlocksHandler({
          cro,
          pool: failing,
          clock: w.clock,
          shopifyClientId: clientId,
          shopifyClientSecret: clientSecret,
        });
        const response = await refusing(
          new Request(endpoint, {
            method: "POST",
            headers: { origin, authorization: "Bearer " + token() },
            body: body(),
          }),
        );
        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({ error: "internal_error" });
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(response.headers.get("x-content-type-options")).toBe("nosniff");
        expect(response.headers.get("access-control-allow-origin")).toBe("*");
      } finally {
        await failing.end();
      }
    },
  );

  it("accepts the inclusive skew boundaries and requires canonical JWT segments", () => {
    const jwt = token({ exp: now - 10, sub: "buyer" });
    const options = { clientId, clientSecret, nowSec: now };
    expect(verifyShopifySessionToken(jwt, options)).toMatchObject({
      ok: true,
      shopDomain: shop,
      sub: "buyer",
    });
    expect(verifyShopifySessionToken(token({ nbf: now + 10 }), options).ok).toBe(true);
    expect(verifyShopifySessionToken(token({ exp: now - 11 }), options).ok).toBe(false);
    expect(verifyShopifySessionToken(jwt, { ...options, clockSkewSec: 9 }).ok).toBe(false);
    for (const suffix of ["=", ".", ".fourth"]) {
      expect(verifyShopifySessionToken(jwt + suffix, options).ok).toBe(false);
    }
  });

  it("rejects missing, malformed, invalid, expired and premature credentials", async () => {
    const unsignedHeader = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
    const invalid = [
      "",
      "Basic " + token(),
      "Bearer malformed",
      "Bearer " + unsignedHeader + "." + token().split(".").slice(1).join("."),
      "Bearer " + unsignedHeader + "." + token().split(".")[1] + ".",
      ...[
        token({}, "wrong"),
        token({ aud: "other" }),
        token({ exp: now - 61 }),
        token({ nbf: now + 61 }),
        token({ iat: "now" }),
        token({ exp: now + 0.5 }),
        token({ dest: "http://" + shop }),
        token({ dest: "https://" + shop + "?a=1" }),
        token({ dest: "https://user@" + shop }),
        token({ dest: "https://unknown.myshopify.com" }),
      ].map((t) => "Bearer " + t),
    ];
    for (const authorization of invalid) expect((await post(authorization)).status).toBe(401);
  });

  it("refuses an Admin-issued session token and accepts the same shop's checkout issuer", async () => {
    expect((await post("Bearer " + token({ iss: "https://" + shop + "/admin" }))).status).toBe(401);
    expect((await post("Bearer " + token({ iss: "https://" + shop + "/admin/apps" }))).status).toBe(
      401,
    );
    expect((await post("Bearer " + token({ iss: "https://" + shop }))).status).toBe(200);
  });

  it("denies a matching tenant both before installation and after removal", async () => {
    const shopKey = "removed.myshopify.com";
    const { id } = await w.core.createTenant({ host: "shopify", shopKey });
    const authorization = "Bearer " + token({ dest: "https://" + shopKey });
    expect((await post(authorization)).status).toBe(401);
    await install(id, shopKey, true);
    expect((await post(authorization)).status).toBe(401);
  });

  it.each(["OPTIONS", "POST"])(
    "limits %s CORS headers to trusted origins, even on auth failure",
    async (method) => {
      for (const source of [origin, "https://preview.example.com", "https://evil.example.com"]) {
        const response = await handler(
          new Request(endpoint, { method, headers: { origin: source } }),
        );
        expect(response.status).toBe(method === "OPTIONS" ? 204 : 401);
        expect(response.headers.get("vary")).toBe("Origin");
        expect(response.headers.get("access-control-allow-origin")).toBe(
          source === "https://evil.example.com" ? null : source,
        );
        if (source === origin) {
          expect(response.headers.get("access-control-allow-headers")).toBe(
            "authorization, content-type",
          );
          expect(response.headers.get("access-control-allow-methods")).toBe("POST, OPTIONS");
        }
      }
    },
  );

  describe("CORS for sandboxed extension workers", () => {
    const workerOrigins = [
      "https://extensions.shopifycdn.com",
      "null",
      "https://abc.shopifycdn.com",
      "https://checkout.example-shop.com",
    ];
    let open: ReturnType<typeof createShopifyCheckoutBlocksHandler>;
    let listed: ReturnType<typeof createShopifyCheckoutBlocksHandler>;
    beforeAll(() => {
      const common = {
        cro,
        pool: w.pool,
        clock: w.clock,
        shopifyClientId: clientId,
        shopifyClientSecret: clientSecret,
      };
      open = createShopifyCheckoutBlocksHandler(common);
      listed = createShopifyCheckoutBlocksHandler({
        ...common,
        allowedOrigins: ["https://merchant.example"],
      });
    });

    it.each(workerOrigins)(
      "answers * to %s by default, preflight and errors included",
      async (source) => {
        const preflight = await open(
          new Request(endpoint, { method: "OPTIONS", headers: { origin: source } }),
        );
        expect(preflight.status).toBe(204);
        expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
        expect(preflight.headers.get("access-control-allow-methods")).toContain("POST");
        expect(preflight.headers.get("access-control-allow-headers")).toContain("authorization");
        expect(preflight.headers.has("access-control-allow-credentials")).toBe(false);
        const headers = { origin: source };
        const missing = await open(new Request(endpoint, { method: "POST", headers }));
        const invalid = await open(
          new Request(endpoint, {
            method: "POST",
            headers: { ...headers, authorization: "Bearer " + token({}, "wrong-secret") },
            body: JSON.stringify(cart),
          }),
        );
        const ok = await open(
          new Request(endpoint, {
            method: "POST",
            headers: { ...headers, authorization: "Bearer " + token() },
            body: JSON.stringify({ ...cart, slot: "before_pay_button" }),
          }),
        );
        const notFound = await open(new Request(endpoint + "x", { method: "POST", headers }));
        expect([missing.status, invalid.status, ok.status, notFound.status]).toEqual([
          401, 401, 200, 404,
        ]);
        for (const response of [missing, invalid, ok, notFound]) {
          expect(response.headers.get("access-control-allow-origin")).toBe("*");
          expect(response.headers.has("access-control-allow-credentials")).toBe(false);
        }
      },
    );

    it("echoes only listed origins and the Shopify CDN when an allowlist is given", async () => {
      for (const [source, expected] of [
        ["https://merchant.example", "https://merchant.example"],
        ["https://extensions.shopifycdn.com", "https://extensions.shopifycdn.com"],
        ["https://abc.shopifycdn.com", null],
        ["null", null],
      ] as const) {
        const response = await listed(
          new Request(endpoint, { method: "OPTIONS", headers: { origin: source } }),
        );
        expect(response.status).toBe(204);
        expect(response.headers.get("access-control-allow-origin")).toBe(expected);
        expect(response.headers.get("vary")).toBe("Origin");
        expect(response.headers.has("access-control-allow-credentials")).toBe(false);
      }
    });
  });

  it("rejects malformed JSON and cancels a stream as soon as it exceeds 256 KiB", async () => {
    expect((await post(undefined, "{")).status).toBe(400);
    let chunks = 0;
    let cancelled = false;
    const body = new ReadableStream(
      {
        pull(controller) {
          if (++chunks > 3) controller.close();
          else controller.enqueue(new Uint8Array(128 * 1024));
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const init = {
      method: "POST",
      headers: { authorization: "Bearer " + token() },
      body,
      duplex: "half" as const,
    };
    expect((await handler(new Request(endpoint, init))).status).toBe(413);
    expect(chunks).toBe(3);
    expect(cancelled).toBe(true);
  });
});

describe("Shopify checkout network budget", () => {
  const options = { ...cart, apiBaseUrl, sessionToken: "fixture" };
  const fallback = { ok: false, blocks: [], cartAttributes: {} };
  it("fails open on 500 and timeout", async () => {
    expect(
      await fetchShopifyCheckoutBlocks({
        ...options,
        fetchImpl: async () => new Response(null, { status: 500 }),
      }),
    ).toEqual(fallback);
    expect(
      await fetchShopifyCheckoutBlocks({
        ...options,
        timeoutMs: 5,
        fetchImpl: (_url, init) =>
          new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      }),
    ).toEqual(fallback);
  });
  it("never sends a session token over insecure remote HTTP", async () => {
    let called = false;
    const response = await fetchShopifyCheckoutBlocks({
      ...options,
      apiBaseUrl: "http://reviews.invalid",
      fetchImpl: async () => {
        called = true;
        return new Response(null, { status: 500 });
      },
    });
    expect(called).toBe(false);
    expect(response).toEqual(fallback);
  });
  it("sends the session token to no origin unless the build names one or accepts any", async () => {
    const urls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      urls.push(String(input));
      return Response.json({ blocks: [], cartAttributes: {} });
    };
    // There is no hosted default origin: an unconfigured build calls nothing.
    expect(await fetchShopifyCheckoutBlocks({ ...options, fetchImpl })).toEqual(fallback);
    expect(
      await fetchShopifyCheckoutBlocks({
        ...options,
        apiBaseUrl: "https://api.reviews.archwayai.com",
        fetchImpl,
      }),
    ).toEqual(fallback);
    expect(urls).toEqual([]);
    const pinned = await fetchShopifyCheckoutBlocks({
      ...options,
      allowedOrigins: [apiBaseUrl],
      fetchImpl,
    });
    const selfHosted = await fetchShopifyCheckoutBlocks({
      ...options,
      allowAnyHttpsOrigin: true,
      fetchImpl,
    });
    expect([pinned.ok, selfHosted.ok]).toEqual([true, true]);
    expect(urls).toEqual([endpoint, endpoint]);
  });
  it("calls http://localhost only with allowLocalhost and enforces allowedOrigins", async () => {
    const urls: string[] = [];
    const run = (extra: Partial<Parameters<typeof fetchShopifyCheckoutBlocks>[0]>) =>
      fetchShopifyCheckoutBlocks({
        ...options,
        fetchImpl: async (input) => {
          urls.push(String(input));
          return Response.json({ blocks: [], cartAttributes: {} });
        },
        ...extra,
      });
    expect(await run({ apiBaseUrl: "http://localhost:3000" })).toEqual(fallback);
    expect(await run({ apiBaseUrl: "http://127.0.0.1:3000", allowLocalhost: true })).toEqual(
      fallback,
    );
    expect((await run({ apiBaseUrl: "http://localhost:3000", allowLocalhost: true })).ok).toBe(
      true,
    );
    expect(await run({ allowedOrigins: ["https://other.invalid"] })).toEqual(fallback);
    const allowed = await run({
      apiBaseUrl: "https://reviews.invalid/base/",
      allowedOrigins: ["https://reviews.invalid"],
    });
    expect(allowed.ok).toBe(true);
    expect(urls).toEqual([
      "http://localhost:3000/v1/checkout-blocks/shopify-render",
      "https://reviews.invalid/base/v1/checkout-blocks/shopify-render",
    ]);
  });
});

const signal = (value: unknown) => ({ value, subscribe: vi.fn() });

it("writes independently keyed attributes so concurrent checkout experiments never clobber each other", async () => {
  const applyAttributeChange = vi.fn();
  const replaceChildren = vi.fn();
  vi.stubGlobal("document", { body: { replaceChildren } });
  vi.stubGlobal("shopify", {
    settings: signal({ api_base_url: apiBaseUrl, slot: cart.slot }),
    checkoutToken: signal(cart.cartToken),
    sessionToken: { get: async () => "fixture" },
    cost: { subtotalAmount: signal({ amount: 49.99, currencyCode: "USD" }) },
    lines: signal([]),
    attributes: signal([{ key: "archway_exp_other", value: "A" }]),
    instructions: signal({ attributes: { canUpdateAttributes: true } }),
    applyAttributeChange,
  });
  vi.stubGlobal("fetch", async () =>
    Response.json({
      blocks: [{ type: "control_holdout" }],
      cartAttributes: { checkout_experiments: JSON.stringify({ pilot: "control" }) },
    }),
  );
  try {
    checkoutBlocks({ allowedOrigins: [apiBaseUrl] });
    await vi.waitFor(() =>
      expect(applyAttributeChange).toHaveBeenCalledWith({
        type: "updateAttribute",
        key: "archway_exp_pilot",
        value: "control",
      }),
    );
    expect(replaceChildren).toHaveBeenCalledWith();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("projects callout_banner blocks and bounds stalled sessionToken.get() within the checkout budget", async () => {
  const nodes = buildShopifyCheckoutViewModel({
    blocks: [
      {
        id: "b1",
        slot: "before_express_checkout",
        order: 0,
        type: "callout_banner",
        tone: "success",
        title: "<b>Free Returns</b>",
        body: "30-day guarantee",
      },
    ],
  });
  expect(nodes).toEqual([
    {
      type: "callout_banner",
      tone: "success",
      title: "Free Returns",
      body: "30-day guarantee",
    },
  ]);

  const replaceChildren = vi.fn();
  const fetchSpy = vi.fn();
  vi.stubGlobal("document", { body: { replaceChildren } });
  vi.stubGlobal("shopify", {
    settings: signal({ api_base_url: apiBaseUrl, slot: cart.slot }),
    checkoutToken: signal(cart.cartToken),
    sessionToken: { get: () => new Promise<string>(() => {}) },
    cost: { subtotalAmount: signal({ amount: 49.99, currencyCode: "USD" }) },
    lines: signal([]),
    attributes: signal([]),
    instructions: signal({ attributes: { canUpdateAttributes: true } }),
    applyAttributeChange: vi.fn(),
  });
  vi.stubGlobal("fetch", fetchSpy);
  try {
    checkoutBlocks({ budgetMs: 15, allowedOrigins: [apiBaseUrl] });
    await vi.waitFor(() => expect(replaceChildren).toHaveBeenCalledWith());
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
