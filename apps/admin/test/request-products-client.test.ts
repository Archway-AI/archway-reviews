import { expect, it } from "vitest";
import { createReviewsAdminClient } from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";

it("allows overlapping product orders and holds malformed request breakdowns", async () => {
  const data = await createSampleReviewsAdminClient().getAnalytics("30d");
  const cohort = data.requestCohort!;
  const submitted = data.requests.reviewed;
  const published = cohort.published;
  const product = { productId: "-01", submitted, published };
  const pair = [product, { ...product, productId: "2" }];
  let products: unknown = pair;
  const client = createReviewsAdminClient({
    baseUrl: "https://admin.example.com",
    fetchImpl: async () =>
      Response.json({ ...data, requestCohort: { ...cohort, products, invitations: undefined } }),
  });
  expect((await client.getAnalytics("30d")).requestCohort?.products).toEqual(pair);
  for (products of [undefined, []]) {
    expect((await client.getAnalytics("30d")).requestCohort?.products).toEqual(products);
  }
  for (products of [
    null,
    product,
    [product, product],
    pair.toReversed(),
    [{ ...product, published: 0, submitted: 1 }, pair[1]],
    Array.from({ length: 6 }, (_, i) => ({ ...product, productId: String(i) })),
    ...[
      { orderId: "o-1", customerId: "c-1" },
      { body: "not aggregate data" },
      { productId: "=123" },
      { productId: "bad,cell" },
      { productId: "id\n" },
      { productId: "a".repeat(129) },
      { productId: 123 },
      { published: -1 },
      { submitted: 0, published: 0 },
      { submitted: 1, published: 2 },
      { submitted: 0.5, published: 0 },
      { submitted: submitted + 1 },
      { published: published + 1 },
    ].map((change) => [{ ...product, ...change }]),
  ]) {
    await expect(client.getAnalytics("30d")).rejects.toThrow();
  }
});

it("accepts the invitation samples for every period and keeps older reports readable", async () => {
  const sample = createSampleReviewsAdminClient();
  let response: unknown;
  const client = createReviewsAdminClient({
    baseUrl: "https://admin.example.com",
    fetchImpl: async () => Response.json(response),
  });
  for (const range of ["30d", "90d", "12m", "all"] as const) {
    const data = await sample.getAnalytics(range);
    response = data;
    const cohort = (await client.getAnalytics(range)).requestCohort!;
    const { coveredOrders, products } = cohort.invitations!;
    expect(coveredOrders).toBeLessThan(data.requests.sent);
    expect(products.some((row) => row.productId.length === 128 && row.submitted === 0)).toBe(true);
    response = { ...data, requestCohort: { ...cohort, invitations: undefined } };
    const legacy = (await client.getAnalytics(range)).requestCohort!;
    expect(legacy.invitations).toBeUndefined();
    expect(legacy.products).toEqual(cohort.products);
  }
});

it("requires an exact order partition before displaying or exporting first request routes", async () => {
  const sample = await createSampleReviewsAdminClient().getAnalytics("30d");
  const cohort = sample.requestCohort!;
  const email = { sent: 70, reviewed: 14, published: 12 };
  const event = { sent: 5, reviewed: 2, published: 1 };
  const unknown = { sent: 3, reviewed: 1, published: 1 };
  const valid = { email, klaviyoEvent: event, unclassified: unknown };
  let routes: unknown;
  let invitations = cohort.invitations;
  const client = createReviewsAdminClient({
    baseUrl: "https://admin.example.com",
    fetchImpl: async () =>
      Response.json({
        ...sample,
        requestCohort: { ...cohort, routes, invitations, products: undefined },
      }),
  });
  for (routes of [undefined, valid]) {
    const report = (await client.getAnalytics("30d")).requestCohort!;
    expect(report.routes).toEqual(routes);
    expect(report.invitations).toEqual(invitations);
  }
  for (routes of [
    null,
    [],
    { ...valid, sms: unknown },
    { ...valid, unclassified: undefined },
    { ...valid, klaviyoEvent: null },
    ...[
      { customerId: "private" },
      { sent: 71 },
      { sent: Number.MAX_SAFE_INTEGER + 1 },
      { reviewed: 13 },
      { published: 11 },
      { published: "12" },
    ].map((change) => ({ ...valid, email: { ...email, ...change } })),
    // The following partitions still add up, but violate individual bounds.
    { ...valid, email: { ...email, sent: 69 }, unclassified: { ...unknown, sent: 4 } },
    { ...valid, klaviyoEvent: { ...event, sent: 1 }, unclassified: { ...unknown, sent: 7 } },
    { ...valid, klaviyoEvent: { ...event, sent: 5.5 }, unclassified: { ...unknown, sent: 2.5 } },
    {
      ...valid,
      klaviyoEvent: { ...event, published: 0 },
      unclassified: { ...unknown, published: 2 },
    },
    {
      ...valid,
      klaviyoEvent: { ...event, published: -1 },
      unclassified: { sent: 3, reviewed: 3, published: 3 },
      email: { ...email, reviewed: 12 },
    },
  ]) {
    await expect(client.getAnalytics("30d")).rejects.toMatchObject({ code: "invalid_response" });
  }
  routes = valid;
  // Every invited product belongs to the email route.
  for (const [submitted, published] of [
    [15, 12],
    [14, 13],
  ] as const) {
    invitations = {
      coveredOrders: 70,
      products: [{ productId: "1", invited: 70, submitted, published }],
    };
    await expect(client.getAnalytics("30d")).rejects.toMatchObject({ code: "invalid_response" });
  }
  invitations = undefined;
  const zero = { sent: 0, reviewed: 0, published: 0 };
  routes = {
    email: zero,
    klaviyoEvent: zero,
    unclassified: { sent: 78, reviewed: 17, published: 14 },
  };
  expect((await client.getAnalytics("30d")).requestCohort?.routes).toEqual(routes);
});

it("checks invitation order, coverage and counts before accepting any product result", async () => {
  const data = await createSampleReviewsAdminClient().getAnalytics("30d");
  const cohort = data.requestCohort!;
  const product = { productId: "10", invited: 20, submitted: 6, published: 4 };
  const zero = { productId: "2", invited: 20, submitted: 0, published: 0 };
  const pair = { coveredOrders: 30, products: [product, zero] };
  const reviewedProducts = [
    { productId: "10", submitted: 16, published: 14 },
    { productId: "sku-pour-over-kettle", submitted: 8, published: 7 },
  ];
  let invitations: unknown;
  const client = createReviewsAdminClient({
    baseUrl: "https://admin.example.com",
    fetchImpl: async () =>
      Response.json({
        ...data,
        requestCohort: { ...cohort, products: reviewedProducts, invitations },
      }),
  });
  const top = Array.from({ length: 5 }, (_, i) => ({ ...zero, productId: String(i), invited: 1 }));
  for (invitations of [
    pair,
    { coveredOrders: 0, products: [] },
    { coveredOrders: 68, products: [{ ...product, invited: 68 }] },
    // Five displayed products can omit other invitations in the same period.
    { coveredOrders: 70, products: top },
  ]) {
    expect((await client.getAnalytics("30d")).requestCohort?.invitations).toEqual(invitations);
  }
  for (invitations of [
    null,
    [],
    { ...pair, customerId: "private" },
    { ...pair, coveredOrders: 29.5 },
    { ...pair, coveredOrders: 0 },
    { ...pair, coveredOrders: 41 },
    { coveredOrders: data.requests.sent + 1, products: top },
    { coveredOrders: -1, products: [] },
    { coveredOrders: 1, products: [] },
    { coveredOrders: 0, products: null },
    { coveredOrders: 0 },
    { products: [] },
    { ...pair, products: [zero, product] },
    { ...pair, products: [product, { ...zero, invited: 21 }] },
    { ...pair, products: [product, zero, { ...product, invited: 10 }] },
    { ...pair, products: [...top, { ...zero, productId: "5", invited: 1 }] },
    ...[
      { orderId: "private" },
      { productId: "=2" },
      { productId: "sku\r\n" },
      { productId: "x,y" },
      { productId: "x".repeat(129) },
      { invited: 0, submitted: 0, published: 0 },
      { invited: 21 },
      { invited: undefined },
      { invited: 19.5 },
      { invited: Number.MAX_SAFE_INTEGER + 1 },
      { submitted: data.requests.reviewed + 1 },
      { submitted: 1, published: 2 },
      { submitted: -1, published: 0 },
      { submitted: 16, published: cohort.published + 1 },
      { submitted: "1" },
      { published: 0.5 },
    ].map((change) => ({ coveredOrders: 20, products: [{ ...product, ...change }] })),
    { coveredOrders: 5, products: [{ ...product, invited: 5 }] },
    // Ten additional submissions for this product cannot fit into nine other sent orders.
    { coveredOrders: 69, products: [{ ...product, invited: 69 }] },
    { coveredOrders: 20, products: [{ ...product, productId: "not-reviewed" }] },
    // The invitation subset cannot have more public or non-public reviews than the same product overall.
    {
      coveredOrders: 20,
      products: [{ ...product, productId: "sku-pour-over-kettle", submitted: 8, published: 8 }],
    },
    { coveredOrders: 20, products: [{ ...product, productId: "sku-pour-over-kettle" }] },
  ]) {
    await expect(client.getAnalytics("30d")).rejects.toThrow();
  }
});

it("allows a submitted invitation outside the five most reviewed products only below their cutoff", async () => {
  const data = await createSampleReviewsAdminClient().getAnalytics("30d");
  const products = ["1", "2", "3", "4", "5"].map((productId) => ({
    productId,
    submitted: 3,
    published: 1,
  }));
  let row = { productId: "6", invited: 5, submitted: 3, published: 1 };
  const client = createReviewsAdminClient({
    baseUrl: "https://admin.example.com",
    fetchImpl: async () =>
      Response.json({
        ...data,
        requestCohort: {
          ...data.requestCohort,
          products,
          invitations: { coveredOrders: 5, products: [row] },
        },
      }),
  });
  expect((await client.getAnalytics("30d")).requestCohort?.invitations?.products).toEqual([row]);
  row = { ...row, productId: "10" };
  await expect(client.getAnalytics("30d")).rejects.toThrow();
  row = { ...row, submitted: 2 };
  expect((await client.getAnalytics("30d")).requestCohort?.invitations?.products).toEqual([row]);
  row = { ...row, productId: "6", submitted: 4 };
  await expect(client.getAnalytics("30d")).rejects.toThrow();
});
