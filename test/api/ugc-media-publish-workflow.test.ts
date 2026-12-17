import { randomSecret, signedWebhook } from "@archwayai/host-kit/testing";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  renderReviewsWidgetSectionHtml,
  type WidgetRatingSummary,
  type WidgetReviewItem,
} from "../../packages/reviews-widgets/src/index.ts";
import { signAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp, createNodeReviewsServer } from "../../src/runtime/server.ts";
import { agent, createWorld, DAY, lead, moderator } from "../support/world.ts";

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.byteLength, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makeExifPng(): Uint8Array {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(24, 0);
  ihdr.writeUInt32BE(18, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const exif = pngChunk("eXIf", Buffer.from("GPS_SECRET_COORD_42", "utf8"));
  const idat = pngChunk(
    "IDAT",
    Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01]),
  );
  const iend = pngChunk("IEND", Buffer.alloc(0));
  return new Uint8Array(Buffer.concat([sig, pngChunk("IHDR", ihdr), exif, idat, iend]));
}

interface AdminCaller {
  readonly id: string;
  readonly kind: "person" | "agent";
  readonly role: "lead" | "moderator";
}

const LEAD_CALLER: AdminCaller = { id: lead.id, kind: "person", role: "lead" };
const MODERATOR_CALLER: AdminCaller = { id: moderator.id, kind: "person", role: "moderator" };
const AGENT_CALLER: AdminCaller = { id: agent.id, kind: "agent", role: "moderator" };

function adminHeaders(
  secret: string,
  method: string,
  path: string,
  tenantId: string,
  nowMs: number,
  body = "",
  caller: AdminCaller = LEAD_CALLER,
): Record<string, string> {
  const timestamp = Math.floor(nowMs / 1000);
  const signature = signAdminS2SRequest({
    secret,
    timestamp,
    method,
    pathnameAndQuery: path,
    rawBody: body,
    tenantId,
    actorId: caller.id,
    actorKind: caller.kind,
    role: caller.role,
  });
  return {
    "content-type": "application/json",
    "x-archway-timestamp": String(timestamp),
    "x-archway-tenant": tenantId,
    "x-archway-actor": caller.id,
    "x-archway-actor-kind": caller.kind,
    "x-archway-role": caller.role,
    "x-archway-admin-signature": signature,
  };
}

async function createUgcHarness() {
  const w = await createWorld();
  const adminSecret = randomSecret();
  const shopifySecret = randomSecret();
  const sentEmails: Array<{ readonly text: string; readonly html: string }> = [];
  let flowDispatchAttempts = 0;

  const config = parseRuntimeConfig({
    MEDIA_CACHE_MAX_AGE_SEC: "0",
    DATABASE_URL: w.pool.options.connectionString!,
    HOST: "127.0.0.1",
    PORT: "3000",
    APP_BASE_URL: "https://reviews.example.org",
    KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
    KEYRING_PRIMARY_KEY_ID: "primary",
    CHECKOUT_SIGNING_SECRET: randomSecret(),
    SENDER_HMAC_SECRET: randomSecret(),
    ADMIN_HMAC_SECRET: adminSecret,
    SHOPIFY_CLIENT_ID: "shopify-ugc-workflow",
    SHOPIFY_CLIENT_SECRET: shopifySecret,
  });

  const deps = composeReviewsApp(w.pool, config, w.clock, {
    mailProvider: {
      provider: "capture",
      async sendRaw(payload) {
        sentEmails.push({ text: payload.text, html: payload.html });
        return { providerMessageId: `cap-${sentEmails.length}` };
      },
    },
    resolveShopSession: async () => {
      flowDispatchAttempts += 1;
      return null;
    },
  });
  const http = createNodeReviewsServer({ ...deps, port: 0 });
  const addr = await http.start();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  async function setupDeliveredOrderWithPhoto(opts: {
    readonly shopDomain: string;
    readonly orderNum: number;
    readonly customerNum: number;
    readonly webhookPrefix: string;
  }) {
    const tenant = await deps.core.createTenant({ host: "shopify", shopKey: opts.shopDomain });

    // Configure post-fulfillment requests via normal Admin Config-as-Code HTTP routes.
    const exportRes = await fetch(`${baseUrl}/v1/admin/profile`, {
      headers: adminHeaders(
        adminSecret,
        "GET",
        "/v1/admin/profile",
        tenant.id,
        w.clock.now().getTime(),
      ),
    });
    expect(exportRes.status).toBe(200);
    const current = (await exportRes.json()) as {
      version: number;
      profile: { requestPolicy: Record<string, unknown> } & Record<string, unknown>;
    };
    const desiredProfile = {
      ...current.profile,
      requestPolicy: {
        ...current.profile.requestPolicy,
        enabled: true,
        senderAdapter: "capture",
        senderName: "UGC Store",
        senderDomain: "reviews.example.com",
        delayDays: 0,
        postalAddress: "100 Main St, Austin, TX 78701",
      },
    };
    const planBody = JSON.stringify({ proposal: desiredProfile });
    const planRes = await fetch(`${baseUrl}/v1/admin/profile/diff`, {
      method: "POST",
      headers: adminHeaders(
        adminSecret,
        "POST",
        "/v1/admin/profile/diff",
        tenant.id,
        w.clock.now().getTime(),
        planBody,
      ),
      body: planBody,
    });
    expect(planRes.status).toBe(200);
    const plan = (await planRes.json()) as { planHash: string };

    const applyBody = JSON.stringify({
      proposal: desiredProfile,
      expectedVersion: current.version,
      planHash: plan.planHash,
    });
    const applyRes = await fetch(`${baseUrl}/v1/admin/profile/apply`, {
      method: "POST",
      headers: adminHeaders(
        adminSecret,
        "POST",
        "/v1/admin/profile/apply",
        tenant.id,
        w.clock.now().getTime(),
        applyBody,
      ),
      body: applyBody,
    });
    expect(applyRes.status).toBe(200);

    const { token: feedToken } = await deps.feed.rotateToken(tenant.id);

    // Deliver signed Shopify order + delivery webhooks through POST /v1/webhooks/shopify.
    const orderWh = signedWebhook({
      secret: shopifySecret,
      shopDomain: opts.shopDomain,
      topic: "orders/create",
      webhookId: `${opts.webhookPrefix}-order`,
      body: {
        id: opts.orderNum,
        test: false,
        email: `buyer-${opts.orderNum}@ugc.example.com`,
        buyer_accepts_marketing: true,
        customer: { id: opts.customerNum, first_name: "Maya" },
        line_items: [{ id: 101, product_id: "prod-storybook-1", title: "Bedtime Storybook" }],
      },
    });
    expect(
      (
        await fetch(`${baseUrl}/v1/webhooks/shopify`, {
          method: "POST",
          headers: orderWh.headers,
          body: orderWh.body,
        })
      ).status,
    ).toBe(200);

    const deliveredWh = signedWebhook({
      secret: shopifySecret,
      shopDomain: opts.shopDomain,
      topic: "fulfillments/update",
      webhookId: `${opts.webhookPrefix}-delivered`,
      body: { order_id: opts.orderNum, shipment_status: "delivered" },
    });
    expect(
      (
        await fetch(`${baseUrl}/v1/webhooks/shopify`, {
          method: "POST",
          headers: deliveredWh.headers,
          body: deliveredWh.body,
        })
      ).status,
    ).toBe(200);

    // Process due request workflow -> extract signed collection token from dispatched email.
    const emailIdx = sentEmails.length;
    expect(await deps.requests.processDueJobs("ugc-worker", 10)).toBeGreaterThanOrEqual(1);
    expect(sentEmails.length).toBe(emailIdx + 1);
    const tokenMatch = /\/v1\/collect\/([A-Za-z0-9._-]+)/.exec(sentEmails[emailIdx]!.text);
    expect(tokenMatch?.[1]).toBeTruthy();
    const linkToken = tokenMatch![1]!;

    // Buyer loads 1-tap form, submits verified review, and uploads an EXIF-bearing photo.
    const formRes = await fetch(`${baseUrl}/v1/collect/${encodeURIComponent(linkToken)}`);
    expect(formRes.status).toBe(200);

    const submitRes = await fetch(`${baseUrl}/v1/collect/${encodeURIComponent(linkToken)}/submit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        productId: "prod-storybook-1",
        rating: 5,
        title: "Our kids read it nightly",
        body: "Gorgeous illustrations and sturdy binding — sharing a photo of the cover!",
      }),
    });
    expect(submitRes.status).toBe(201);
    const { reviewId } = (await submitRes.json()) as { reviewId: string };

    const mediaUploadRes = await fetch(
      `${baseUrl}/v1/collect/${encodeURIComponent(linkToken)}/reviews/${reviewId}/media`,
      {
        method: "POST",
        headers: { "content-type": "image/png" },
        body: Buffer.from(makeExifPng()),
      },
    );
    expect(mediaUploadRes.status).toBe(201);
    const uploaded = (await mediaUploadRes.json()) as {
      mediaId: string;
      kind: string;
      width: number;
      height: number;
      strippedMetadata: boolean;
    };
    expect(uploaded).toMatchObject({
      kind: "image",
      width: 24,
      height: 18,
      strippedMetadata: true,
    });

    return { tenant, linkToken, reviewId, uploaded, feedToken };
  }

  function renderWidgetForPdp(pdp: {
    readonly reviews: readonly WidgetReviewItem[];
    readonly summary: WidgetRatingSummary;
  }): string {
    return renderReviewsWidgetSectionHtml({
      subjectKind: "product",
      summary: pdp.summary,
      reviews: pdp.reviews,
      jsonLd: {
        productName: "Bedtime Storybook",
        productUrl: "https://ugc-workflow.myshopify.com/products/prod-storybook-1",
        productId: "prod-storybook-1",
      },
    });
  }

  return {
    w,
    deps,
    baseUrl,
    adminSecret,
    shopifySecret,
    getFlowDispatchAttempts: () => flowDispatchAttempts,
    setupDeliveredOrderWithPhoto,
    renderWidgetForPdp,
    async close() {
      await http.close();
      await w.close();
    },
  };
}

describe("Verified-buyer photo review -> moderation publish -> storefront media workflow", () => {
  it("publishes buyer-uploaded review media on moderation publish through the normal HTTP entry point", async () => {
    const h = await createUgcHarness();
    try {
      const { tenant, reviewId, uploaded } = await h.setupDeliveredOrderWithPhoto({
        shopDomain: "ugc-workflow.myshopify.com",
        orderNum: 7001,
        customerNum: 801,
        webhookPrefix: "wh-ugc-1",
      });

      // Before moderation publish, neither review nor uploaded photo leaks publicly.
      const prePageRes = await fetch(
        `${h.baseUrl}/v1/${tenant.publicKey}/products/prod-storybook-1/reviews`,
      );
      expect(prePageRes.status).toBe(200);
      const prePdp = (await prePageRes.json()) as {
        reviews: WidgetReviewItem[];
        summary: WidgetRatingSummary;
      };
      expect(prePdp.reviews).toHaveLength(0);
      expect(h.renderWidgetForPdp(prePdp)).toContain('data-count="0"');
      expect(h.renderWidgetForPdp(prePdp)).not.toContain("<img");
      expect(
        (await fetch(`${h.baseUrl}/v1/${tenant.publicKey}/media/${uploaded.mediaId}`)).status,
      ).toBe(404);

      // Merchant moderator inspects the blind top-level queue array and publishes the review.
      const queueRes = await fetch(`${h.baseUrl}/v1/admin/moderation/queue`, {
        headers: adminHeaders(
          h.adminSecret,
          "GET",
          "/v1/admin/moderation/queue",
          tenant.id,
          h.w.clock.now().getTime(),
        ),
      });
      expect(queueRes.status).toBe(200);
      const queue = (await queueRes.json()) as Array<{
        review: { id: string; pending: { n: number } };
      }>;
      expect(Array.isArray(queue)).toBe(true);
      const queued = queue.find((i) => i.review.id === reviewId);
      expect(queued).toBeDefined();

      const decidePath = `/v1/admin/moderation/items/${reviewId}/decide`;
      const decideBody = JSON.stringify({
        commandId: "cmd-ugc-publish-1",
        decision: { action: "publish", revision: queued!.review.pending.n },
      });
      const decideRes = await fetch(`${h.baseUrl}${decidePath}`, {
        method: "POST",
        headers: adminHeaders(
          h.adminSecret,
          "POST",
          decidePath,
          tenant.id,
          h.w.clock.now().getTime(),
          decideBody,
        ),
        body: decideBody,
      });
      expect(decideRes.status).toBe(200);

      // Storefront PDP, widget SSR, single-review API, and media endpoint expose published photo.
      const pdpRes = await fetch(
        `${h.baseUrl}/v1/${tenant.publicKey}/products/prod-storybook-1/reviews`,
      );
      expect(pdpRes.status).toBe(200);
      expect(pdpRes.headers.get("cache-tag")).toBe(`product:prod-storybook-1,review:${reviewId}`);
      const group = await h.deps.productGroups.upsertGroup(tenant.id, {
        groupKey: "books",
        scope: "sku_family",
        title: "Books",
      });
      await h.deps.productGroups.addMembers(tenant.id, "books", [
        { productId: "prod-storybook-1" },
      ]);
      for (const view of ["group-rollup", "group-reviews", "qa"]) {
        const res = await fetch(
          `${h.baseUrl}/v1/public/${tenant.publicKey}/products/prod-storybook-1/${view}`,
        );
        const tags =
          view === "qa"
            ? ["product:prod-storybook-1"]
            : ["product:prod-storybook-1", `group:${group.id}`];
        expect(res.headers.get("surrogate-key")).toBe(tags.join(" "));
        expect(res.headers.get("cache-tag")).toBe(tags.join(","));
      }
      const pdp = (await pdpRes.json()) as {
        reviews: WidgetReviewItem[];
        summary: WidgetRatingSummary;
      };
      expect(pdp.reviews).toHaveLength(1);
      expect(pdp.reviews[0]!.id).toBe(reviewId);
      expect(pdp.reviews[0]!.verifiedBuyer).toBe(true);
      expect(pdp.reviews[0]!.media).toHaveLength(1);
      expect(pdp.reviews[0]!.media[0]).toMatchObject({
        id: uploaded.mediaId,
        kind: "image",
        width: 24,
        height: 18,
      });
      expect(pdp.reviews[0]!.media[0]!.url).toContain(
        `/v1/${tenant.publicKey}/media/${uploaded.mediaId}`,
      );
      const widgetHtml = h.renderWidgetForPdp(pdp);
      expect(widgetHtml).toContain('data-rating="5.0" data-count="1"');
      expect(widgetHtml).toContain(
        `<img loading="lazy" src="https://reviews.example.org/v1/${tenant.publicKey}/media/${uploaded.mediaId}"`,
      );

      const singleRes = await fetch(`${h.baseUrl}/v1/${tenant.publicKey}/reviews/${reviewId}`);
      expect(singleRes.status).toBe(200);
      const single = (await singleRes.json()) as {
        review: { media: Array<{ id: string; url?: string }> };
      };
      expect(single.review.media.map((m) => m.id)).toEqual([uploaded.mediaId]);

      const mediaRes = await fetch(`${h.baseUrl}/v1/${tenant.publicKey}/media/${uploaded.mediaId}`);
      expect(mediaRes.status).toBe(200);
      expect(mediaRes.headers.get("content-type")).toBe("image/png");
      expect(mediaRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
      expect(mediaRes.headers.get("surrogate-key")).toBe(
        `media:${uploaded.mediaId} review:${reviewId}`,
      );
      expect(mediaRes.headers.get("cache-tag")).toBe(
        `media:${uploaded.mediaId},review:${reviewId}`,
      );
      expect(mediaRes.headers.get("cache-control")).toBe("public, max-age=0, s-maxage=3600");
      const servedBytes = Buffer.from(await mediaRes.arrayBuffer());
      expect(servedBytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      expect(servedBytes.toString("latin1")).not.toContain("GPS_SECRET_COORD");
    } finally {
      await h.close();
    }
  });

  it("enforces actor gating, duplicate approval idempotency without re-firing Flow hooks, and conflict errors", async () => {
    const h = await createUgcHarness();
    try {
      const { tenant, reviewId, uploaded, feedToken } = await h.setupDeliveredOrderWithPhoto({
        shopDomain: "ugc-dup.myshopify.com",
        orderNum: 7002,
        customerNum: 802,
        webhookPrefix: "wh-ugc-dup",
      });

      const decidePath = `/v1/admin/moderation/items/${reviewId}/decide`;
      const pubBody = JSON.stringify({
        commandId: "cmd-dup-pub-1",
        decision: { action: "publish", revision: 1 },
      });

      // Agents may read the queue (200) but cannot decide (403).
      const agentQueue = await fetch(`${h.baseUrl}/v1/admin/moderation/queue`, {
        headers: adminHeaders(
          h.adminSecret,
          "GET",
          "/v1/admin/moderation/queue",
          tenant.id,
          h.w.clock.now().getTime(),
          "",
          AGENT_CALLER,
        ),
      });
      expect(agentQueue.status).toBe(200);
      expect(Array.isArray(await agentQueue.json())).toBe(true);

      const agentDecide = await fetch(`${h.baseUrl}${decidePath}`, {
        method: "POST",
        headers: adminHeaders(
          h.adminSecret,
          "POST",
          decidePath,
          tenant.id,
          h.w.clock.now().getTime(),
          pubBody,
          AGENT_CALLER,
        ),
        body: pubBody,
      });
      expect(agentDecide.status).toBe(403);

      // Person (moderator) publishes -> 200, fires Flow once, creates 1 decision and 4 outbox jobs.
      const flowBeforePublish = h.getFlowDispatchAttempts();
      const firstPub = await fetch(`${h.baseUrl}${decidePath}`, {
        method: "POST",
        headers: adminHeaders(
          h.adminSecret,
          "POST",
          decidePath,
          tenant.id,
          h.w.clock.now().getTime(),
          pubBody,
          MODERATOR_CALLER,
        ),
        body: pubBody,
      });
      expect(firstPub.status).toBe(200);
      const firstDecision = (await firstPub.json()) as { id: string };
      expect(h.getFlowDispatchAttempts()).toBe(flowBeforePublish + 1);

      // Duplicate approval with SAME commandId -> 200 idempotent replay, ZERO duplicate Flow fires or DB writes.
      const replaySame = await fetch(`${h.baseUrl}${decidePath}`, {
        method: "POST",
        headers: adminHeaders(
          h.adminSecret,
          "POST",
          decidePath,
          tenant.id,
          h.w.clock.now().getTime(),
          pubBody,
          LEAD_CALLER,
        ),
        body: pubBody,
      });
      expect(replaySame.status).toBe(200);
      expect(((await replaySame.json()) as { id: string }).id).toBe(firstDecision.id);
      expect(h.getFlowDispatchAttempts()).toBe(flowBeforePublish + 1);

      const decCount = await h.w.pool.query<{ n: number }>(
        "select count(*)::int as n from decision where tenant_id = $1 and review_id = $2",
        [tenant.id, reviewId],
      );
      expect(decCount.rows[0]!.n).toBe(1);
      expect((await h.deps.core.outbox(tenant.id)).length).toBe(4);

      // Duplicate approval with NEW commandId -> 409 no_pending_revision.
      const newPubBody = JSON.stringify({
        commandId: "cmd-dup-pub-2",
        decision: { action: "publish", revision: 1 },
      });
      const replayNew = await fetch(`${h.baseUrl}${decidePath}`, {
        method: "POST",
        headers: adminHeaders(
          h.adminSecret,
          "POST",
          decidePath,
          tenant.id,
          h.w.clock.now().getTime(),
          newPubBody,
        ),
        body: newPubBody,
      });
      expect(replayNew.status).toBe(409);
      expect(await replayNew.json()).toMatchObject({ error: "no_pending_revision" });

      // Same commandId reused with conflicting action -> 409 command_conflict.
      const conflictBody = JSON.stringify({
        commandId: "cmd-dup-pub-1",
        decision: {
          action: "unpublish",
          revision: 1,
          reason: "unrelated",
          evidence: { kind: "span", quote: "Gorgeous illustrations" },
        },
      });
      const conflictRes = await fetch(`${h.baseUrl}${decidePath}`, {
        method: "POST",
        headers: adminHeaders(
          h.adminSecret,
          "POST",
          decidePath,
          tenant.id,
          h.w.clock.now().getTime(),
          conflictBody,
        ),
        body: conflictBody,
      });
      expect(conflictRes.status).toBe(409);
      expect(await conflictRes.json()).toMatchObject({ error: "command_conflict" });

      // Google v2.4 feed exports the published review without leaking media IDs.
      const feedRes = await fetch(`${h.baseUrl}/v1/feeds/google/${feedToken}`);
      expect(feedRes.status).toBe(200);
      const feedXml = await feedRes.text();
      expect(feedXml).toContain(reviewId);
      expect(feedXml).toContain("<is_spam>false</is_spam>");
      expect(feedXml).not.toContain(uploaded.mediaId);
    } finally {
      await h.close();
    }
  });

  it("refuses late publish, buyer revision, and media uploads after rejection or unpublish, keeping widget and feed empty", async () => {
    const h = await createUgcHarness();
    try {
      // Case A: Rejected review.
      const rej = await h.setupDeliveredOrderWithPhoto({
        shopDomain: "ugc-rej.myshopify.com",
        orderNum: 7003,
        customerNum: 803,
        webhookPrefix: "wh-ugc-rej",
      });
      const rejDecidePath = `/v1/admin/moderation/items/${rej.reviewId}/decide`;
      const rejBody = JSON.stringify({
        commandId: "cmd-rej-1",
        decision: {
          action: "reject",
          revision: 1,
          reason: "unrelated",
          evidence: { kind: "span", quote: "Gorgeous illustrations" },
        },
      });
      expect(
        (
          await fetch(`${h.baseUrl}${rejDecidePath}`, {
            method: "POST",
            headers: adminHeaders(
              h.adminSecret,
              "POST",
              rejDecidePath,
              rej.tenant.id,
              h.w.clock.now().getTime(),
              rejBody,
            ),
            body: rejBody,
          })
        ).status,
      ).toBe(200);

      // Public reads, widget HTML, and Google feed remain empty.
      const rejPdpRes = await fetch(
        `${h.baseUrl}/v1/${rej.tenant.publicKey}/products/prod-storybook-1/reviews`,
      );
      const rejPdp = (await rejPdpRes.json()) as {
        reviews: WidgetReviewItem[];
        summary: WidgetRatingSummary;
      };
      expect(rejPdp.reviews).toHaveLength(0);
      expect(rejPdp.summary.count).toBe(0);
      expect(h.renderWidgetForPdp(rejPdp)).toContain('data-count="0"');
      expect(h.renderWidgetForPdp(rejPdp)).not.toContain("<img");
      expect(
        (await fetch(`${h.baseUrl}/v1/${rej.tenant.publicKey}/reviews/${rej.reviewId}`)).status,
      ).toBe(404);
      expect(
        (await fetch(`${h.baseUrl}/v1/${rej.tenant.publicKey}/media/${rej.uploaded.mediaId}`))
          .status,
      ).toBe(404);
      expect(
        await (await fetch(`${h.baseUrl}/v1/feeds/google/${rej.feedToken}`)).text(),
      ).not.toContain(rej.reviewId);

      // Late publish, late buyer revision, and late media upload are all refused with 409.
      const latePubBody = JSON.stringify({
        commandId: "cmd-rej-late-pub",
        decision: { action: "publish", revision: 1 },
      });
      const latePub = await fetch(`${h.baseUrl}${rejDecidePath}`, {
        method: "POST",
        headers: adminHeaders(
          h.adminSecret,
          "POST",
          rejDecidePath,
          rej.tenant.id,
          h.w.clock.now().getTime(),
          latePubBody,
        ),
        body: latePubBody,
      });
      expect(latePub.status).toBe(409);
      expect(await latePub.json()).toMatchObject({ error: "illegal_transition" });

      const lateSubmit = await fetch(
        `${h.baseUrl}/v1/collect/${encodeURIComponent(rej.linkToken)}/submit`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            productId: "prod-storybook-1",
            rating: 5,
            body: "Late revision after rejection.",
          }),
        },
      );
      expect(lateSubmit.status).toBe(409);
      expect(await lateSubmit.json()).toMatchObject({ error: "illegal_transition" });

      const lateMediaRej = await fetch(
        `${h.baseUrl}/v1/collect/${encodeURIComponent(rej.linkToken)}/reviews/${rej.reviewId}/media`,
        {
          method: "POST",
          headers: { "content-type": "image/png" },
          body: Buffer.from(makeExifPng()),
        },
      );
      expect(lateMediaRej.status).toBe(409);
      expect(await lateMediaRej.json()).toMatchObject({ error: "illegal_transition" });

      const mediaCount = await h.w.pool.query<{ n: number }>(
        "select count(*)::int as n from review_media where tenant_id = $1 and review_id = $2",
        [rej.tenant.id, rej.reviewId],
      );
      expect(mediaCount.rows[0]!.n).toBe(1);

      // Case B: Unpublished review also refuses late media uploads and hides media publicly.
      const unp = await h.setupDeliveredOrderWithPhoto({
        shopDomain: "ugc-unp.myshopify.com",
        orderNum: 7004,
        customerNum: 804,
        webhookPrefix: "wh-ugc-unp",
      });
      const unpPath = `/v1/admin/moderation/items/${unp.reviewId}/decide`;
      const pubBody = JSON.stringify({
        commandId: "cmd-unp-pub",
        decision: { action: "publish", revision: 1 },
      });
      expect(
        (
          await fetch(`${h.baseUrl}${unpPath}`, {
            method: "POST",
            headers: adminHeaders(
              h.adminSecret,
              "POST",
              unpPath,
              unp.tenant.id,
              h.w.clock.now().getTime(),
              pubBody,
            ),
            body: pubBody,
          })
        ).status,
      ).toBe(200);
      // Already-published reviews also refuse unmoderated late media uploads.
      const lateMediaPub = await fetch(
        `${h.baseUrl}/v1/collect/${encodeURIComponent(unp.linkToken)}/reviews/${unp.reviewId}/media`,
        {
          method: "POST",
          headers: { "content-type": "image/png" },
          body: Buffer.from(makeExifPng()),
        },
      );
      expect(lateMediaPub.status).toBe(409);
      expect(await lateMediaPub.json()).toMatchObject({ error: "illegal_transition" });

      const unpBody = JSON.stringify({
        commandId: "cmd-unp-hide",
        decision: {
          action: "unpublish",
          revision: 1,
          reason: "unrelated",
          evidence: { kind: "span", quote: "Gorgeous illustrations" },
        },
      });
      expect(
        (
          await fetch(`${h.baseUrl}${unpPath}`, {
            method: "POST",
            headers: adminHeaders(
              h.adminSecret,
              "POST",
              unpPath,
              unp.tenant.id,
              h.w.clock.now().getTime(),
              unpBody,
            ),
            body: unpBody,
          })
        ).status,
      ).toBe(200);

      expect(
        (await fetch(`${h.baseUrl}/v1/${unp.tenant.publicKey}/media/${unp.uploaded.mediaId}`))
          .status,
      ).toBe(404);
      const lateMediaUnp = await fetch(
        `${h.baseUrl}/v1/collect/${encodeURIComponent(unp.linkToken)}/reviews/${unp.reviewId}/media`,
        {
          method: "POST",
          headers: { "content-type": "image/png" },
          body: Buffer.from(makeExifPng()),
        },
      );
      expect(lateMediaUnp.status).toBe(409);
      expect(await lateMediaUnp.json()).toMatchObject({ error: "illegal_transition" });
    } finally {
      await h.close();
    }
  });

  it("fails closed on both new and pre-erasure commandId replays after two-stage erasure and scrubs media", async () => {
    const h = await createUgcHarness();
    try {
      const { tenant, linkToken, reviewId, uploaded, feedToken } =
        await h.setupDeliveredOrderWithPhoto({
          shopDomain: "ugc-erase.myshopify.com",
          orderNum: 7005,
          customerNum: 805,
          webhookPrefix: "wh-ugc-erase",
        });

      const decidePath = `/v1/admin/moderation/items/${reviewId}/decide`;
      const pubBody = JSON.stringify({
        commandId: "cmd-erase-pub-1",
        decision: { action: "publish", revision: 1 },
      });
      expect(
        (
          await fetch(`${h.baseUrl}${decidePath}`, {
            method: "POST",
            headers: adminHeaders(
              h.adminSecret,
              "POST",
              decidePath,
              tenant.id,
              h.w.clock.now().getTime(),
              pubBody,
            ),
            body: pubBody,
          })
        ).status,
      ).toBe(200);

      // Export feed once (`not_sent` -> `sent`), complete initial outbox, then run stage-1 erasure.
      expect(await (await fetch(`${h.baseUrl}/v1/feeds/google/${feedToken}`)).text()).toContain(
        reviewId,
      );
      await h.deps.core.markOutboxDone(
        tenant.id,
        (await h.deps.core.outbox(tenant.id, { open: true })).map((j) => j.id),
      );
      await h.deps.core.eraseReview(tenant.id, reviewId);

      // Stage-1 erasure immediately hides public review, media, widget, and feed.
      const stage1Pdp = (await (
        await fetch(`${h.baseUrl}/v1/${tenant.publicKey}/products/prod-storybook-1/reviews`)
      ).json()) as { reviews: WidgetReviewItem[]; summary: WidgetRatingSummary };
      expect(stage1Pdp.reviews).toHaveLength(0);
      expect(h.renderWidgetForPdp(stage1Pdp)).toContain('data-count="0"');
      expect(
        (await fetch(`${h.baseUrl}/v1/${tenant.publicKey}/media/${uploaded.mediaId}`)).status,
      ).toBe(404);
      expect(await (await fetch(`${h.baseUrl}/v1/feeds/google/${feedToken}`)).text()).not.toContain(
        reviewId,
      );

      // Complete erase outbox and run stage-2 finalizeErasure -> media rows & blobs scrubbed.
      const eraseOutbox = await h.deps.core.outbox(tenant.id, { open: true });
      expect(eraseOutbox).toHaveLength(4);
      await h.deps.core.markOutboxDone(
        tenant.id,
        eraseOutbox.map((j) => j.id),
      );
      await h.deps.core.finalizeErasure(tenant.id, reviewId);

      const mediaRows = await h.w.pool.query<{ n: number }>(
        "select count(*)::int as n from review_media where tenant_id = $1 and review_id = $2",
        [tenant.id, reviewId],
      );
      expect(mediaRows.rows[0]!.n).toBe(0);
      const delOutbox = await h.w.pool.query<{ done: boolean }>(
        "select done_at is not null as done from media_deletion_outbox where tenant_id = $1",
        [tenant.id],
      );
      expect(delOutbox.rows).toEqual([{ done: true }]);

      const flowBeforeReplay = h.getFlowDispatchAttempts();

      // Late publish with NEW commandId -> 409 illegal_transition.
      const lateNewBody = JSON.stringify({
        commandId: "cmd-erase-pub-new",
        decision: { action: "publish", revision: 1 },
      });
      const lateNew = await fetch(`${h.baseUrl}${decidePath}`, {
        method: "POST",
        headers: adminHeaders(
          h.adminSecret,
          "POST",
          decidePath,
          tenant.id,
          h.w.clock.now().getTime(),
          lateNewBody,
        ),
        body: lateNewBody,
      });
      expect(lateNew.status).toBe(409);
      expect(await lateNew.json()).toMatchObject({ error: "illegal_transition" });

      // Late replay of OLD pre-erasure commandId MUST ALSO fail closed with 409 and fire zero events.
      const lateOld = await fetch(`${h.baseUrl}${decidePath}`, {
        method: "POST",
        headers: adminHeaders(
          h.adminSecret,
          "POST",
          decidePath,
          tenant.id,
          h.w.clock.now().getTime(),
          pubBody,
        ),
        body: pubBody,
      });
      expect(lateOld.status).toBe(409);
      expect(await lateOld.json()).toMatchObject({ error: "illegal_transition" });
      expect(h.getFlowDispatchAttempts()).toBe(flowBeforeReplay);

      // Late buyer media upload against erased review -> 404.
      const lateMedia = await fetch(
        `${h.baseUrl}/v1/collect/${encodeURIComponent(linkToken)}/reviews/${reviewId}/media`,
        {
          method: "POST",
          headers: { "content-type": "image/png" },
          body: Buffer.from(makeExifPng()),
        },
      );
      expect(lateMedia.status).toBe(404);

      // Shopify customers/redact revokes the order link so late buyer submits also fail with 404.
      const redactWh = signedWebhook({
        secret: h.shopifySecret,
        shopDomain: "ugc-erase.myshopify.com",
        topic: "customers/redact",
        webhookId: "wh-ugc-erase-redact",
        body: {
          shop_domain: "ugc-erase.myshopify.com",
          customer: { id: 805, email: "buyer-7005@ugc.example.com" },
          orders_to_redact: [7005],
        },
      });
      expect(
        (
          await fetch(`${h.baseUrl}/v1/webhooks/shopify`, {
            method: "POST",
            headers: redactWh.headers,
            body: redactWh.body,
          })
        ).status,
      ).toBe(200);
      const lateSubmitAfterRedact = await fetch(
        `${h.baseUrl}/v1/collect/${encodeURIComponent(linkToken)}/submit`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            productId: "prod-storybook-1",
            rating: 5,
            body: "Resubmit after customers/redact.",
          }),
        },
      );
      expect(lateSubmitAfterRedact.status).toBe(404);
    } finally {
      await h.close();
    }
  });

  it("exposes wildcard CORS on public product reviews endpoint while keeping admin/feed routes non-wildcard, and promotes pending media on deadline sweep", async () => {
    const h = await createUgcHarness();
    try {
      const { tenant, reviewId, uploaded, feedToken } = await h.setupDeliveredOrderWithPhoto({
        shopDomain: "ugc-cors.myshopify.com",
        orderNum: 7006,
        customerNum: 806,
        webhookPrefix: "wh-ugc-cors",
      });

      // Public product reviews GET + OPTIONS preflight allow cross-origin widget hydration.
      const pdpPath = `/v1/${tenant.publicKey}/products/prod-storybook-1/reviews`;
      const preflight = await fetch(`${h.baseUrl}${pdpPath}`, {
        method: "OPTIONS",
        headers: { origin: "https://storefront.example.com" },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe("*");

      const pdpGet = await fetch(`${h.baseUrl}${pdpPath}`, {
        headers: { origin: "https://storefront.example.com" },
      });
      expect(pdpGet.status).toBe(200);
      expect(pdpGet.headers.get("access-control-allow-origin")).toBe("*");

      // Admin queue and rotating feed must NOT emit wildcard CORS.
      const adminQueue = await fetch(`${h.baseUrl}/v1/admin/moderation/queue`, {
        headers: {
          ...adminHeaders(
            h.adminSecret,
            "GET",
            "/v1/admin/moderation/queue",
            tenant.id,
            h.w.clock.now().getTime(),
          ),
          origin: "https://evil.example.com",
        },
      });
      expect(adminQueue.status).toBe(200);
      expect(adminQueue.headers.get("access-control-allow-origin")).toBeNull();

      const feedGet = await fetch(`${h.baseUrl}/v1/feeds/google/${feedToken}`, {
        headers: { origin: "https://evil.example.com" },
      });
      expect(feedGet.status).toBe(200);
      expect(feedGet.headers.get("access-control-allow-origin")).toBeNull();

      // Deadline rule sweep promotes pending review media alongside automatic publication.
      h.w.clock.advance(14 * DAY);
      const swept = await h.deps.core.sweepDeadlines(tenant.id);
      expect(swept).toHaveLength(1);
      expect(swept[0]!.actor).toMatchObject({ kind: "rule", rule: "deadline" });

      const afterSweepPdp = (await (await fetch(`${h.baseUrl}${pdpPath}`)).json()) as {
        reviews: WidgetReviewItem[];
        summary: WidgetRatingSummary;
      };
      expect(afterSweepPdp.reviews).toHaveLength(1);
      expect(afterSweepPdp.reviews[0]!.id).toBe(reviewId);
      expect(afterSweepPdp.reviews[0]!.media.map((m) => m.id)).toEqual([uploaded.mediaId]);
      expect(h.renderWidgetForPdp(afterSweepPdp)).toContain(
        `/v1/${tenant.publicKey}/media/${uploaded.mediaId}`,
      );
      expect(
        (await fetch(`${h.baseUrl}/v1/${tenant.publicKey}/media/${uploaded.mediaId}`)).status,
      ).toBe(200);
    } finally {
      await h.close();
    }
  });

  it("reports review.published hasMedia=true only for published media and false when all media are rejected", async () => {
    const h = await createUgcHarness();
    try {
      // Case 1: Published media -> review.published webhook payload reports hasMedia: true.
      const pubCase = await h.setupDeliveredOrderWithPhoto({
        shopDomain: "ugc-hasmedia-pub.myshopify.com",
        orderNum: 7007,
        customerNum: 807,
        webhookPrefix: "wh-ugc-hm-pub",
      });
      await h.deps.billing.recordSubscriptionUpdate(pubCase.tenant.id, {
        host: "shopify",
        planTier: "growth",
        billingInterval: "monthly",
        status: "active",
        externalSubscriptionId: "sub-hm-pub",
        currentPeriodEnd: null,
      });
      const hookBody = JSON.stringify({
        url: "https://hooks.merchant.example/reviews",
        topics: ["review.published"],
      });
      expect(
        (
          await fetch(`${h.baseUrl}/v1/admin/outbound-webhooks`, {
            method: "POST",
            headers: adminHeaders(
              h.adminSecret,
              "POST",
              "/v1/admin/outbound-webhooks",
              pubCase.tenant.id,
              h.w.clock.now().getTime(),
              hookBody,
            ),
            body: hookBody,
          })
        ).status,
      ).toBe(201);

      const pubPath = `/v1/admin/moderation/items/${pubCase.reviewId}/decide`;
      const pubDecision = JSON.stringify({
        commandId: "cmd-hm-pub-1",
        decision: { action: "publish", revision: 1 },
      });
      expect(
        (
          await fetch(`${h.baseUrl}${pubPath}`, {
            method: "POST",
            headers: adminHeaders(
              h.adminSecret,
              "POST",
              pubPath,
              pubCase.tenant.id,
              h.w.clock.now().getTime(),
              pubDecision,
            ),
            body: pubDecision,
          })
        ).status,
      ).toBe(200);

      const pubDeliveries = await h.w.pool.query<{ payload: { hasMedia?: boolean } }>(
        `select payload_json as payload from outbound_webhook_delivery
         where tenant_id = $1 and topic = 'review.published'`,
        [pubCase.tenant.id],
      );
      expect(pubDeliveries.rows).toHaveLength(1);
      expect(pubDeliveries.rows[0]!.payload.hasMedia).toBe(true);

      // Case 2: Only rejected media -> review.published webhook payload reports hasMedia: false
      // and storefront omits the rejected photo.
      const rejCase = await h.setupDeliveredOrderWithPhoto({
        shopDomain: "ugc-hasmedia-rej.myshopify.com",
        orderNum: 7008,
        customerNum: 808,
        webhookPrefix: "wh-ugc-hm-rej",
      });
      await h.deps.billing.recordSubscriptionUpdate(rejCase.tenant.id, {
        host: "shopify",
        planTier: "growth",
        billingInterval: "monthly",
        status: "active",
        externalSubscriptionId: "sub-hm-rej",
        currentPeriodEnd: null,
      });
      expect(
        (
          await fetch(`${h.baseUrl}/v1/admin/outbound-webhooks`, {
            method: "POST",
            headers: adminHeaders(
              h.adminSecret,
              "POST",
              "/v1/admin/outbound-webhooks",
              rejCase.tenant.id,
              h.w.clock.now().getTime(),
              hookBody,
            ),
            body: hookBody,
          })
        ).status,
      ).toBe(201);

      await h.w.pool.query(
        `update review_media set status = 'rejected' where tenant_id = $1 and id = $2`,
        [rejCase.tenant.id, rejCase.uploaded.mediaId],
      );

      const rejPath = `/v1/admin/moderation/items/${rejCase.reviewId}/decide`;
      const rejDecision = JSON.stringify({
        commandId: "cmd-hm-rej-1",
        decision: { action: "publish", revision: 1 },
      });
      expect(
        (
          await fetch(`${h.baseUrl}${rejPath}`, {
            method: "POST",
            headers: adminHeaders(
              h.adminSecret,
              "POST",
              rejPath,
              rejCase.tenant.id,
              h.w.clock.now().getTime(),
              rejDecision,
            ),
            body: rejDecision,
          })
        ).status,
      ).toBe(200);

      const rejDeliveries = await h.w.pool.query<{ payload: { hasMedia?: boolean } }>(
        `select payload_json as payload from outbound_webhook_delivery
         where tenant_id = $1 and topic = 'review.published'`,
        [rejCase.tenant.id],
      );
      expect(rejDeliveries.rows).toHaveLength(1);
      expect(rejDeliveries.rows[0]!.payload.hasMedia).toBe(false);

      const rejPdp = (await (
        await fetch(`${h.baseUrl}/v1/${rejCase.tenant.publicKey}/products/prod-storybook-1/reviews`)
      ).json()) as { reviews: WidgetReviewItem[] };
      expect(rejPdp.reviews).toHaveLength(1);
      expect(rejPdp.reviews[0]!.media).toEqual([]);
      expect(
        (
          await fetch(
            `${h.baseUrl}/v1/${rejCase.tenant.publicKey}/media/${rejCase.uploaded.mediaId}`,
          )
        ).status,
      ).toBe(404);
    } finally {
      await h.close();
    }
  });

  it("exposes pending media in admin moderation queue/item, serves authenticated admin preview, and lets a person reject or restore individual media without rejecting the review", async () => {
    const h = await createUgcHarness();
    try {
      const {
        tenant,
        linkToken,
        reviewId,
        uploaded: photoKeep,
      } = await h.setupDeliveredOrderWithPhoto({
        shopDomain: "ugc-admin-media.myshopify.com",
        orderNum: 7009,
        customerNum: 809,
        webhookPrefix: "wh-ugc-admin-media",
      });

      // Upload a second photo to the same pending review so we can reject one and keep the other.
      const secondUploadRes = await fetch(
        `${h.baseUrl}/v1/collect/${encodeURIComponent(linkToken)}/reviews/${reviewId}/media`,
        {
          method: "POST",
          headers: { "content-type": "image/png" },
          body: Buffer.from(makeExifPng()),
        },
      );
      expect(secondUploadRes.status).toBe(201);
      const photoReject = (await secondUploadRes.json()) as { mediaId: string };

      // 1. Admin queue & single item views expose both pending photos, strictly rating-blind and
      //    without leaking internal storage keys.
      const queueRes = await fetch(`${h.baseUrl}/v1/admin/moderation/queue`, {
        headers: adminHeaders(
          h.adminSecret,
          "GET",
          "/v1/admin/moderation/queue",
          tenant.id,
          h.w.clock.now().getTime(),
          "",
          MODERATOR_CALLER,
        ),
      });
      expect(queueRes.status).toBe(200);
      const queue = (await queueRes.json()) as Array<{
        review: {
          id: string;
          media?: Array<{
            id: string;
            kind: string;
            status: string;
            width: number | null;
            height: number | null;
          }>;
        };
      }>;
      const queued = queue.find((item) => item.review.id === reviewId);
      expect(queued?.review.media).toHaveLength(2);
      expect(queued?.review.media?.map((m) => m.status)).toEqual(["pending", "pending"]);
      expect(JSON.stringify(queued)).not.toMatch(/rating|storageKey|storage_key/i);

      const itemPath = `/v1/admin/moderation/items/${reviewId}`;
      const itemRes = await fetch(`${h.baseUrl}${itemPath}`, {
        headers: adminHeaders(
          h.adminSecret,
          "GET",
          itemPath,
          tenant.id,
          h.w.clock.now().getTime(),
          "",
          AGENT_CALLER,
        ),
      });
      expect(itemRes.status).toBe(200);
      const itemBody = (await itemRes.json()) as {
        review: { media?: Array<{ id: string; status: string }> };
      };
      expect(itemBody.review.media?.map((m) => m.id).toSorted()).toEqual(
        [photoKeep.mediaId, photoReject.mediaId].toSorted(),
      );

      // 2. Authenticated admin preview serves sanitized pending bytes with no-store + sandbox CSP,
      //    while unauthenticated and public media endpoints fail closed.
      const previewPath = `/v1/admin/moderation/items/${reviewId}/media/${photoReject.mediaId}`;
      expect((await fetch(`${h.baseUrl}${previewPath}`)).status).toBe(401);
      expect(
        (await fetch(`${h.baseUrl}/v1/${tenant.publicKey}/media/${photoReject.mediaId}`)).status,
      ).toBe(404);
      const previewRes = await fetch(`${h.baseUrl}${previewPath}`, {
        headers: adminHeaders(
          h.adminSecret,
          "GET",
          previewPath,
          tenant.id,
          h.w.clock.now().getTime(),
          "",
          MODERATOR_CALLER,
        ),
      });
      expect(previewRes.status).toBe(200);
      expect(previewRes.headers.get("content-type")).toBe("image/png");
      expect(previewRes.headers.get("cache-control")).toBe("no-store");
      expect(previewRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
      const previewBytes = Buffer.from(await previewRes.arrayBuffer());
      expect(previewBytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      expect(previewBytes.toString("latin1")).not.toContain("GPS_SECRET_COORD");

      // 3. Per-media moderation is person-only and refuses rating fields (FTC 16 CFR 465).
      const mediaDecidePath = `/v1/admin/moderation/items/${reviewId}/media/${photoReject.mediaId}/decide`;
      const rejectBody = JSON.stringify({ action: "reject" });
      expect(
        (
          await fetch(`${h.baseUrl}${mediaDecidePath}`, {
            method: "POST",
            headers: adminHeaders(
              h.adminSecret,
              "POST",
              mediaDecidePath,
              tenant.id,
              h.w.clock.now().getTime(),
              rejectBody,
              AGENT_CALLER,
            ),
            body: rejectBody,
          })
        ).status,
      ).toBe(403);

      const ratingBody = JSON.stringify({ action: "reject", rating: 1 });
      const withRating = await fetch(`${h.baseUrl}${mediaDecidePath}`, {
        method: "POST",
        headers: adminHeaders(
          h.adminSecret,
          "POST",
          mediaDecidePath,
          tenant.id,
          h.w.clock.now().getTime(),
          ratingBody,
          MODERATOR_CALLER,
        ),
        body: ratingBody,
      });
      expect(withRating.status).toBe(400);
      expect(await withRating.json()).toMatchObject({ error: "unknown_field" });

      const rejectedMediaRes = await fetch(`${h.baseUrl}${mediaDecidePath}`, {
        method: "POST",
        headers: adminHeaders(
          h.adminSecret,
          "POST",
          mediaDecidePath,
          tenant.id,
          h.w.clock.now().getTime(),
          rejectBody,
          MODERATOR_CALLER,
        ),
        body: rejectBody,
      });
      expect(rejectedMediaRes.status).toBe(200);
      expect(await rejectedMediaRes.json()).toMatchObject({
        id: photoReject.mediaId,
        kind: "image",
        status: "rejected",
        width: 24,
        height: 18,
      });

      // 4. Publish the review -> keeps photoReject rejected, promotes photoKeep to published.
      const decidePath = `/v1/admin/moderation/items/${reviewId}/decide`;
      const pubBody = JSON.stringify({
        commandId: "cmd-admin-media-pub-1",
        decision: { action: "publish", revision: 1 },
      });
      expect(
        (
          await fetch(`${h.baseUrl}${decidePath}`, {
            method: "POST",
            headers: adminHeaders(
              h.adminSecret,
              "POST",
              decidePath,
              tenant.id,
              h.w.clock.now().getTime(),
              pubBody,
              MODERATOR_CALLER,
            ),
            body: pubBody,
          })
        ).status,
      ).toBe(200);

      const pdp = (await (
        await fetch(`${h.baseUrl}/v1/${tenant.publicKey}/products/prod-storybook-1/reviews`)
      ).json()) as { reviews: WidgetReviewItem[]; summary: WidgetRatingSummary };
      expect(pdp.reviews).toHaveLength(1);
      expect(pdp.reviews[0]!.media.map((m) => m.id)).toEqual([photoKeep.mediaId]);
      expect(
        (await fetch(`${h.baseUrl}/v1/${tenant.publicKey}/media/${photoKeep.mediaId}`)).status,
      ).toBe(200);
      expect(
        (await fetch(`${h.baseUrl}/v1/${tenant.publicKey}/media/${photoReject.mediaId}`)).status,
      ).toBe(404);

      // 5. Post-publish reject & restore on photoKeep immediately update storefront visibility
      //    and enqueue cache invalidation jobs.
      const keepDecidePath = `/v1/admin/moderation/items/${reviewId}/media/${photoKeep.mediaId}/decide`;
      const outboxBefore = (await h.deps.core.outbox(tenant.id)).length;
      const postRejectRes = await fetch(`${h.baseUrl}${keepDecidePath}`, {
        method: "POST",
        headers: adminHeaders(
          h.adminSecret,
          "POST",
          keepDecidePath,
          tenant.id,
          h.w.clock.now().getTime(),
          rejectBody,
          LEAD_CALLER,
        ),
        body: rejectBody,
      });
      expect(postRejectRes.status).toBe(200);
      expect(await postRejectRes.json()).toMatchObject({
        id: photoKeep.mediaId,
        status: "rejected",
      });
      expect(
        (await fetch(`${h.baseUrl}/v1/${tenant.publicKey}/media/${photoKeep.mediaId}`)).status,
      ).toBe(404);
      const afterReject = await h.deps.core.outbox(tenant.id);
      expect(afterReject.length).toBeGreaterThan(outboxBefore);
      expect(afterReject).toContainEqual(
        expect.objectContaining({
          kind: "purge_cdn",
          cause: "unpublish",
          payload: expect.objectContaining({
            surrogateKeys: [
              `review:${reviewId}`,
              "product:prod-storybook-1",
              `media:${photoKeep.mediaId}`,
            ],
          }),
        }),
      );

      const restoreBody = JSON.stringify({ action: "restore" });
      const postRestoreRes = await fetch(`${h.baseUrl}${keepDecidePath}`, {
        method: "POST",
        headers: adminHeaders(
          h.adminSecret,
          "POST",
          keepDecidePath,
          tenant.id,
          h.w.clock.now().getTime(),
          restoreBody,
          LEAD_CALLER,
        ),
        body: restoreBody,
      });
      expect(postRestoreRes.status).toBe(200);
      expect(await postRestoreRes.json()).toMatchObject({
        id: photoKeep.mediaId,
        status: "published",
      });
      expect(
        (await fetch(`${h.baseUrl}/v1/${tenant.publicKey}/media/${photoKeep.mediaId}`)).status,
      ).toBe(200);

      // 6. After erasure, admin preview returns 404 and per-media decide fails closed with 409.
      await h.deps.core.eraseReview(tenant.id, reviewId);
      expect(
        (
          await fetch(`${h.baseUrl}${previewPath}`, {
            headers: adminHeaders(
              h.adminSecret,
              "GET",
              previewPath,
              tenant.id,
              h.w.clock.now().getTime(),
              "",
              MODERATOR_CALLER,
            ),
          })
        ).status,
      ).toBe(404);
      const afterEraseDecide = await fetch(`${h.baseUrl}${keepDecidePath}`, {
        method: "POST",
        headers: adminHeaders(
          h.adminSecret,
          "POST",
          keepDecidePath,
          tenant.id,
          h.w.clock.now().getTime(),
          restoreBody,
          LEAD_CALLER,
        ),
        body: restoreBody,
      });
      expect(afterEraseDecide.status).toBe(409);
      expect(await afterEraseDecide.json()).toMatchObject({ error: "illegal_transition" });
    } finally {
      await h.close();
    }
  });

  it("exposes person-only reviews_moderation_media_decide MCP tool that refuses agents and rating fields", async () => {
    const h = await createUgcHarness();
    try {
      const { tenant, reviewId, uploaded } = await h.setupDeliveredOrderWithPhoto({
        shopDomain: "ugc-mcp-media.myshopify.com",
        orderNum: 7010,
        customerNum: 810,
        webhookPrefix: "wh-ugc-mcp-media",
      });

      const mcpCall = (body: unknown, caller: AdminCaller) => {
        const raw = JSON.stringify(body);
        return fetch(`${h.baseUrl}/v1/mcp`, {
          method: "POST",
          headers: adminHeaders(
            h.adminSecret,
            "POST",
            "/v1/mcp",
            tenant.id,
            h.w.clock.now().getTime(),
            raw,
            caller,
          ),
          body: raw,
        });
      };

      expect(
        (
          await mcpCall(
            {
              tool: "reviews_moderation_media_decide",
              arguments: { reviewId, mediaId: uploaded.mediaId, action: "reject" },
            },
            AGENT_CALLER,
          )
        ).status,
      ).toBe(403);

      expect(
        (
          await mcpCall(
            {
              tool: "reviews_moderation_media_decide",
              arguments: { reviewId, mediaId: uploaded.mediaId, action: "reject", rating: 1 },
            },
            MODERATOR_CALLER,
          )
        ).status,
      ).toBe(400);

      const rejRes = await mcpCall(
        {
          tool: "reviews_moderation_media_decide",
          arguments: { reviewId, mediaId: uploaded.mediaId, action: "reject" },
        },
        MODERATOR_CALLER,
      );
      expect(rejRes.status).toBe(200);
      expect(await rejRes.json()).toMatchObject({
        result: { id: uploaded.mediaId, status: "rejected" },
      });

      const restoreRes = await mcpCall(
        {
          tool: "reviews_moderation_media_decide",
          arguments: { reviewId, mediaId: uploaded.mediaId, action: "restore" },
        },
        MODERATOR_CALLER,
      );
      expect(restoreRes.status).toBe(200);
      expect(await restoreRes.json()).toMatchObject({
        result: { id: uploaded.mediaId, status: "pending" },
      });
    } finally {
      await h.close();
    }
  });
});
