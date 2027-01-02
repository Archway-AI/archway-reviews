import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { renderStructuredIncentiveDisclosure } from "../../src/domain/incentive-disclosure.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createIncentiveService } from "../../src/service/incentives.ts";
import { createRatingSyncService } from "../../src/service/rating-sync.ts";
import {
  createShadowCouponProvider,
  createShadowSinkMailProvider,
  createShadowSyndicationTransport,
  createShadowWebhookTransport,
} from "../../src/service/shadow-fence.ts";
import {
  buildFlowTriggerPayload,
  createShopifyFlowSender,
} from "../../src/service/shopify-flow.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { insertRequestPolicy } from "../../src/store/profiles.ts";
import { createWorld, lead, reviewInput } from "../support/world.ts";

interface RecordedSinkRequest {
  readonly method: string;
  readonly pathname: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: unknown;
}

const secret32 = () => randomBytes(32).toString("base64");

function baseEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    DATABASE_URL: "postgresql://localhost/reviews",
    APP_BASE_URL: "https://reviews.example.org",
    KEYRING_JSON: JSON.stringify({ primary: secret32() }),
    KEYRING_PRIMARY_KEY_ID: "primary",
    CHECKOUT_SIGNING_SECRET: secret32(),
    SENDER_HMAC_SECRET: secret32(),
    ...overrides,
  };
}

describe("Reviews shadow fence config parsing", () => {
  it("parses REVIEWS_SHADOW_MODE, REVIEWS_SHADOW_SINK_URL, and MAIL_PROVIDER=shadow_sink", () => {
    const cfg = parseRuntimeConfig(
      baseEnv({
        REVIEWS_SHADOW_MODE: "1",
        REVIEWS_SHADOW_SINK_URL: "http://127.0.0.1:9922///",
        MAIL_PROVIDER: "shadow_sink",
      }),
    );
    expect(cfg.shadowMode).toBe(true);
    expect(cfg.shadowSinkUrl).toBe("http://127.0.0.1:9922");
    expect(cfg.mail).toEqual({
      provider: "shadow_sink",
      sinkUrl: "http://127.0.0.1:9922",
    });

    const logOnly = parseRuntimeConfig(
      baseEnv({
        REVIEWS_SHADOW_MODE: "true",
        MAIL_PROVIDER: "shadow_sink",
      }),
    );
    expect(logOnly.shadowMode).toBe(true);
    expect(logOnly.shadowSinkUrl).toBeUndefined();
    expect(logOnly.mail).toEqual({ provider: "shadow_sink" });
  });

  it("rejects invalid REVIEWS_SHADOW_MODE or REVIEWS_SHADOW_SINK_URL fail-closed", () => {
    expect(() => parseRuntimeConfig(baseEnv({ REVIEWS_SHADOW_MODE: "maybe" }))).toThrow(
      /REVIEWS_SHADOW_MODE/,
    );
    expect(() =>
      parseRuntimeConfig(
        baseEnv({
          REVIEWS_SHADOW_MODE: "1",
          REVIEWS_SHADOW_SINK_URL: "http://user:pass@127.0.0.1:9922",
        }),
      ),
    ).toThrow(/REVIEWS_SHADOW_SINK_URL/);
    expect(() =>
      parseRuntimeConfig(
        baseEnv({
          REVIEWS_SHADOW_MODE: "1",
          REVIEWS_SHADOW_SINK_URL: "ftp://127.0.0.1:9922",
        }),
      ),
    ).toThrow(/REVIEWS_SHADOW_SINK_URL/);
  });
});

describe("Reviews shadow fence intercepts all external writes with 0 live calls", () => {
  const sinkRequests: RecordedSinkRequest[] = [];
  let sinkServer: ReturnType<typeof createServer>;
  let sinkUrl = "";

  beforeAll(async () => {
    sinkServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      let parsed: unknown = raw;
      try {
        parsed = raw ? JSON.parse(raw) : null;
      } catch {}
      sinkRequests.push({
        method: req.method ?? "GET",
        pathname: url.pathname,
        headers: { ...req.headers },
        body: parsed,
      });

      if (url.pathname === "/resend/emails") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: `shdw_rev_mail_${sinkRequests.length}` }));
        return;
      }
      if (url.pathname.startsWith("/webhook/reviews/")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, id: `shdw_rev_act_${sinkRequests.length}` }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unexpected_path" }));
    });
    await new Promise<void>((resolve) => sinkServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = sinkServer.address() as AddressInfo;
    sinkUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => sinkServer.close(() => resolve()));
  });

  it("fences shopify-flow, coupon issuance, shadow mail, outbound webhooks, and retail syndication directly", async () => {
    sinkRequests.length = 0;
    let liveCalls = 0;
    const tenantId = randomUUID();

    // 1) Shopify Flow sender in shadow mode never resolves a shop session or hits Shopify.
    const flow = createShopifyFlowSender({
      resolveShopSession: async () => {
        liveCalls += 1;
        throw new Error("live_shopify_session_must_not_be_called");
      },
      fetchImpl: async () => {
        liveCalls += 1;
        throw new Error("live_shopify_graphql_must_not_be_called");
      },
      shadowMode: true,
      shadowSinkUrl: sinkUrl,
    });
    const payload = buildFlowTriggerPayload({
      handle: "review-published",
      productId: "123456",
      customerId: "999",
      reviewId: randomUUID(),
      verifiedBuyer: true,
      incentiveDisclosed: false,
      hasMedia: false,
    });
    expect(await flow.send(tenantId, "review-published", payload ?? {})).toEqual({ ok: true });

    // 2) Shadow coupon provider creates + revokes synthetic discounts via shadow sink.
    const coupons = createShadowCouponProvider({ sinkUrl });
    const created = await coupons.createSingleUseCoupon({
      tenantId,
      code: "THANKS-SHDW1",
      rewardType: "percentage_off",
      rewardValue: 15,
      currencyCode: null,
      minOrderCents: null,
      startsAt: new Date("2026-12-01T00:00:00.000Z"),
      expiresAt: new Date("2027-01-01T00:00:00.000Z"),
    });
    expect(created.externalDiscountId).toMatch(/^shdw_discount_/);
    await coupons.revokeCoupon?.({
      tenantId,
      externalDiscountId: created.externalDiscountId!,
    });

    // 3) Shadow mail provider (sink URL mode + structured log mode).
    const mailSink = createShadowSinkMailProvider({ sinkUrl });
    const sent = await mailSink.sendRaw({
      workspaceId: tenantId,
      tenantKey: tenantId,
      idempotencyKey: `mail-${randomUUID()}`,
      fromName: "Shadow Reviews",
      fromEmail: "reviews@example.org",
      toEmail: "buyer@example.org",
      subject: "How was your order?",
      html: "<p>Tell us</p>",
      text: "Tell us",
      headers: {},
    });
    expect(sent.providerMessageId).toMatch(/^shdw_rev_mail_/);

    const logLines: string[] = [];
    const mailLogOnly = createShadowSinkMailProvider({ log: (line) => logLines.push(line) });
    const sentLog = await mailLogOnly.sendRaw({
      workspaceId: tenantId,
      tenantKey: tenantId,
      idempotencyKey: `mail-log-${randomUUID()}`,
      fromName: "Shadow Reviews",
      fromEmail: "reviews@example.org",
      toEmail: "private-buyer@example.org",
      subject: "Log only",
      html: "<p>Log</p>",
      text: "Log",
      headers: {},
    });
    expect(sentLog.providerMessageId).toMatch(/^shdw_rev_mail_/);
    expect(logLines.length).toBe(1);
    expect(logLines[0]).not.toContain("private-buyer@example.org");

    // 4) Shadow outbound webhook + retail syndication transports.
    const webhookTransport = createShadowWebhookTransport({ sinkUrl });
    const whRes = await webhookTransport({
      url: new URL("https://merchant.example.com/webhooks/reviews"),
      pinnedIp: "93.184.216.34",
      headers: { "x-archway-topic": "review.published" },
      body: JSON.stringify({ event: "review.published" }),
      timeoutMs: 5_000,
    });
    expect(whRes.status).toBe(200);

    const syndTransport = createShadowSyndicationTransport({ sinkUrl });
    const synRes = await syndTransport({
      url: new URL("https://partner.example.com/syndication"),
      pinnedIp: "93.184.216.34",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reviews: [] }),
      timeoutMs: 5_000,
    });
    expect(synRes.status).toBe(200);

    expect(liveCalls).toBe(0);
    const paths = sinkRequests.map((r) => r.pathname);
    expect(paths).toContain("/webhook/reviews/shopify_flow");
    expect(paths).toContain("/webhook/reviews/discount_code_create");
    expect(paths).toContain("/webhook/reviews/discount_code_revoke");
    expect(paths).toContain("/resend/emails");
    expect(paths).toContain("/webhook/reviews/outbound_webhook");
    expect(paths).toContain("/webhook/reviews/retail_syndication");
  });

  it("end-to-end composeReviewsApp with REVIEWS_SHADOW_MODE=1 fences sync_rating, rewrite_widget_metafield, incentives, shopify-flow, solicitation emails, and merchant reply emails", async () => {
    sinkRequests.length = 0;
    const w = await createWorld();
    let liveShopifyOrMailCalls = 0;
    try {
      const cfg = parseRuntimeConfig(
        baseEnv({
          REVIEWS_SHADOW_MODE: "1",
          REVIEWS_SHADOW_SINK_URL: sinkUrl,
          MAIL_PROVIDER: "shadow_sink",
          SHOPIFY_CLIENT_ID: "synthetic_shopify_client_id",
          SHOPIFY_CLIENT_SECRET: secret32(),
          CDN_PURGE_PROVIDER: "cloudflare",
          CDN_CLOUDFLARE_ZONE_ID: "zone_shadow_test",
          CDN_CLOUDFLARE_API_TOKEN: "synthetic_cf_token",
          STOREFRONT_REVALIDATE_URL: "https://storefront.example.com/api/revalidate",
          STOREFRONT_REVALIDATE_SECRET: secret32(),
        }),
      );

      const deps = composeReviewsApp(w.pool, cfg, w.clock, {
        resolveShopSession: async () => {
          liveShopifyOrMailCalls += 1;
          throw new Error("live_shopify_session_must_never_be_called_in_shadow_mode");
        },
      });

      const { id: tenantId } = await w.liveTenant();
      await deps.billing.recordSubscriptionUpdate(tenantId, {
        planTier: "growth",
        status: "active",
      });

      // Configure profile with a live-style senderAdapter ("resend") to prove Shadow Mode still sends
      // solicitation & reply emails without pausing or returning capture_blocked!
      await withTenantTransaction(w.pool, tenantId, (db) =>
        insertRequestPolicy(db, {
          tenantId,
          config: {
            enabled: true,
            delayBasis: "delivered",
            delayDays: 0,
            fallbackDays: 0,
            reminders: 0,
            reminderDelayDays: 7,
            dedupWindowDays: 30,
            maxProductsPerRequest: 3,
            consentMode: "existing_customer_optout",
            excludedProductIds: [],
            senderName: "Shadow Merchant",
            senderDomain: "reviews.example.org",
            postalAddress: "100 Shadow Plaza, Austin, TX 78701",
            senderAdapter: "resend",
          },
          approvedById: lead.id,
          approvedByRole: lead.role,
          now: w.clock.now(),
        }),
      );

      // 1) Publish a review -> triggers Shopify Flow + enqueues sync_rating, rewrite_widget_metafield, purge_cdn, revalidate_storefront.
      const sub = await deps.core.submitReview(
        tenantId,
        reviewInput({
          subject: { kind: "product", productId: "777001" },
          content: { title: "Shadow product", rating: 5, body: "Fantastic shadow test product!" },
          author: { customerId: "9001", displayName: "Author", email: "author@example.org" },
        }),
      );
      await deps.core.decide(
        tenantId,
        sub.reviewId,
        { action: "publish", revision: 1 },
        lead,
        `cmd-pub-${randomUUID()}`,
      );

      // Drain rating sync outbox -> must execute sync_rating, rewrite_widget_metafield, purge_cdn, revalidate_storefront against shadow sink!
      expect(deps.ratingSync).toBeDefined();
      const drained = await deps.ratingSync!.drainOutbox(tenantId);
      expect(drained).toBeGreaterThanOrEqual(4);
      const remainingOpen = await deps.core.outbox(tenantId, { open: true });
      expect(remainingOpen).toHaveLength(0);

      // Direct createRatingSyncService shadow override also blocks live callbacks passed in deps.
      const directRatingSync = createRatingSyncService({
        pool: w.pool,
        clock: w.clock,
        core: deps.core,
        shadowMode: true,
        shadowSinkUrl: sinkUrl,
        writeHostMetafields: async () => {
          liveShopifyOrMailCalls += 1;
          throw new Error("live_writeHostMetafields_must_not_run");
        },
        writeWidgetMetafield: async () => {
          liveShopifyOrMailCalls += 1;
          throw new Error("live_writeWidgetMetafield_must_not_run");
        },
      });
      await directRatingSync.syncProductRating(tenantId, "777001");

      // 2) Incentives: issue coupon -> synthetic shdw_discount_* forwarded to shadow sink, 0 live Shopify calls!
      await deps.incentives.upsertProgram(
        tenantId,
        {
          enabled: true,
          rewardType: "percentage_off",
          rewardValue: 10,
          codePrefix: "SHADOW",
          expiresInDays: 14,
          requireMedia: false,
          disclosureText: renderStructuredIncentiveDisclosure({
            rewardType: "percentage_off",
            rewardValue: 10,
            requireMedia: false,
            presetId: "standard",
          }),
        },
        lead,
      );
      const issued = await deps.incentives.issueForReview(tenantId, sub.reviewId);
      expect(issued.issued).toBe(true);
      if (issued.issued) {
        expect(issued.issuance.externalDiscountId).toMatch(/^shdw_discount_/);
      }

      // Also verify createIncentiveService direct shadow override blocks live couponProvider.
      const directIncentives = createIncentiveService({
        pool: w.pool,
        clock: w.clock,
        shadowMode: true,
        shadowSinkUrl: sinkUrl,
        couponProvider: {
          name: "shopify",
          async createSingleUseCoupon() {
            liveShopifyOrMailCalls += 1;
            throw new Error("live_coupon_provider_must_not_run");
          },
        },
      });
      const sub2 = await deps.core.submitReview(
        tenantId,
        reviewInput({
          subject: { kind: "product", productId: "777002" },
          content: { title: "Second", rating: 4, body: "Second review" },
          author: { customerId: "9002", displayName: "Author Two", email: "author2@example.org" },
          order: { orderId: "order-2", lineItemId: "li-2" },
        }),
      );
      const issued2 = await directIncentives.issueForReview(tenantId, sub2.reviewId);
      expect(issued2.issued).toBe(true);

      // 3) Review solicitation email -> processes due job and reaches "sent" (not queued/paused)!
      await deps.requests.recordOrderCreated(tenantId, {
        orderId: "ord-shadow-1",
        customerId: "cust-1",
        email: "buyer@example.org",
        displayName: "Buyer One",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-1", productId: "777001", title: "Widget", imageUrl: null }],
      });
      await deps.requests.handleFulfillmentDelivered(tenantId, "ord-shadow-1");
      w.clock.advance(60_000);
      const processed = await deps.requests.processDueJobs("shadow-worker", 10);
      expect(processed).toBeGreaterThanOrEqual(1);
      const health = await deps.requests.healthCard(tenantId);
      expect(health.byState.sent).toBe(1);

      // 4) Merchant emailed reply -> succeeds (NOT capture_blocked!) and hits /resend/emails at shadow sink!
      const reply = await deps.replies.postReply(
        tenantId,
        sub.reviewId,
        {
          body: "Thank you for your review!",
          shownOnSite: true,
          emailed: true,
          recipientEmail: "author@example.org",
        },
        lead,
      );
      expect(reply.emailed).toBe(true);
      expect(reply.shownOnSite).toBe(true);

      expect(liveShopifyOrMailCalls).toBe(0);
      const sinkPaths = sinkRequests.map((r) => r.pathname);
      expect(sinkPaths).toContain("/webhook/reviews/shopify_flow");
      expect(sinkPaths).toContain("/webhook/reviews/sync_rating");
      expect(sinkPaths).toContain("/webhook/reviews/rewrite_widget_metafield");
      expect(sinkPaths).toContain("/webhook/reviews/purge_cdn");
      expect(sinkPaths).toContain("/webhook/reviews/revalidate_storefront");
      expect(sinkPaths).toContain("/webhook/reviews/discount_code_create");
      expect(sinkPaths.filter((p) => p === "/resend/emails").length).toBeGreaterThanOrEqual(2);
    } finally {
      await w.close();
    }
  });

  it("fences every configured AI provider: no live model call from admin or storefront paths", async () => {
    sinkRequests.length = 0;
    const w = await createWorld();
    let liveAiCalls = 0;
    try {
      const cfg = parseRuntimeConfig(
        baseEnv({
          REVIEWS_SHADOW_MODE: "1",
          REVIEWS_SHADOW_SINK_URL: sinkUrl,
          AI_PROVIDER: "anthropic",
          AI_API_KEY: "sk-ant-shadow-test-not-real",
          AI_MODEL: "claude-shadow-test",
        }),
      );
      const deps = composeReviewsApp(w.pool, cfg, w.clock, {
        aiFetch: async () => {
          liveAiCalls += 1;
          throw new Error("live_ai_call_must_never_happen_in_shadow_mode");
        },
      });
      const translations = deps.translations;
      if (!translations) throw new Error("a configured AI provider must enable translations");
      const { id: tenantId } = await w.tenant();
      const body = "La taza es muy mala y se rompió el primer día.";
      const { reviewId } = await w.core.submitReview(
        tenantId,
        reviewInput({ content: { title: "Muy mala", body, rating: 1 }, language: "es" }),
      );
      await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${reviewId}`);

      // Admin translate, then a mirrored storefront read's background job.
      await expect(
        translations.translateReview(tenantId, reviewId, "en", lead),
      ).rejects.toMatchObject({ code: "ai_unavailable", detail: { reason: "shadow_mode" } });
      translations.schedule(tenantId, "de", [{ reviewId, revision: 1 }]);
      await translations.idle();
      // Admin summary and reply draft.
      const review = { id: reviewId, revision: 1, rating: 1, title: null, body };
      await expect(deps.aiSummarizeProvider?.([review])).rejects.toMatchObject({
        code: "ai_unavailable",
      });
      await expect(deps.aiDraftProvider?.(review)).rejects.toMatchObject({
        code: "ai_unavailable",
      });

      expect(liveAiCalls).toBe(0);
      const recorded = sinkRequests.filter(
        (r) => r.pathname === "/webhook/reviews/ai_provider_call",
      );
      expect(new Set(recorded.map((r) => (r.body as { task?: unknown }).task))).toEqual(
        new Set(["translate", "summarize", "draft_reply"]),
      );
      // Sizes only: the sink never sees review text.
      expect(JSON.stringify(recorded)).not.toContain("muy mala");
      const { rows } = await w.pool.query<{ n: number }>(
        "select count(*)::int as n from review_translation where tenant_id = $1",
        [tenantId],
      );
      expect(rows[0]?.n).toBe(0);
    } finally {
      await w.close();
    }
  });
});
