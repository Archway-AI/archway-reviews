import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring, encryptTenantText } from "../../src/domain/keyring.ts";
import {
  createIntegrationDeliveryService,
  type IntegrationDeliveryService,
} from "../../src/service/integration-delivery.ts";
import type { PinnedHttpsRequest } from "../../src/service/pinned-https.ts";
import { createQaAndAiService, type QaLifecycleEvent } from "../../src/service/qa-and-ai.ts";
import { upsertRequestOrder } from "../../src/store/requests.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const KLAVIYO_KEY = "klaviyo-glue-test-key-0001";
const BUYER = "sam@example.com";
const ASKER = "asker@example.com";
const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

describe("W2-C integration glue", () => {
  let w: World;
  let svc: IntegrationDeliveryService;
  let qa: ReturnType<typeof createQaAndAiService>;
  const events: QaLifecycleEvent[] = [];
  const sent: PinnedHttpsRequest[] = [];

  beforeAll(async () => {
    w = await createWorld();
    svc = createIntegrationDeliveryService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      senderHmacSecret: "w2c-glue-test-sender-hmac",
      resolveHostIps: async () => ["93.184.216.34"],
      transportImpl: async (req) => {
        sent.push(req);
        return { status: 202 };
      },
    });
    qa = createQaAndAiService({
      pool: w.pool,
      keyring,
      clock: w.clock,
      onQaEvent: async (event) => {
        events.push(event);
        if (event.kind === "question.submitted") {
          await svc.enqueueForEvent(event.tenantId, {
            kind: "question.submitted",
            questionId: event.questionId,
            productId: event.productId,
            ...(event.email !== undefined ? { email: event.email } : {}),
          });
        }
      },
    });
  });
  afterAll(() => w.close());

  const klaviyo = (tenantId: string, sync: boolean) =>
    svc.saveConnector(
      tenantId,
      "klaviyo",
      { enabled: true, settings: { syncProfileAttributes: sync }, credential: KLAVIYO_KEY },
      lead,
    );

  async function deliveries(tenantId: string) {
    const { rows } = await w.pool.query<{
      action: string;
      status: string;
      lastError: string | null;
      payload: Record<string, unknown>;
      sealedEmail: string | null;
      questionId: string | null;
    }>(
      `select action, status, last_error as "lastError", payload_json as payload,
         subject_email_enc as "sealedEmail", question_id as "questionId"
       from integration_delivery where tenant_id = $1 order by action`,
      [tenantId],
    );
    return rows;
  }

  describe("question.submitted email handoff", () => {
    it("emits the email on the event and seals it in the delivery row", async () => {
      const tenantId = await w.tenant().then((t) => t.id);
      await klaviyo(tenantId, false);
      events.length = 0;
      const created = await qa.submitQuestion(tenantId, {
        productId: "prod-1",
        body: "Is it dishwasher safe?",
        authorDisplayName: "Asker",
        email: ASKER,
      });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        kind: "question.submitted",
        questionId: created.id,
        email: ASKER,
      });
      const [row] = await deliveries(tenantId);
      expect(row).toMatchObject({ action: "klaviyo.event", status: "pending" });
      expect(row!.sealedEmail).not.toBeNull();
      expect(row!.sealedEmail).not.toContain(ASKER);
      expect(JSON.stringify(row!.payload)).not.toContain(ASKER);
    });

    it("omits the email key when none is given", async () => {
      const tenantId = await w.tenant().then((t) => t.id);
      events.length = 0;
      await qa.submitQuestion(tenantId, {
        productId: "prod-1",
        body: "Does it come in blue?",
        authorDisplayName: "Anon",
      });
      expect(events[0]).toBeDefined();
      expect("email" in events[0]!).toBe(false);
    });
  });

  describe("question erasure", () => {
    it("skips the pending delivery and clears its payload and sealed address", async () => {
      const tenantId = await w.tenant().then((t) => t.id);
      await klaviyo(tenantId, false);
      const created = await qa.submitQuestion(tenantId, {
        productId: "prod-1",
        body: "Is it dishwasher safe?",
        authorDisplayName: "Asker",
        email: ASKER,
      });
      const [before] = await deliveries(tenantId);
      expect(before).toMatchObject({ status: "pending", questionId: created.id });
      expect(before!.sealedEmail).not.toBeNull();

      await qa.eraseQaForEmail(tenantId, ASKER);

      const after = await deliveries(tenantId);
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({
        status: "skipped",
        lastError: "erased",
        payload: {},
        sealedEmail: null,
      });
    });
  });

  async function buyerTenant() {
    const tenant = await w.tenant();
    const sealed = encryptTenantText(keyring, tenant.id, "order_pii", BUYER);
    await upsertRequestOrder(w.pool, {
      tenantId: tenant.id,
      orderId: "order-1",
      customerId: "cust-1",
      emailHmac: null,
      emailKeyId: null,
      recipientEmailEnc: sealed.ciphertext,
      recipientEmailEncKeyId: sealed.keyId,
      authorDisplayName: "Sam",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [],
      now: w.clock.now(),
    });
    return tenant.id;
  }

  describe("Klaviyo skips a review unpublished before the send", () => {
    it("skips the event and profile rows with not_published and never calls the transport", async () => {
      const tenantId = await buyerTenant();
      await klaviyo(tenantId, true);
      const { reviewId } = await w.core.submitReview(tenantId, reviewInput());
      await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${reviewId}`);
      await w.pool.query(
        `insert into review_attribute
           (tenant_id, review_id, attribute_key, attribute_label, value_text, created_at)
         values ($1, $2, 'skin_type', 'Skin Type', 'Dry', $3)`,
        [tenantId, reviewId, w.clock.now()],
      );
      expect(
        await svc.enqueueForEvent(tenantId, {
          kind: "review.published",
          reviewId,
          decisionId: `decision-${reviewId}`,
          productId: "prod-1",
          verifiedBuyer: true,
          incentiveDisclosed: false,
          hasMedia: false,
        }),
      ).toEqual({ enqueued: 2 });
      await w.decide(
        tenantId,
        reviewId,
        { action: "unpublish", reason: "confidential", evidence: { kind: "span", quote: "tea" } },
        lead,
        `unpub-${reviewId}`,
      );

      sent.length = 0;
      expect(await svc.dispatchDue(tenantId)).toMatchObject({
        claimed: 2,
        skipped: 2,
        delivered: 0,
      });
      expect(sent).toHaveLength(0);
      const rows = await deliveries(tenantId);
      expect(rows.map((row) => [row.action, row.status, row.lastError])).toEqual([
        ["klaviyo.event", "skipped", "not_published"],
        ["klaviyo.profile", "skipped", "not_published"],
      ]);
    });
  });
});
