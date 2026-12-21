import { describe, expect, it, vi } from "vitest";
import { createProductGroupsHandler } from "../../src/api/product-groups.ts";
import { createAdminQaAndAiHandler } from "../../src/api/qa-and-ai.ts";
import { lead } from "../support/world.ts";

const APP = "https://reviews.example.org";
const tenantId = "33333333-3333-4333-8333-333333333333";
const GID = "gid://shopify/Product/123";
const authenticate = async () => ({ tenantId, actor: lead });

function setupGroups() {
  const removeMember = vi.fn(async () => ({ removed: true }));
  const handler = createProductGroupsHandler({
    pool: {} as never,
    productGroups: { removeMember } as never,
    authenticate,
  });
  return { removeMember, handler };
}

describe("Shopify GIDs on product group members", () => {
  it("removes a member by ?productId= without a path segment", async () => {
    const { removeMember, handler } = setupGroups();
    const res = await handler(
      new Request(
        `${APP}/v1/admin/product-groups/family/members?productId=${encodeURIComponent(GID)}`,
        { method: "DELETE" },
      ),
    );
    expect(res.status).toBe(200);
    expect(removeMember).toHaveBeenCalledWith(tenantId, "family", GID);
  });

  it("still removes a member by the path form", async () => {
    const { removeMember, handler } = setupGroups();
    const res = await handler(
      new Request(`${APP}/v1/admin/product-groups/family/members/book-1`, { method: "DELETE" }),
    );
    expect(res.status).toBe(200);
    expect(removeMember).toHaveBeenCalledWith(tenantId, "family", "book-1");
  });

  it("rejects a delete with no product id", async () => {
    const { removeMember, handler } = setupGroups();
    const res = await handler(
      new Request(`${APP}/v1/admin/product-groups/family/members`, { method: "DELETE" }),
    );
    expect(res.status).toBe(400);
    expect(removeMember).not.toHaveBeenCalled();
  });
});

function setupSummary() {
  const generateProductSummary = vi.fn(async () => ({ summary: "ok" }));
  const handler = createAdminQaAndAiHandler({
    qaAndAi: { generateProductSummary } as never,
    authenticate,
    summarizeProvider: async () => ({}) as never,
  });
  const post = (body: unknown, path = "/v1/admin/ai/summary") =>
    handler(new Request(`${APP}${path}`, { method: "POST", body: JSON.stringify(body) }));
  return { generateProductSummary, post };
}

describe("Shopify GIDs on POST /v1/admin/ai/summary", () => {
  it("takes productId and force from the body", async () => {
    const { generateProductSummary, post } = setupSummary();
    const res = await post({ productId: GID, force: true });
    expect(res.status).toBe(200);
    expect(generateProductSummary).toHaveBeenCalledWith(tenantId, GID, expect.any(Function), lead, {
      force: true,
    });
  });

  it("rejects a missing or non-string productId", async () => {
    const { generateProductSummary, post } = setupSummary();
    expect((await post({})).status).toBe(400);
    expect((await post({ productId: 5 })).status).toBe(400);
    expect(generateProductSummary).not.toHaveBeenCalled();
  });

  it("keeps the path form working", async () => {
    const { generateProductSummary, post } = setupSummary();
    const res = await post({}, "/v1/admin/ai/products/prod-1/summary");
    expect(res.status).toBe(200);
    expect(generateProductSummary).toHaveBeenCalledWith(
      tenantId,
      "prod-1",
      expect.any(Function),
      lead,
      { force: false },
    );
  });
});
