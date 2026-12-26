// The composed app sends sampling invites through the tenant's sender gate, gives a Klaviyo
// provider the invite's event, and under REVIEWS_SHADOW_MODE records billing, video and Shop App
// writes instead of calling Shopify, Cloudflare or Mux.
import { randomBytes, randomUUID } from "node:crypto";
import type { MailProviderDispatch, MailProviderSendPayload } from "@archwayai/sender-port";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { FREE_PRODUCT_DISCLOSURE_TEXT } from "../../src/domain/sampling.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createKlaviyoEventMailProvider } from "../../src/service/mail-providers.ts";
import type { PinnedHttpsRequest } from "../../src/service/pinned-https.ts";
import { createWorld, DAY, lead, MINUTE, reviewInput, type World } from "../support/world.ts";

const secret32 = () => randomBytes(32).toString("base64");

function env(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    DATABASE_URL: "postgresql://localhost/reviews",
    APP_BASE_URL: "https://reviews.example.org",
    KEYRING_JSON: JSON.stringify({ k1: secret32() }),
    KEYRING_PRIMARY_KEY_ID: "k1",
    CHECKOUT_SIGNING_SECRET: secret32(),
    SENDER_HMAC_SECRET: secret32(),
    ...overrides,
  };
}

const SHADOW_SHOPIFY = {
  REVIEWS_SHADOW_MODE: "1",
  SHOPIFY_CLIENT_ID: "synthetic_shopify_client_id",
  SHOPIFY_CLIENT_SECRET: secret32(),
};

let w: World;
beforeAll(async () => {
  w = await createWorld();
});
afterAll(() => w.close());
afterEach(() => {
  vi.restoreAllMocks();
});

type App = ReturnType<typeof composeReviewsApp>;

async function setSenderAdapter(app: App, tenantId: string, senderAdapter: string) {
  const proposal = {
    schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
    requestPolicy: {
      enabled: true,
      consentMode: "subscribed_only",
      senderName: "Sample Store",
      senderDomain: "mail.sample-store.example.com",
      postalAddress: "100 Main St, Austin, TX 78701",
      senderAdapter,
    },
  };
  await app.core.applyProfile(
    tenantId,
    proposal,
    await app.core.planProfile(tenantId, proposal),
    lead,
  );
}

async function dueInvite(app: App, tenantId: string, email: string) {
  const draft = await app.sampling.createCampaign(tenantId, {
    name: "Seeding",
    productIds: ["prod-s"],
    disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
    inviteDelayDays: 1,
  });
  const campaign = await app.sampling.transition(tenantId, draft.id, "activate");
  await app.sampling.enrollRecipients(tenantId, campaign.id, [{ email, productId: "prod-s" }]);
  const [row] = await app.sampling.listRecipients(tenantId, campaign.id);
  await app.sampling.markShipped(tenantId, campaign.id, [row!.id]);
  w.clock.advance(2 * DAY);
}

describe("sampling invites in the composed app", () => {
  it("sends no live invite for a capture tenant on a Resend deployment, and defers it without failing it", async () => {
    const live: MailProviderSendPayload[] = [];
    const resend: MailProviderDispatch = {
      provider: "resend",
      async sendRaw(payload) {
        live.push(payload);
        return { providerMessageId: `re-${live.length}` };
      },
    };
    const app = composeReviewsApp(w.pool, parseRuntimeConfig(env()), w.clock, {
      mailProvider: resend,
    });
    const { id: tenantId } = await w.tenant();
    await setSenderAdapter(app, tenantId, "capture");
    await dueInvite(app, tenantId, "taster@example.com");

    expect(await app.sampling.dispatchDueInvites(tenantId)).toEqual({
      claimed: 1,
      invited: 0,
      failed: 0,
      suppressed: 0,
    });
    expect(live).toEqual([]);
    const roster = await w.pool.query<{ status: string; attempts: number; error: string | null }>(
      `select status, invite_attempts as attempts, last_invite_error as error
       from sampling_recipient where tenant_id = $1`,
      [tenantId],
    );
    expect(roster.rows).toEqual([{ status: "shipped", attempts: 0, error: null }]);

    // Once the merchant moves to the live adapter, the deferred invite goes out after the lease.
    await setSenderAdapter(app, tenantId, "resend");
    w.clock.advance(16 * MINUTE);
    expect(await app.sampling.dispatchDueInvites(tenantId)).toMatchObject({ invited: 1 });
    expect(live.map((p) => p.toEmail)).toEqual(["taster@example.com"]);
  });

  it("hands a Klaviyo provider the sampling invite's event", async () => {
    const calls: PinnedHttpsRequest[] = [];
    const klaviyo = createKlaviyoEventMailProvider({
      apiKey: "pk_test_klaviyo_key",
      transport: async (request) => {
        calls.push(request);
        return { status: 202 };
      },
      resolveHostIps: async () => ["93.184.216.34"],
    });
    const app = composeReviewsApp(w.pool, parseRuntimeConfig(env()), w.clock, {
      mailProvider: klaviyo,
    });
    const { id: tenantId } = await w.tenant();
    // An injected provider is matched against its own name, and the Klaviyo provider's is "resend".
    await setSenderAdapter(app, tenantId, "resend");
    await dueInvite(app, tenantId, "klaviyo-taster@example.com");

    expect(await app.sampling.dispatchDueInvites(tenantId)).toMatchObject({ invited: 1 });
    expect(calls).toHaveLength(1);
    const attributes = (JSON.parse(calls[0]!.body) as { data: { attributes: any } }).data
      .attributes;
    expect(attributes.metric.data.attributes.name).toBe("Archway Review Sampling Invited");
    expect(attributes.profile.data.attributes.email).toBe("klaviyo-taster@example.com");
  });
});

/** A shadow-mode app with Shopify configured. `live` lists every live call it tried. */
function shadowApp(overrides: Record<string, string> = {}) {
  const recorded: Record<string, unknown>[] = [];
  const live: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    live.push(String(input));
    throw new Error("no live call in shadow mode");
  });
  const app = composeReviewsApp(
    w.pool,
    parseRuntimeConfig(env({ ...SHADOW_SHOPIFY, ...overrides })),
    w.clock,
    {
      shadowLog: (line) => recorded.push(JSON.parse(line) as Record<string, unknown>),
      resolveShopSession: async () => {
        live.push("resolveShopSession");
        throw new Error("no shop session in shadow mode");
      },
    },
  );
  const actions = (action: string) =>
    recorded.filter((line) => line.event === "reviews_shadow_fenced" && line.action === action);
  return { app, live, actions };
}

describe("REVIEWS_SHADOW_MODE=1 records instead of calling a live provider", () => {
  it("records a paid plan checkout and creates no Shopify charge", async () => {
    const { app, live, actions } = shadowApp();
    const { id: tenantId } = await w.tenant();
    const returnUrl = "https://admin.example.org/billing/return";

    const checkout = await app.billing.createSubscriptionCheckout(
      tenantId,
      { planTier: "growth", returnUrl },
      lead,
    );

    expect(live).toEqual([]);
    expect(checkout.confirmationUrl).toBe(returnUrl);
    expect(actions("billing_subscription_create")).toEqual([
      expect.objectContaining({ tenantId, planTier: "growth", billingInterval: "monthly" }),
    ]);
  });

  it("records a video upload and sends no bytes to the video provider", async () => {
    const { app, live, actions } = shadowApp({
      VIDEO_PROVIDER: "cloudflare_stream",
      VIDEO_CLOUDFLARE_ACCOUNT_ID: randomBytes(16).toString("hex"),
      VIDEO_CLOUDFLARE_API_TOKEN: randomBytes(24).toString("hex"),
    });
    const { id: tenantId } = await w.tenant();
    const { reviewId } = await app.core.submitReview(tenantId, reviewInput());
    const mediaId = randomUUID();
    await w.pool.query(
      `insert into public.review_media (id, tenant_id, review_id, kind, storage_key, status)
       values ($1, $2, $3, 'video', $4, 'published')`,
      [mediaId, tenantId, reviewId, `video-test/${mediaId}`],
    );

    const processed = await app.videoProcessing!.submitMediaForProcessing(tenantId, {
      reviewId,
      mediaId,
      bytes: new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]),
      mimeType: "video/mp4",
    });

    expect(live).toEqual([]);
    expect(processed).toMatchObject({ provider: "cloudflare_stream" });
    expect(actions("video_upload")).toEqual([
      expect.objectContaining({ tenantId, reviewId, mediaId, provider: "cloudflare_stream" }),
    ]);
  });

  it("records a Shop App sync and calls no Shopify Admin API", async () => {
    const { app, live, actions } = shadowApp();
    const { id: tenantId } = await w.tenant();

    const synced = await app.shopAppSync!.syncProductReviewsToShopApp(tenantId, "123456");

    expect(live).toEqual([]);
    expect(synced).toEqual({ productId: "123456", reviewCount: 0 });
    expect(actions("shop_app_sync")).toEqual([
      expect.objectContaining({ tenantId, productId: "123456", reviewCount: 0 }),
    ]);
  });
});
