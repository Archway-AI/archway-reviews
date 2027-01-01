// FTC 16 CFR 465: a review may claim a verified purchase only when a real order backs it. A
// merchant's manual request names no purchase, so its link collects an unverified review.
import { randomUUID } from "node:crypto";
import { CaptureMailProvider } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mintCollectionLinkToken } from "../../src/domain/collection-link.ts";
import { emailHmac } from "../../src/domain/email.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createCollectionService } from "../../src/service/collection.ts";
import { MANUAL_ORDER_PREFIX } from "../../src/service/historical-order-backfill.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createWorld, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const EMAIL = "pat@example.com";

describe("signed-link review verification", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function reviewThroughLink(orderId: string) {
    const { id } = await w.tenant();
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: new CaptureMailProvider(),
      senderHmacSecret: "manual-verify-sender-32bytes-ok!",
      appBaseUrl: "https://reviews.example.com",
    });
    const collection = createCollectionService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
    });
    await requests.recordOrderCreated(id, {
      orderId,
      customerId: null,
      email: EMAIL,
      displayName: "Pat",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [{ lineItemId: "li-1", productId: "prod-1", title: "Mug", imageUrl: null }],
    });
    const token = mintCollectionLinkToken(
      keyring,
      {
        tenantId: id,
        requestId: randomUUID(),
        orderId,
        boundIdentity: { customerId: null, emailHmac: emailHmac(keyring, id, EMAIL).hmac },
      },
      Math.floor(w.clock.now().getTime() / 1000),
    );
    const { reviewId } = await collection.submitByToken(token, {
      productId: "prod-1",
      rating: 5,
      body: "Exactly as pictured.",
    });
    const { rows } = await w.pool.query<{ status: string; verified_at: Date | null }>(
      `select app_verification_status as status, verified_at from review
       where tenant_id = $1 and id = $2`,
      [id, reviewId],
    );
    return rows[0];
  }

  it("marks a review from a real order's link as a verified buyer", async () => {
    expect(await reviewThroughLink("ord-1")).toEqual({
      status: "verified_buyer",
      verified_at: expect.any(Date),
    });
  });

  it("never marks a review from a manual request's link as a verified buyer", async () => {
    expect(await reviewThroughLink(`${MANUAL_ORDER_PREFIX}1001/prod-1`)).toEqual({
      status: "unverified",
      verified_at: null,
    });
  });
});
