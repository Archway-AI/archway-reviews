// CORS for the Customer Accounts order-status endpoint. Its callers are sandboxed extension
// workers whose Origin varies, and it is authenticated by a Shopify session token in
// `Authorization`, so by default it answers `Access-Control-Allow-Origin: *` and never allows
// credentials.
import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCustomerAccountReviewsHandler } from "../../src/api/customer-account.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createWorld, type World } from "../support/world.ts";

const SECRET = "customer-account-cors-secret";
const CLIENT_ID = "ca-cors-client";
const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const endpoint = "https://reviews.example.com/v1/customer-account/orders/100/reviews";
const workerOrigins = [
  "https://extensions.shopifycdn.com",
  "null",
  "https://abc.shopifycdn.com",
  "https://checkout.example-shop.com",
];

describe("Customer Accounts endpoint CORS", () => {
  let w: World;
  let shop: string;
  beforeAll(async () => {
    w = await createWorld();
    shop = "ca-cors.myshopify.com";
    const { id } = await w.tenant(shop);
    await w.pool.query(
      `insert into host_install (tenant_id, host, shop_domain, install_state, installed_at, updated_at)
       values ($1, 'shopify', $2, 'installed', $3, $3)`,
      [id, shop, w.clock.now()],
    );
  });
  afterAll(() => w.close());

  const make = (allowedOrigins?: readonly string[]) =>
    createCustomerAccountReviewsHandler({
      pool: w.pool,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(8) }, "k1"),
      clock: w.clock,
      appBaseUrl: "https://reviews.example.com",
      shopifyClientId: CLIENT_ID,
      shopifyClientSecret: SECRET,
      ...(allowedOrigins ? { allowedOrigins } : {}),
    });

  const sign = (secret = SECRET) => {
    const nowSec = Math.floor(w.clock.now().getTime() / 1000);
    const head = `${part({ alg: "HS256", typ: "JWT" })}.${part({
      dest: `https://${shop}`,
      aud: CLIENT_ID,
      sub: "gid://shopify/Customer/42",
      exp: nowSec + 60,
      nbf: nowSec - 5,
    })}`;
    return `${head}.${createHmac("sha256", secret).update(head).digest("base64url")}`;
  };

  it.each(workerOrigins)(
    "answers * to %s by default, preflight and errors included",
    async (origin) => {
      const handler = make();
      const preflight = await handler(
        new Request(endpoint, { method: "OPTIONS", headers: { origin } }),
      );
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-methods")).toContain("GET");
      expect(preflight.headers.get("access-control-allow-headers")).toContain("authorization");
      const missing = await handler(new Request(endpoint, { headers: { origin } }));
      const invalid = await handler(
        new Request(endpoint, {
          headers: { origin, authorization: `Bearer ${sign("wrong-secret")}` },
        }),
      );
      // The shop has no order 100, so 404 means the token and the install were accepted.
      const accepted = await handler(
        new Request(endpoint, { headers: { origin, authorization: `Bearer ${sign()}` } }),
      );
      const notFound = await handler(new Request(endpoint + "/x", { headers: { origin } }));
      expect([missing.status, invalid.status, accepted.status, notFound.status]).toEqual([
        401, 401, 404, 404,
      ]);
      for (const response of [preflight, missing, invalid, accepted, notFound]) {
        expect(response.headers.get("access-control-allow-origin")).toBe("*");
        expect(response.headers.has("access-control-allow-credentials")).toBe(false);
      }
    },
  );

  it("treats an empty allowlist like no allowlist", async () => {
    const response = await make([])(
      new Request(endpoint, { method: "OPTIONS", headers: { origin: "null" } }),
    );
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("echoes only listed origins and the Shopify CDN when an allowlist is given", async () => {
    const handler = make(["https://merchant.example"]);
    for (const [origin, expected] of [
      ["https://merchant.example", "https://merchant.example"],
      ["https://extensions.shopifycdn.com", "https://extensions.shopifycdn.com"],
      ["https://abc.shopifycdn.com", null],
      ["null", null],
    ] as const) {
      const response = await handler(
        new Request(endpoint, { method: "OPTIONS", headers: { origin } }),
      );
      expect(response.status).toBe(204);
      expect(response.headers.get("access-control-allow-origin")).toBe(expected);
      expect(response.headers.get("vary")).toBe("Origin");
      expect(response.headers.has("access-control-allow-credentials")).toBe(false);
    }
  });

  describe("line item paging", () => {
    const orderUrl = "https://reviews.example.com/v1/customer-account/orders/big-order/reviews";
    const get = async (query = "") =>
      make()(new Request(orderUrl + query, { headers: { authorization: `Bearer ${sign()}` } }));

    interface Page {
      items: { productId: string }[];
      totalLineItems: number;
      hasMore: boolean;
      nextOffset: number | null;
    }
    const page = async (query = ""): Promise<Page> => (await get(query)).json() as Promise<Page>;

    beforeAll(async () => {
      const { rows } = await w.pool.query<{ id: string }>(
        "select tenant_id as id from host_install where shop_domain = $1",
        [shop],
      );
      const items = Array.from({ length: 75 }, (_, i) => ({
        lineItemId: `line-${i}`,
        productId: `prod-${i}`,
        title: `Product ${i}`,
        imageUrl: null,
      }));
      const now = w.clock.now();
      await w.pool.query(
        `insert into review_request_order (tenant_id, order_id, customer_id, items, created_at, updated_at)
         values ($1, 'big-order', '42', $2::jsonb, $3, $3)`,
        [rows[0]!.id, JSON.stringify(items), now],
      );
    });

    it("returns the first 50 of 75 line items by default", async () => {
      expect((await get()).status).toBe(200);
      const body = await page();
      expect(body.items).toHaveLength(50);
      expect(body.items[0]?.productId).toBe("prod-0");
      expect(body).toMatchObject({ totalLineItems: 75, hasMore: true, nextOffset: 50 });
      expect(body).toHaveProperty("incentiveOffered");
    });

    it("pages a 75-item order across two requests with no gaps", async () => {
      const first = await page("?offset=0&limit=50");
      expect(first.items).toHaveLength(50);
      expect(first).toMatchObject({ totalLineItems: 75, hasMore: true, nextOffset: 50 });
      const second = await page(`?offset=${first.nextOffset}&limit=50`);
      expect(second.items).toHaveLength(25);
      expect(second.items[0]?.productId).toBe("prod-50");
      expect(second.items[24]?.productId).toBe("prod-74");
      expect(second).toMatchObject({ totalLineItems: 75, hasMore: false, nextOffset: null });
    });

    it("returns an empty last page when offset is past the end", async () => {
      const body = await page("?offset=200");
      expect(body).toMatchObject({
        items: [],
        totalLineItems: 75,
        hasMore: false,
        nextOffset: null,
      });
    });

    it.each([
      ["?limit=0", "invalid_limit"],
      ["?limit=51", "invalid_limit"],
      ["?limit=-1", "invalid_limit"],
      ["?limit=abc", "invalid_limit"],
      ["?limit=10&limit=20", "invalid_limit"],
      ["?offset=-1", "invalid_offset"],
      ["?offset=1.5", "invalid_offset"],
    ])("rejects %s with 400 %s", async (query, error) => {
      const response = await get(query);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error });
    });
  });
});
