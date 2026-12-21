import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCheckoutBlocksHandler } from "../../src/api/checkout-blocks.ts";
import { signCheckoutBlockPayload } from "../../src/domain/checkout-cro.ts";
import { createCheckoutCroService } from "../../src/service/checkout-cro.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const pilotProfile = JSON.parse(
  readFileSync(
    join(import.meta.dirname, "..", "..", "examples", "magic-story-pilot.reviews-profile.json"),
    "utf8",
  ),
) as Record<string, unknown>;

describe("POST /v1/checkout-blocks/render (CHECKOUTBLOCKS1 signed contract)", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  it("cancels an oversized stream as soon as it crosses 256 KiB", async () => {
    let cancelled = false;
    let chunks = 0;
    const body = new ReadableStream(
      {
        pull(controller) {
          if (++chunks > 3) controller.close();
          else controller.enqueue(new Uint8Array(131072));
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const handler = createCheckoutBlocksHandler({
      cro: createCheckoutCroService({ ...w, tenantSecret: () => "secret" }),
      resolveTenant: async () => ({ tenantId: "tenant", signingSecret: "secret" }),
      clock: w.clock,
    });
    const init = {
      method: "POST",
      headers: {
        "x-archway-timestamp": String(w.clock.now().getTime() / 1000),
        "x-archway-signature": `v1=${"0".repeat(64)}`,
      },
      body,
      duplex: "half" as const,
    };
    const response = await handler(
      new Request("https://reviews.invalid/v1/checkout-blocks/render", init),
    );
    expect(response.status).toBe(413);
    expect(cancelled).toBe(true);
    expect(chunks).toBe(3);
  });

  it("verifies X-Archway-Signature, rejects bad signatures with 401, and serves typed blocks", async () => {
    const { id: tenantId, publicKey } = await w.core.createTenant({
      host: "commerce",
      shopKey: "signed-cro.example.com",
    });
    const secret = "checkout-hmac-signing-secret-32b";
    const plan = await w.core.planProfile(tenantId, pilotProfile);
    await w.core.applyProfile(tenantId, pilotProfile, plan, lead);

    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId: "prod-hero" },
        content: { title: "Magic", body: "Best gift we bought all year.", rating: 5 },
        author: { displayName: "Taylor" },
        verification: {
          status: "verified_buyer",
          method: "signed_link",
          verifiedAt: w.clock.now(),
        },
      }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, "pub-signed-1");

    const cro = createCheckoutCroService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      tenantSecret: () => secret,
    });
    const handler = createCheckoutBlocksHandler({
      cro,
      resolveTenant: async (req) => {
        const key = req.headers.get("x-archway-public-key");
        return key === publicKey ? { tenantId, signingSecret: secret } : null;
      },
      clock: w.clock,
    });

    const payload = JSON.stringify({
      slot: "before_express_checkout",
      cartToken: "cart_signed_1",
      cartLines: [{ productId: "prod-hero", quantity: 1 }],
      subtotal: 4999,
      currencyCode: "USD",
    });

    const timestamp = String(Math.floor(w.clock.now().getTime() / 1000));
    const request = (signature: string, ts?: string) =>
      new Request("https://reviews.invalid/v1/checkout-blocks/render", {
        method: "POST",
        body: payload,
        headers: {
          "x-archway-public-key": publicKey,
          "x-archway-signature": signature,
          ...(ts === undefined ? {} : { "x-archway-timestamp": ts }),
        },
      });
    const legacy = signCheckoutBlockPayload(payload, secret);
    expect((await handler(request(legacy))).status).toBe(401);
    expect((await handler(request(legacy, timestamp))).status).toBe(401);
    const compatibilityHandler = createCheckoutBlocksHandler({
      cro,
      clock: w.clock,
      allowLegacyUnsignedTimestamp: true,
      resolveTenant: async () => ({ tenantId, signingSecret: secret }),
    });
    expect((await compatibilityHandler(request(legacy))).status).toBe(200);
    expect((await compatibilityHandler(request(legacy, timestamp))).status).toBe(401);
    for (const offset of [-300, 300]) {
      const ts = String(Number(timestamp) + offset);
      expect(
        (await handler(request(signCheckoutBlockPayload(payload, secret, ts), ts))).status,
      ).toBe(200);
    }
    for (const offset of [-301, 301]) {
      const ts = String(Number(timestamp) + offset);
      expect(
        (await handler(request(signCheckoutBlockPayload(payload, secret, ts), ts))).status,
      ).toBe(401);
    }
    const signed = signCheckoutBlockPayload(payload, secret, timestamp);
    expect(signed).toBe(signCheckoutBlockPayload(timestamp + "." + payload, secret));
    expect((await handler(request(signed, String(Number(timestamp) + 1)))).status).toBe(401);
    // Missing signature -> 401
    const noSig = await handler(
      new Request("https://reviews.invalid/v1/checkout-blocks/render", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-archway-timestamp": timestamp,
          "x-archway-public-key": publicKey,
        },
        body: payload,
      }),
    );
    expect(noSig.status).toBe(401);

    // Invalid signature -> 401
    const badSig = await handler(
      new Request("https://reviews.invalid/v1/checkout-blocks/render", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-archway-timestamp": timestamp,
          "x-archway-public-key": publicKey,
          "x-archway-signature": "v1=" + "0".repeat(64),
        },
        body: payload,
      }),
    );
    expect(badSig.status).toBe(401);

    // Valid signature -> 200 with strictly typed blocks
    const okRes = await handler(request(signed, timestamp));
    expect(okRes.status).toBe(200);
    const json = (await okRes.json()) as { blocks: Array<{ type: string; experiment?: unknown }> };
    expect(json.blocks.length).toBeGreaterThanOrEqual(1);
    expect(json.blocks[0]?.experiment).toMatchObject({
      experimentId: "exp_checkout_reviews_banner_v1",
      sourceApp: "archway-reviews",
    });
  });
});
