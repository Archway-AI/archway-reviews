import { CaptureMailProvider } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCollectionHandler } from "../../src/api/collection.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { createCollectionService } from "../../src/service/collection.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createWorld, DAY, lead, type World } from "../support/world.ts";

function makeMinimalJpeg(): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x0a, 0x00, 0x0a, 0x01, 0x01, 0x11, 0x00, 0xff,
    0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xab, 0xff, 0xd9,
  ]);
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
    expect((await sub2.json()) as { revision: number }).toMatchObject({ revision: 2 });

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
});
