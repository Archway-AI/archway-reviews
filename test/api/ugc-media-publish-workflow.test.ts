import { randomSecret, signedWebhook } from "@archwayai/host-kit/testing";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp, createNodeReviewsServer } from "../../src/runtime/server.ts";
import { createWorld, lead } from "../support/world.ts";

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

function adminHeaders(
  secret: string,
  method: string,
  path: string,
  tenantId: string,
  nowMs: number,
  body = "",
): Record<string, string> {
  const timestamp = Math.floor(nowMs / 1000);
  const signature = signAdminS2SRequest({
    secret,
    timestamp,
    method,
    pathnameAndQuery: path,
    rawBody: body,
    tenantId,
    actorId: lead.id,
    actorKind: "person",
    role: "lead",
  });
  return {
    "content-type": "application/json",
    "x-archway-timestamp": String(timestamp),
    "x-archway-tenant": tenantId,
    "x-archway-actor": lead.id,
    "x-archway-actor-kind": "person",
    "x-archway-role": "lead",
    "x-archway-admin-signature": signature,
  };
}

describe("Verified-buyer photo review -> moderation publish -> storefront media workflow", () => {
  it("publishes buyer-uploaded review media on moderation publish through the normal HTTP entry point", async () => {
    const w = await createWorld();
    const adminSecret = randomSecret();
    const shopifySecret = randomSecret();
    const sentEmails: Array<{ readonly text: string; readonly html: string }> = [];

    const config = parseRuntimeConfig({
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
    });
    const http = createNodeReviewsServer({ ...deps, port: 0 });
    const addr = await http.start();
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const shopDomain = "ugc-workflow.myshopify.com";
      const tenant = await deps.core.createTenant({ host: "shopify", shopKey: shopDomain });

      // 1. Configure post-fulfillment requests via normal Admin Config-as-Code HTTP routes.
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

      // 2. Deliver signed Shopify order + delivery webhooks through POST /v1/webhooks/shopify.
      const orderWh = signedWebhook({
        secret: shopifySecret,
        shopDomain,
        topic: "orders/create",
        webhookId: "wh-ugc-order-1",
        body: {
          id: 7001,
          test: false,
          email: "buyer@ugc.example.com",
          buyer_accepts_marketing: true,
          customer: { id: 801, first_name: "Maya" },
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
        shopDomain,
        topic: "fulfillments/update",
        webhookId: "wh-ugc-delivered-1",
        body: { order_id: 7001, shipment_status: "delivered" },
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

      // 3. Process due request workflow -> extract real signed collection token from dispatched email.
      expect(await deps.requests.processDueJobs("ugc-worker", 10)).toBeGreaterThanOrEqual(1);
      expect(sentEmails).toHaveLength(1);
      const tokenMatch = /\/v1\/collect\/([A-Za-z0-9._-]+)/.exec(sentEmails[0]!.text);
      expect(tokenMatch?.[1]).toBeTruthy();
      const linkToken = tokenMatch![1]!;

      // 4. Buyer loads 1-tap form, submits verified review, and uploads an EXIF-bearing photo.
      const formRes = await fetch(`${baseUrl}/v1/collect/${encodeURIComponent(linkToken)}`);
      expect(formRes.status).toBe(200);

      const submitRes = await fetch(
        `${baseUrl}/v1/collect/${encodeURIComponent(linkToken)}/submit`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            productId: "prod-storybook-1",
            rating: 5,
            title: "Our kids read it nightly",
            body: "Gorgeous illustrations and sturdy binding — sharing a photo of the cover!",
          }),
        },
      );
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

      // 5. Before moderation publish, neither review nor uploaded photo leaks publicly.
      const prePageRes = await fetch(
        `${baseUrl}/v1/${tenant.publicKey}/products/prod-storybook-1/reviews`,
      );
      expect(prePageRes.status).toBe(200);
      expect(((await prePageRes.json()) as { reviews: unknown[] }).reviews).toHaveLength(0);
      expect(
        (await fetch(`${baseUrl}/v1/${tenant.publicKey}/media/${uploaded.mediaId}`)).status,
      ).toBe(404);

      // 6. Merchant moderator inspects the blind queue and publishes the review via Admin HTTP API.
      const queueRes = await fetch(`${baseUrl}/v1/admin/moderation/queue`, {
        headers: adminHeaders(
          adminSecret,
          "GET",
          "/v1/admin/moderation/queue",
          tenant.id,
          w.clock.now().getTime(),
        ),
      });
      expect(queueRes.status).toBe(200);
      const queue = (await queueRes.json()) as Array<{
        review: { id: string; pending: { n: number } };
      }>;
      const queued = queue.find((i) => i.review.id === reviewId);
      expect(queued).toBeDefined();

      const decidePath = `/v1/admin/moderation/items/${reviewId}/decide`;
      const decideBody = JSON.stringify({
        commandId: "cmd-ugc-publish-1",
        decision: { action: "publish", revision: queued!.review.pending.n },
      });
      const decideRes = await fetch(`${baseUrl}${decidePath}`, {
        method: "POST",
        headers: adminHeaders(
          adminSecret,
          "POST",
          decidePath,
          tenant.id,
          w.clock.now().getTime(),
          decideBody,
        ),
        body: decideBody,
      });
      expect(decideRes.status).toBe(200);

      // 7. Observable acceptance check: storefront PDP & single-review API expose the published
      //    photo with a working URL, and GET /v1/:publicKey/media/:mediaId serves sanitized bytes.
      const pdpRes = await fetch(
        `${baseUrl}/v1/${tenant.publicKey}/products/prod-storybook-1/reviews`,
      );
      expect(pdpRes.status).toBe(200);
      const pdp = (await pdpRes.json()) as {
        reviews: Array<{
          id: string;
          verifiedBuyer: boolean;
          media: Array<{ id: string; kind: string; width: number; height: number; url?: string }>;
        }>;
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

      const singleRes = await fetch(`${baseUrl}/v1/${tenant.publicKey}/reviews/${reviewId}`);
      expect(singleRes.status).toBe(200);
      const single = (await singleRes.json()) as {
        review: { media: Array<{ id: string; url?: string }> };
      };
      expect(single.review.media.map((m) => m.id)).toEqual([uploaded.mediaId]);

      const mediaRes = await fetch(`${baseUrl}/v1/${tenant.publicKey}/media/${uploaded.mediaId}`);
      expect(mediaRes.status).toBe(200);
      expect(mediaRes.headers.get("content-type")).toBe("image/png");
      expect(mediaRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
      expect(mediaRes.headers.get("surrogate-key")).toBe(
        `media:${uploaded.mediaId} review:${reviewId}`,
      );
      const servedBytes = Buffer.from(await mediaRes.arrayBuffer());
      expect(servedBytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      expect(servedBytes.toString("latin1")).not.toContain("GPS_SECRET_COORD");
    } finally {
      await http.close();
      await w.close();
    }
  });
});
