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
    fetchImpl: async () => Response.json({ ...data, requestCohort: { ...cohort, products } }),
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
