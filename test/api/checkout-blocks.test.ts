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

  it("verifies X-Archway-Signature, rejects bad signatures with 401, and serves typed blocks", async () => {
    const { id: tenantId, publicKey } = await w.tenant("signed-cro.example.com");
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

    // Missing signature -> 401
    const noSig = await handler(
      new Request("https://reviews.invalid/v1/checkout-blocks/render", {
        method: "POST",
        headers: { "content-type": "application/json", "x-archway-public-key": publicKey },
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
          "x-archway-public-key": publicKey,
          "x-archway-signature": "v1=" + "0".repeat(64),
        },
        body: payload,
      }),
    );
    expect(badSig.status).toBe(401);

    // Valid signature -> 200 with strictly typed blocks
    const sig = signCheckoutBlockPayload(payload, secret);
    const okRes = await handler(
      new Request("https://reviews.invalid/v1/checkout-blocks/render", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-archway-public-key": publicKey,
          "x-archway-signature": sig,
        },
        body: payload,
      }),
    );
    expect(okRes.status).toBe(200);
    const json = (await okRes.json()) as { blocks: Array<{ type: string; experiment?: unknown }> };
    expect(json.blocks.length).toBeGreaterThanOrEqual(1);
    expect(json.blocks[0]?.experiment).toMatchObject({
      experimentId: "exp_checkout_reviews_banner_v1",
      sourceApp: "archway-reviews",
    });
  });
});
