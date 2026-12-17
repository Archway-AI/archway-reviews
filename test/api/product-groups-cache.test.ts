import pg from "pg";
import { expect, it, vi } from "vitest";
import { createProductGroupsHandler } from "../../src/api/product-groups.ts";
import { createProductGroupService } from "../../src/service/product-groups.ts";

it("reads one bounded review page and keeps group tags on an empty page", async () => {
  const tenantId = "00000000-0000-4000-8000-000000000001";
  const groupId = "00000000-0000-4000-8000-000000000002";
  const productId = "cache-page";
  const pool = new pg.Pool();
  const client = Object.assign(new pg.Client(), { release: vi.fn() });
  vi.spyOn(pool, "connect").mockImplementation(async () => client);
  vi.spyOn(pool, "query").mockImplementation(async () => ({ rows: [{ id: tenantId }] }));

  const review = { id: "review-a", sourceTenantId: tenantId, sourceProductId: "cache-sibling" };
  const query = vi.fn(async (sql: unknown, params?: unknown) => {
    if (typeof sql !== "string" || !sql.startsWith("with ")) return { rows: [] };
    const empty = Array.isArray(params) && params[3] === 2;
    return { rows: [{ groupIds: [groupId], ...(empty ? { id: null } : review) }] };
  });
  vi.spyOn(client, "query").mockImplementation(query);

  const handler = createProductGroupsHandler({
    pool,
    productGroups: createProductGroupService({ pool, clock: { now: () => new Date(0) } }),
    authenticate: async () => null,
  });
  const requestPage = (limit: number, offset: number) =>
    handler(
      new Request(
        `https://reviews.example.com/v1/public/pk_test/products/${productId}/group-reviews?limit=${limit}&offset=${offset}`,
      ),
    );
  const pageQueries = () =>
    query.mock.calls.filter(([sql]) => !/^(begin$|commit$|select set_config\()/.test(String(sql)));

  for (const [offset, reviews] of [
    [1, [{ id: review.id, sourceProductId: review.sourceProductId }]],
    [2, []],
  ] as const) {
    query.mockClear();
    const response = await requestPage(1, offset);
    expect(response.status).toBe(200);
    expect(pageQueries()).toEqual([
      [expect.stringMatching(/\blimit \$3 offset \$4\b/i), [tenantId, productId, 1, offset]],
    ]);
    expect(await response.json()).toEqual({ productId, limit: 1, offset, reviews });
    expect(response.headers.get("surrogate-key")).toBe(`product:${productId} group:${groupId}`);
    expect(response.headers.get("cache-tag")).toBe(`product:${productId},group:${groupId}`);
  }

  query.mockClear();
  expect((await requestPage(101, 0)).status).toBe(400);
  expect(query).not.toHaveBeenCalled();
});
