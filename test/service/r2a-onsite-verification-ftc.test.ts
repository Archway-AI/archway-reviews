// An on-site reviewer who confirms their email becomes a Verified Buyer only on a real, fulfilled
// order of the product, and one order verifies one review per product (FTC 16 CFR 465). The
// confirmation email cannot be used to flood an inbox.
import {
  deriveWorkspaceEmailHmac,
  type SendEmailRequest,
  type SendEmailResult,
  type SenderPort,
} from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { emailHmac } from "../../src/domain/email.ts";
import { derivedKeyring, type Keyring } from "../../src/domain/keyring.ts";
import { createCollectionService, type CollectionService } from "../../src/service/collection.ts";
import { createManualReviewRequester } from "../../src/service/historical-order-backfill.ts";
import { createRequestService, type RequestService } from "../../src/service/requests.ts";
import { createWorld, DAY, lead, type World } from "../support/world.ts";

const BASE = "https://reviews.example.com";
const K1 = new Uint8Array(32).fill(7);
const K2 = new Uint8Array(32).fill(9);
const keyring = derivedKeyring({ k1: K1 }, "k1");

class FakeSender implements Pick<SenderPort, "send"> {
  readonly sent: SendEmailRequest[] = [];
  async send(request: SendEmailRequest): Promise<SendEmailResult> {
    this.sent.push(request);
    return { ok: true, deliveryId: `d-${this.sent.length}`, provider: "capture", status: "sent" };
  }
  to(email: string): SendEmailRequest[] {
    return this.sent.filter((m) => m.toEmail === email);
  }
  lastToken(email: string): string {
    const text = this.to(email).at(-1)?.text ?? "";
    const token = /\/v1\/verify-review\/([A-Za-z0-9_-]{43})/.exec(text)?.[1];
    if (!token) throw new Error(`no verification link was emailed to ${email}`);
    return token;
  }
}

async function submit(
  s: { publicKey: string; collection: CollectionService },
  email: string,
  productId = "prod-1",
) {
  return s.collection.submitOnsite(s.publicKey, {
    productId,
    rating: 5,
    body: "Holds coffee well.",
    email,
  });
}

const SENDER_SECRET = "sender-secret-onsite-verify-32bytes";

describe("on-site review confirmation (FTC 16 CFR 465)", () => {
  let w: World;

  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  function requestsFor(ring: Keyring): RequestService {
    return createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring: ring,
      core: w.core,
      senderHmacSecret: "sender-secret-verify-32bytes!!!!",
      appBaseUrl: BASE,
    });
  }

  async function shop(ring: Keyring = keyring) {
    const { id: tenantId, publicKey } = await w.liveTenant();
    const sender = new FakeSender();
    const collection = createCollectionService({
      pool: w.pool,
      clock: w.clock,
      keyring: ring,
      core: w.core,
      sender,
      publicBaseUrl: BASE,
      senderHmacSecret: SENDER_SECRET,
    });
    return { tenantId, publicKey, sender, collection };
  }

  async function fulfilledOrder(
    requests: RequestService,
    tenantId: string,
    orderId: string,
    email: string,
    productId = "prod-1",
  ) {
    await requests.recordOrderCreated(tenantId, {
      orderId,
      customerId: null,
      email,
      displayName: "Pat",
      hasMarketingConsent: false,
      isTestOrder: false,
      items: [{ lineItemId: `li-${orderId}`, productId, title: "Mug", imageUrl: null }],
    });
    await requests.handleFulfillmentDelivered(tenantId, orderId);
    w.clock.advance(60_000);
  }

  async function review(reviewId: string) {
    const { rows } = await w.pool.query<{ status: string; method: string; orderId: string | null }>(
      `select app_verification_status as status, verification_method as method,
              order_id as "orderId"
         from review where id = $1`,
      [reviewId],
    );
    return rows[0];
  }

  it("never verifies a buyer on a merchant's one-off request", async () => {
    const s = await shop();
    const requester = createManualReviewRequester({
      pool: w.pool,
      clock: w.clock,
      requests: requestsFor(keyring),
      keyring,
    });
    await requester.request(s.tenantId, { to: "asked@example.com", productId: "prod-1" }, lead);
    const { rows } = await w.pool.query<{ orderId: string }>(
      `select order_id as "orderId" from review_request_order where tenant_id = $1`,
      [s.tenantId],
    );
    expect(rows.map((r) => r.orderId)).toEqual([expect.stringMatching(/^manual:/)]);
    w.clock.advance(60_000);

    const { reviewId } = await submit(s, "asked@example.com");
    expect(await s.collection.verifyOnsiteReview(s.sender.lastToken("asked@example.com"))).toBe(
      "email_confirmed",
    );
    expect(await review(reviewId)).toEqual({ status: "unverified", method: "none", orderId: null });
  });

  it("records the order and verifies only one review per order and product", async () => {
    const s = await shop();
    await fulfilledOrder(requestsFor(keyring), s.tenantId, "ord-1", "buyer@example.com");

    const first = await submit(s, "buyer@example.com");
    const firstToken = s.sender.lastToken("buyer@example.com");
    const second = await submit(s, "buyer@example.com");
    const secondToken = s.sender.lastToken("buyer@example.com");

    expect(await s.collection.verifyOnsiteReview(firstToken)).toBe("verified_buyer");
    expect(await review(first.reviewId)).toEqual({
      status: "verified_buyer",
      method: "email_confirm",
      orderId: "ord-1",
    });
    expect(await s.collection.verifyOnsiteReview(secondToken)).toBe("email_confirmed");
    expect(await review(second.reviewId)).toEqual({
      status: "unverified",
      method: "none",
      orderId: null,
    });
  });

  it("verifies a second review on the buyer's second order of the product", async () => {
    const s = await shop();
    const requests = requestsFor(keyring);
    await fulfilledOrder(requests, s.tenantId, "ord-a", "twice@example.com");
    await fulfilledOrder(requests, s.tenantId, "ord-b", "twice@example.com");

    const first = await submit(s, "twice@example.com");
    const firstToken = s.sender.lastToken("twice@example.com");
    const second = await submit(s, "twice@example.com");
    const secondToken = s.sender.lastToken("twice@example.com");
    expect(await s.collection.verifyOnsiteReview(secondToken)).toBe("verified_buyer");
    expect(await s.collection.verifyOnsiteReview(firstToken)).toBe("verified_buyer");
    expect((await review(second.reviewId))?.orderId).toBe("ord-a");
    expect((await review(first.reviewId))?.orderId).toBe("ord-b");
  });

  it("verifies one of two reviews confirmed at the same time for one order", async () => {
    const s = await shop();
    await fulfilledOrder(requestsFor(keyring), s.tenantId, "ord-race", "race@example.com");
    const reviews: string[] = [];
    const tokens: string[] = [];
    for (let i = 0; i < 2; i++) {
      const { reviewId } = await submit(s, "race@example.com");
      await w.decide(s.tenantId, reviewId, { action: "publish" }, lead, `publish-${reviewId}`);
      reviews.push(reviewId);
      tokens.push(s.sender.lastToken("race@example.com"));
    }

    // Holding the outbox keeps both confirmations open until both have reached their writes.
    const blocker = await w.pool.connect();
    try {
      await blocker.query("begin");
      await blocker.query("lock table outbox in exclusive mode");
      const confirming = Promise.all(tokens.map((t) => s.collection.verifyOnsiteReview(t)));
      for (let waited = 0; ; waited += 20) {
        const { rows } = await w.pool.query<{ n: number }>(
          `select count(*)::int as n from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`,
        );
        if (rows[0]!.n >= 2) break;
        if (waited > 10_000) throw new Error("the confirmations never met");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await blocker.query("commit");
      expect((await confirming).toSorted()).toEqual(["email_confirmed", "verified_buyer"]);
    } finally {
      await blocker.query("rollback").catch(() => undefined);
      blocker.release();
    }
    const statuses = await Promise.all(reviews.map(async (id) => (await review(id))?.status));
    expect(statuses.toSorted()).toEqual(["unverified", "verified_buyer"]);
  });

  it("does not verify a second review when the order already has a signed-link review", async () => {
    const s = await shop();
    await fulfilledOrder(requestsFor(keyring), s.tenantId, "ord-linked", "linked@example.com");
    await w.core.submitReview(s.tenantId, {
      subject: { kind: "product", productId: "prod-1" },
      content: { body: "Great mug.", rating: 5 },
      author: { email: "linked@example.com" },
      order: { orderId: "ord-linked", lineItemId: "li-ord-linked" },
      source: "request_email",
      collectionMethod: "post_fulfillment",
      verification: { status: "verified_buyer", method: "signed_link", verifiedAt: w.clock.now() },
    });

    const { reviewId } = await submit(s, "linked@example.com");
    expect(await s.collection.verifyOnsiteReview(s.sender.lastToken("linked@example.com"))).toBe(
      "email_confirmed",
    );
    expect((await review(reviewId))?.status).toBe("unverified");
  });

  it("matches an order hashed under a key that is no longer current", async () => {
    const rotated = derivedKeyring({ k1: K1, k2: K2 }, "k2");
    const s = await shop(rotated);
    await fulfilledOrder(requestsFor(keyring), s.tenantId, "ord-old-key", "rotated@example.com");

    const { reviewId } = await submit(s, "rotated@example.com");
    expect(await s.collection.verifyOnsiteReview(s.sender.lastToken("rotated@example.com"))).toBe(
      "verified_buyer",
    );
    expect(await review(reviewId)).toEqual({
      status: "verified_buyer",
      method: "email_confirm",
      orderId: "ord-old-key",
    });
  });

  it("still verifies with a link issued before links stored every key's hash", async () => {
    const s = await shop();
    await fulfilledOrder(requestsFor(keyring), s.tenantId, "ord-legacy-link", "legacy@example.com");

    const { reviewId } = await submit(s, "legacy@example.com");
    await w.pool.query(
      "update review_onsite_verification set email_hmacs = null where tenant_id = $1 and review_id = $2",
      [s.tenantId, reviewId],
    );
    expect(await s.collection.verifyOnsiteReview(s.sender.lastToken("legacy@example.com"))).toBe(
      "verified_buyer",
    );
    expect(await review(reviewId)).toMatchObject({ orderId: "ord-legacy-link" });
  });

  it("refreshes the product's widget, rating, CDN and storefront after the upgrade", async () => {
    const s = await shop();
    await fulfilledOrder(requestsFor(keyring), s.tenantId, "ord-pub", "pub@example.com");
    const { reviewId } = await submit(s, "pub@example.com");
    await w.decide(s.tenantId, reviewId, { action: "publish" }, lead, `publish-${reviewId}`);
    const jobs = async () => {
      const { rows } = await w.pool.query<{ kind: string; productId: string }>(
        `select kind, product_id as "productId" from outbox
          where tenant_id = $1 and review_id = $2 order by id`,
        [s.tenantId, reviewId],
      );
      return rows;
    };
    const before = (await jobs()).length;

    expect(await s.collection.verifyOnsiteReview(s.sender.lastToken("pub@example.com"))).toBe(
      "verified_buyer",
    );
    const added = (await jobs()).slice(before);
    expect(added.map((j) => j.kind).toSorted()).toEqual([
      "purge_cdn",
      "revalidate_storefront",
      "rewrite_widget_metafield",
      "sync_rating",
    ]);
    expect(new Set(added.map((j) => j.productId))).toEqual(new Set(["prod-1"]));
  });

  it("keeps the review but sends no confirmation to a suppressed address", async () => {
    const s = await shop();
    const { hmac, keyId } = emailHmac(keyring, s.tenantId, "gone@example.com");
    await w.pool.query(
      `insert into suppression (tenant_id, email_hmac, email_key_id, reason, at)
       values ($1, $2, $3, 'unsubscribe', $4)`,
      [s.tenantId, hmac, keyId, w.clock.now()],
    );

    const { reviewId } = await submit(s, "gone@example.com");
    expect(s.sender.to("gone@example.com")).toHaveLength(0);
    expect(await review(reviewId)).toBeDefined();
  });

  it("sends no confirmation to an address opted out under the sender's hash", async () => {
    const s = await shop();
    await w.pool.query(
      `insert into mail_suppression_v2 (tenant_id, email_hmac, reason, severity, source, suppressed_at)
       values ($1, $2, 'complaint', 3, 'provider', $3)`,
      [
        s.tenantId,
        deriveWorkspaceEmailHmac(SENDER_SECRET, s.tenantId, "bounced@example.com"),
        w.clock.now(),
      ],
    );

    const { reviewId } = await submit(s, "bounced@example.com");
    expect(s.sender.to("bounced@example.com")).toHaveLength(0);
    expect(await review(reviewId)).toBeDefined();
  });

  it("sends at most three confirmations to one address a day", async () => {
    const s = await shop();
    const reviewIds = [];
    for (let i = 0; i < 4; i++) reviewIds.push((await submit(s, "Victim@Example.com")).reviewId);
    expect(s.sender.to("Victim@Example.com")).toHaveLength(3);
    for (const id of reviewIds) expect(await review(id)).toBeDefined();

    w.clock.advance(DAY);
    await submit(s, "victim@example.com");
    expect(s.sender.sent).toHaveLength(4);
  });
});
