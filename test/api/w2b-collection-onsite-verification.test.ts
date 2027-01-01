import type { SendEmailRequest, SendEmailResult, SenderPort } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCollectionHandler } from "../../src/api/collection.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createCollectionService } from "../../src/service/collection.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createWorld, DAY, type World } from "../support/world.ts";

const BASE = "https://reviews.example.com";
const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

class FakeSender implements Pick<SenderPort, "send"> {
  readonly sent: SendEmailRequest[] = [];
  failWith: Error | null = null;
  async send(request: SendEmailRequest): Promise<SendEmailResult> {
    if (this.failWith) throw this.failWith;
    this.sent.push(request);
    return { ok: true, deliveryId: `d-${this.sent.length}`, provider: "capture", status: "sent" };
  }
  lastLink(): string {
    const text = this.sent.at(-1)?.text ?? "";
    const link = /https:\/\/\S+\/v1\/verify-review\/\S+/.exec(text)?.[0];
    if (!link) throw new Error("no verification link was emailed");
    return link;
  }
}

describe("On-site review email verification (/v1/verify-review/:token)", () => {
  let w: World;
  let tenantId: string;
  let publicKey: string;
  let sender: FakeSender;
  let handler: (request: Request) => Promise<Response>;
  let plainHandler: (request: Request) => Promise<Response>;

  beforeAll(async () => {
    w = await createWorld();
    ({ id: tenantId, publicKey } = await w.tenant("verify.example.com"));
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      senderHmacSecret: "sender-secret-verify-32bytes!!!!",
      appBaseUrl: BASE,
    });
    await requests.recordOrderCreated(tenantId, {
      orderId: "ord-paid",
      customerId: "cust-paid",
      email: "Buyer@Example.com",
      displayName: "Pat",
      hasMarketingConsent: false,
      isTestOrder: false,
      items: [{ lineItemId: "li-1", productId: "prod-bought", title: "Mug", imageUrl: null }],
    });
    await requests.handleFulfillmentDelivered(tenantId, "ord-paid");
    await requests.recordOrderCreated(tenantId, {
      orderId: "ord-cancelled",
      customerId: "cust-c",
      email: "cancelled@example.com",
      displayName: "Cy",
      hasMarketingConsent: false,
      isTestOrder: false,
      items: [{ lineItemId: "li-2", productId: "prod-bought", title: "Mug", imageUrl: null }],
    });
    await requests.handleFulfillmentDelivered(tenantId, "ord-cancelled");
    await requests.handleOrderCancelled(tenantId, "ord-cancelled");
    // One order verifies one review per product.
    await requests.recordOrderCreated(tenantId, {
      orderId: "ord-fr",
      customerId: "cust-fr",
      email: "acheteur@example.com",
      displayName: "Lou",
      hasMarketingConsent: false,
      isTestOrder: false,
      items: [{ lineItemId: "li-3", productId: "prod-bought", title: "Mug", imageUrl: null }],
    });
    await requests.handleFulfillmentDelivered(tenantId, "ord-fr");

    sender = new FakeSender();
    const base = { pool: w.pool, clock: w.clock, keyring, core: w.core };
    handler = createCollectionHandler({
      collection: createCollectionService({ ...base, sender, publicBaseUrl: `${BASE}/` }),
      requests,
    });
    plainHandler = createCollectionHandler({ collection: createCollectionService(base), requests });
  });
  afterAll(() => w.close());

  async function submitOnsite(
    body: Record<string, unknown>,
    via: (request: Request) => Promise<Response> = handler,
  ): Promise<string> {
    const res = await via(
      new Request(`${BASE}/v1/${publicKey}/reviews`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ rating: 5, body: "Holds coffee well.", ...body }),
      }),
    );
    expect(res.status).toBe(201);
    return ((await res.json()) as { reviewId: string }).reviewId;
  }

  async function verification(reviewId: string) {
    const { rows } = await w.pool.query<{ status: string; method: string }>(
      `select app_verification_status as status, verification_method as method
         from review where id = $1`,
      [reviewId],
    );
    return rows[0];
  }

  async function confirmedAt(reviewId: string): Promise<Date | null | undefined> {
    const { rows } = await w.pool.query<{ verifiedAt: Date | null }>(
      `select verified_at as "verifiedAt" from review_onsite_verification where review_id = $1`,
      [reviewId],
    );
    return rows[0]?.verifiedAt;
  }

  /** Opening the link shows a button; pressing it posts back to the same URL. */
  async function click(link: string): Promise<Response> {
    const page = await handler(new Request(link, { headers: { accept: "text/html" } }));
    expect(page.status).toBe(200);
    const action = /<form method="post" action="([^"]+)"/.exec(await page.text())?.[1];
    if (!action) throw new Error("the link page has no confirm button");
    return handler(
      new Request(new URL(action.replaceAll("&amp;", "&"), BASE), {
        method: "POST",
        headers: { accept: "text/html" },
      }),
    );
  }

  it("leaves a submitted review unverified until the emailed link is clicked", async () => {
    const before = sender.sent.length;
    const reviewId = await submitOnsite({ productId: "prod-bought", email: "buyer@example.com" });

    expect(sender.sent).toHaveLength(before + 1);
    expect(sender.sent.at(-1)).toMatchObject({
      toEmail: "buyer@example.com",
      stream: "transactional",
      tenantKey: tenantId,
    });
    const link = sender.lastLink();
    expect(link.startsWith(`${BASE}/v1/verify-review/`)).toBe(true);
    expect(await verification(reviewId)).toEqual({ status: "unverified", method: "none" });
    expect(await confirmedAt(reviewId)).toBeNull();

    const token = new URL(link).pathname.split("/").at(-1)!;
    const { rows } = await w.pool.query<{ row: string }>(
      "select row_to_json(v)::text as row from review_onsite_verification v where review_id = $1",
      [reviewId],
    );
    expect(rows[0]!.row).not.toContain(token);
  });

  it("upgrades to verified buyer when the clicked email matches a fulfilled order for the product", async () => {
    const reviewId = await submitOnsite({ productId: "prod-bought", email: "buyer@example.com" });
    const link = sender.lastLink();
    // Mail scanners prefetch links. A GET alone only shows the confirm button.
    for (let i = 0; i < 2; i++) {
      await handler(new Request(link, { headers: { accept: "text/html" } }));
    }
    expect(await verification(reviewId)).toEqual({ status: "unverified", method: "none" });
    expect(await confirmedAt(reviewId)).toBeNull();

    const res = await click(link);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toContain("Your review is verified");
    expect(await verification(reviewId)).toEqual({
      status: "verified_buyer",
      method: "email_confirm",
    });

    const again = await click(link);
    expect(again.status).toBe(200);
    expect(await again.text()).toContain("Your review is verified");
    expect(await verification(reviewId)).toEqual({
      status: "verified_buyer",
      method: "email_confirm",
    });
  });

  it("only confirms the email when no fulfilled order of this product matches", async () => {
    const cases = [
      { productId: "prod-bought", email: "stranger@example.com" },
      { productId: "prod-other", email: "buyer@example.com" },
      { productId: "prod-bought", email: "cancelled@example.com" },
    ];
    for (const input of cases) {
      const reviewId = await submitOnsite(input);
      const res = await click(sender.lastLink());
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("Your email is confirmed");
      expect(await verification(reviewId)).toEqual({ status: "unverified", method: "none" });
      expect(await confirmedAt(reviewId)).toBeInstanceOf(Date);
    }
  });

  it("answers expired and forged links with the same invalid page and changes nothing", async () => {
    const reviewId = await submitOnsite({ productId: "prod-bought", email: "late@example.com" });
    const link = sender.lastLink();
    w.clock.advance(7 * DAY + 1000);

    const expired = await click(link);
    const forged = await click(`${BASE}/v1/verify-review/${"A".repeat(43)}`);
    const malformed = await click(`${BASE}/v1/verify-review/not-a-token`);
    const pages = await Promise.all([expired, forged, malformed].map((res) => res.text()));
    expect([expired.status, forged.status, malformed.status]).toEqual([404, 404, 404]);
    expect(pages[0]).toContain("This link does not work");
    expect(new Set(pages).size).toBe(1);
    expect(await verification(reviewId)).toEqual({ status: "unverified", method: "none" });
    expect(await confirmedAt(reviewId)).toBeNull();
  });

  it("renders the result page in the reviewer's language", async () => {
    await submitOnsite({ productId: "prod-bought", email: "acheteur@example.com", language: "fr" });
    const link = sender.lastLink();
    expect(new URL(link).searchParams.get("lang")).toBe("fr");
    const page = await (await click(link)).text();
    expect(page).toContain(`lang="fr"`);
    expect(page).toContain("Votre avis est vérifié");
  });

  it("still accepts the review when the verification email fails", async () => {
    sender.failWith = new Error("provider down");
    try {
      const reviewId = await submitOnsite({ productId: "prod-bought", email: "buyer@example.com" });
      expect(await verification(reviewId)).toEqual({ status: "unverified", method: "none" });
    } finally {
      sender.failWith = null;
    }
  });

  it("sends nothing without a sender, without an email, or for a malformed email", async () => {
    const before = sender.sent.length;
    const unsent = [
      await submitOnsite({ productId: "prod-bought", email: "buyer@example.com" }, plainHandler),
      await submitOnsite({ productId: "prod-bought" }),
      await submitOnsite({ productId: "prod-bought", email: "a@b.com, c@d.com" }),
    ];
    expect(sender.sent).toHaveLength(before);
    for (const reviewId of unsent) expect(await confirmedAt(reviewId)).toBeUndefined();
  });
});
