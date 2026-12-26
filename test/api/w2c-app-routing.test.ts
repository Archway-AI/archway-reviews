import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { FLOW_ACTIONS_PATH_PREFIX } from "../../src/api/shopify-flow-actions.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createCheckoutCroService } from "../../src/service/checkout-cro.ts";
import { createCollectionService } from "../../src/service/collection.ts";
import { createGoogleFeedService } from "../../src/service/google-feed.ts";
import { createIntegrationDeliveryService } from "../../src/service/integration-delivery.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createWorld, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const SENTINEL = "flow-sentinel";

describe("W2-C routes in the unified app handler", () => {
  let w: World;
  let app: (request: Request) => Promise<Response>;
  let bare: (request: Request) => Promise<Response>;
  const seen: string[] = [];

  beforeAll(async () => {
    w = await createWorld();
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      senderHmacSecret: "w2c-routing-sender-secret-32b!",
      appBaseUrl: "https://reviews.example.com",
    });
    const base = {
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      cro: createCheckoutCroService({
        pool: w.pool,
        clock: w.clock,
        core: w.core,
        tenantSecret: () => "w2c-routing-cro-secret",
      }),
      requests,
      collection: createCollectionService({ pool: w.pool, clock: w.clock, keyring, core: w.core }),
      feed: createGoogleFeedService({ pool: w.pool, clock: w.clock, core: w.core }),
      mcp: {} as never,
      authenticateAdmin: async () => null,
      resolveCheckoutTenant: async () => null,
    };
    app = createReviewsAppHandler({
      ...base,
      integrations: createIntegrationDeliveryService({
        pool: w.pool,
        clock: w.clock,
        keyring,
        senderHmacSecret: "w2c-routing-sender-hmac",
      }),
      shopifyFlowActions: async (request) => {
        seen.push(new URL(request.url).pathname);
        return new Response(SENTINEL, { status: 202 });
      },
    });
    bare = createReviewsAppHandler(base);
  });
  afterAll(() => w.close());

  it("reaches the admin integrations handler when deps.integrations is set", async () => {
    const response = await app(new Request("https://reviews.example.com/v1/admin/integrations"));
    expect(response.status).toBe(401);
    const nested = await app(
      new Request("https://reviews.example.com/v1/admin/integrations/klaviyo", {
        method: "PUT",
        body: "{}",
      }),
    );
    expect(nested.status).toBe(401);
  });

  it("does not serve admin integrations when deps.integrations is unset", async () => {
    const response = await bare(new Request("https://reviews.example.com/v1/admin/integrations"));
    expect(response.status).not.toBe(401);
  });

  it("reaches deps.shopifyFlowActions for a path under the Flow prefix", async () => {
    expect(FLOW_ACTIONS_PATH_PREFIX).toBe("/v1/shopify/flow/actions/");
    const response = await app(
      new Request(`https://reviews.example.com${FLOW_ACTIONS_PATH_PREFIX}send-review-request`, {
        method: "POST",
        body: "{}",
      }),
    );
    expect(response.status).toBe(202);
    expect(await response.text()).toBe(SENTINEL);
    expect(seen).toEqual([`${FLOW_ACTIONS_PATH_PREFIX}send-review-request`]);
  });

  it("does not reach the Flow handler for a path outside the prefix", async () => {
    seen.length = 0;
    const response = await app(
      new Request("https://reviews.example.com/v1/shopify/flow/other", { method: "POST" }),
    );
    expect(await response.text()).not.toBe(SENTINEL);
    expect(seen).toEqual([]);
  });
});
