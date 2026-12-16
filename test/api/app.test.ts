import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { createReviewsMcpServer } from "../../src/api/mcp.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createCheckoutCroService } from "../../src/service/checkout-cro.ts";
import { createCollectionService } from "../../src/service/collection.ts";
import { createGoogleFeedService } from "../../src/service/google-feed.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createReplyService } from "../../src/service/replies.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createWorld, lead, type World } from "../support/world.ts";

describe("Unified Reviews App HTTP Router", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  it("routes healthz, admin profile, MCP tools list, and rotating Google feed from one handler", async () => {
    const { id: tenantId } = await w.tenant("router.example.com");
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
    const cro = createCheckoutCroService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      tenantSecret: () => "router-cro-secret",
    });
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      senderHmacSecret: "router-sender-secret-32bytes!!!!",
      appBaseUrl: "https://reviews.example.com",
    });
    const collection = createCollectionService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
    });
    const feed = createGoogleFeedService({ pool: w.pool, clock: w.clock, core: w.core });
    const replies = createReplyService({ pool: w.pool, clock: w.clock, sender: requests.sender });
    const importer = createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      resolveProductId: () => "prod-1",
    });
    const mcp = createReviewsMcpServer({
      core: w.core,
      cro,
      requests,
      replies,
      importer,
    });
    const app = createReviewsAppHandler({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      cro,
      requests,
      collection,
      feed,
      mcp,
      authenticateAdmin: async (req) =>
        req.headers.get("x-test-auth") === "lead" ? { tenantId, actor: lead } : null,
      resolveCheckoutTenant: async () => ({ tenantId, signingSecret: "router-cro-secret" }),
    });

    const health = await app(new Request("https://reviews.example.com/healthz"));
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, service: "archway-reviews" });

    const profile = await app(
      new Request("https://reviews.example.com/v1/admin/profile", {
        headers: { "x-test-auth": "lead" },
      }),
    );
    expect(profile.status).toBe(200);

    const mcpTools = await app(
      new Request("https://reviews.example.com/v1/mcp/tools", {
        headers: { "x-test-auth": "lead" },
      }),
    );
    expect(mcpTools.status).toBe(200);
    const { tools } = (await mcpTools.json()) as { tools: unknown[] };
    expect(tools.length).toBeGreaterThanOrEqual(11);

    const { token } = await feed.rotateToken(tenantId);
    const feedRes = await app(new Request(`https://reviews.example.com/v1/feeds/google/${token}`));
    expect(feedRes.status).toBe(200);
    expect(await feedRes.text()).toContain("<version>2.4</version>");
  });
});
