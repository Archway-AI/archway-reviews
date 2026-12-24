import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AdminAuthContext } from "../../src/api/admin-profile.ts";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { createReviewsMcpServer, type ReviewsMcpServer } from "../../src/api/mcp.ts";
import { mintCollectionLinkToken } from "../../src/domain/collection-link.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createCheckoutCroService } from "../../src/service/checkout-cro.ts";
import { createCollectionService } from "../../src/service/collection.ts";
import { createCustomQuestionService } from "../../src/service/custom-questions.ts";
import { createGoogleFeedService } from "../../src/service/google-feed.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createReplyService } from "../../src/service/replies.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { agent, createWorld, lead, moderator, reviewInput, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const BASE = "https://reviews.example.com";
const PRODUCT = "gid://shopify/Product/42";
const ACTORS = { lead, moderator, agent } as const;

const fit = {
  kind: "scale_1_5",
  attributeKey: "fit",
  label: "Fit",
  lowLabel: "Runs Small",
  midLabel: "True to Size",
  highLabel: "Runs Large",
};

async function testAuth(req: Request): Promise<AdminAuthContext | null> {
  const who = req.headers.get("x-test-auth");
  const tenantId = req.headers.get("x-test-tenant");
  if (!tenantId || (who !== "lead" && who !== "moderator" && who !== "agent")) return null;
  return { tenantId, actor: ACTORS[who] };
}

describe("custom questions over HTTP and MCP", () => {
  let w: World;
  let app: (request: Request) => Promise<Response>;
  let mcp: ReviewsMcpServer;
  let bareMcp: ReviewsMcpServer;

  beforeAll(async () => {
    w = await createWorld();
    const cro = createCheckoutCroService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      tenantSecret: () => "w1c-cro-secret",
    });
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      senderHmacSecret: "w1c-router-sender-secret-32bytes",
      appBaseUrl: BASE,
    });
    const collection = createCollectionService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
    });
    const replies = createReplyService({ pool: w.pool, clock: w.clock, sender: requests.sender });
    const importer = createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      resolveProductId: ({ productId, handle }) => productId ?? handle,
    });
    const customQuestions = createCustomQuestionService({ pool: w.pool, clock: w.clock, keyring });
    const base = { core: w.core, cro, requests, replies, importer };
    mcp = createReviewsMcpServer({ ...base, customQuestions });
    bareMcp = createReviewsMcpServer(base);
    app = createReviewsAppHandler({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      cro,
      requests,
      collection,
      feed: createGoogleFeedService({ pool: w.pool, clock: w.clock, core: w.core }),
      mcp,
      customQuestions,
      authenticateAdmin: testAuth,
      resolveCheckoutTenant: async () => null,
    });
  });
  afterAll(() => w.close());

  function admin(
    tenantId: string,
    who: keyof typeof ACTORS | null,
    method: string,
    path = "",
    body?: unknown,
  ) {
    return app(
      new Request(`${BASE}/v1/admin/custom-questions${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          "x-test-tenant": tenantId,
          ...(who ? { "x-test-auth": who } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  }

  const publicRead = (publicKey: string, productId: string, view: string, method = "GET") =>
    app(
      new Request(
        `${BASE}/v1/public/${publicKey}/products/${encodeURIComponent(productId)}/${view}`,
        { method },
      ),
    );

  const collect = (token: string, reviewId: string, body: unknown, method = "POST") =>
    app(
      new Request(`${BASE}/v1/collect/${token}/reviews/${reviewId}/attributes`, {
        method,
        headers: { "content-type": "application/json" },
        ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
      }),
    );

  async function orderLink(tenantId: string, orderId: string): Promise<string> {
    const now = w.clock.now();
    await w.pool.query(
      `insert into review_request_order (tenant_id, order_id, customer_id, created_at, updated_at)
       values ($1, $2, 'cust-1', $3, $3)`,
      [tenantId, orderId, now],
    );
    return mintCollectionLinkToken(
      keyring,
      { tenantId, requestId: `req-${orderId}`, orderId },
      Math.floor(now.getTime() / 1000),
    );
  }

  async function publishedReview(tenantId: string, orderId: string, rating: number) {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId: PRODUCT },
        content: { title: "Jacket", body: "Warm enough for the walk to work.", rating },
        order: { orderId, lineItemId: `li-${randomUUID()}` },
      }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${reviewId}`);
    return reviewId;
  }

  it("serves admin CRUD with 201/200, 401, 403, 400, 404 and 409", async () => {
    const { id: tenantId } = await w.tenant();
    expect((await admin(tenantId, null, "GET")).status).toBe(401);
    expect((await admin(tenantId, "agent", "POST", "", fit)).status).toBe(403);

    const created = await admin(tenantId, "moderator", "POST", "", fit);
    expect(created.status).toBe(201);
    const question = (await created.json()) as { id: string; attributeKey: string };
    expect(question).toMatchObject({ attributeKey: "fit", kind: "scale_1_5", enabled: true });

    const listed = await admin(tenantId, "agent", "GET");
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ questions: [question] });

    const taken = await admin(tenantId, "lead", "POST", "", fit);
    expect(taken.status).toBe(409);
    expect(await taken.json()).toEqual({
      error: "command_conflict",
      detail: { reason: "attribute_key_taken" },
    });

    const gated = await admin(tenantId, "lead", "POST", "", {
      ...fit,
      attributeKey: "fit2",
      label: "Star rating",
      minRating: 4,
    });
    expect(gated.status).toBe(400);
    expect(await gated.json()).toEqual({
      error: "invalid_command",
      detail: {
        reason: "invalid_question",
        issues: [
          { field: "minRating", code: "unknown_field" },
          { field: "label", code: "forbidden_signal" },
        ],
      },
    });

    const patched = await admin(tenantId, "lead", "PATCH", `/${question.id}`, { label: "Sizing" });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ id: question.id, label: "Sizing" });
    expect((await admin(tenantId, "lead", "PATCH", "/not-a-uuid", { label: "x" })).status).toBe(
      404,
    );
    expect((await admin(tenantId, "agent", "DELETE", `/${question.id}`)).status).toBe(403);

    const deleted = await admin(tenantId, "lead", "DELETE", `/${question.id}`);
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ deleted: true, id: question.id });
    expect((await admin(tenantId, "lead", "DELETE", `/${question.id}`)).status).toBe(404);
  });

  it("serves the storefront questions and rollup for a slash product id, and 404s every no", async () => {
    const { id: tenantId, publicKey } = await w.tenant();
    await admin(tenantId, "lead", "POST", "", { ...fit, sortOrder: 1 });
    await admin(tenantId, "lead", "POST", "", {
      kind: "profile_attribute",
      attributeKey: "height",
      label: "Height",
      options: ["Under 5'4\"", "5'4\" to 5'10\"", "Over 5'10\""],
      displayOnReviewCard: true,
      scope: "products",
      productIds: [PRODUCT],
      sortOrder: 2,
    });
    await admin(tenantId, "lead", "POST", "", {
      kind: "single_choice",
      attributeKey: "elsewhere",
      label: "Colour",
      options: ["Red", "Blue"],
      scope: "products",
      productIds: ["gid://shopify/Product/7"],
    });

    const read = await publicRead(publicKey, PRODUCT, "custom-questions");
    expect(read.status).toBe(200);
    expect(read.headers.get("cache-control")).toBe("public, max-age=60, s-maxage=300");
    expect(read.headers.get("surrogate-key")).toBe(`product:${PRODUCT}`);
    expect(await read.json()).toEqual({
      productId: PRODUCT,
      questions: [
        { ...fit, helpText: null, required: false, sortOrder: 1 },
        {
          kind: "profile_attribute",
          attributeKey: "height",
          label: "Height",
          helpText: null,
          required: false,
          sortOrder: 2,
          options: ["Under 5'4\"", "5'4\" to 5'10\"", "Over 5'10\""],
          displayOnReviewCard: true,
        },
      ],
    });

    const token = await orderLink(tenantId, "ord-http");
    for (const [rating, answers] of [
      [1, { fit: 1, height: "under 5'4\"" }],
      [5, { fit: 4, height: "Over 5'10\"" }],
    ] as const) {
      const reviewId = await publishedReview(tenantId, "ord-http", rating);
      const res = await collect(token, reviewId, { answers });
      expect(res.status).toBe(200);
    }
    const summary = await publicRead(publicKey, PRODUCT, "attribute-summary");
    expect(summary.status).toBe(200);
    expect(summary.headers.get("surrogate-key")).toBe(`product:${PRODUCT}`);
    expect(await summary.json()).toEqual({
      productId: PRODUCT,
      questions: [
        {
          attributeKey: "fit",
          label: "Fit",
          kind: "scale_1_5",
          scaleLabels: { low: "Runs Small", mid: "True to Size", high: "Runs Large" },
          totalResponses: 2,
          averageScale: 2.5,
          scaleHistogram: [1, 0, 0, 1, 0],
        },
        {
          attributeKey: "height",
          label: "Height",
          kind: "profile_attribute",
          options: ["Under 5'4\"", "5'4\" to 5'10\"", "Over 5'10\""],
          totalResponses: 2,
          optionCounts: [
            { option: "Under 5'4\"", count: 1, percent: 50 },
            { option: "5'4\" to 5'10\"", count: 0, percent: 0 },
            { option: "Over 5'10\"", count: 1, percent: 50 },
          ],
          displayOnReviewCard: true,
        },
      ],
    });

    for (const res of [
      await publicRead("pk_unknownkey123", PRODUCT, "custom-questions"),
      await publicRead("not-a-key", PRODUCT, "attribute-summary"),
      await publicRead(publicKey, "bad product", "custom-questions"),
      await publicRead(publicKey, PRODUCT, "custom-questions", "POST"),
    ]) {
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
    }
  });

  it("takes buyer answers on the signed link with no-store, no-referrer responses", async () => {
    const { id: tenantId } = await w.tenant();
    await admin(tenantId, "lead", "POST", "", { ...fit, required: true });
    const token = await orderLink(tenantId, "ord-collect");
    const reviewId = await publishedReview(tenantId, "ord-collect", 3);

    const ok = await collect(token, reviewId, { answers: { fit: 3 } });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(ok.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await ok.json()).toEqual({
      reviewId,
      attributes: [
        { attributeKey: "fit", attributeLabel: "Fit", valueText: "True to Size", numericScale: 3 },
      ],
    });

    const refused = await collect(token, reviewId, { answers: { fit: 6, colour: "Red" } });
    expect(refused.status).toBe(400);
    expect(refused.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await refused.json()).toEqual({
      error: "invalid_command",
      detail: {
        reason: "invalid_answers",
        errors: [
          { attributeKey: "colour", code: "unknown_attribute_key" },
          { attributeKey: "fit", code: "scale_out_of_range" },
        ],
      },
    });
    const missing = await collect(token, reviewId, { answers: {} });
    expect(await missing.json()).toMatchObject({
      detail: { errors: [{ attributeKey: "fit", code: "required_answer_missing" }] },
    });
    expect((await collect(token, reviewId, { fit: 3 })).status).toBe(400);

    const badToken = await collect(`${token}x`, reviewId, { answers: { fit: 3 } });
    expect(badToken.status).toBe(401);
    expect(badToken.headers.get("referrer-policy")).toBe("no-referrer");
    const otherToken = await orderLink(tenantId, "ord-other");
    expect((await collect(otherToken, reviewId, { answers: { fit: 3 } })).status).toBe(404);
    expect((await collect(token, randomUUID(), { answers: { fit: 3 } })).status).toBe(404);
    expect((await collect(token, reviewId, null, "GET")).status).toBe(404);
  });

  it("exposes two read tools over MCP only when the service is wired", async () => {
    const { id: tenantId } = await w.tenant();
    await admin(tenantId, "lead", "POST", "", fit);
    const names = mcp.listTools().map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining(["reviews_custom_questions_list", "reviews_custom_attribute_summary"]),
    );
    expect(
      mcp
        .listTools()
        .filter((tool) => tool.name.startsWith("reviews_custom_"))
        .every((tool) => tool.readOnly && !tool.personOnly),
    ).toBe(true);
    expect(bareMcp.listTools().map((tool) => tool.name)).not.toContain(
      "reviews_custom_questions_list",
    );
    await expect(
      bareMcp.callTool({ tenantId, actor: agent }, "reviews_custom_questions_list", {}),
    ).rejects.toMatchObject({ code: "not_found" });

    const listed = await mcp.callTool(
      { tenantId, actor: agent },
      "reviews_custom_questions_list",
      {},
    );
    expect(listed).toMatchObject({
      untrustedUserContent: true,
      data: { questions: [{ attributeKey: "fit", kind: "scale_1_5" }] },
    });
    const summary = await mcp.callTool(
      { tenantId, actor: agent },
      "reviews_custom_attribute_summary",
      { productId: PRODUCT },
    );
    expect(summary).toMatchObject({
      untrustedUserContent: true,
      data: {
        productId: PRODUCT,
        questions: [{ attributeKey: "fit", totalResponses: 0, averageScale: null }],
      },
    });
    await expect(
      mcp.callTool({ tenantId, actor: agent }, "reviews_custom_attribute_summary", {}),
    ).rejects.toMatchObject({ code: "invalid_command" });
    await expect(
      mcp.callTool({ tenantId, actor: agent }, "reviews_custom_questions_list", { minRating: 4 }),
    ).rejects.toMatchObject({ code: "invalid_command" });
  });
});
