import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdminIncentivesHandler } from "../../src/api/incentives.ts";
import { DEFAULT_INCENTIVE_DISCLOSURE_TEXT } from "../../src/domain/incentives.ts";
import { createGoogleFeedService } from "../../src/service/google-feed.ts";
import {
  createIncentiveService,
  createMemoryCouponProvider,
  createShopifyDiscountCouponProvider,
  createSessionShopifyCouponProvider,
} from "../../src/service/incentives.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { findTopPublishedQuote } from "../../src/store/checkout-cro.ts";
import { agent, createWorld, DAY, lead, reviewInput, type World } from "../support/world.ts";

const program = {
  enabled: true,
  rewardType: "percentage_off",
  rewardValue: 15,
  currencyCode: null,
  minOrderCents: 2500,
  codePrefix: "THANKS",
  expiresInDays: 14,
  requireMedia: false,
  disclosureText: DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
} as const;

describe("review incentives", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function setup() {
    const { id } = await w.tenant();
    const provider = createMemoryCouponProvider();
    const incentives = createIncentiveService({
      pool: w.pool,
      clock: w.clock,
      couponProvider: provider,
    });
    return { id, provider, incentives };
  }

  it("gives every rating identical terms and discloses the reward on public reads, checkout and feeds", async () => {
    const { id, provider, incentives } = await setup();
    await incentives.upsertProgram(id, program, lead);
    const reads = createPublicReads(w.pool);
    for (const rating of [1, 2, 3, 4, 5]) {
      const body = rating < 3 ? "The handle broke immediately." : "The mug holds tea.";
      // One reward per order, and repeated text is held by the duplicate check.
      const { reviewId } = await w.core.submitReview(
        id,
        reviewInput({
          content: { rating, body: `${body} Mug ${rating}.` },
          order: { orderId: `order-${rating}`, lineItemId: "li-1" },
        }),
      );
      expect(await incentives.issueForReview(id, reviewId)).toMatchObject({
        issued: true,
        alreadyIssued: false,
        issuance: {
          reviewId,
          state: "issued",
          rewardType: program.rewardType,
          rewardValue: program.rewardValue,
          issuedAt: w.clock.now(),
          expiresAt: new Date(w.clock.now().getTime() + 14 * DAY),
        },
      });
      await w.decide(id, reviewId, { action: "publish" }, lead, reviewId);
      expect(await reads.review(id, reviewId)).toMatchObject({ rating, incentiveDisclosed: true });
    }
    expect(provider.issued).toHaveLength(5);
    for (const coupon of provider.issued) {
      expect(coupon).toMatchObject({
        rewardValue: 15,
        rewardType: "percentage_off",
        minOrderCents: 2500,
      });
    }
    const stamps = await w.pool.query("select incentive from review where tenant_id=$1", [id]);
    expect(stamps.rows).toEqual(
      Array.from({ length: 5 }, () => ({ incentive: { kind: "coupon", disclosed: true } })),
    );
    const quote = await findTopPublishedQuote(w.pool, {
      tenantId: id,
      cartProductIds: ["prod-1"],
      matchMode: "cart_product_first",
      verifiedOnly: false,
      minRating: 4,
    });
    expect(quote?.incentiveDisclosed).toBe(true);
    const feeds = createGoogleFeedService(w);
    const { token } = await feeds.rotateToken(id);
    expect(
      (await feeds.generateFeedForToken(token))?.match(/<is_incentivized_review>true/g),
    ).toHaveLength(5);
  });

  it("waits for required media and serializes concurrent issuance even across retries", async () => {
    const { id, provider, incentives } = await setup();
    const { reviewId } = await w.core.submitReview(id, reviewInput());
    const issue = () => incentives.issueForReview(id, reviewId);
    expect(await incentives.getProgram(id)).toMatchObject({ enabled: false });
    expect(await issue()).toEqual({ issued: false, reason: "program_disabled" });
    await incentives.upsertProgram(id, { ...program, requireMedia: true }, lead);
    expect(await issue()).toEqual({ issued: false, reason: "media_required" });
    expect(provider.issued).toHaveLength(0);
    await w.pool.query(
      "insert into review_media (tenant_id,review_id,kind,storage_key) values ($1,$2,'video','clip')",
      [id, reviewId],
    );
    const results = await Promise.all([issue(), issue(), issue()]);
    const rows = await incentives.listIssuances(id, {}, lead);
    expect(rows).toHaveLength(1);
    expect(results.filter((r) => r.issued && !r.alreadyIssued)).toHaveLength(1);
    for (const result of results) expect(result).toMatchObject({ issued: true, issuance: rows[0] });
    expect(provider.issued).toHaveLength(1);
  });

  it("erases the code, revokes once and never reissues on erased records", async () => {
    const { id, provider, incentives } = await setup();
    await incentives.upsertProgram(id, program, lead);
    const { reviewId } = await w.core.submitReview(id, reviewInput());
    await incentives.issueForReview(id, reviewId);
    await incentives.eraseForReview(id, reviewId);
    await incentives.eraseForReview(id, reviewId);
    expect(await incentives.listIssuances(id, {}, lead)).toMatchObject([
      { state: "erased", couponCode: null, erasedAt: w.clock.now() },
    ]);
    expect(provider.revoked).toHaveLength(1);
    expect(await incentives.issueForReview(id, reviewId)).toEqual({
      issued: false,
      reason: "erased",
    });
    await w.core.eraseReview(id, reviewId);
    await expect(incentives.issueForReview(id, reviewId)).rejects.toThrow();
    expect(provider.issued).toHaveLength(1);
  });

  it("reuses the reserved code on retry, propagates disclosure for published reviews, and retries failed revocations", async () => {
    const { id } = await w.liveTenant();
    const { reviewId } = await w.core.submitReview(id, reviewInput());
    await w.decide(id, reviewId, { action: "publish" }, lead, "pub-for-incentive");
    const priorJobs = await w.core.outbox(id, { open: true });
    await w.core.markOutboxDone(
      id,
      priorJobs.map((j) => j.id),
    );
    let createOffline = true;
    let revokeOffline = true;
    const seenCodes: string[] = [];
    const revokedIds: string[] = [];
    const incentives = createIncentiveService({
      pool: w.pool,
      clock: w.clock,
      couponProvider: {
        name: "test",
        async createSingleUseCoupon(input) {
          seenCodes.push(input.code);
          if (createOffline) throw new Error("offline");
          return { externalDiscountId: "discount-1" };
        },
        async revokeCoupon(input) {
          if (revokeOffline) throw new Error("offline");
          revokedIds.push(input.externalDiscountId);
        },
      },
    });
    await incentives.upsertProgram(id, program, lead);
    await expect(incentives.issueForReview(id, reviewId)).rejects.toThrow();
    expect(await incentives.listIssuances(id, {}, lead)).toEqual([]);
    expect(
      (await w.pool.query("select incentive from review where id=$1", [reviewId])).rows,
    ).toEqual([{ incentive: { kind: "none", disclosed: false } }]);

    // Retry reuses the exact same durably reserved coupon code!
    createOffline = false;
    await incentives.issueForReview(id, reviewId);
    expect(seenCodes).toHaveLength(2);
    expect(seenCodes[1]).toBe(seenCodes[0]);
    // Because the review was ALREADY published, storefront/CDN propagation jobs were enqueued!
    const propagationJobs = await w.core.outbox(id, { open: true });
    expect(propagationJobs.map((j) => j.kind).toSorted()).toEqual([
      "purge_cdn",
      "revalidate_storefront",
      "rewrite_widget_metafield",
      "sync_rating",
    ]);

    // Erasure scrubs code immediately, keeps `revocationPending = true` while provider is offline,
    // and `retryPendingRevocations` confirms revocation once provider recovers!
    await incentives.eraseForReview(id, reviewId);
    expect(await incentives.listIssuances(id, {}, lead)).toMatchObject([
      { state: "erased", couponCode: null, revocationPending: true },
    ]);
    expect(revokedIds).toEqual([]);
    revokeOffline = false;
    expect(await incentives.retryPendingRevocations(id)).toBe(1);
    expect(revokedIds).toEqual(["discount-1"]);
    expect(await incentives.listIssuances(id, {}, lead)).toMatchObject([
      { state: "erased", couponCode: null, revocationPending: false },
    ]);
  });

  it("revokes the remote coupon if finalization fails after creation", async () => {
    const { id, provider } = await setup();
    const incentives = createIncentiveService({
      pool: w.pool,
      clock: w.clock,
      couponProvider: {
        ...provider,
        async createSingleUseCoupon(input) {
          await provider.createSingleUseCoupon(input);
          return { externalDiscountId: "invalid\0postgres-text" };
        },
      },
    });
    const { reviewId } = await w.core.submitReview(id, reviewInput());
    await incentives.upsertProgram(id, program, lead);
    await expect(incentives.issueForReview(id, reviewId)).rejects.toMatchObject({ code: "22021" });
    expect(provider.revoked).toEqual([
      { tenantId: id, externalDiscountId: "invalid\0postgres-text" },
    ]);
    expect(await incentives.listIssuances(id, {}, lead)).toEqual([]);
  });

  it("enforces person-only operations and rejects gated configuration before saving", async () => {
    const { id, incentives } = await setup();
    const { reviewId } = await w.core.submitReview(id, reviewInput());
    await expect(incentives.upsertProgram(id, program, agent)).rejects.toMatchObject({
      code: "actor_not_allowed",
    });
    await expect(incentives.listIssuances(id, {}, agent)).rejects.toMatchObject({
      code: "actor_not_allowed",
    });
    const call = (
      path: string,
      method = "GET",
      body: unknown = undefined,
      actor: typeof lead | typeof agent | null = lead,
    ) =>
      createAdminIncentivesHandler({
        incentives,
        authenticate: async () => actor && { tenantId: id, actor },
      })(
        new Request("https://example.com/v1/admin/incentives/" + path, {
          method,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    expect((await call("program", "GET", undefined, null)).status).toBe(401);
    expect((await call("program", "PUT", program, agent)).status).toBe(403);
    expect((await call("issuances", "GET", undefined, agent)).status).toBe(403);
    expect((await call("issue/" + reviewId, "POST", undefined, agent)).status).toBe(403);
    const gated = await call("program", "PUT", {
      ...program,
      conditions: [{ positive_only: true }],
    });
    expect(gated.status).toBe(400);
    expect(await gated.json()).toMatchObject({
      error: "invalid_command",
      detail: { reason: "rating_gated_incentive_forbidden" },
    });
    expect((await incentives.getProgram(id)).enabled).toBe(false);
    expect((await call("program", "PUT", program)).status).toBe(200);
    expect((await call("program")).status).toBe(200);
    expect((await call("issue/bad-id", "POST")).status).toBe(400);
    expect((await call("issue/" + reviewId, "POST")).status).toBe(201);
    expect((await call("issue/" + reviewId, "POST")).status).toBe(200);
    const page = await call("issuances?limit=1&offset=1");
    expect(page.status).toBe(200);
    expect(await page.json()).toMatchObject({ issuances: [] });
  });

  it("forces both tables to isolate tenants for a non-superuser without BYPASSRLS", async () => {
    const { id, incentives } = await setup();
    const other = await w.tenant();
    const { reviewId } = await w.core.submitReview(id, reviewInput());
    await incentives.upsertProgram(id, program, lead);
    await incentives.issueForReview(id, reviewId);
    await expect(incentives.issueForReview(other.id, reviewId)).rejects.toMatchObject({
      code: "not_found",
    });
    const tables = ["incentive_program", "incentive_issuance"];
    const db = await w.pool.connect();
    const role = "coupon_test_" + id.replaceAll("-", "");
    try {
      await db.query("begin");
      expect(
        (
          await db.query(
            "select relname from pg_class where relnamespace='public'::regnamespace and relname=any($1) and relrowsecurity and relforcerowsecurity",
            [tables],
          )
        ).rowCount,
      ).toBe(2);
      await db.query(`create role ${role} nosuperuser nobypassrls`);
      await db.query(`grant usage on schema public to ${role}`);
      await db.query(`grant select, update on ${tables.join(",")} to ${role}`);
      await db.query(`set local role ${role}`);
      for (const tenant of ["", other.id, id]) {
        await db.query("select set_config('app.workspace_id',$1,true)", [tenant]);
        for (const table of tables) {
          expect((await db.query(`select tenant_id from ${table}`)).rows).toEqual(
            tenant === id ? [{ tenant_id: id }] : [],
          );
        }
      }
      await expect(
        db.query("update incentive_program set tenant_id=$1", [other.id]),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await db.query("rollback");
      db.release();
    }
  });
});

describe("Shopify single-use discounts", () => {
  const options = {
    shopDomain: "sample-cups.myshopify.com",
    accessToken: "test-token",
    apiVersion: "2026-01",
    clock: { now: () => input.startsAt },
  };
  const input = {
    tenantId: "test-tenant",
    code: "THANKS-ABCDE234",
    rewardType: "percentage_off",
    rewardValue: 15,
    currencyCode: null,
    minOrderCents: 2500,
    startsAt: new Date("2026-01-01T00:00:00Z"),
    expiresAt: new Date("2026-01-15T00:00:00Z"),
  } as const;

  it.each(["percentage_off", "fixed_amount_off", "free_shipping"] as const)(
    "creates a bounded %s coupon",
    async (rewardType) => {
      const mutation =
        rewardType === "free_shipping"
          ? "discountCodeFreeShippingCreate"
          : "discountCodeBasicCreate";
      const provider = createShopifyDiscountCouponProvider({
        ...options,
        fetchImpl: async (url, init) => {
          expect(String(url)).toBe(
            "https://sample-cups.myshopify.com/admin/api/2026-01/graphql.json",
          );
          expect(init?.method).toBe("POST");
          expect(new Headers(init?.headers).get("x-shopify-access-token")).toBe(
            options.accessToken,
          );
          const { query, variables } = JSON.parse(String(init?.body)) as {
            query: string;
            variables: Record<string, unknown>;
          };
          if (query.includes("query ShopCurrency"))
            return Response.json({ data: { shop: { currencyCode: "USD" } } });
          expect(query).toContain(mutation);
          const [discount] = Object.values(variables);
          expect(discount).toMatchObject({
            usageLimit: 1,
            appliesOncePerCustomer: true,
            code: input.code,
            startsAt: input.startsAt.toISOString(),
            endsAt: input.expiresAt.toISOString(),
            minimumRequirement: { subtotal: { greaterThanOrEqualToSubtotal: "25.00" } },
          });
          if (rewardType !== "free_shipping") {
            const value =
              rewardType === "percentage_off"
                ? { percentage: 0.15 }
                : { discountAmount: { amount: "5.00" } };
            expect(discount).toMatchObject({ customerGets: { value } });
          }
          return Response.json({
            data: { [mutation]: { codeDiscountNode: { id: "discount-1" }, userErrors: [] } },
          });
        },
      });
      const rewardValue = { percentage_off: 15, fixed_amount_off: 500, free_shipping: 0 }[
        rewardType
      ];
      expect(
        await provider.createSingleUseCoupon({
          ...input,
          rewardType,
          rewardValue,
          currencyCode: rewardType === "fixed_amount_off" ? "USD" : null,
        }),
      ).toEqual({ externalDiscountId: "discount-1" });
    },
  );

  it.each(["session", "shipping session", "currency"] as const)(
    "prevents an expired mutation after %s lookup",
    async (step) => {
      let now = input.startsAt;
      const clock = { now: () => now };
      const requests: string[] = [];
      const fetchImpl: typeof fetch = async (_, init) => {
        requests.push(String(init?.body));
        now = input.expiresAt;
        return Response.json({ data: { shop: { currencyCode: "USD" } } });
      };
      const provider =
        step !== "currency"
          ? createSessionShopifyCouponProvider({
              clock,
              fetchImpl,
              resolveShopSession: async () => {
                now = input.expiresAt;
                return {
                  graphqlEndpoint: "https://shop.example.org/graphql",
                  accessToken: "fixture",
                };
              },
            })
          : createShopifyDiscountCouponProvider({ ...options, clock, fetchImpl });
      await expect(
        provider.createSingleUseCoupon(
          step === "session"
            ? input
            : step === "shipping session"
              ? { ...input, rewardType: "free_shipping", rewardValue: 0 }
              : { ...input, rewardType: "fixed_amount_off", currencyCode: "USD" },
        ),
      ).rejects.toMatchObject({ detail: { reason: "coupon_expired" } });
      expect(requests).toEqual(
        step !== "currency" ? [] : [expect.stringContaining("query ShopCurrency")],
      );
    },
  );

  it("refuses a fixed reward in a different currency before creating a discount", async () => {
    const provider = createShopifyDiscountCouponProvider({
      ...options,
      fetchImpl: async (_, init) => {
        expect(String(init?.body)).toContain("query ShopCurrency");
        return Response.json({ data: { shop: { currencyCode: "CAD" } } });
      },
    });
    await expect(
      provider.createSingleUseCoupon({
        ...input,
        rewardType: "fixed_amount_off",
        currencyCode: "USD",
      }),
    ).rejects.toMatchObject({
      name: "CouponPreDispatchError",
      code: "invalid_command",
      detail: { reason: "discount_currency_mismatch", shopCurrency: "CAD", currencyCode: "USD" },
    });
  });

  it("rejects invalid shop domains and fails closed on rejected or incomplete responses", async () => {
    for (const shopDomain of [
      "shop.myshopify.com.example.org",
      "http://shop.myshopify.com",
      "shop.myshopify.com/path",
    ]) {
      expect(() => createShopifyDiscountCouponProvider({ ...options, shopDomain })).toThrow();
    }
    for (const payload of [
      { errors: [{ message: "denied" }] },
      {
        data: {
          discountCodeBasicCreate: {
            codeDiscountNode: { id: "ignored" },
            userErrors: [{ message: "taken" }],
          },
        },
      },
      { data: { discountCodeBasicCreate: { userErrors: [] } } },
    ]) {
      const provider = createShopifyDiscountCouponProvider({
        ...options,
        fetchImpl: async () => Response.json(payload),
      });
      await expect(provider.createSingleUseCoupon(input)).rejects.toThrow();
    }
  });
});
