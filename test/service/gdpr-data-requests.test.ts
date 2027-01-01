import { createMemoryTokenCustody, Secret, shopifyHost } from "@archwayai/host-kit";
import { signedWebhook, type WebhookFixtureInput } from "@archwayai/host-kit/testing";
import { CaptureMailProvider } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { emailHmac } from "../../src/domain/email.ts";
import { derivedKeyring, encryptTenantText } from "../../src/domain/keyring.ts";
import { normalizePhoneE164, phoneHmac } from "../../src/domain/sms.ts";
import { createCheckoutCroService } from "../../src/service/checkout-cro.ts";
import { createHostWebhookBridge, type CustomerDataExport } from "../../src/service/host-bridge.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { saveDataRequestExport } from "../../src/store/data-request-exports.ts";
import { createHostAdminStub } from "../support/host-probe.ts";
import { webhookLedgers } from "../support/webhook-ledgers.ts";
import { createWorld, DAY, lead, reviewInput, type World } from "../support/world.ts";

const SHOPIFY_SECRET = "shpss_gdpr_data_requests_secret_32";
const SENDER_SECRET = "gdpr-data-requests-sender-secret!";
const APP_ORIGIN = "https://reviews.example.com";
const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

let w: World;
let hostAdmin: ReturnType<typeof createHostAdminStub>;
beforeAll(async () => {
  w = await createWorld();
  hostAdmin = createHostAdminStub();
});
afterAll(() => w.close());

const requests = () =>
  createRequestService({
    pool: w.pool,
    clock: w.clock,
    keyring,
    core: w.core,
    mailProvider: new CaptureMailProvider(),
    senderHmacSecret: SENDER_SECRET,
    appBaseUrl: APP_ORIGIN,
  });

/** A bridge whose data requests land where production keeps them, as `composeReviewsApp` wires. */
function bridge(exports: CustomerDataExport[] = []) {
  return createHostWebhookBridge({
    host: shopifyHost({
      clientId: "client-id-gdpr",
      clientSecret: new Secret(SHOPIFY_SECRET),
      scopes: ["read_orders", "read_customers"],
      appOrigin: APP_ORIGIN,
      router: hostAdmin.router,
    }),
    pool: w.pool,
    core: w.core,
    requests: requests(),
    cro: createCheckoutCroService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      tenantSecret: () => "cro-secret-gdpr-data-requests",
    }),
    custody: createMemoryTokenCustody(),
    clock: w.clock,
    keyring,
    senderHmacSecret: SENDER_SECRET,
    log: () => {},
    onDataRequest: async (dataExport, owner) => {
      exports.push(dataExport);
      const createdAt = w.clock.now();
      await saveDataRequestExport(w.pool, {
        tenantId: dataExport.tenantId,
        shopifyDataRequestId: dataExport.dataRequestId ?? null,
        payload: dataExport,
        reviewCount: dataExport.reviews.length,
        questionCount: dataExport.questions.length,
        samplingCount: dataExport.sampling.length,
        createdAt,
        expiresAt: new Date(createdAt.getTime() + 30 * DAY),
        customerId: dataExport.customerId,
        emailHmac: owner.emailHmac,
      });
    },
    ...webhookLedgers(w),
  });
}

let webhookCount = 0;
async function deliver(
  receiver: ReturnType<typeof bridge>,
  input: Omit<WebhookFixtureInput, "secret" | "webhookId">,
) {
  const hook = signedWebhook({
    ...input,
    webhookId: `wh-gdpr-${(webhookCount += 1)}`,
    secret: SHOPIFY_SECRET,
  });
  const res = await receiver.receive({ rawBody: hook.body, headers: hook.headers });
  expect(res).toMatchObject({ status: 200, outcome: "processed" });
}

const dataRequest = (shop: string, customerId: number, email: string) => ({
  topic: "customers/data_request",
  shopDomain: shop,
  body: {
    shop_id: 1,
    shop_domain: shop,
    customer: { id: customerId, email },
    orders_requested: [],
    data_request: { id: customerId + 1 },
  },
});

async function heldExports(tenantId: string): Promise<string[]> {
  const { rows } = await w.pool.query<{ customerId: string }>(
    `select payload_json->>'customerId' as "customerId" from customer_data_request_export
     where tenant_id = $1 order by customer_id`,
    [tenantId],
  );
  return rows.map((row) => row.customerId);
}

describe("customers/redact", () => {
  it("deletes the exports held for the customer, by customer id or by email", async () => {
    const shop = "gdpr-redact-exports.myshopify.com";
    const { id: tenantId } = await w.tenant(shop);
    const receiver = bridge();
    await deliver(receiver, dataRequest(shop, 8801, "ada@example.com"));
    await deliver(receiver, dataRequest(shop, 8802, "bo@example.com"));
    // The same person asked once more under an id the store no longer uses.
    await saveDataRequestExport(w.pool, {
      tenantId,
      shopifyDataRequestId: null,
      payload: { customerId: "8799" },
      reviewCount: 0,
      questionCount: 0,
      samplingCount: 0,
      createdAt: w.clock.now(),
      expiresAt: new Date(w.clock.now().getTime() + DAY),
      customerId: "8799",
      emailHmac: emailHmac(keyring, tenantId, "ada@example.com").hmac,
    });
    expect(await heldExports(tenantId)).toEqual(["8799", "8801", "8802"]);

    await deliver(receiver, {
      topic: "customers/redact",
      shopDomain: shop,
      body: {
        shop_id: 1,
        shop_domain: shop,
        customer: { id: 8801, email: "Ada@Example.com" },
        orders_to_redact: [],
      },
    });

    expect(await heldExports(tenantId)).toEqual(["8802"]);
  });
});

describe("customers/data_request", () => {
  it("includes an opt-out imported from another review app", async () => {
    const shop = "gdpr-imported-opt-out.myshopify.com";
    const { id: tenantId } = await w.tenant(shop);
    const input = {
      vendor: "okendo",
      host: "shopify",
      shopKey: shop,
      rows: [
        {
          channel: "email",
          address: "ada@example.com",
          optOut: true,
          optedOutAt: new Date(w.clock.now().getTime() - DAY).toISOString(),
        },
      ],
    };
    const service = requests();
    const { planHash } = await service.importOptOuts(tenantId, lead, { ...input, mode: "preview" });
    await service.importOptOuts(tenantId, lead, { ...input, mode: "apply", planHash });
    const exports: CustomerDataExport[] = [];

    await deliver(bridge(exports), dataRequest(shop, 8801, "Ada@Example.com"));

    expect(exports).toHaveLength(1);
    expect(exports[0]!.optOuts).toEqual([
      { channel: "email", reason: "unsubscribe", at: new Date(input.rows[0]!.optedOutAt) },
    ]);
  });

  it("includes the customer's orders, SMS opt-outs, uploaded media and incentives", async () => {
    const shop = "gdpr-export-complete.myshopify.com";
    const { id: tenantId } = await w.tenant(shop);
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        author: { customerId: "8801", displayName: "Ada", email: "ada@example.com" },
        order: { orderId: "order-ada-1", lineItemId: "li-1" },
      }),
    );
    const phone = normalizePhoneE164("+15551234567")!;
    const sealedPhone = encryptTenantText(keyring, tenantId, "order_pii", phone);
    const now = w.clock.now();
    await w.pool.query(
      `insert into review_request_order
         (tenant_id, order_id, customer_id, recipient_phone_enc, recipient_phone_enc_key_id,
          has_sms_consent, author_display_name, created_at, updated_at)
       values ($1, 'order-ada-1', '8801', $2, $3, true, 'Ada', $4, $4)
       on conflict (tenant_id, order_id) do update
         set customer_id = excluded.customer_id,
             recipient_phone_enc = excluded.recipient_phone_enc,
             recipient_phone_enc_key_id = excluded.recipient_phone_enc_key_id,
             has_sms_consent = true, author_display_name = 'Ada'`,
      [tenantId, sealedPhone.ciphertext, sealedPhone.keyId, now],
    );
    await w.pool.query(
      `insert into sms_suppression (tenant_id, phone_hmac, reason, source, suppressed_at)
       values ($1, $2, 'stop', 'inbound', $3)`,
      [tenantId, phoneHmac(SENDER_SECRET, tenantId, phone), now],
    );
    await w.pool.query(
      `insert into review_media (tenant_id, review_id, kind, storage_key, status, width, height)
       values ($1, $2, 'image', 'media/ada.jpg', 'published', 640, 480)`,
      [tenantId, reviewId],
    );
    await w.pool.query(
      `insert into incentive_issuance
         (tenant_id, review_id, reward_type, reward_value, currency_code, coupon_code, provider,
          state, issued_at, expires_at)
       values ($1, $2, 'percentage_off', 10, null, 'THANKS-ADA', 'shopify', 'issued', $3, $4)`,
      [tenantId, reviewId, now, new Date(now.getTime() + 30 * DAY)],
    );
    const exports: CustomerDataExport[] = [];

    await deliver(bridge(exports), dataRequest(shop, 8801, "ada@example.com"));

    const [dataExport] = exports;
    expect(dataExport!.orders).toEqual([
      expect.objectContaining({
        orderId: "order-ada-1",
        authorDisplayName: "Ada",
        hasSmsConsent: true,
      }),
    ]);
    expect(JSON.stringify(dataExport)).not.toContain(sealedPhone.ciphertext);
    expect(dataExport!.optOuts).toEqual([{ channel: "sms", reason: "stop", at: now }]);
    expect(dataExport!.media).toEqual([
      expect.objectContaining({ reviewId, kind: "image", status: "published", width: 640 }),
    ]);
    expect(dataExport!.incentives).toEqual([
      expect.objectContaining({ reviewId, couponCode: "THANKS-ADA", state: "issued" }),
    ]);
  });
});
