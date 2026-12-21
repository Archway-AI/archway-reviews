import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsStudioHandler } from "../../apps/admin/src/studio/server.ts";
import { createAdminModerationHandler } from "../../src/api/admin-moderation.ts";
import type { AdminAuthContext } from "../../src/api/admin-profile.ts";
import {
  createMcpHttpHandler,
  createReviewsMcpServer,
  MAX_JSONRPC_ID_BYTES,
} from "../../src/api/mcp.ts";
import type { Actor } from "../../src/domain/actor.ts";
import {
  MAX_AUTHOR_DISPLAY_NAME_CHARS,
  MAX_BODY_CHARS,
  MAX_TITLE_CHARS,
} from "../../src/domain/content.ts";
import type { ModerationItem } from "../../src/domain/views.ts";
import {
  MAX_QUEUE_ITEMS,
  MAX_QUEUE_RESPONSE_BYTES,
  takeWithinByteBudget,
} from "../../src/store/reads.ts";
import { agent, createWorld, lead, moderator, reviewInput, type World } from "../support/world.ts";

const APP = "https://reviews.example.org";
const BFF_CAP = 8 * 1024 * 1024; // MAX_MODERATION_QUEUE_BYTES in apps/admin/src/studio/server.ts
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

const item = (n: number) => ({ text: "x".repeat(n) });

/** A string id whose JSON form is exactly `MAX_JSONRPC_ID_BYTES`, mostly 6-byte `\u0001` escapes. */
const MAX_ID = `${"\u0001".repeat(170)}aa`;

interface QueueEnvelope {
  readonly untrustedUserContent: true;
  readonly data: ModerationItem[];
}

const mcpFor = (w: World, tenantId: string, actor: Actor) => {
  const handler = createMcpHttpHandler({
    mcp: createReviewsMcpServer({
      core: w.core,
      cro: {} as never,
      requests: {} as never,
      replies: {} as never,
      importer: {} as never,
    }),
    authenticate: async (): Promise<AdminAuthContext> => ({ tenantId, actor }),
  });
  const post = async (body: unknown) => {
    const res = await handler(
      new Request(`${APP}/v1/mcp`, { method: "POST", body: JSON.stringify(body) }),
    );
    const text = await res.text();
    return {
      status: res.status,
      text,
      size: Buffer.byteLength(text, "utf8"),
      json: JSON.parse(text),
    };
  };
  return {
    jsonRpc: (id: string | number = 1) =>
      post({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "reviews_moderation_queue", arguments: {} },
      }),
    legacy: () => post({ tool: "reviews_moderation_queue" }),
  };
};

/** Both MCP shapes stay within the budget and carry one identical queue prefix. */
async function expectMcpQueueWithinBudget(
  mcp: ReturnType<typeof mcpFor>,
): Promise<ModerationItem[]> {
  const rpc = await mcp.jsonRpc(MAX_ID);
  expect(rpc.status).toBe(200);
  expect(rpc.json.id).toBe(MAX_ID);
  expect(rpc.size).toBeLessThanOrEqual(MAX_QUEUE_RESPONSE_BYTES);
  const structured = rpc.json.result.structuredContent as QueueEnvelope;
  expect(JSON.parse(rpc.json.result.content[0].text)).toEqual(structured);
  expect(structured.untrustedUserContent).toBe(true);

  const legacy = await mcp.legacy();
  expect(legacy.status).toBe(200);
  expect(legacy.size).toBeLessThanOrEqual(MAX_QUEUE_RESPONSE_BYTES);
  expect(legacy.json).toEqual({ ok: true, result: structured });
  return structured.data;
}

describe("takeWithinByteBudget", () => {
  it("keeps the first item even when it alone exceeds the budget", () => {
    const out = takeWithinByteBudget([item(1000), item(1)], 100);
    expect(out).toEqual([item(1000)]);
  });

  it("stops before the next item would pass the budget, counting brackets and commas", () => {
    const items = [item(10), item(10), item(10)];
    const one = bytes(item(10));
    const fits = 2 + one * 2 + 1; // "[a,b]"
    const out = takeWithinByteBudget(items, fits);
    expect(out).toHaveLength(2);
    expect(bytes(out)).toBe(fits);
    expect(takeWithinByteBudget(items, fits - 1)).toHaveLength(1);
  });

  it("counts UTF-8 bytes, not characters", () => {
    const cjk = { text: "評".repeat(10) };
    expect(takeWithinByteBudget([cjk, cjk], bytes([cjk]))).toHaveLength(1);
  });

  it("respects the limit and returns an empty list for no items", () => {
    expect(takeWithinByteBudget([item(1), item(1), item(1)], 1000, 2)).toHaveLength(2);
    expect(takeWithinByteBudget([], 1000)).toEqual([]);
  });
});

describe("moderation queue response budget", () => {
  let w: World;
  let tenantId: string;
  beforeAll(async () => {
    w = await createWorld();
    tenantId = (await w.tenant()).id;
  }, 120_000);
  afterAll(() => w.close());

  const handler = () =>
    createAdminModerationHandler({
      clock: w.clock,
      core: w.core as never,
      requests: {} as never,
      authenticate: async (): Promise<AdminAuthContext> => ({ tenantId, actor: moderator }),
    });
  const getQueue = (query = "") =>
    handler()(new Request(`${APP}/v1/admin/moderation/queue${query}`));

  it("serves 200 max-length CJK pending edits under the cap, as a prefix of queue order", async () => {
    const title = "評".repeat(MAX_TITLE_CHARS);
    const body = "評".repeat(MAX_BODY_CHARS);
    const displayName = "評".repeat(MAX_AUTHOR_DISPLAY_NAME_CHARS);
    for (let i = 0; i < MAX_QUEUE_ITEMS; i++) {
      const { reviewId } = await w.core.submitReview(
        tenantId,
        reviewInput({
          subject: { kind: "product", productId: `p-${i}` },
          content: { title, body, rating: 4 },
          author: { customerId: `c-${i}`, displayName, email: `c${i}@example.com` },
          order: { orderId: `o-${i}`, lineItemId: `l-${i}` },
        }),
      );
      await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${i}`);
      await w.core.submitRevision(tenantId, reviewId, {
        title,
        body: `${body.slice(1)}雜`,
        rating: 2,
      });
    }

    const res = await getQueue();
    const text = await res.text();
    const size = Buffer.byteLength(text);
    const items = JSON.parse(text) as ModerationItem[];
    console.log(
      `queue response: ${items.length} items, ${size} bytes (budget ${MAX_QUEUE_RESPONSE_BYTES})`,
    );

    expect(res.status).toBe(200);
    expect(size).toBeLessThan(BFF_CAP);
    expect(size).toBeLessThanOrEqual(MAX_QUEUE_RESPONSE_BYTES);
    expect(items.length).toBeGreaterThanOrEqual(1);
    expect(items.length).toBeLessThan(MAX_QUEUE_ITEMS); // each item is ~60 KB, so 200 cannot fit
    expect(items.map((i) => i.review.id)).toEqual(
      (await w.core.moderationQueue(tenantId, 1_000))
        .slice(0, items.length)
        .map((i) => i.review.id),
    );

    const two = (await (await getQueue("?limit=2")).json()) as ModerationItem[];
    expect(two.map((i) => i.review.id)).toEqual(items.slice(0, 2).map((i) => i.review.id));
    const big = (await (await getQueue("?limit=100000")).json()) as ModerationItem[];
    expect(big).toHaveLength(items.length);

    const mcp = mcpFor(w, tenantId, moderator);
    const viaMcp = await expectMcpQueueWithinBudget(mcp);
    expect(viaMcp.length).toBeGreaterThanOrEqual(1);
    expect(viaMcp.length).toBeLessThan(items.length);
    expect(viaMcp).toEqual(items.slice(0, viaMcp.length));
    const next = items[viaMcp.length];
    const rpcSize = (await mcp.jsonRpc(MAX_ID)).size;
    expect(rpcSize + 2 * bytes(next) + MAX_JSONRPC_ID_BYTES).toBeGreaterThan(
      MAX_QUEUE_RESPONSE_BYTES,
    );
  }, 600_000);

  it("rejects JSON-RPC ids longer than the reserved id budget", async () => {
    const mcp = mcpFor(w, tenantId, moderator);
    expect(Buffer.byteLength(JSON.stringify(MAX_ID))).toBe(MAX_JSONRPC_ID_BYTES);
    const res = await mcp.jsonRpc(`${MAX_ID}a`);
    expect(res.json).toMatchObject({ id: null, error: { code: -32600 } });
  }, 120_000);

  it.each(["0", "-1", "abc", "1.5", "", "1000000"])("rejects limit=%s", async (value) => {
    const res = await getQueue(`?limit=${value}`);
    expect(res.status).toBe(400);
  });
});

describe("moderation queue budget after agent redaction (NFKC expansion)", () => {
  const EXPANDING = "\uFDFA";
  const ITEMS = 20;
  let w: World;
  let tenantId: string;

  beforeAll(async () => {
    w = await createWorld();
    tenantId = (await w.tenant("nfkc-queue.myshopify.com")).id;
    const title = EXPANDING.repeat(MAX_TITLE_CHARS);
    const body = EXPANDING.repeat(MAX_BODY_CHARS);
    const displayName = EXPANDING.repeat(MAX_AUTHOR_DISPLAY_NAME_CHARS);
    for (let i = 0; i < ITEMS; i++) {
      const { reviewId } = await w.core.submitReview(
        tenantId,
        reviewInput({
          subject: { kind: "product", productId: `p-${i}` },
          content: { title, body, rating: 4 },
          author: { customerId: `c-${i}`, displayName, email: `c${i}@example.com` },
          order: { orderId: `o-${i}`, lineItemId: `l-${i}` },
        }),
      );
      await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${i}`);
      await w.core.submitRevision(tenantId, reviewId, {
        title,
        body: `edit${body.slice(4)}`,
        rating: 2,
      });
    }
  }, 600_000);
  afterAll(() => w.close());

  const backendFor = (actor: Actor) =>
    createAdminModerationHandler({
      clock: w.clock,
      core: w.core as never,
      requests: {} as never,
      authenticate: async (): Promise<AdminAuthContext> => ({ tenantId, actor }),
    });
  const studioFor = (actor: Actor) => {
    const backend = backendFor(actor);
    return createReviewsStudioHandler({
      env: { REVIEWS_API_URL: "https://api.example.test" },
      clientDir: "/nonexistent",
      fetchImpl: (input, init) => backend(new Request(input, init)),
    });
  };
  const QUEUE = "/v1/admin/moderation/queue";

  it.each([
    ["person", moderator],
    ["agent", agent],
  ] as const)(
    "keeps the %s response within the budget, directly and through the BFF",
    async (_, actor) => {
      const direct = await backendFor(actor)(new Request(`${APP}${QUEUE}`));
      const directText = await direct.text();
      const items = JSON.parse(directText) as ModerationItem[];
      expect(direct.status).toBe(200);
      expect(Buffer.byteLength(directText)).toBeLessThanOrEqual(MAX_QUEUE_RESPONSE_BYTES);
      expect(items.length).toBeGreaterThanOrEqual(1);

      const bff = await studioFor(actor)(new Request(`${APP}/api${QUEUE}`));
      const bffText = await bff.text();
      expect(bff.status).toBe(200);
      expect(bffText).toBe(directText);
      expect(Buffer.byteLength(bffText)).toBeLessThan(BFF_CAP);
    },
    120_000,
  );

  it("cuts the agent queue after redaction, as a prefix of the person queue order", async () => {
    const person = (await (
      await backendFor(moderator)(new Request(`${APP}${QUEUE}`))
    ).json()) as ModerationItem[];
    const redacted = (await (
      await backendFor(agent)(new Request(`${APP}${QUEUE}`))
    ).json()) as ModerationItem[];
    expect(person).toHaveLength(ITEMS);
    expect(redacted.length).toBeLessThan(ITEMS);
    expect(redacted.map((i) => i.review.id)).toEqual(
      person.slice(0, redacted.length).map((i) => i.review.id),
    );
  }, 120_000);

  it.each([
    ["person", moderator],
    ["agent", agent],
  ] as const)(
    "keeps both MCP response shapes for the %s within the budget",
    async (_, actor) => {
      const items = await expectMcpQueueWithinBudget(mcpFor(w, tenantId, actor));
      const direct = (await (
        await backendFor(actor)(new Request(`${APP}${QUEUE}`))
      ).json()) as ModerationItem[];
      expect(items.length).toBeGreaterThanOrEqual(1);
      expect(items.length).toBeLessThanOrEqual(direct.length);
      expect(items).toEqual(direct.slice(0, items.length));
    },
    120_000,
  );

  it("serves even one expanded agent item far below the budget", async () => {
    const res = await backendFor(agent)(new Request(`${APP}${QUEUE}?limit=1`));
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(JSON.parse(text)).toHaveLength(1);
    expect(Buffer.byteLength(text)).toBeLessThan(MAX_QUEUE_RESPONSE_BYTES / 4);
  }, 120_000);
});
