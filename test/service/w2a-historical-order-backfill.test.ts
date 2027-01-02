// Day-1 migration parity: a shop's past Shopify orders become purchase evidence, so imported
// reviews keep Verified Buyer, and fulfilled orders in a lookback window can get review flows.
import { CaptureMailProvider } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import {
  createHistoricalOrderBackfill,
  createShopifyOrderVerifier,
} from "../../src/service/historical-order-backfill.ts";
import type { HostShopSession } from "../../src/service/host-rating-adapters.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createRequestService, type OrderCreatedInput } from "../../src/service/requests.ts";
import { createWorld, DAY, lead, moderator, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const session: HostShopSession = {
  graphqlEndpoint: "https://shop.example/admin/api/{version}/graphql.json",
  accessToken: "test-token",
};

interface OrderSpec {
  readonly id: string;
  readonly createdAt: string;
  readonly email?: string | null;
  readonly products: readonly string[];
  readonly fulfilledAt?: string;
  readonly test?: boolean;
  readonly cancelled?: boolean;
  readonly acceptsMarketing?: boolean;
}

function orderNode(spec: OrderSpec) {
  return {
    id: `gid://shopify/Order/${spec.id}`,
    createdAt: spec.createdAt,
    test: spec.test ?? false,
    cancelledAt: spec.cancelled ? spec.createdAt : null,
    email: spec.email === undefined ? `buyer-${spec.id}@example.com` : spec.email,
    customerAcceptsMarketing: spec.acceptsMarketing ?? true,
    displayFulfillmentStatus: spec.fulfilledAt ? "FULFILLED" : "UNFULFILLED",
    customer: { id: `gid://shopify/Customer/9${spec.id}`, firstName: "Maya" },
    fulfillments: spec.fulfilledAt ? [{ createdAt: spec.fulfilledAt, status: "SUCCESS" }] : [],
    lineItems: {
      pageInfo: { hasNextPage: false },
      nodes: spec.products.map((productId, i) => ({
        id: `gid://shopify/LineItem/${spec.id}${i}`,
        quantity: 1,
        title: `Product ${productId}`,
        product: { id: `gid://shopify/Product/${productId}` },
        variant: { id: `gid://shopify/ProductVariant/${productId}0` },
        image: null,
      })),
    },
  };
}

type Reply = { status?: number; headers?: Record<string, string>; body?: unknown };

/**
 * Answers `orders(first, after, query)` from a fixed list, paging by position, and the app's
 * access scopes (by default with `read_all_orders`). `calls` holds the order queries only.
 */
function fakeShopify(
  orders: readonly OrderSpec[],
  options: { replies?: Reply[]; scopes?: readonly string[] } = {},
) {
  const calls: Record<string, unknown>[] = [];
  const queued = [...(options.replies ?? [])];
  const scopes = options.scopes ?? ["read_orders", "read_all_orders"];
  const fetchImpl: typeof fetch = async (_url, init) => {
    const { query, variables } = JSON.parse(String(init?.body)) as {
      query: string;
      variables: Record<string, unknown>;
    };
    if (query.includes("accessScopes")) {
      const accessScopes = scopes.map((handle) => ({ handle }));
      return Response.json({ data: { currentAppInstallation: { accessScopes } } });
    }
    calls.push(variables);
    const reply = queued.shift();
    if (reply) {
      return new Response(JSON.stringify(reply.body ?? {}), {
        status: reply.status ?? 200,
        headers: { "content-type": "application/json", ...reply.headers },
      });
    }
    const start = typeof variables.after === "string" ? Number(variables.after.slice(4)) : 0;
    const end = Math.min(orders.length, start + Number(variables.first));
    const data = {
      orders: {
        pageInfo: {
          hasNextPage: end < orders.length,
          endCursor: end > start ? `pos-${end}` : null,
        },
        nodes: orders.slice(start, end).map(orderNode),
      },
    };
    return new Response(JSON.stringify({ data }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { calls, fetchImpl };
}

const csv = (rows: readonly string[]) =>
  ["title,body,rating,review_date,reviewer_name,reviewer_email,product_id,verified", ...rows].join(
    "\n",
  );

function verifyingShopify(nodes: unknown[]) {
  const queries: string[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    const { variables } = JSON.parse(String(init?.body)) as { variables: { query: string } };
    queries.push(variables.query);
    return new Response(JSON.stringify({ data: { orders: { nodes } } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { queries, fetchImpl };
}

/** Order #1001 of product 101, fulfilled on 2024-01-10. */
const shopOrder = (overrides: Record<string, unknown> = {}) => ({
  id: "gid://shopify/Order/1001",
  name: "#1001",
  test: false,
  cancelledAt: null,
  displayFulfillmentStatus: "FULFILLED",
  fulfillments: [{ createdAt: "2024-01-10T10:00:00Z", status: "SUCCESS" }],
  lineItems: { nodes: [{ product: { id: "gid://shopify/Product/101" } }] },
  ...overrides,
});

const claim = (productId: string, writtenAt = "2024-03-01T00:00:00Z", orderId?: string) => ({
  productId,
  writtenAt: new Date(writtenAt),
  orderId: orderId ?? null,
});

const failingFetch: typeof fetch = async () => new Response("nope", { status: 500 });

describe("historical order backfill", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function enableRequests(tenantId: string) {
    const proposal = {
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      requestPolicy: {
        enabled: true,
        delayBasis: "fulfilled",
        delayDays: 3,
        fallbackDays: 3,
        reminders: 0,
        reminderDelayDays: 7,
        dedupWindowDays: 1,
        consentMode: "subscribed_only",
        excludedProductIds: [],
        senderName: "Test Store",
        senderDomain: "mail.test-store.example.com",
        postalAddress: "100 Main St, Austin, TX 78701",
        senderAdapter: "capture",
      },
    };
    const plan = await w.core.planProfile(tenantId, proposal);
    await w.core.applyProfile(tenantId, proposal, plan, lead);
  }

  function setup(
    fetchImpl: typeof fetch,
    options: {
      session?: HostShopSession | null;
      /** Runs after the backfill stores each order, before it records the fulfillment. */
      afterStore?: (tenantId: string, input: OrderCreatedInput) => Promise<void>;
    } = {},
  ) {
    const mail = new CaptureMailProvider();
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: mail,
      senderHmacSecret: "sender-hmac-secret-32bytes-test!",
      appBaseUrl: "https://reviews.example.com",
    });
    const sleeps: number[] = [];
    const backfill = createHistoricalOrderBackfill({
      pool: w.pool,
      clock: w.clock,
      requests: {
        handleOrderFulfilled: requests.handleOrderFulfilled,
        async recordOrderCreated(tenantId, input) {
          const version = await requests.recordOrderCreated(tenantId, input);
          await options.afterStore?.(tenantId, input);
          return version;
        },
      },
      resolveShopSession: async () => (options.session === undefined ? session : options.session),
      apiVersion: "2026-10",
      fetchImpl,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    return { mail, requests, backfill, sleeps };
  }

  async function counts(tenantId: string) {
    const { rows } = await w.pool.query<{ orders: number; requests: number }>(
      `select (select count(*)::int from review_request_order where tenant_id = $1) as orders,
              (select count(*)::int from request where tenant_id = $1) as requests`,
      [tenantId],
    );
    return rows[0]!;
  }

  it("refuses non-leads and bad bodies before calling Shopify", async () => {
    const { id } = await w.tenant();
    const shopify = fakeShopify([]);
    const { backfill } = setup(shopify.fetchImpl);
    await expect(backfill.run(id, { mode: "evidence_only" }, moderator)).rejects.toMatchObject({
      code: "actor_not_allowed",
    });
    for (const body of [
      null,
      [],
      {},
      { mode: "everything" },
      { mode: "evidence_only", extra: 1 },
      { mode: "evidence_only", lookbackDays: 30 },
      { mode: "schedule_requests", lookbackDays: 0 },
      { mode: "schedule_requests", lookbackDays: 366 },
      { mode: "schedule_requests", lookbackDays: 1.5 },
      { mode: "evidence_only", maxOrders: 0 },
      { mode: "evidence_only", maxOrders: 1001 },
      { mode: "evidence_only", since: "2026-02-31" },
      { mode: "evidence_only", since: "2999-01-01" },
      { mode: "evidence_only", since: "yesterday" },
      { mode: "evidence_only", cursor: "not a cursor" },
      { mode: "evidence_only", cursor: 5 },
    ]) {
      await expect(backfill.run(id, body, lead)).rejects.toMatchObject({ code: "invalid_command" });
    }
    expect(shopify.calls).toHaveLength(0);
  });

  it("stores paid orders as purchase evidence without scheduling, and a re-run changes nothing", async () => {
    const { id } = await w.tenant();
    await enableRequests(id);
    w.clock.set("2026-12-01T09:00:00.000Z");
    const orders: OrderSpec[] = [
      {
        id: "5001",
        createdAt: "2025-03-01T10:00:00Z",
        products: ["101"],
        fulfilledAt: "2025-03-02T10:00:00Z",
      },
      { id: "5002", createdAt: "2025-04-01T10:00:00Z", products: ["102", "103"] },
      { id: "5003", createdAt: "2025-05-01T10:00:00Z", products: ["101"], test: true },
      { id: "5004", createdAt: "2025-06-01T10:00:00Z", products: ["101"], cancelled: true },
      { id: "5005", createdAt: "2025-07-01T10:00:00Z", products: ["101"], email: null },
    ];
    const shopify = fakeShopify(orders);
    const { backfill } = setup(shopify.fetchImpl);

    const first = await backfill.run(id, { mode: "evidence_only", since: "2025-01-01" }, lead);
    expect(first).toEqual({
      ordersScanned: 5,
      ordersStored: 2,
      requestsScheduled: 0,
      nextCursor: null,
      windowTruncated: false,
      truncatedOrders: 0,
    });
    expect(String(shopify.calls[0]!.query)).toContain("created_at:>='2025-01-01T00:00:00.000Z'");
    expect(String(shopify.calls[0]!.query)).toContain("financial_status:paid");
    expect(await counts(id)).toEqual({ orders: 2, requests: 0 });

    const again = await backfill.run(id, { mode: "evidence_only", since: "2025-01-01" }, lead);
    expect(again).toEqual({
      ordersScanned: 5,
      ordersStored: 0,
      requestsScheduled: 0,
      nextCursor: null,
      windowTruncated: false,
      truncatedOrders: 0,
    });
    expect(await counts(id)).toEqual({ orders: 2, requests: 0 });
  });

  it("stops at maxOrders and continues the same window from the cursor", async () => {
    const { id } = await w.tenant();
    w.clock.set("2026-12-01T09:00:00.000Z");
    const orders: OrderSpec[] = Array.from({ length: 5 }, (_, i) => ({
      id: `600${i}`,
      createdAt: `2026-0${i + 1}-01T10:00:00Z`,
      products: ["101"],
    }));
    const shopify = fakeShopify(orders);
    const { backfill } = setup(shopify.fetchImpl);

    const first = await backfill.run(id, { mode: "evidence_only", maxOrders: 3 }, lead);
    expect(first).toMatchObject({ ordersScanned: 3, ordersStored: 3 });
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(shopify.calls[0]!.first).toBe(3);

    // A day later the default window would start a day later; the cursor keeps the first one.
    w.clock.advance(DAY);
    const rest = await backfill.run(id, { mode: "evidence_only", cursor: first.nextCursor }, lead);
    expect(rest).toEqual({
      ordersScanned: 2,
      ordersStored: 2,
      requestsScheduled: 0,
      nextCursor: null,
      windowTruncated: false,
      truncatedOrders: 0,
    });
    expect(shopify.calls[1]!.query).toBe(shopify.calls[0]!.query);
    expect(shopify.calls[1]!.after).toBe("pos-3");
    expect((await counts(id)).orders).toBe(5);

    await expect(
      backfill.run(
        id,
        { mode: "evidence_only", cursor: first.nextCursor, since: "2026-01-01" },
        lead,
      ),
    ).rejects.toMatchObject({ code: "invalid_command" });
  });

  it("schedules fulfilled orders inside the lookback once, and each buyer gets one email", async () => {
    const { id } = await w.tenant();
    await enableRequests(id);
    w.clock.set("2026-12-01T09:00:00.000Z");
    const orders: OrderSpec[] = [
      // Fulfilled, inside a 30-day lookback: scheduled.
      {
        id: "7001",
        createdAt: "2026-11-10T10:00:00Z",
        products: ["101"],
        fulfilledAt: "2026-11-12T10:00:00Z",
      },
      {
        id: "7002",
        createdAt: "2026-11-20T10:00:00Z",
        products: ["102"],
        fulfilledAt: "2026-11-21T10:00:00Z",
      },
      // Not fulfilled: stored only.
      { id: "7003", createdAt: "2026-11-25T10:00:00Z", products: ["103"] },
      // Fulfilled but older than the lookback: stored only.
      {
        id: "7004",
        createdAt: "2026-09-01T10:00:00Z",
        products: ["104"],
        fulfilledAt: "2026-09-02T10:00:00Z",
      },
    ];
    const shopify = fakeShopify(orders);
    const { backfill, requests, mail } = setup(shopify.fetchImpl);
    const body = { mode: "schedule_requests", lookbackDays: 30, since: "2026-08-01" };

    expect(await backfill.run(id, body, lead)).toEqual({
      ordersScanned: 4,
      ordersStored: 4,
      requestsScheduled: 2,
      nextCursor: null,
      windowTruncated: false,
      truncatedOrders: 0,
    });
    expect(await counts(id)).toEqual({ orders: 4, requests: 2 });

    expect(await backfill.run(id, body, lead)).toEqual({
      ordersScanned: 4,
      ordersStored: 0,
      requestsScheduled: 0,
      nextCursor: null,
      windowTruncated: false,
      truncatedOrders: 0,
    });
    expect(await counts(id)).toEqual({ orders: 4, requests: 2 });

    w.clock.advance(3 * DAY);
    await requests.processDueJobs("worker-1");
    await requests.processDueJobs("worker-1");
    expect(mail.sent.map((m) => m.toEmail).toSorted()).toEqual([
      "buyer-7001@example.com",
      "buyer-7002@example.com",
    ]);
  });

  it("waits out Shopify throttling, and refuses a tenant with no shop session", async () => {
    const { id } = await w.tenant();
    const shopify = fakeShopify(
      [{ id: "8001", createdAt: "2026-11-01T10:00:00Z", products: ["101"] }],
      {
        replies: [
          { status: 429, headers: { "retry-after": "1" } },
          { body: { errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }] } },
        ],
      },
    );
    const { backfill, sleeps } = setup(shopify.fetchImpl);
    expect(await backfill.run(id, { mode: "evidence_only" }, lead)).toMatchObject({
      ordersScanned: 1,
      ordersStored: 1,
    });
    expect(sleeps).toHaveLength(2);

    const offline = setup(fakeShopify([]).fetchImpl, { session: null }).backfill;
    await expect(offline.run(id, { mode: "evidence_only" }, lead)).rejects.toMatchObject({
      code: "not_found",
    });
  });

  async function verification(tenantId: string) {
    const { rows } = await w.pool.query<{ email: string; status: string }>(
      `select r.app_verification_status::text as status, v.body as email
         from review r join review_revision v on v.review_id = r.id and v.n = r.current_revision
         where r.tenant_id = $1 order by v.body`,
      [tenantId],
    );
    return Object.fromEntries(rows.map((row) => [row.email, row.status]));
  }

  async function backfilledTenant() {
    const { id } = await w.tenant();
    w.clock.set("2026-12-01T09:00:00.000Z");
    const shopify = fakeShopify([
      {
        id: "9001",
        createdAt: "2024-02-01T10:00:00Z",
        email: "maya@example.com",
        products: ["101"],
        fulfilledAt: "2024-02-03T10:00:00Z",
      },
      // Paid but never fulfilled: not evidence.
      {
        id: "9002",
        createdAt: "2024-02-01T10:00:00Z",
        email: "ivo@example.com",
        products: ["101"],
      },
    ]);
    await setup(shopify.fetchImpl).backfill.run(
      id,
      { mode: "evidence_only", since: "2024-01-01" },
      lead,
    );
    return id;
  }

  // The body doubles as a label, so each assertion names the row it is about.
  const rows = csv([
    "Great,buyer after fulfillment,5,2024-03-05 10:00:00 UTC,Maya,maya@example.com,101,verified-buyer",
    "Early,buyer before fulfillment,4,2024-02-02 10:00:00 UTC,Maya,maya@example.com,101,verified-buyer",
    "Other,stranger claims purchase,5,2024-03-05 10:00:00 UTC,Zed,zed@example.com,101,verified-buyer",
    "Wrong,buyer other product,5,2024-03-05 10:00:00 UTC,Maya,maya@example.com,555,verified-buyer",
    "Unshipped,paid but unfulfilled,5,2024-03-05 10:00:00 UTC,Ivo,ivo@example.com,101,verified-buyer",
  ]);

  it("Verified Buyer: keeps the badge through the default import check (no host verifier)", async () => {
    const id = await backfilledTenant();
    const importer = createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      resolveProductId: ({ productId }) => productId,
    });
    await importer.importJudgemeCsv(id, rows);
    expect(await verification(id)).toEqual({
      "buyer after fulfillment": "verified_buyer",
      "buyer before fulfillment": "unverified",
      "buyer other product": "unverified",
      "paid but unfulfilled": "unverified",
      "stranger claims purchase": "unverified",
    });
  });

  it("Verified Buyer: keeps the badge through the Shopify order verifier", async () => {
    const id = await backfilledTenant();
    const shopify = verifyingShopify([]);
    const importer = createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      resolveProductId: ({ productId }) => productId,
      verifyOrderMatch: verifier(shopify.fetchImpl),
    });
    await importer.importJudgemeCsv(id, rows);
    // A stored order answers by the review date, before Shopify is asked.
    expect(await verification(id)).toEqual({
      "buyer after fulfillment": "verified_buyer",
      "buyer before fulfillment": "unverified",
      "buyer other product": "unverified",
      "paid but unfulfilled": "unverified",
      "stranger claims purchase": "unverified",
    });
  });

  it("Verified Buyer: asks Shopify only about buyers with no stored fulfilled order for the product", async () => {
    const id = await backfilledTenant();
    // Shopify knows a fulfilled order of product 101 for every address it is asked about.
    const shopify = verifyingShopify([shopOrder()]);
    const importer = createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      resolveProductId: ({ productId }) => productId,
      verifyOrderMatch: verifier(shopify.fetchImpl),
    });
    await importer.importJudgemeCsv(id, rows);
    expect(await verification(id)).toEqual({
      "buyer after fulfillment": "verified_buyer",
      // Shopify would say yes, but the stored order was fulfilled after the review.
      "buyer before fulfillment": "unverified",
      // Maya's stored order holds 101, not 555; Shopify's answer holds 101 only.
      "buyer other product": "unverified",
      // The stored order was never fulfilled, so Shopify is asked and finds it fulfilled.
      "paid but unfulfilled": "verified_buyer",
      "stranger claims purchase": "verified_buyer",
    });
    expect(shopify.queries.map((q) => /email:"([^"]+)"/.exec(q)?.[1]).toSorted()).toEqual([
      "ivo@example.com",
      "maya@example.com",
      "zed@example.com",
    ]);
  });

  it("Verified Buyer: a Shopify order fulfilled after the review leaves it unverified; one before verifies it", async () => {
    const { id } = await w.tenant();
    w.clock.set("2026-12-01T09:00:00.000Z");
    const shopify = verifyingShopify([
      shopOrder({
        fulfillments: [{ createdAt: "2024-02-03T10:00:00Z", status: "SUCCESS" }],
        lineItems: {
          nodes: [
            { product: { id: "gid://shopify/Product/101" } },
            { product: { id: "gid://shopify/Product/102" } },
          ],
        },
      }),
    ]);
    const importer = createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      resolveProductId: ({ productId }) => productId,
      verifyOrderMatch: verifier(shopify.fetchImpl),
    });
    await importer.importJudgemeCsv(
      id,
      csv([
        "Early,review before the order,5,2024-01-20 10:00:00 UTC,Lu,lu@example.com,101,verified-buyer",
        "Later,review after the order,5,2024-03-01 10:00:00 UTC,Lu,lu@example.com,102,verified-buyer",
      ]),
    );
    expect(await verification(id)).toEqual({
      "review after the order": "verified_buyer",
      "review before the order": "unverified",
    });
    expect(shopify.queries).toHaveLength(1);
  });

  it("Verified Buyer: 100 reviews by one address cost one Shopify lookup", async () => {
    const { id } = await w.tenant();
    w.clock.set("2026-12-01T09:00:00.000Z");
    const shopify = verifyingShopify([shopOrder()]);
    const importer = createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      resolveProductId: ({ productId }) => productId,
      verifyOrderMatch: verifier(shopify.fetchImpl),
    });
    await importer.importJudgemeCsv(
      id,
      csv(
        Array.from(
          { length: 100 },
          (_, i) =>
            `Review ${i},review number ${i},5,2024-03-01 10:00:00 UTC,Lu,lu@example.com,${i === 0 ? 101 : 2000 + i},verified-buyer`,
        ),
      ),
    );
    const statuses = Object.values(await verification(id));
    expect(statuses).toHaveLength(100);
    expect(statuses.filter((status) => status === "verified_buyer")).toHaveLength(1);
    expect(shopify.queries).toHaveLength(1);
  });

  function verifier(
    fetchImpl: typeof fetch,
    options: { hasSession?: boolean; log?: (line: string) => void } = {},
  ) {
    return createShopifyOrderVerifier({
      apiVersion: "2026-10",
      resolveShopSession: async () => (options.hasSession === false ? null : session),
      fetchImpl,
      sleep: async () => {},
      log: options.log ?? (() => {}),
    });
  }

  it("verifier: one Shopify lookup answers each of the address's claims", async () => {
    const { id } = await w.tenant();
    const shopify = verifyingShopify([shopOrder()]);
    const verify = verifier(shopify.fetchImpl);
    expect(
      await verify({
        tenantId: id,
        email: "new@example.com",
        claims: [claim("101"), claim("202")],
      }),
    ).toEqual([true, false]);
    expect(shopify.queries).toHaveLength(1);
    expect(shopify.queries[0]).toContain('email:"new@example.com"');
    expect(shopify.queries[0]).toContain("created_at:<='2024-03-01T00:00:00.000Z'");
  });

  it("verifier: counts an order only if it was fulfilled by the review date, and only the named order", async () => {
    const { id } = await w.tenant();
    const verify = verifier(verifyingShopify([shopOrder()]).fetchImpl);
    expect(
      await verify({
        tenantId: id,
        email: "a@example.com",
        claims: [
          claim("101", "2024-01-05T00:00:00Z"),
          claim("101", "2024-01-10T10:00:00Z"),
          claim("101", undefined, "#1001"),
          claim("101", undefined, "1001"),
          claim("101", undefined, "1002"),
        ],
      }),
    ).toEqual([false, true, true, true, false]);
  });

  it("verifier: does not count test, cancelled or not fully fulfilled Shopify orders, nor a missing session", async () => {
    const { id } = await w.tenant();
    for (const order of [
      shopOrder({ test: true }),
      shopOrder({ cancelledAt: "2024-01-11T00:00:00Z" }),
      shopOrder({ displayFulfillmentStatus: "UNFULFILLED", fulfillments: [] }),
      shopOrder({ displayFulfillmentStatus: "PARTIALLY_FULFILLED" }),
      shopOrder({ fulfillments: [{ createdAt: "2024-01-10T10:00:00Z", status: "CANCELLED" }] }),
    ]) {
      const verify = verifier(verifyingShopify([order]).fetchImpl);
      expect(
        await verify({ tenantId: id, email: "a@example.com", claims: [claim("101")] }),
      ).toEqual([false]);
    }
    const noSession = verifier(verifyingShopify([shopOrder()]).fetchImpl, { hasSession: false });
    expect(
      await noSession({ tenantId: id, email: "a@example.com", claims: [claim("101")] }),
    ).toEqual([false]);
  });

  it("verifier: abstains instead of failing the import and logs Shopify's error codes, not the address", async () => {
    const { id } = await w.tenant();
    const lines: string[] = [];
    const costly: typeof fetch = async () =>
      Response.json({
        errors: [
          {
            message: "Query cost is 1204 for a@example.com",
            extensions: { code: "MAX_COST_EXCEEDED" },
          },
        ],
      });
    for (const fetchImpl of [costly, failingFetch]) {
      const verify = verifier(fetchImpl, { log: (line) => lines.push(line) });
      expect(
        await verify({ tenantId: id, email: "a@example.com", claims: [claim("101")] }),
      ).toEqual([false]);
    }
    expect(lines).toEqual([
      expect.stringContaining("graphql_errors MAX_COST_EXCEEDED"),
      expect.stringContaining("http_error"),
    ]);
    expect(lines.join("\n")).not.toContain("a@example.com");
  });

  async function storedOrder(tenantId: string, orderId: string) {
    const { rows } = await w.pool.query<{ fulfilledAt: Date | null }>(
      `select fulfilled_at as "fulfilledAt" from review_request_order
       where tenant_id = $1 and order_id = $2`,
      [tenantId, orderId],
    );
    return rows[0];
  }

  it("skips a stale fulfillment when a newer order snapshot lands mid-backfill", async () => {
    const { id } = await w.tenant();
    await enableRequests(id);
    w.clock.set("2026-12-01T09:00:00.000Z");
    const order: OrderSpec = {
      id: "7201",
      createdAt: "2026-11-10T10:00:00Z",
      products: ["101"],
      fulfilledAt: "2026-11-12T10:00:00Z",
    };
    const { backfill, requests } = setup(fakeShopify([order]).fetchImpl, {
      // An `orders/updated` webhook adds a line after the backfill read the order.
      afterStore: async (tenantId, input) => {
        await requests.recordOrderCreated(tenantId, {
          ...input,
          items: [...input.items, { ...input.items[0]!, lineItemId: "72019", productId: "102" }],
        });
      },
    });
    expect(
      await backfill.run(id, { mode: "schedule_requests", lookbackDays: 30 }, lead),
    ).toMatchObject({ ordersStored: 1, requestsScheduled: 0 });
    expect(await storedOrder(id, "7201")).toEqual({ fulfilledAt: null });
    expect(await counts(id)).toEqual({ orders: 1, requests: 0 });
  });

  it("replaces a later fulfillment time with Shopify's earlier one", async () => {
    const { id } = await w.tenant();
    w.clock.set("2026-12-01T09:00:00.000Z");
    const order: OrderSpec = { id: "7301", createdAt: "2026-11-10T10:00:00Z", products: ["101"] };
    const { backfill, requests } = setup(fakeShopify([order]).fetchImpl);
    await backfill.run(id, { mode: "evidence_only", since: "2026-11-01" }, lead);
    // A late `orders/fulfilled` webhook stamps the time it was handled.
    await requests.handleOrderFulfilled(id, "7301");
    expect(await storedOrder(id, "7301")).toEqual({ fulfilledAt: w.clock.now() });

    const fulfilled = setup(
      fakeShopify([{ ...order, fulfilledAt: "2026-11-12T10:00:00Z" }]).fetchImpl,
    ).backfill;
    await fulfilled.run(id, { mode: "evidence_only", since: "2026-11-01" }, lead);
    expect(await storedOrder(id, "7301")).toEqual({
      fulfilledAt: new Date("2026-11-12T10:00:00Z"),
    });
  });

  it("says when Shopify cut the window to 60 days for lack of read_all_orders", async () => {
    const { id } = await w.tenant();
    w.clock.set("2026-12-01T09:00:00.000Z");
    const run = (scopes: readonly string[], lookbackDays: number) =>
      setup(fakeShopify([], { scopes }).fetchImpl).backfill.run(
        id,
        { mode: "schedule_requests", lookbackDays },
        lead,
      );
    expect(await run(["read_orders"], 90)).toMatchObject({ windowTruncated: true });
    expect(await run(["read_orders"], 30)).toMatchObject({ windowTruncated: false });
    expect(await run(["read_orders", "read_all_orders"], 90)).toMatchObject({
      windowTruncated: false,
    });
    expect(
      await setup(fakeShopify([], { scopes: ["read_orders"] }).fetchImpl).backfill.run(
        id,
        { mode: "evidence_only" },
        lead,
      ),
    ).toMatchObject({ windowTruncated: true });
  });
});
