import { CaptureMailProvider, type MailProviderSendPayload } from "@archwayai/sender-port";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createMemoryCouponProvider } from "../../src/service/incentives.ts";
import { createMemoryBillingProvider } from "../../src/service/webhooks-and-billing.ts";
import { randomSecret } from "@archwayai/host-kit/testing";
import { createWorld, type World } from "../support/world.ts";

const APP = "https://reviews.example.org";
const config = parseRuntimeConfig({
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: APP,
  KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: randomSecret(),
  SENDER_HMAC_SECRET: randomSecret(),
  ADMIN_HMAC_SECRET: randomSecret(),
});

/** Keeps the text part, which carries the verification link. */
class TextCaptureMailProvider extends CaptureMailProvider {
  readonly texts: string[] = [];
  override async sendRaw(payload: MailProviderSendPayload) {
    this.texts.push(payload.text);
    return super.sendRaw(payload);
  }
}

describe("On-site review verification through the composed app", () => {
  const mail = new TextCaptureMailProvider();
  let w: World;
  let app: (request: Request) => Promise<Response>;

  beforeAll(async () => {
    w = await createWorld();
    app = createReviewsAppHandler(
      composeReviewsApp(w.pool, config, w.clock, {
        mailProvider: mail,
        couponProvider: createMemoryCouponProvider(),
        billingProvider: createMemoryBillingProvider(),
      }),
    );
  });
  afterAll(() => w.close());

  it("emails an on-site reviewer a link that GET shows and POST confirms", async () => {
    const { id: tenantId, publicKey } = await w.tenant();
    const submitted = await app(
      new Request(`${APP}/v1/${publicKey}/reviews`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          rating: 5,
          body: "Holds coffee well.",
          productId: "prod-1",
          email: "reviewer@example.com",
        }),
      }),
    );
    expect(submitted.status).toBe(201);
    const { reviewId } = (await submitted.json()) as { reviewId: string };

    expect(mail.sent.at(-1)).toMatchObject({
      toEmail: "reviewer@example.com",
      tenantKey: tenantId,
    });
    const link = /https:\/\/\S+\/v1\/verify-review\/\S+/.exec(mail.texts.at(-1) ?? "")?.[0];
    expect(link?.startsWith(`${APP}/v1/verify-review/`)).toBe(true);

    const page = await app(new Request(link!, { headers: { accept: "text/html" } }));
    expect(page.status).toBe(200);
    const action = /<form method="post" action="([^"]+)"/.exec(await page.text())?.[1];
    expect(action).toBeDefined();

    const confirmed = await app(
      new Request(new URL(action!.replaceAll("&amp;", "&"), APP), {
        method: "POST",
        headers: { accept: "text/html" },
      }),
    );
    expect(confirmed.status).toBe(200);
    expect(await confirmed.text()).toContain("Your email is confirmed");
    const { rows } = await w.pool.query<{ verifiedAt: Date | null }>(
      `select verified_at as "verifiedAt" from review_onsite_verification where review_id = $1`,
      [reviewId],
    );
    expect(rows[0]?.verifiedAt).toBeInstanceOf(Date);
  });

  it("answers an unknown link with the refusal page, not a public read", async () => {
    const res = await app(
      new Request(`${APP}/v1/verify-review/not-a-token`, {
        method: "POST",
        headers: { accept: "text/html" },
      }),
    );
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("This link does not work");
  });
});
