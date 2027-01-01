// The public Twilio webhook is limited per client IP before it looks up any tenant.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp, createNodeReviewsServer } from "../../src/runtime/server.ts";
import { createWorld, type World } from "../support/world.ts";

const secret = () => randomBytes(32).toString("base64");

describe("POST /v1/webhooks/sms/twilio rate limit", () => {
  let world: World;
  let http: ReturnType<typeof createNodeReviewsServer>;
  let port: number;

  beforeAll(async () => {
    world = await createWorld();
    const app = composeReviewsApp(
      world.pool,
      parseRuntimeConfig({
        DATABASE_URL: "postgresql://localhost/reviews",
        APP_BASE_URL: "https://reviews.example.org",
        KEYRING_JSON: JSON.stringify({ primary: secret() }),
        KEYRING_PRIMARY_KEY_ID: "primary",
        CHECKOUT_SIGNING_SECRET: secret(),
        SENDER_HMAC_SECRET: secret(),
        SMS_PROVIDER: "twilio",
        TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`,
        TWILIO_AUTH_TOKEN: "0123456789abcdef0123456789abcdef",
        TWILIO_SENDER_BINDINGS_JSON: JSON.stringify({
          "11111111-1111-4111-8111-111111111111": ["+15550002222"],
        }),
        PUBLIC_ENDPOINT_RATE_LIMIT_PER_MINUTE: "2",
      }),
      world.clock,
    );
    http = createNodeReviewsServer({ ...app, port: 0, host: "127.0.0.1" });
    ({ port } = await http.start());
  });

  afterAll(async () => {
    await http?.close();
    await world?.close();
  });

  it("answers 429 once one IP passes the public endpoint limit", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) {
      const response = await fetch(`http://127.0.0.1:${port}/v1/webhooks/sms/twilio?t=pk_x`, {
        method: "POST",
        body: "From=%2B15550001111",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-twilio-signature": "forged",
        },
      });
      await response.body?.cancel();
      statuses.push(response.status);
    }
    expect(statuses).toEqual([403, 403, 429]);
  });
});
