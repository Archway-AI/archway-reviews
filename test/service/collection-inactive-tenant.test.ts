// A signed collection link outlives the shop that issued it. Once the shop uninstalls or asks for
// shop/redact, every token-gated collection call must answer `not_found` before it reads the
// order, writes a rate row or stores a media blob.
import { randomUUID } from "node:crypto";
import { CaptureMailProvider } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mintCollectionLinkToken } from "../../src/domain/collection-link.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createCollectionService } from "../../src/service/collection.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createWorld, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const SUBMIT = { productId: "prod-1", rating: 5, body: "Exactly as pictured." };

function minimalJpeg(): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x0a, 0x00, 0x0a, 0x01, 0x01, 0x11, 0x00, 0xff,
    0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xab, 0xff, 0xd9,
  ]);
}

describe("token-gated collection on an inactive shop", () => {
  let w: World;
  let requests: ReturnType<typeof createRequestService>;
  beforeAll(async () => {
    w = await createWorld();
    requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: new CaptureMailProvider(),
      senderHmacSecret: "inactive-collect-sender-32bytes!",
      appBaseUrl: "https://reviews.example.com",
    });
  });
  afterAll(() => w.close());

  const uninstall = async (tenantId: string) => {
    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
      tenantId,
      w.clock.now(),
    ]);
  };
  /** As if the redaction finished: it drains the deletion outbox before it sets `redacted_at`. */
  const redact = async (tenantId: string) => {
    await w.pool.query(
      `update tenant set uninstalled_at = $2, redact_requested_at = $2, redacted_at = $2
       where id = $1`,
      [tenantId, w.clock.now()],
    );
  };
  const requestRedaction = async (tenantId: string) => {
    await uninstall(tenantId);
    expect(await w.core.requestTenantRedaction(tenantId)).toBe(true);
  };

  /** A shop with one order and a pending review on it, submitted through a signed link. */
  async function shopWithReview(
    blobs: Partial<Parameters<typeof createCollectionService>[0]> = {},
  ) {
    const { id } = await w.tenant();
    const collection = createCollectionService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      ...blobs,
    });
    await requests.recordOrderCreated(id, {
      orderId: "ord-1",
      customerId: "cust-1",
      email: "pat@example.com",
      displayName: "Pat",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [{ lineItemId: "li-1", productId: "prod-1", title: "Mug", imageUrl: null }],
    });
    const token = (requestId = randomUUID()) =>
      mintCollectionLinkToken(
        keyring,
        {
          tenantId: id,
          requestId,
          orderId: "ord-1",
          boundIdentity: { customerId: "cust-1", emailHmac: null },
        },
        Math.floor(w.clock.now().getTime() / 1000),
      );
    const { reviewId } = await collection.submitByToken(token(), SUBMIT);
    return { id, collection, token, reviewId };
  }

  it.each([
    ["uninstall", uninstall],
    ["shop/redact", requestRedaction],
  ])("refuses every token call after %s, with no rate row and no stored blob", async (_, end) => {
    const stored: string[] = [];
    const { id, collection, token, reviewId } = await shopWithReview({
      putMediaBlob: async ({ storageKey }) => {
        stored.push(storageKey);
      },
      deleteMediaBlob: async () => {},
    });
    const link = token();
    const lateRequestId = randomUUID();
    const lateLink = token(lateRequestId);

    await end(id);

    const notFound = { code: "not_found" };
    await expect.soft(collection.loadFormByToken(link)).rejects.toMatchObject(notFound);
    await expect.soft(collection.assertLinkActive(link)).rejects.toMatchObject(notFound);
    await expect.soft(collection.resolveVerifiedBuyerByToken(link)).rejects.toMatchObject(notFound);
    await expect.soft(collection.submitByToken(lateLink, SUBMIT)).rejects.toMatchObject(notFound);
    await expect
      .soft(collection.preflightMediaUpload(link, reviewId, "image"))
      .rejects.toMatchObject(notFound);
    await expect
      .soft(collection.uploadMediaByToken(link, reviewId, minimalJpeg()))
      .rejects.toMatchObject(notFound);

    expect.soft(stored).toEqual([]);
    const { rows } = await w.pool.query<{ n: number }>(
      `select count(*)::int as n from collection_submit_rate
       where tenant_id = $1 and request_id = $2`,
      [id, lateRequestId],
    );
    expect(rows[0]!.n).toBe(0);
  });

  it.each([
    ["is uninstalled", uninstall],
    ["is redacted", redact],
  ])(
    "always queues an orphan blob for durable deletion even when shop %s mid-upload",
    async (_, end) => {
      let id = "";
      const { collection, token, reviewId, ...shop } = await shopWithReview({
        putMediaBlob: async () => {
          await end(id);
        },
        deleteMediaBlob: async () => {
          throw new Error("object store unavailable");
        },
      });
      id = shop.id;

      await expect(
        collection.uploadMediaByToken(token(), reviewId, minimalJpeg()),
      ).rejects.toMatchObject({ code: "not_found" });

      const { rows } = await w.pool.query<{ n: number }>(
        "select count(*)::int as n from media_deletion_outbox where tenant_id = $1 and done_at is null",
        [id],
      );
      expect(rows[0]!.n).toBe(1);
      const { rows: intents } = await w.pool.query<{ n: number }>(
        "select count(*)::int as n from media_upload_intent where tenant_id = $1",
        [id],
      );
      expect(intents[0]!.n).toBe(0);
    },
  );
});
