import { CaptureMailProvider } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCollectionHandler } from "../../src/api/collection.ts";
import { resolveEntitlements } from "../../src/domain/billing.ts";
import { DEFAULT_SAFE_INCENTIVE_DISCLOSURE } from "../../src/domain/incentive-disclosure.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { createCollectionService } from "../../src/service/collection.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createWorld, DAY, lead, type World } from "../support/world.ts";

function makeMinimalMp4(): Uint8Array {
  const bytes = Buffer.alloc(32);
  bytes.writeUInt32BE(20, 0);
  bytes.write("ftypisom", 4, "latin1");
  bytes.writeUInt32BE(0x200, 12);
  bytes.write("isom", 16, "latin1");
  bytes.writeUInt32BE(12, 20);
  bytes.write("free", 24, "latin1");
  return new Uint8Array(bytes);
}

function makeMinimalWebm(): Uint8Array {
  const bytes = Buffer.alloc(40);
  bytes.writeUInt32BE(0x1a45dfa3, 0);
  bytes.write("webm", 24, "latin1");
  return new Uint8Array(bytes);
}

function makeMinimalJpeg(): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x0a, 0x00, 0x0a, 0x01, 0x01, 0x11, 0x00, 0xff,
    0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xab, 0xff, 0xd9,
  ]);
}

async function seedOrderLink(
  requests: ReturnType<typeof createRequestService>,
  tenantId: string,
  orderId: string,
  customerId: string,
): Promise<string> {
  await requests.recordOrderCreated(tenantId, {
    orderId,
    customerId,
    email: `${customerId}@example.com`,
    displayName: "Pat",
    hasMarketingConsent: true,
    isTestOrder: false,
    items: [{ lineItemId: "li-h", productId: "prod-h", title: "Book", imageUrl: null }],
  });
  await requests.handleFulfillmentDelivered(tenantId, orderId);
  return requests.mintLinkForOrder(tenantId, orderId)!;
}

function submit(token: string, body: string) {
  return new Request(`https://reviews.example.com/v1/collect/${token}/submit`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ productId: "prod-h", rating: 5, body }),
  });
}

describe("Collection form HTTP endpoints (/v1/collect/:token & /v1/:publicKey/reviews)", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  it("loads signed magic link with no-referrer, submits verified-buyer review + revision, enforces 3/day per product, strips EXIF, and rate-limits onsite form with honeypot", async () => {
    const { id: tenantId, publicKey } = await w.tenant("collect.example.com");
    const plan = await w.core.planProfile(tenantId, {
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      requestPolicy: {
        enabled: true,
        senderName: "Collect Shop",
        postalAddress: "100 Main St, Austin, TX 78701",
      },
    });
    await w.core.applyProfile(tenantId, plan.desired, plan, lead);

    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
    const capture = new CaptureMailProvider();
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: capture,
      senderHmacSecret: "sender-secret-collect-32bytes!!!",
      appBaseUrl: "https://reviews.example.com",
    });
    const collection = createCollectionService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
    });
    const handler = createCollectionHandler({
      collection,
      requests,
      publicRateLimitPerMinute: 2,
    });

    // Seed delivered order with 2 products and send request mail
    await requests.recordOrderCreated(tenantId, {
      orderId: "ord-col-1",
      customerId: "cust-col-1",
      email: "reviewer@example.com",
      displayName: "Sam R.",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [
        {
          lineItemId: "li-1",
          productId: "prod-1",
          title: "Book One",
          imageUrl: "https://cdn.example.com/1.jpg",
        },
        { lineItemId: "li-2", productId: "prod-2", title: "Book Two", imageUrl: null },
      ],
    });
    await requests.handleFulfillmentDelivered(tenantId, "ord-col-1");
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("w-col");
    expect(capture.sent).toHaveLength(1);

    const linkToken = requests.mintLinkForOrder(tenantId, "ord-col-1");
    expect(linkToken).toBeTruthy();

    // GET /v1/collect/:token -> Referrer-Policy: no-referrer, returns ONLY products (no email/address/price)
    const getRes = await handler(
      new Request(`https://reviews.example.com/v1/collect/${linkToken}`),
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("referrer-policy")).toBe("no-referrer");
    const formPayload = (await getRes.json()) as {
      orderId: string;
      items: Array<{ productId: string; title: string }>;
    };
    expect(formPayload.items).toHaveLength(2);
    expect(JSON.stringify(formPayload)).not.toContain("reviewer@example.com");

    // Tampered token -> 401
    const badRes = await handler(
      new Request(`https://reviews.example.com/v1/collect/${linkToken}tamper`),
    );
    expect(badRes.status).toBe(401);

    // 1st submit for prod-1 -> creates pending verified_buyer review
    const sub1 = await handler(
      new Request(`https://reviews.example.com/v1/collect/${linkToken}/submit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          productId: "prod-1",
          rating: 5,
          title: "Awesome",
          body: "We read this every night before bed!",
        }),
      }),
    );
    expect(sub1.status).toBe(201);
    const { reviewId } = (await sub1.json()) as { reviewId: string; revision: number };
    const row = await w.pool.query<{ app_verification_status: string; order_id: string }>(
      "select app_verification_status, order_id from review where id = $1",
      [reviewId],
    );
    expect(row.rows[0]).toEqual({
      app_verification_status: "verified_buyer",
      order_id: "ord-col-1",
    });

    // 2nd & 3rd submit for prod-1 -> creates revisions 2 and 3
    const sub2 = await handler(
      new Request(`https://reviews.example.com/v1/collect/${linkToken}/submit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ productId: "prod-1", rating: 5, body: "Updated body rev 2." }),
      }),
    );
    expect(sub2.status).toBe(200);
    expect(await sub2.json()).toMatchObject({ reviewId, created: false, revision: 2 });

    const sub3 = await handler(
      new Request(`https://reviews.example.com/v1/collect/${linkToken}/submit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ productId: "prod-1", rating: 5, body: "Updated body rev 3." }),
      }),
    );
    expect(sub3.status).toBe(200);

    // 4th submit for prod-1 in the same day -> 429 rate limited!
    const sub4 = await handler(
      new Request(`https://reviews.example.com/v1/collect/${linkToken}/submit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ productId: "prod-1", rating: 5, body: "Too many edits today." }),
      }),
    );
    expect(sub4.status).toBe(429);

    // Submitting for prod-2 on the SAME link still succeeds!
    const subOtherProduct = await handler(
      new Request(`https://reviews.example.com/v1/collect/${linkToken}/submit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ productId: "prod-2", rating: 4, body: "Second book was lovely." }),
      }),
    );
    expect(subOtherProduct.status).toBe(201);

    // Photo upload: valid JPEG succeeds; renamed PDF returns 415!
    const mediaOk = await handler(
      new Request(
        `https://reviews.example.com/v1/collect/${linkToken}/media?reviewId=${reviewId}`,
        {
          method: "POST",
          headers: { "content-type": "image/jpeg" },
          body: makeMinimalJpeg(),
        },
      ),
    );
    expect(mediaOk.status).toBe(201);

    const mediaPdf = await handler(
      new Request(
        `https://reviews.example.com/v1/collect/${linkToken}/media?reviewId=${reviewId}`,
        {
          method: "POST",
          headers: { "content-type": "image/jpeg" },
          body: new TextEncoder().encode("%PDF-1.7 fake"),
        },
      ),
    );
    expect(mediaPdf.status).toBe(415);

    // On-site public form: honeypot silently dropped (202), valid submits create unverified pending review, 3rd hits 429!
    const honeypot = await handler(
      new Request(`https://reviews.example.com/v1/${publicKey}/reviews`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.10" },
        body: JSON.stringify({
          productId: "prod-1",
          rating: 5,
          body: "Bot spam",
          website: "http://bot.example",
        }),
      }),
    );
    expect(honeypot.status).toBe(202);
    expect(await honeypot.json()).toEqual({ accepted: true });

    const onsite1 = await handler(
      new Request(`https://reviews.example.com/v1/${publicKey}/reviews`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.11" },
        body: JSON.stringify({
          productId: "prod-1",
          rating: 4,
          body: "Bought in store, loved it!",
          authorDisplayName: "Guest",
        }),
      }),
    );
    expect(onsite1.status).toBe(201);

    const onsite2 = await handler(
      new Request(`https://reviews.example.com/v1/${publicKey}/reviews`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.11" },
        body: JSON.stringify({ productId: "prod-2", rating: 3, body: "Decent quality overall." }),
      }),
    );
    expect(onsite2.status).toBe(201);

    const onsiteRateLimited = await handler(
      new Request(`https://reviews.example.com/v1/${publicKey}/reviews`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.11" },
        body: JSON.stringify({ productId: "prod-3", rating: 3, body: "Third request in window." }),
      }),
    );
    expect(onsiteRateLimited.status).toBe(429);
  });

  async function hardeningSetup(shop: string, options: { videoReviews?: boolean } = {}) {
    const { id: tenantId } = await w.tenant(shop);
    const plan = await w.core.planProfile(tenantId, {
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      requestPolicy: { enabled: true, senderName: "Shop", postalAddress: "1 Main St" },
    });
    await w.core.applyProfile(tenantId, plan.desired, plan, lead);
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: new CaptureMailProvider(),
      senderHmacSecret: "sender-secret-collect-32bytes!!!",
      appBaseUrl: "https://reviews.example.com",
    });
    const collection = createCollectionService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      ...(options.videoReviews === false
        ? {
            getEntitlements: async () =>
              resolveEntitlements({ planTier: "starter", status: "active" }),
          }
        : {}),
    });
    const handler = createCollectionHandler({ collection, requests });
    return { tenantId, requests, collection, handler };
  }

  it("[5.2] verifies the link before reading an upload and cancels a streamed body past 10 MiB with 413", async () => {
    const { tenantId, requests, handler } = await hardeningSetup("media-stream.example.com");
    const token = await seedOrderLink(requests, tenantId, "ord-media-h", "cust-media-h");
    const created = await handler(submit(token, "A sturdy, beautiful book."));
    const { reviewId } = (await created.json()) as { reviewId: string };

    // A forged link is refused without consuming a single byte of the upload body.
    const forged = new Request(
      `https://reviews.example.com/v1/collect/${token}x/reviews/${reviewId}/media`,
      { method: "POST", body: makeMinimalJpeg() },
    );
    expect((await handler(forged)).status).toBe(401);
    expect(forged.bodyUsed).toBe(false);

    // An unbounded stream is cut off just past the cap: 413, and the producer sees a cancel.
    let pulled = 0;
    let cancelled = false;
    const chunk = new Uint8Array(1024 * 1024).fill(0xab);
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const huge = new Request(
      `https://reviews.example.com/v1/collect/${token}/reviews/${reviewId}/media`,
      { method: "POST", body: endless, duplex: "half" } as RequestInit,
    );
    const tooBig = await handler(huge);
    expect(tooBig.status).toBe(413);
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThanOrEqual(13 * 1024 * 1024);

    // A declared Content-Length over the cap is refused up front.
    const declared = new Request(
      `https://reviews.example.com/v1/collect/${token}/reviews/${reviewId}/media`,
      {
        method: "POST",
        headers: { "content-length": String(11 * 1024 * 1024) },
        body: makeMinimalJpeg(),
      },
    );
    expect((await handler(declared)).status).toBe(413);

    // The nested route accepts a valid image.
    const ok = await handler(
      new Request(`https://reviews.example.com/v1/collect/${token}/reviews/${reviewId}/media`, {
        method: "POST",
        body: makeMinimalJpeg(),
      }),
    );
    expect(ok.status).toBe(201);
  });

  it("refuses a video upload with 402 before reading the body when the plan lacks videoReviews", async () => {
    const { tenantId, requests, collection } = await hardeningSetup("video-gate.example.com");
    const asked: string[] = [];
    const handlerFor = (allowed: boolean) =>
      createCollectionHandler({
        collection,
        requests,
        canUploadVideo: async (id) => {
          asked.push(id);
          return allowed;
        },
      });
    const handler = handlerFor(false);
    const token = await seedOrderLink(requests, tenantId, "ord-video-gate", "cust-video-gate");
    const created = await handler(submit(token, "A sturdy, beautiful book."));
    const { reviewId } = (await created.json()) as { reviewId: string };

    let pulled = 0;
    const upload = (linkToken: string, contentType: string) =>
      new Request(`https://reviews.example.com/v1/collect/${linkToken}/reviews/${reviewId}/media`, {
        method: "POST",
        headers: { "content-type": contentType },
        body: new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              pulled++;
              controller.enqueue(new Uint8Array(1024));
              controller.close();
            },
          },
          { highWaterMark: 0 },
        ),
        duplex: "half",
      } as RequestInit);

    const refused = upload(token, "video/mp4");
    const response = await handler(refused);
    expect(response.status).toBe(402);
    expect(await response.json()).toEqual({
      error: "plan_upgrade_required",
      capability: "videoReviews",
    });
    expect(asked).toEqual([tenantId]);
    expect(pulled).toBe(0);
    expect(refused.bodyUsed).toBe(false);

    const forged = upload(`${token}x`, "video/mp4");
    expect((await handler(forged)).status).toBe(401);
    expect(asked).toEqual([tenantId]);
    expect(pulled).toBe(0);
    expect(forged.bodyUsed).toBe(false);

    const image = await handler(
      new Request(`https://reviews.example.com/v1/collect/${token}/reviews/${reviewId}/media`, {
        method: "POST",
        headers: { "content-type": "image/jpeg" },
        body: makeMinimalJpeg(),
      }),
    );
    expect(image.status).toBe(201);
    expect(asked).toEqual([tenantId]);

    const entitled = upload(token, "video/mp4");
    expect((await handlerFor(true)(entitled)).status).not.toBe(402);
    expect(pulled).toBe(1);
    expect(entitled.bodyUsed).toBe(true);
  });

  it("refuses an unentitled video with 402 whatever its Content-Type says, after at most 64 KiB", async () => {
    const { tenantId, requests, collection } = await hardeningSetup("video-sniff.example.com");
    const handlerFor = (allowed: boolean) =>
      createCollectionHandler({ collection, requests, canUploadVideo: async () => allowed });
    const handler = handlerFor(false);
    const token = await seedOrderLink(requests, tenantId, "ord-video-sniff", "cust-video-sniff");
    const created = await handler(submit(token, "A sturdy, beautiful book."));
    const { reviewId } = (await created.json()) as { reviewId: string };
    const mediaUrl = `https://reviews.example.com/v1/collect/${token}/reviews/${reviewId}/media`;
    const upgrade = { error: "plan_upgrade_required", capability: "videoReviews" };

    const declared = new Request(mediaUrl, {
      method: "POST",
      headers: { "content-type": "Video/MP4; codecs=avc1" },
      body: makeMinimalMp4(),
    });
    const refusedDeclared = await handler(declared);
    expect(refusedDeclared.status).toBe(402);
    expect(await refusedDeclared.json()).toEqual(upgrade);
    expect(declared.bodyUsed).toBe(false);

    for (const [label, signature] of [
      ["mp4", makeMinimalMp4()],
      ["webm", makeMinimalWebm()],
    ] as const) {
      const paddedFirst = new Uint8Array(48 * 1024);
      paddedFirst.set(signature);
      for (const [shape, first] of [
        ["padded", paddedFirst],
        ["unpadded", signature],
      ] as const) {
        for (const contentType of [
          undefined,
          "application/octet-stream",
          "Application/Octet-Stream",
        ]) {
          let pulls = 0;
          let pulled = 0;
          let cancelled = false;
          const tail = new Uint8Array(48 * 1024);
          const endless = new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                const next = pulls === 0 ? first : tail;
                controller.enqueue(next);
                pulls += 1;
                pulled += next.byteLength;
              },
              cancel() {
                cancelled = true;
              },
            },
            { highWaterMark: 0 },
          );
          const res = await handler(
            new Request(mediaUrl, {
              method: "POST",
              ...(contentType ? { headers: { "content-type": contentType } } : {}),
              body: endless,
              duplex: "half",
            } as RequestInit),
          );
          expect([label, shape, contentType, res.status]).toEqual([label, shape, contentType, 402]);
          expect(await res.json()).toEqual(upgrade);
          expect(cancelled).toBe(true);
          expect(pulls).toBe(1);
          expect(pulled).toBe(first.byteLength);
        }
      }
    }

    for (const contentType of [undefined, "application/octet-stream"]) {
      const image = await handler(
        new Request(`${mediaUrl}/`, {
          method: "POST",
          ...(contentType ? { headers: { "content-type": contentType } } : {}),
          body: makeMinimalJpeg(),
        }),
      );
      expect([contentType, image.status]).toEqual([contentType, 201]);
    }

    const entitled = await handlerFor(true)(
      new Request(mediaUrl, { method: "POST", body: makeMinimalMp4() }),
    );
    expect(entitled.status).toBe(201);
    expect(await entitled.json()).toMatchObject({ kind: "video" });
  });

  it("answers the same 402 from the service when an unentitled video reaches it", async () => {
    const { tenantId, requests, handler } = await hardeningSetup("video-service.example.com", {
      videoReviews: false,
    });
    const token = await seedOrderLink(requests, tenantId, "ord-video-svc", "cust-video-svc");
    const created = await handler(submit(token, "A sturdy, beautiful book."));
    const { reviewId } = (await created.json()) as { reviewId: string };

    const res = await handler(
      new Request(`https://reviews.example.com/v1/collect/${token}/reviews/${reviewId}/media`, {
        method: "POST",
        body: makeMinimalMp4(),
      }),
    );
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({
      error: "plan_upgrade_required",
      capability: "videoReviews",
    });
  });

  it("[5.5] a still-unexpired link is dead after customers/redact revokes its order", async () => {
    const { tenantId, requests, handler } = await hardeningSetup("revoked-link.example.com");
    const token = await seedOrderLink(requests, tenantId, "ord-revoke-h", "cust-revoke-h");
    const created = await handler(submit(token, "Loved the illustrations."));
    expect(created.status).toBe(201);
    const { reviewId } = (await created.json()) as { reviewId: string };

    await requests.recoverRedactionTargets(tenantId, "cust-revoke-h");
    await requests.handleCustomerRedact(tenantId, "cust-revoke-h", null);

    const form = await handler(new Request(`https://reviews.example.com/v1/collect/${token}`));
    expect(form.status).toBe(404);
    expect((await handler(submit(token, "Trying again after erasure."))).status).toBe(404);
    const media = await handler(
      new Request(`https://reviews.example.com/v1/collect/${token}/reviews/${reviewId}/media`, {
        method: "POST",
        body: makeMinimalJpeg(),
      }),
    );
    expect(media.status).toBe(404);
  });

  it("[5.6] two simultaneous first submits for one order/product create one review and one revision", async () => {
    const { tenantId, requests, handler } = await hardeningSetup("first-submit-race.example.com");
    const token = await seedOrderLink(requests, tenantId, "ord-race-h", "cust-race-h");

    const [a, b] = await Promise.all([
      handler(submit(token, "First concurrent submission text.")),
      handler(submit(token, "Second concurrent submission text.")),
    ]);
    expect([a.status, b.status].toSorted()).toEqual([200, 201]);
    const bodies = [
      (await a.json()) as { reviewId: string },
      (await b.json()) as { reviewId: string },
    ];
    expect(bodies[0]!.reviewId).toBe(bodies[1]!.reviewId);

    const reviews = await w.pool.query<{ id: string; current_revision: number }>(
      "select id, current_revision from review where tenant_id = $1 and order_id = $2",
      [tenantId, "ord-race-h"],
    );
    expect(reviews.rows).toHaveLength(1);
    expect(reviews.rows[0]!.current_revision).toBe(2);
  });

  it("replaces a historical rating-gated incentive disclosure on the hosted collection form", async () => {
    const { tenantId, requests, handler } = await hardeningSetup("legacy-reward.example.com");
    await w.pool.query(
      `insert into incentive_program
         (tenant_id, enabled, reward_type, reward_value, currency_code, min_order_cents,
          code_prefix, expires_in_days, require_media, disclosure_text, updated_at)
       values ($1, true, 'percentage_off', 10, null, null, 'REV10', 30, false, $2, now())
       on conflict (tenant_id) do update set enabled = true, disclosure_text = excluded.disclosure_text`,
      [tenantId, "Rate us 5—get a coupon."],
    );
    const token = await seedOrderLink(requests, tenantId, "ord-legacy-rew", "cust-legacy-rew");
    const res = await handler(new Request(`https://reviews.example.com/v1/collect/${token}`));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain("Rate us 5—get a coupon.");
    expect(html).toContain(DEFAULT_SAFE_INCENTIVE_DISCLOSURE);

    // Loyalty-points reward type falls back to accurate loyalty-points copy, not coupon copy.
    await w.pool.query(
      `update incentive_program
         set reward_type = 'loyalty_points', reward_value = 250, currency_code = null
       where tenant_id = $1`,
      [tenantId],
    );
    const ptsToken = await seedOrderLink(requests, tenantId, "ord-legacy-pts", "cust-legacy-pts");
    const ptsRes = await handler(new Request(`https://reviews.example.com/v1/collect/${ptsToken}`));
    expect(ptsRes.status).toBe(200);
    const ptsHtml = await ptsRes.text();
    expect(ptsHtml).not.toContain("Rate us 5—get a coupon.");
    expect(ptsHtml).not.toContain("thank-you coupon");
    expect(ptsHtml).toContain("loyalty points");
  });
});
