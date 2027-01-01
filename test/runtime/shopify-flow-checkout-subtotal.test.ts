import { randomSecret } from "@archwayai/host-kit/testing";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { extractCheckoutAttribution } from "../../src/service/order-webhook-payload.ts";
import { createWorld, type World } from "../support/world.ts";

const EXPERIMENT = "checkout-proof";

describe("Shopify Flow checkout-experiment-converted", () => {
  let w: World;
  const triggers: { handle: string; payload: Record<string, unknown> }[] = [];

  beforeAll(async () => {
    w = await createWorld();
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const body = JSON.parse(await new Request(input, init).text()) as {
          query: string;
          variables: { handle: string; payload: Record<string, unknown> };
        };
        if (body.query.includes("flowTriggerReceive")) triggers.push(body.variables);
        return Response.json({ data: { flowTriggerReceive: { userErrors: [] } } });
      }),
    );
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await w.close();
  });

  it.each([
    { currency: "JPY", subtotal: "1500", total: "1500", expected: 1500 },
    { currency: "KWD", subtotal: "12.345", total: "12.345", expected: 12.345 },
    { currency: "USD", subtotal: "19.99", total: "27.98", expected: 19.99 },
  ])(
    "sends the $currency order subtotal in major units, without shipping",
    async ({ currency, subtotal, total, expected }) => {
      const config = parseRuntimeConfig({
        DATABASE_URL: "postgresql://localhost/reviews",
        APP_BASE_URL: "https://reviews.example.org",
        KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
        KEYRING_PRIMARY_KEY_ID: "primary",
        CHECKOUT_SIGNING_SECRET: randomSecret(),
        SENDER_HMAC_SECRET: randomSecret(),
        SHOPIFY_CLIENT_ID: "shopify-client-id",
        SHOPIFY_CLIENT_SECRET: "shopify-client-secret-0123456789abcdef",
      });
      const { cro } = composeReviewsApp(w.pool, config, w.clock, {
        resolveShopSession: async () => ({
          graphqlEndpoint: "https://flow-shop.myshopify.com/admin/api/{version}/graphql.json",
          accessToken: "shpat_test",
        }),
      });
      const tenant = await w.tenant();
      const cart = `cart-${currency}`;
      await w.pool.query(
        `insert into checkout_cro_exposure
           (tenant_id,experiment_id,cart_token,variant_key,slot,currency_code,subtotal_cents,exposed_at)
         values ($1,$2,$3,'quote','before_express_checkout',$4,0,$5)`,
        [tenant.id, EXPERIMENT, cart, currency, w.clock.now()],
      );
      const orderId = String(5_000_000_000 + triggers.length);
      const attribution = extractCheckoutAttribution(
        {
          id: Number(orderId),
          currency,
          subtotal_price: subtotal,
          total_price: total,
          cart_token: cart,
          note_attributes: [{ name: "checkout_experiments", value: `{"${EXPERIMENT}":"quote"}` }],
        },
        orderId,
      );
      if (!attribution) throw new Error("the order carries a checkout experiment");

      expect(await cro.recordOrderAttribution(tenant.id, attribution)).toEqual({ recorded: 1 });
      expect(triggers.at(-1)).toEqual({
        handle: "checkout-experiment-converted",
        payload: {
          order_id: Number(orderId),
          "Experiment key": EXPERIMENT,
          "Variant key": "quote",
          "Order subtotal": expected,
        },
      });
    },
  );
});
