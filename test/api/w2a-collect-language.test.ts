import { CaptureMailProvider } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCollectionHandler } from "../../src/api/collection.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import {
  createCollectionService,
  type CollectionService,
  type CollectionSubmitInput,
} from "../../src/service/collection.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createWorld, lead, type World } from "../support/world.ts";

const APP = "https://reviews.example.com";
const PROBLEM = "language must be a BCP-47 language tag";

function post(url: string, body: unknown, ip = "203.0.113.50"): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: JSON.stringify(body),
  });
}

/** A handler whose collection service records what the parsers hand it. */
function capture() {
  const seen: CollectionSubmitInput[] = [];
  const collection = {
    submitByToken: async (_token: string, input: CollectionSubmitInput) => {
      seen.push(input);
      return { reviewId: "r", revision: 1, created: true };
    },
    submitOnsite: async (_key: string, input: CollectionSubmitInput) => {
      seen.push(input);
      return { reviewId: "r" };
    },
  } as unknown as CollectionService;
  const handler = createCollectionHandler({
    collection,
    requests: { handleOneClickUnsubscribe: async () => ({ ok: true }) } as never,
    publicIpRateLimitPerMinute: 0,
  });
  return { seen, handler };
}

describe("collect submit endpoints capture the review language", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function setup(shop: string) {
    const { id: tenantId, publicKey } = await w.tenant(shop);
    const plan = await w.core.planProfile(tenantId, {
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      requestPolicy: {
        enabled: true,
        senderName: "Lang Shop",
        postalAddress: "100 Main St, Austin, TX 78701",
      },
    });
    await w.core.applyProfile(tenantId, plan.desired, plan, lead);
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: new CaptureMailProvider(),
      senderHmacSecret: "sender-secret-language-32bytes!",
      appBaseUrl: APP,
    });
    const collection = createCollectionService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
    });
    const handler = createCollectionHandler({
      collection,
      requests,
      publicRateLimitPerMinute: 100,
      publicIpRateLimitPerMinute: 0,
    });
    const items = ["prod-a", "prod-b", "prod-c"].map((productId, i) => ({
      lineItemId: `li-${i}`,
      productId,
      title: productId,
      imageUrl: null,
    }));
    await requests.recordOrderCreated(tenantId, {
      orderId: `ord-${shop}`,
      customerId: `cust-${shop}`,
      email: `${shop}@example.com`,
      displayName: "Pat",
      hasMarketingConsent: true,
      isTestOrder: false,
      items,
    });
    await requests.handleFulfillmentDelivered(tenantId, `ord-${shop}`);
    const token = requests.mintLinkForOrder(tenantId, `ord-${shop}`)!;
    return { tenantId, publicKey, token, handler };
  }

  async function languageOf(reviewId: string): Promise<string | null> {
    const { rows } = await w.pool.query<{ language: string | null }>(
      "select language from review where id = $1",
      [reviewId],
    );
    return rows[0]!.language;
  }

  it("stores the normalized language of a verified-buyer submit", async () => {
    const { token, handler } = await setup("lang-token.example.com");
    const res = await handler(
      post(`${APP}/v1/collect/${token}/submit`, {
        productId: "prod-a",
        rating: 5,
        body: "Excelente produto, chegou rápido.",
        language: "pt-BR",
      }),
    );
    expect(res.status).toBe(201);
    expect(await languageOf(((await res.json()) as { reviewId: string }).reviewId)).toBe("pt");

    const other = await handler(
      post(`${APP}/v1/collect/${token}/submit`, {
        productId: "prod-b",
        rating: 4,
        body: "Tasse très solide.",
        language: "zh_Hant_TW",
      }),
    );
    expect(await languageOf(((await other.json()) as { reviewId: string }).reviewId)).toBe("zh");
  });

  it("stores the normalized language of an on-site submit", async () => {
    const { publicKey, handler } = await setup("lang-onsite.example.com");
    const res = await handler(
      post(`${APP}/v1/${publicKey}/reviews`, {
        productId: "prod-a",
        rating: 5,
        body: "Sehr gute Qualität.",
        language: "de-AT",
      }),
    );
    expect(res.status).toBe(201);
    expect(await languageOf(((await res.json()) as { reviewId: string }).reviewId)).toBe("de");
  });

  it("refuses a malformed or non-string language on both endpoints, and stores nothing", async () => {
    const { tenantId, publicKey, token, handler } = await setup("lang-bad.example.com");
    const before = await w.pool.query(
      "select count(*)::int as n from review where tenant_id = $1",
      [tenantId],
    );
    for (const language of [
      "not a tag!",
      "x",
      "e",
      "",
      5,
      null,
      ["pt"],
      { a: 1 },
      "pt-" + "x".repeat(40),
    ]) {
      const submit = await handler(
        post(`${APP}/v1/collect/${token}/submit`, {
          productId: "prod-c",
          rating: 5,
          body: "Fine product overall.",
          language,
        }),
      );
      expect(submit.status, JSON.stringify(language)).toBe(400);
      expect(await submit.json()).toEqual({ error: "invalid_content", detail: PROBLEM });

      const onsite = await handler(
        post(`${APP}/v1/${publicKey}/reviews`, {
          productId: "prod-c",
          rating: 5,
          body: "Fine product overall.",
          language,
        }),
      );
      expect(onsite.status, JSON.stringify(language)).toBe(400);
      expect(await onsite.json()).toEqual({ error: "invalid_content", detail: PROBLEM });
    }
    const after = await w.pool.query("select count(*)::int as n from review where tenant_id = $1", [
      tenantId,
    ]);
    expect(after.rows[0]).toEqual(before.rows[0]);
  });
});

describe("collect submit parsers pass language through only when the client sent it", () => {
  const base = { productId: "p", rating: 5, body: "Good." };
  const PUBLIC_KEY = "pk_live_" + "a".repeat(24);

  it("leaves language absent when the client sent none, on both endpoints", async () => {
    const { seen, handler } = capture();
    await handler(
      new Request(`${APP}/v1/collect/tok/submit`, { method: "POST", body: JSON.stringify(base) }),
    );
    await handler(
      new Request(`${APP}/v1/${PUBLIC_KEY}/reviews`, {
        method: "POST",
        body: JSON.stringify(base),
      }),
    );
    expect(seen).toHaveLength(2);
    for (const input of seen) expect("language" in input).toBe(false);
  });

  it("passes the 2-letter language of a BCP-47 tag", async () => {
    const { seen, handler } = capture();
    const body = JSON.stringify({ ...base, language: "pt-BR" });
    await handler(new Request(`${APP}/v1/collect/tok/submit`, { method: "POST", body }));
    await handler(new Request(`${APP}/v1/${PUBLIC_KEY}/reviews`, { method: "POST", body }));
    expect(seen.map((s) => s.language)).toEqual(["pt", "pt"]);
  });
});
