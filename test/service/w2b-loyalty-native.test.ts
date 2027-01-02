import { describe, expect, it } from "vitest";
import {
  NATIVE_CREDENTIAL_PREFIX,
  type LoyaltyProvider,
} from "../../src/domain/ecosystem-integrations.ts";
import type { Db } from "../../src/store/db.ts";
import type { ClaimedIntegrationDelivery } from "../../src/store/ecosystem-integrations.ts";
import type {
  DeliveryContext,
  DeliveryHttpCall,
  ReviewSubject,
} from "../../src/service/integration-handlers.ts";
import {
  isNativeLoyaltyAwardUrl,
  nativeLoyaltyIdempotencyKey,
  prepareLoyaltyAward,
} from "../../src/service/loyalty-incentives.ts";

const TENANT = "11111111-1111-4111-8111-111111111111";
const OTHER_TENANT = "22222222-2222-4222-8222-222222222222";
const ISSUANCE = "33333333-3333-4333-8333-333333333333";
const REVIEW = "44444444-4444-4444-8444-444444444444";
const NOW = new Date("2026-03-01T12:00:00.000Z");
const SMILE_KEY = "smile-api-key-for-tests-only";
const LL_TOKEN = "ll-token-for-tests";
const LL_SECRET = "ll-secret-for-tests";
const REVIEW_TEXT = "Distinctive review text that must never leave in an award.";
const ENDPOINT = "https://loyalty.example.com/hooks/archway";

const nativeCredential = (fields: Record<string, string>) =>
  `${NATIVE_CREDENTIAL_PREFIX}${JSON.stringify(fields)}`;

function fakeDb(rewardValue = 1500): Db {
  const row = {
    id: ISSUANCE,
    state: "issued",
    rewardType: "loyalty_points",
    rewardValue,
    issuedAt: NOW,
  };
  return { query: async () => ({ rows: [row] }) } as unknown as Db;
}

function delivery(
  provider: LoyaltyProvider,
  endpointUrl: string | null = ENDPOINT,
): ClaimedIntegrationDelivery {
  return {
    id: "d1",
    connectorId: "c1",
    connectorKind: "loyalty",
    connectorEnabled: true,
    settings: { provider, endpointUrl },
    credential: null,
    action: "loyalty.award",
    eventId: `loyalty.award:${ISSUANCE}`,
    payload: { issuanceId: ISSUANCE },
    reviewId: REVIEW,
    questionId: null,
    subjectEmail: null,
    attempts: 0,
    createdAt: NOW,
    leaseUntil: NOW,
  };
}

function prepare(
  provider: LoyaltyProvider,
  credential: string | null,
  subject: Partial<ReviewSubject> = {},
  tenantId = TENANT,
  endpointUrl: string | null = ENDPOINT,
) {
  const ctx: DeliveryContext = {
    db: fakeDb(),
    tenantId,
    delivery: delivery(provider, endpointUrl),
    credential,
    subjectEmail: null,
    now: NOW,
    studioBaseUrl: null,
    loadReviewSubject: async () => ({
      host: "shopify",
      reviewId: REVIEW,
      erased: false,
      state: "published",
      productId: "prod-1",
      orderId: null,
      customerId: "cust-9",
      verifiedBuyer: true,
      email: "buyer@example.com",
      suppressed: false,
      ...subject,
    }),
  };
  return prepareLoyaltyAward(ctx);
}

async function sendCall(provider: LoyaltyProvider, credential: string): Promise<DeliveryHttpCall> {
  const prepared = await prepare(provider, credential);
  if (prepared.kind !== "send") throw new Error(`skipped: ${prepared.reason}`);
  return prepared.call;
}

describe("native Smile.io award", () => {
  it("posts a points transaction with bearer auth and a stable idempotency key", async () => {
    const call = await sendCall("smile", nativeCredential({ apiKey: SMILE_KEY }));
    const key = nativeLoyaltyIdempotencyKey(TENANT, ISSUANCE);

    expect(call.url).toBe("https://api.smile.io/v1/points_transactions");
    expect(call.method).toBe("POST");
    expect(call.headers.authorization).toBe(`Bearer ${SMILE_KEY}`);
    expect(call.headers["idempotency-key"]).toBe(key);
    expect(call.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(call.body)).toEqual({
      points_transaction: {
        customer_id: "cust-9",
        customer_email: "buyer@example.com",
        points_change: 1500,
        description: "Points for a product review",
        internal_note: `Archway Reviews award ${ISSUANCE} for review ${REVIEW}`,
      },
    });
    expect(call.body).not.toContain(SMILE_KEY);
    expect(call.body).not.toContain(REVIEW_TEXT);
    expect(call.body).not.toMatch(/rating/i);
  });

  it("derives the same key on a retry and a different key per tenant", async () => {
    const first = await sendCall("smile", nativeCredential({ apiKey: SMILE_KEY }));
    const retry = await sendCall("smile", nativeCredential({ apiKey: SMILE_KEY }));
    const prepared = await prepare(
      "smile",
      nativeCredential({ apiKey: SMILE_KEY }),
      {},
      OTHER_TENANT,
    );
    if (prepared.kind !== "send") throw new Error("skipped");

    expect(retry.headers["idempotency-key"]).toBe(first.headers["idempotency-key"]);
    expect(prepared.call.headers["idempotency-key"]).not.toBe(first.headers["idempotency-key"]);
  });

  it("identifies a commerce-host buyer by email only", async () => {
    const prepared = await prepare("smile", nativeCredential({ apiKey: SMILE_KEY }), {
      host: "commerce",
    });
    if (prepared.kind !== "send") throw new Error("skipped");
    const { points_transaction: tx } = JSON.parse(prepared.call.body);
    expect(tx.customer_id).toBeUndefined();
    expect(tx.customer_email).toBe("buyer@example.com");
  });

  it("skips when the buyer cannot be identified", async () => {
    expect(
      await prepare("smile", nativeCredential({ apiKey: SMILE_KEY }), {
        host: "commerce",
        email: null,
      }),
    ).toEqual({ kind: "skip", reason: "customer_unidentified" });
  });
});

describe("native LoyaltyLion award", () => {
  it("posts an activity with basic auth and the idempotency key as merchant_id", async () => {
    const call = await sendCall(
      "loyaltylion",
      nativeCredential({ token: LL_TOKEN, secret: LL_SECRET }),
    );
    const key = nativeLoyaltyIdempotencyKey(TENANT, ISSUANCE);

    expect(call.url).toBe("https://api.loyaltylion.com/v2/activities");
    expect(call.method).toBe("POST");
    expect(call.headers.authorization).toBe(
      `Basic ${Buffer.from(`${LL_TOKEN}:${LL_SECRET}`).toString("base64")}`,
    );
    expect(call.headers["idempotency-key"]).toBe(key);
    expect(JSON.parse(call.body)).toEqual({
      name: "review",
      customer_id: "cust-9",
      customer_email: "buyer@example.com",
      merchant_id: key,
    });
    expect(call.body).not.toContain(LL_SECRET);
  });

  it("uses the activity name the merchant configured", async () => {
    const call = await sendCall(
      "loyaltylion",
      nativeCredential({ token: LL_TOKEN, secret: LL_SECRET, activityName: "photo_review" }),
    );
    expect(JSON.parse(call.body).name).toBe("photo_review");
  });

  it("skips when the secret is missing", async () => {
    expect(await prepare("loyaltylion", nativeCredential({ token: LL_TOKEN }))).toEqual({
      kind: "skip",
      reason: "native_credential_invalid",
    });
  });
});

describe("webhook fallback", () => {
  it.each(["smile", "loyaltylion", "custom"] as const)(
    "keeps the signed webhook for a %s connector with a plain signing secret",
    async (provider) => {
      const call = await sendCall(provider, "plain-signing-secret");
      expect(call.url).toBe(ENDPOINT);
      expect(call.headers["x-archway-signature"]).toMatch(/^v1=[0-9a-f]{64}$/);
      expect(call.headers.authorization).toBeUndefined();
      expect(call.headers["idempotency-key"]).toBeUndefined();
    },
  );

  it("never relays native credentials to a provider without a native API", async () => {
    expect(await prepare("custom", nativeCredential({ apiKey: SMILE_KEY }))).toEqual({
      kind: "skip",
      reason: "native_credential_invalid",
    });
  });

  it.each([`${NATIVE_CREDENTIAL_PREFIX}not json`, `${NATIVE_CREDENTIAL_PREFIX}["x"]`])(
    "skips a malformed native credential instead of using it as a signing secret",
    async (credential) => {
      expect(await prepare("smile", credential)).toEqual({
        kind: "skip",
        reason: "credential_invalid",
      });
    },
  );

  it("rejects credential values that could inject a header", async () => {
    expect(await prepare("smile", nativeCredential({ apiKey: "key\r\nx-evil: 1" }))).toEqual({
      kind: "skip",
      reason: "credential_invalid",
    });
  });
});

describe("native-only connector without a webhook endpoint", () => {
  it.each([
    [
      "smile",
      nativeCredential({ apiKey: SMILE_KEY }),
      "https://api.smile.io/v1/points_transactions",
    ],
    [
      "loyaltylion",
      nativeCredential({ token: LL_TOKEN, secret: LL_SECRET }),
      "https://api.loyaltylion.com/v2/activities",
    ],
  ] as const)("sends a %s award to the provider API", async (provider, credential, url) => {
    const prepared = await prepare(provider, credential, {}, TENANT, null);
    expect(prepared.kind === "send" ? prepared.call.url : prepared).toBe(url);
  });

  it("skips a plain signing secret instead of sending it nowhere", async () => {
    expect(await prepare("smile", "plain-signing-secret", {}, TENANT, null)).toEqual({
      kind: "skip",
      reason: "endpoint_missing",
    });
  });
});

describe("native award urls", () => {
  it("recognises only the native provider endpoints", () => {
    expect(isNativeLoyaltyAwardUrl("https://api.smile.io/v1/points_transactions")).toBe(true);
    expect(isNativeLoyaltyAwardUrl("https://api.loyaltylion.com/v2/activities")).toBe(true);
    expect(isNativeLoyaltyAwardUrl("https://loyalty.example.com/hooks/archway")).toBe(false);
  });
});
