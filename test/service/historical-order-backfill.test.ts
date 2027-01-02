// The backfill pages an order's line items past Shopify's first page, caps them at 250, and
// reports the orders it had to cut off. Shopify is faked through `fetchImpl`.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import {
  BACKFILL_MAX_LINE_ITEMS_PER_ORDER,
  BACKFILL_PAGE_SIZE,
  DEFAULT_BACKFILL_MAX_ORDERS,
  createHistoricalOrderBackfill,
} from "../../src/service/historical-order-backfill.ts";
import type { HostShopSession } from "../../src/service/host-rating-adapters.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { CaptureMailProvider } from "@archwayai/sender-port";
import { createWorld, lead, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const session: HostShopSession = {
  graphqlEndpoint: "https://shop.example/admin/api/{version}/graphql.json",
  accessToken: "test-token",
};
const PAGE = 50;

const lineNode = (orderId: string, i: number) => ({
  id: `gid://shopify/LineItem/${orderId}${String(i).padStart(4, "0")}`,
  quantity: 2,
  title: `Item ${i}`,
  product: { id: `gid://shopify/Product/${i + 1}` },
  variant: { id: `gid://shopify/ProductVariant/${i + 1}0` },
  image: null,
});

function orderNode(id: string, lineCount: number) {
  const nodes = Array.from({ length: Math.min(PAGE, lineCount) }, (_, i) => lineNode(id, i));
  return {
    id: `gid://shopify/Order/${id}`,
    createdAt: "2026-06-01T10:00:00Z",
    test: false,
    cancelledAt: null,
    email: `buyer-${id}@example.com`,
    customerAcceptsMarketing: true,
    displayFulfillmentStatus: "UNFULFILLED",
    customer: { id: `gid://shopify/Customer/9${id}`, firstName: "Maya" },
    fulfillments: [],
    lineItems: {
      pageInfo: {
        hasNextPage: lineCount > PAGE,
        endCursor: lineCount > PAGE ? `li-${PAGE}` : null,
      },
      nodes,
    },
  };
}

/** Orders by id → total line item count. Serves both the orders query and the line item query. */
function fakeShopify(lineCounts: Record<string, number>) {
  const ids = Object.keys(lineCounts);
  const orderCalls: Record<string, unknown>[] = [];
  const lineCalls: Record<string, unknown>[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    const { query, variables } = JSON.parse(String(init?.body)) as {
      query: string;
      variables: Record<string, unknown>;
    };
    let data: unknown;
    if (query.includes("accessScopes")) {
      data = { currentAppInstallation: { accessScopes: [{ handle: "read_all_orders" }] } };
    } else if (query.includes("ReviewsBackfillOrderLineItems")) {
      lineCalls.push(variables);
      const orderId = String(variables.id).split("/").pop()!;
      const total = lineCounts[orderId]!;
      const start = Number(String(variables.after).slice(3));
      const end = Math.min(total, start + PAGE);
      data = {
        order: {
          lineItems: {
            pageInfo: { hasNextPage: end < total, endCursor: `li-${end}` },
            nodes: Array.from({ length: end - start }, (_, i) => lineNode(orderId, start + i)),
          },
        },
      };
    } else {
      orderCalls.push(variables);
      const start = typeof variables.after === "string" ? Number(variables.after.slice(4)) : 0;
      const end = Math.min(ids.length, start + Number(variables.first));
      data = {
        orders: {
          pageInfo: {
            hasNextPage: end < ids.length,
            endCursor: end > start ? `pos-${end}` : null,
          },
          nodes: ids.slice(start, end).map((id) => orderNode(id, lineCounts[id]!)),
        },
      };
    }
    return new Response(JSON.stringify({ data }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { orderCalls, lineCalls, fetchImpl };
}

describe("historical order backfill line items and batch size", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  function setup(fetchImpl: typeof fetch) {
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: new CaptureMailProvider(),
      senderHmacSecret: "sender-hmac-secret-32bytes-test!",
      appBaseUrl: "https://reviews.example.com",
    });
    return createHistoricalOrderBackfill({
      pool: w.pool,
      clock: w.clock,
      requests,
      resolveShopSession: async () => session,
      apiVersion: "2026-10",
      fetchImpl,
      sleep: async () => {},
    });
  }

  async function storedItems(tenantId: string, orderId: string) {
    const { rows } = await w.pool.query<{
      items: { lineItemId: string; quantity: number | null }[];
    }>(`select items from review_request_order where tenant_id = $1 and order_id = $2`, [
      tenantId,
      orderId,
    ]);
    return rows[0]!.items;
  }

  it("pages an order's line items and stores all 120 with their quantities", async () => {
    const { id } = await w.tenant();
    w.clock.set("2026-12-01T09:00:00.000Z");
    const shopify = fakeShopify({ "8001": 120 });
    const result = await setup(shopify.fetchImpl).run(id, { mode: "evidence_only" }, lead);
    expect(result).toMatchObject({ ordersScanned: 1, ordersStored: 1, truncatedOrders: 0 });
    expect(shopify.lineCalls).toHaveLength(2);
    expect(shopify.lineCalls[0]).toEqual({ id: "gid://shopify/Order/8001", after: "li-50" });
    const items = await storedItems(id, "8001");
    expect(items).toHaveLength(120);
    expect(items.every((item) => item.quantity === 2)).toBe(true);
  });

  it("stores the first 250 line items of a larger order without quantities and counts it", async () => {
    const { id } = await w.tenant();
    w.clock.set("2026-12-01T09:00:00.000Z");
    const shopify = fakeShopify({ "8002": 300, "8003": 3 });
    const result = await setup(shopify.fetchImpl).run(id, { mode: "evidence_only" }, lead);
    expect(result).toMatchObject({ ordersScanned: 2, ordersStored: 2, truncatedOrders: 1 });
    expect(shopify.lineCalls).toHaveLength(4);
    const items = await storedItems(id, "8002");
    expect(items).toHaveLength(BACKFILL_MAX_LINE_ITEMS_PER_ORDER);
    expect(items.every((item) => item.quantity === null)).toBe(true);
    expect((await storedItems(id, "8003")).map((item) => item.quantity)).toEqual([2, 2, 2]);
  });

  it("does not call an order with exactly 250 line items truncated", async () => {
    const { id } = await w.tenant();
    w.clock.set("2026-12-01T09:00:00.000Z");
    const result = await setup(fakeShopify({ "8004": 250 }).fetchImpl).run(
      id,
      { mode: "evidence_only" },
      lead,
    );
    expect(result.truncatedOrders).toBe(0);
    const items = await storedItems(id, "8004");
    expect(items).toHaveLength(250);
    expect(items.every((item) => item.quantity === 2)).toBe(true);
  });

  it("scans at most 50 orders by default, in small pages", async () => {
    const { id } = await w.tenant();
    w.clock.set("2026-12-01T09:00:00.000Z");
    const counts = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`81${i}`, 1]));
    const shopify = fakeShopify(counts);
    const result = await setup(shopify.fetchImpl).run(id, { mode: "evidence_only" }, lead);
    expect(DEFAULT_BACKFILL_MAX_ORDERS).toBe(50);
    expect(result.ordersScanned).toBe(50);
    expect(result.nextCursor).toEqual(expect.any(String));
    expect(shopify.orderCalls.length).toBeGreaterThan(1);
    for (const call of shopify.orderCalls) {
      expect(Number(call.first)).toBeLessThanOrEqual(BACKFILL_PAGE_SIZE);
    }
    expect(BACKFILL_PAGE_SIZE).toBeLessThanOrEqual(4);
  });

  it("accepts maxOrders 250 and rejects 251", async () => {
    const { id } = await w.tenant();
    w.clock.set("2026-12-01T09:00:00.000Z");
    const shopify = fakeShopify({ "8200": 1 });
    const backfill = setup(shopify.fetchImpl);
    await expect(
      backfill.run(id, { mode: "evidence_only", maxOrders: 250 }, lead),
    ).resolves.toMatchObject({ ordersScanned: 1 });
    await expect(
      backfill.run(id, { mode: "evidence_only", maxOrders: 251 }, lead),
    ).rejects.toMatchObject({ code: "invalid_command" });
  });
});
