// Live PostgreSQL 18 regression coverage for Astra 6.3 deploy-hold findings R1, R2, R3, R5,
// plus two-tenant `reviews_app` forced-RLS verification for migration 0045 tables.
import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createFetchRouter,
  createMemoryTokenCustody,
  Secret,
  shopifyHost,
} from "@archwayai/host-kit";
import { randomSecret, signedWebhook } from "@archwayai/host-kit/testing";
import { CaptureMailProvider, type SendIdempotencyStore } from "@archwayai/sender-port";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { ensureManagedShopifyTenant } from "../../src/api/host-oauth.ts";
import {
  createShopifyShellBridgeHandler,
  REVIEWS_SHOPIFY_SHELL_PREFIX,
  signReviewsShopifyShellRequest,
} from "../../src/api/shopify-shell-bridge.ts";
import { mintCollectionLinkToken } from "../../src/domain/collection-link.ts";
import { emailHmac } from "../../src/domain/email.ts";
import { derivedKeyring, type Keyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { mintSamplingToken } from "../../src/domain/sampling-link.ts";
import { FREE_PRODUCT_DISCLOSURE_TEXT } from "../../src/domain/sampling.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createRemoteMediaImporter } from "../../src/service/catalog-and-media-import.ts";
import { createCheckoutCroService } from "../../src/service/checkout-cro.ts";
import { createCollectionService } from "../../src/service/collection.ts";
import { executeCustomerRedaction } from "../../src/service/customer-redaction.ts";
import { createHostWebhookBridge } from "../../src/service/host-bridge.ts";
import { createImportPictures } from "../../src/service/import-pictures.ts";
import { createImportService } from "../../src/service/importers.ts";
import {
  createInMemoryMediaStorage,
  MEDIA_UPLOAD_INTENT_LEASE_MS,
  reserveMediaUploadIntent,
} from "../../src/service/media-storage.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { createSamplingService, type SamplingService } from "../../src/service/sampling.ts";
import { createPgSendIdempotencyStore } from "../../src/service/sender-stores.ts";
import { CaptureSmsProvider } from "../../src/service/sms-providers.ts";
import { createReviewsWorkerRunner } from "../../src/service/worker-runner.ts";
import { withTenantTransaction, withTransaction } from "../../src/store/db.ts";
import { migrate } from "../../src/store/migrate.ts";
import { clearExpiredRecipientEmails } from "../../src/store/requests.ts";
import { lockTenantRedactionGateExclusive, lockTenantState } from "../../src/store/tenants.ts";
import { reviewsAppPool } from "../support/db.ts";
import { webhookLedgers } from "../support/webhook-ledgers.ts";
import { createWorld, DAY, lead, type World } from "../support/world.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations/", import.meta.url));
const SENDER_SECRET = "astra-hardening-sender-secret-32";
const BASE_URL = "https://reviews.example.com";
const SHELL_SECRET = randomSecret();
const SHOPIFY_WEBHOOK_SECRET = "shpss_astra_hardening_webhook_32";

function minimalJpeg(width = 12): Uint8Array {
  return new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xc0,
    0x00,
    0x0b,
    0x08,
    0x00,
    0x0c,
    0x00,
    width,
    0x01,
    0x01,
    0x11,
    0x00,
    0xff,
    0xda,
    0x00,
    0x08,
    0x01,
    0x01,
    0x00,
    0x00,
    0x3f,
    0x00,
    0xab,
    0xff,
    0xd9,
  ]);
}

function countingSamplingKeyring() {
  const inner = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
  const counter = { samplingPiiKeys: 0 };
  const keyring: Keyring = {
    ...inner,
    tenantKey(tenantId, keyId, purpose, options) {
      if (purpose === "sampling_pii") counter.samplingPiiKeys++;
      return inner.tenantKey(tenantId, keyId, purpose, options);
    },
  };
  return { keyring, counter };
}

function signedShellRequest(action: string, payload: unknown, nowMs: number): Request {
  const pathname = `${REVIEWS_SHOPIFY_SHELL_PREFIX}/${action}`;
  const rawBody = JSON.stringify(payload);
  const timestamp = String(Math.floor(nowMs / 1000));
  const nonce = randomBytes(16).toString("hex");
  const signature = signReviewsShopifyShellRequest(SHELL_SECRET, {
    pathname,
    timestamp,
    nonce,
    rawBody,
  });
  return new Request(`${BASE_URL}${pathname}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-archway-timestamp": timestamp,
      "x-archway-nonce": nonce,
      "x-archway-signature": signature,
    },
    body: rawBody,
  });
}

async function enableSamplingMailPolicy(w: World, tenantId: string): Promise<void> {
  const proposal = {
    schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
    requestPolicy: {
      enabled: true,
      consentMode: "subscribed_only",
      senderName: "Hardening Store",
      senderDomain: "mail.hardening-store.example.com",
      postalAddress: "100 Main St, Austin, TX 78701",
      senderAdapter: "capture",
    },
  } as const;
  await w.core.applyProfile(tenantId, proposal, await w.core.planProfile(tenantId, proposal), lead);
}

describe("Astra 6.3 hardening regressions (R1, R2, R3, R5, 0045 RLS)", () => {
  const adminUrl = inject("pgAdminUrl");
  let w: World;
  let appPool: pg.Pool;

  beforeAll(async () => {
    w = await createWorld();
    appPool = await reviewsAppPool(w.pool);
  });

  afterAll(async () => {
    await appPool?.end();
    await w?.close();
  });

  describe("R1: omitted-email customer redaction recovers HMACs post-retention and survives crashes", () => {
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

    async function seedCustomerFootprint(
      pool: pg.Pool,
      tenantId: string,
      opts: {
        readonly orderId: string;
        readonly customerId: string;
        readonly email: string;
        readonly expireCiphertext: boolean;
      },
    ) {
      const core = createReviewCore({ pool, clock: w.clock, keyring });
      const mail = new CaptureMailProvider();
      const requests = createRequestService({
        pool,
        clock: w.clock,
        keyring,
        core,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const cro = createCheckoutCroService({
        pool,
        clock: w.clock,
        core,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const qaAndAi = createQaAndAiService({ pool, clock: w.clock, keyring });
      const sampling = createSamplingService({
        pool,
        clock: w.clock,
        keyring,
        core,
        sender: requests.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });

      await requests.recordOrderCreated(tenantId, {
        orderId: opts.orderId,
        customerId: opts.customerId,
        email: opts.email,
        displayName: "Target Buyer",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-1", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });
      await requests.handleFulfillmentDelivered(tenantId, opts.orderId);

      // Unrelated customer control in the same tenant (must remain untouched).
      const controlEmail = `control-${opts.orderId}@example.com`;
      await requests.recordOrderCreated(tenantId, {
        orderId: `${opts.orderId}-other`,
        customerId: `${opts.customerId}-other`,
        email: controlEmail,
        displayName: "Control Buyer",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-2", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });

      // Sampling roster rows for target and control buyers.
      const draft = await sampling.createCampaign(tenantId, {
        name: `Campaign-${opts.orderId}`,
        productIds: ["prod-r1"],
        disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
        inviteDelayDays: 1,
      });
      const campaign = await sampling.transition(tenantId, draft.id, "activate");
      await sampling.enrollRecipients(tenantId, campaign.id, [
        { email: opts.email, productId: "prod-r1" },
        { email: controlEmail, productId: "prod-r1" },
      ]);

      // Email-only review (no customerId, no orderId) — linked ONLY by author_email_hmac.
      const emailOnlyReview = await core.submitReview(tenantId, {
        subject: { kind: "product", productId: "prod-r1" },
        author: { displayName: "Target Buyer", email: opts.email },
        content: { title: "Email only", body: "Linked by email HMAC only.", rating: 5 },
      });
      const controlReview = await core.submitReview(tenantId, {
        subject: { kind: "product", productId: "prod-r1" },
        author: { displayName: "Control Buyer", email: controlEmail },
        content: { title: "Control", body: "Must stay intact.", rating: 5 },
      });

      // Email-only Q&A question — linked ONLY by asker_email_hmac.
      const emailOnlyQuestion = await qaAndAi.submitQuestion(tenantId, {
        productId: "prod-r1",
        authorDisplayName: "Target Buyer",
        email: opts.email,
        body: "Is this mug dishwasher safe?",
      });
      const controlQuestion = await qaAndAi.submitQuestion(tenantId, {
        productId: "prod-r1",
        authorDisplayName: "Control Buyer",
        email: controlEmail,
        body: "Does this come in blue?",
      });

      if (opts.expireCiphertext) {
        // Advance past 365-day hard contact ciphertext retention so recipient_email_enc is cleared
        // even without sending, while email_hmac remains on review_request_order and request.
        w.clock.advance(370 * DAY);
        const cleared = await withTenantTransaction(pool, tenantId, (db) =>
          clearExpiredRecipientEmails(db, tenantId, w.clock.now(), 100),
        );
        expect(cleared).toBeGreaterThanOrEqual(1);
        const enc = await withTenantTransaction(pool, tenantId, (db) =>
          db.query<{ enc: string | null; hmac: string | null }>(
            `select recipient_email_enc as enc, email_hmac as hmac
             from review_request_order where tenant_id = $1 and order_id = $2`,
            [tenantId, opts.orderId],
          ),
        );
        expect(enc.rows[0]?.enc).toBeNull();
        expect(enc.rows[0]?.hmac).toBe(emailHmac(keyring, tenantId, opts.email).hmac);
      }

      return {
        core,
        requests,
        cro,
        qaAndAi,
        sampling,
        campaignId: campaign.id,
        controlEmail,
        emailOnlyReviewId: emailOnlyReview.reviewId,
        controlReviewId: controlReview.reviewId,
        emailOnlyQuestionId: emailOnlyQuestion.id,
        controlQuestionId: controlQuestion.id,
      };
    }

    it("deletes sampling recipients, email-only reviews/Q&A, and writes erasure-locked suppression via Shopify Shell Bridge after ciphertext expiration", async () => {
      const shopDomain = `r1-shell-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(100_000 + Math.floor(Math.random() * 800_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();

      const targetEmail = "r1-shell-buyer@example.com";
      const targetHmac = emailHmac(keyring, tenantId!, targetEmail).hmac;
      const seeded = await seedCustomerFootprint(appPool, tenantId!, {
        orderId: "ord-r1-shell-1",
        customerId: "81001",
        email: targetEmail,
        expireCiphertext: true,
      });

      const handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core: seeded.core,
        requests: seeded.requests,
        cro: seeded.cro,
        qaAndAi: seeded.qaAndAi,
        sampling: seeded.sampling,
      });

      // Omitted email in customers/redact payload!
      const res = await handler(
        signedShellRequest(
          "redact-customer",
          {
            shopDomain,
            shopId,
            customerId: "gid://shopify/Customer/81001",
            ordersToRedact: ["ord-r1-shell-1"],
          },
          w.clock.now().getTime(),
        ),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ status: "redacted", tenantId, erasedReviews: 1 });

      // Target sampling recipient removed by recovered email HMAC; control recipient preserved!
      const recipients = await seeded.sampling.listRecipients(tenantId!, seeded.campaignId);
      expect(recipients).toHaveLength(1);
      const remainingHmacs = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{ hmac: string }>(
          "select email_hmac as hmac from sampling_recipient where tenant_id = $1",
          [tenantId],
        ),
      );
      expect(remainingHmacs.rows.map((r) => r.hmac)).toEqual([
        emailHmac(keyring, tenantId!, seeded.controlEmail).hmac,
      ]);

      // Email-only review & Q&A erased; control review & Q&A preserved!
      const reviews = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{ id: string; state: string; scrubbed: boolean }>(
          `select id, state::text, scrubbed_at is not null as scrubbed
           from review where tenant_id = $1`,
          [tenantId],
        ),
      );
      expect(reviews.rows.find((r) => r.id === seeded.emailOnlyReviewId)).toEqual({
        id: seeded.emailOnlyReviewId,
        state: "erased",
        scrubbed: true,
      });
      expect(reviews.rows.find((r) => r.id === seeded.controlReviewId)?.state).not.toBe("erased");

      const questions = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{ id: string; state: string }>(
          `select id, state::text from product_question where tenant_id = $1`,
          [tenantId],
        ),
      );
      expect(questions.rows.find((q) => q.id === seeded.emailOnlyQuestionId)?.state).toBe("erased");
      expect(questions.rows.find((q) => q.id === seeded.controlQuestionId)?.state).not.toBe(
        "erased",
      );

      // Erasure-locked suppression persisted for the recovered HMAC!
      const suppressions = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{ emailHmac: string | null; erasureLocked: boolean }>(
          `select email_hmac as "emailHmac", erasure_locked as "erasureLocked"
           from suppression where tenant_id = $1 and email_hmac = $2`,
          [tenantId, targetHmac],
        ),
      );
      expect(suppressions.rows).toEqual([{ emailHmac: targetHmac, erasureLocked: true }]);

      // Durable redaction job completed and scrubbed of ALL PII (including raw customer_id).
      const jobs = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{
          completed: boolean;
          customerId: string | null;
          emailsEnc: string | null;
          emailHmacs: unknown;
          orderIds: string[];
          reviewIds: string[];
        }>(
          `select completed_at is not null as completed, customer_id as "customerId",
             emails_enc as "emailsEnc", email_hmacs as "emailHmacs",
             order_ids as "orderIds", review_ids as "reviewIds"
           from customer_redaction_job where tenant_id = $1`,
          [tenantId],
        ),
      );
      expect(jobs.rows).toEqual([
        {
          completed: true,
          customerId: null,
          emailsEnc: null,
          emailHmacs: [],
          orderIds: [],
          reviewIds: [],
        },
      ]);
    });

    it("deletes sampling recipients and email-only content via Host Webhook Bridge after ciphertext expiration", async () => {
      const shopDomain = `r1-host-${randomBytes(4).toString("hex")}.myshopify.com`;
      const { id: tenantId } = await w.tenant(shopDomain);
      const targetEmail = "r1-host-buyer@example.com";
      const seeded = await seedCustomerFootprint(w.pool, tenantId, {
        orderId: "ord-r1-host-1",
        customerId: "82002",
        email: targetEmail,
        expireCiphertext: true,
      });

      const host = shopifyHost({
        clientId: "cid-r1",
        clientSecret: new Secret(SHOPIFY_WEBHOOK_SECRET),
        scopes: ["read_orders"],
        appOrigin: BASE_URL,
        router: createFetchRouter(),
      });
      const ledgers = webhookLedgers(w);
      const bridge = createHostWebhookBridge({
        host,
        pool: w.pool,
        clock: w.clock,
        core: seeded.core,
        requests: seeded.requests,
        cro: seeded.cro,
        qaAndAi: seeded.qaAndAi,
        sampling: seeded.sampling,
        custody: createMemoryTokenCustody(),
        deliveries: ledgers.deliveries,
        replays: ledgers.replays,
      });

      const signed = signedWebhook({
        secret: SHOPIFY_WEBHOOK_SECRET,
        topic: "customers/redact",
        shopDomain,
        webhookId: randomUUID(),
        body: {
          shop_id: 42002,
          shop_domain: shopDomain,
          customer: { id: 82002 },
          orders_to_redact: [82002],
        },
      });
      const res = await bridge.receive({ rawBody: signed.body, headers: signed.headers });
      expect(res.status).toBe(200);

      // Sampling recipient for target deleted; control preserved.
      const remainingHmacs = await withTenantTransaction(w.pool, tenantId, (db) =>
        db.query<{ hmac: string }>(
          "select email_hmac as hmac from sampling_recipient where tenant_id = $1",
          [tenantId],
        ),
      );
      expect(remainingHmacs.rows.map((r) => r.hmac)).toEqual([
        emailHmac(keyring, tenantId, seeded.controlEmail).hmac,
      ]);

      const reviewState = await withTenantTransaction(w.pool, tenantId, (db) =>
        db.query<{ state: string }>(
          "select state::text from review where tenant_id = $1 and id = $2",
          [tenantId, seeded.emailOnlyReviewId],
        ),
      );
      expect(reviewState.rows[0]?.state).toBe("erased");
    });

    it("recovers persisted emails and HMACs after a crash following request scrubbing and completes deletion on retry", async () => {
      const shopDomain = `r1-crash-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(200_000 + Math.floor(Math.random() * 700_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();

      const targetEmail = "r1-crash-buyer@example.com";
      const seeded = await seedCustomerFootprint(appPool, tenantId!, {
        orderId: "ord-r1-crash-1",
        customerId: "83003",
        email: targetEmail,
        expireCiphertext: false,
      });

      let failOnce = true;
      const flakySampling: Pick<SamplingService, "eraseForEmails"> = {
        async eraseForEmails(tid, emails, extraEmailHmacs) {
          if (failOnce) {
            failOnce = false;
            throw new Error("simulated crash after request scrub");
          }
          return seeded.sampling.eraseForEmails(tid, emails, extraEmailHmacs);
        },
      };

      const handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core: seeded.core,
        requests: seeded.requests,
        cro: seeded.cro,
        qaAndAi: seeded.qaAndAi,
        sampling: flakySampling,
      });

      const body = {
        shopDomain,
        shopId,
        customerId: "gid://shopify/Customer/83003",
        ordersToRedact: ["ord-r1-crash-1"],
      };

      // Attempt 1 crashes AFTER handleCustomerRedact has scrubbed review_request_order/request.
      await expect(
        handler(signedShellRequest("redact-customer", body, w.clock.now().getTime())),
      ).rejects.toThrow("simulated crash after request scrub");

      // Source linkage in review_request_order is already gone!
      const scrubbedOrder = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{ customerId: string | null; emailHmac: string | null; enc: string | null }>(
          `select customer_id as "customerId", email_hmac as "emailHmac",
             recipient_email_enc as enc
           from review_request_order where tenant_id = $1 and order_id = $2`,
          [tenantId, "ord-r1-crash-1"],
        ),
      );
      expect(scrubbedOrder.rows[0]).toEqual({ customerId: null, emailHmac: null, enc: null });

      // Durable open job survived, and sampling recipient has NOT been deleted yet.
      const openJob = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{ completed: boolean; hasEnc: boolean }>(
          `select completed_at is not null as completed, emails_enc is not null as "hasEnc"
           from customer_redaction_job where tenant_id = $1 and customer_id = $2`,
          [tenantId, "83003"],
        ),
      );
      expect(openJob.rows).toEqual([{ completed: false, hasEnc: true }]);
      expect(await seeded.sampling.listRecipients(tenantId!, seeded.campaignId)).toHaveLength(2);

      // Attempt 2 retries with omitted email; durable job drives sampling deletion to completion.
      const retryRes = await handler(
        signedShellRequest("redact-customer", body, w.clock.now().getTime()),
      );
      expect(retryRes.status).toBe(200);

      const remainingHmacs = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{ hmac: string }>(
          "select email_hmac as hmac from sampling_recipient where tenant_id = $1",
          [tenantId],
        ),
      );
      expect(remainingHmacs.rows.map((r) => r.hmac)).toEqual([
        emailHmac(keyring, tenantId!, seeded.controlEmail).hmac,
      ]);

      const closedJob = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{
          completed: boolean;
          customerId: string | null;
          emailsEnc: string | null;
          emailHmacs: unknown;
        }>(
          `select completed_at is not null as completed, customer_id as "customerId",
             emails_enc as "emailsEnc", email_hmacs as "emailHmacs"
           from customer_redaction_job where tenant_id = $1`,
          [tenantId],
        ),
      );
      expect(closedJob.rows).toEqual([
        { completed: true, customerId: null, emailsEnc: null, emailHmacs: [] },
      ]);
    });

    it("W1B-P1-03: CAS completion detects concurrent scope enlargement by another worker, erases scope B, and clears customer_id", async () => {
      const { id: tenantId } = await w.tenant("w1b-p1-03-overlap.myshopify.com");
      const core = createReviewCore({ pool: w.pool, clock: w.clock, keyring });
      const mail = new CaptureMailProvider();
      const requests = createRequestService({
        pool: w.pool,
        clock: w.clock,
        keyring,
        core,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const cro = createCheckoutCroService({
        pool: w.pool,
        clock: w.clock,
        core,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const sampling = createSamplingService({
        pool: w.pool,
        clock: w.clock,
        keyring,
        core,
        sender: requests.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });

      const customerId = "84004";
      const emailA = "scope-a@example.com";
      const emailB = "scope-b@example.com";
      const controlEmail = "scope-control@example.com";

      // Seed order A (initially visible to Worker A) and sampling rows for A, B, and control.
      await requests.recordOrderCreated(tenantId, {
        orderId: "ord-scope-a",
        customerId,
        email: emailA,
        displayName: "Buyer A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });

      const draft = await sampling.createCampaign(tenantId, {
        name: "Overlap Campaign",
        productIds: ["prod-r1"],
        disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
        inviteDelayDays: 1,
      });
      const campaign = await sampling.transition(tenantId, draft.id, "activate");
      await sampling.enrollRecipients(tenantId, campaign.id, [
        { email: emailA, productId: "prod-r1" },
        { email: emailB, productId: "prod-r1" },
        { email: controlEmail, productId: "prod-r1" },
      ]);

      // Worker A starts with scope A (revision 1). Right before Worker A erases sampling A,
      // order B arrives, Worker B merges scope B into the same open job (revision -> 2), scrubs
      // BOTH orders A and B, and crashes BEFORE erasing sampling B.
      let workerBTriggered = false;
      const workerASampling: Pick<SamplingService, "eraseForEmails"> = {
        async eraseForEmails(tid, emails, extraEmailHmacs) {
          if (!workerBTriggered) {
            workerBTriggered = true;
            await requests.recordOrderCreated(tenantId, {
              orderId: "ord-scope-b",
              customerId,
              email: emailB,
              displayName: "Buyer B",
              hasMarketingConsent: true,
              isTestOrder: false,
              items: [{ lineItemId: "li-b", productId: "prod-r1", title: "Mug", imageUrl: null }],
            });
            const crashingSampling: Pick<SamplingService, "eraseForEmails"> = {
              async eraseForEmails() {
                throw new Error("worker B crashed after scrubbing sources A and B");
              },
            };
            await expect(
              executeCustomerRedaction(
                { pool: w.pool, clock: w.clock, core, requests, cro, sampling: crashingSampling },
                {
                  tenantId,
                  customerId,
                  email: null,
                  ordersToRedact: ["ord-scope-a", "ord-scope-b"],
                },
              ),
            ).rejects.toThrow("worker B crashed after scrubbing sources A and B");
          }
          return sampling.eraseForEmails(tid, emails, extraEmailHmacs);
        },
      };

      // Worker A's first pass completes scope A, hits CAS revision mismatch on completion,
      // reloads scope A∪B from the open job, erases sampling B, and only then completes & scrubs!
      await executeCustomerRedaction(
        { pool: w.pool, clock: w.clock, core, requests, cro, sampling: workerASampling },
        { tenantId, customerId, email: null, ordersToRedact: ["ord-scope-a"] },
      );

      expect(workerBTriggered).toBe(true);

      // Both scope A and scope B sampling rows are gone; only unrelated control survives!
      const remainingHmacs = await withTenantTransaction(w.pool, tenantId, (db) =>
        db.query<{ hmac: string }>(
          "select email_hmac as hmac from sampling_recipient where tenant_id = $1",
          [tenantId],
        ),
      );
      expect(remainingHmacs.rows.map((r) => r.hmac)).toEqual([
        emailHmac(keyring, tenantId, controlEmail).hmac,
      ]);

      // Completed job retains zero PII, including customer_id = null.
      const jobRows = await withTenantTransaction(w.pool, tenantId, (db) =>
        db.query<{
          completed: boolean;
          customerId: string | null;
          emailsEnc: string | null;
          emailHmacs: unknown;
          orderIds: string[];
          reviewIds: string[];
        }>(
          `select completed_at is not null as completed, customer_id as "customerId",
             emails_enc as "emailsEnc", email_hmacs as "emailHmacs",
             order_ids as "orderIds", review_ids as "reviewIds"
           from customer_redaction_job where tenant_id = $1`,
          [tenantId],
        ),
      );
      expect(jobRows.rows).toEqual([
        {
          completed: true,
          customerId: null,
          emailsEnc: null,
          emailHmacs: [],
          orderIds: [],
          reviewIds: [],
        },
      ]);
    });

    it("FINAL-P1-01: late-arriving order B between beginCustomerRedactionJob and handleCustomerRedact is captured before scrub under reviews_app and delivers 0 sampling invites", async () => {
      const shopDomain = `final-p1-01-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(300_000 + Math.floor(Math.random() * 600_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const core = createReviewCore({ pool: appPool, clock: w.clock, keyring });
      const mail = new CaptureMailProvider();
      const requests = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const cro = createCheckoutCroService({
        pool: appPool,
        clock: w.clock,
        core,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const qaAndAi = createQaAndAiService({ pool: appPool, clock: w.clock, keyring });
      const sampling = createSamplingService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        sender: requests.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });

      const customerId = "85005";
      const emailA = "late-a@example.com";
      const emailB = "late-b@example.com";
      const controlEmail = "late-ctrl@example.com";

      // 1. Enroll & ship sampling recipients A, B, and unrelated control.
      const draft = await sampling.createCampaign(tenantId!, {
        name: "FINAL-P1-01 Sampling",
        productIds: ["prod-r1"],
        disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
        inviteDelayDays: 1,
      });
      const campaign = await sampling.transition(tenantId!, draft.id, "activate");
      await sampling.enrollRecipients(tenantId!, campaign.id, [
        { email: emailA, productId: "prod-r1" },
        { email: emailB, productId: "prod-r1" },
        { email: controlEmail, productId: "prod-r1" },
      ]);
      const enrolled = await sampling.listRecipients(tenantId!, campaign.id);
      await sampling.markShipped(
        tenantId!,
        campaign.id,
        enrolled.map((r) => r.id),
      );

      // 2. Record order A for customer 85005 with email A.
      await requests.recordOrderCreated(tenantId!, {
        orderId: "ord-late-a",
        customerId,
        email: emailA,
        displayName: "Buyer A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });

      // 3-5. Intercept immediately after beginCustomerRedactionJob persists scope A and commit
      // late order B for the same customer using a DIFFERENT email (email B)!
      let lateOrderCommitted = false;
      const wrappedRequests: typeof requests = {
        ...requests,
        async beginCustomerRedactionJob(tid, input) {
          const scope = await requests.beginCustomerRedactionJob(tid, input);
          if (!lateOrderCommitted) {
            lateOrderCommitted = true;
            await requests.recordOrderCreated(tenantId!, {
              orderId: "ord-late-b",
              customerId,
              email: emailB,
              displayName: "Buyer B",
              hasMarketingConsent: true,
              isTestOrder: false,
              items: [{ lineItemId: "li-b", productId: "prod-r1", title: "Mug", imageUrl: null }],
            });
          }
          return scope;
        },
      };

      const handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core,
        requests: wrappedRequests,
        cro,
        qaAndAi,
        sampling,
      });

      const payload = {
        shopDomain,
        shopId,
        customerId: `gid://shopify/Customer/${customerId}`,
        ordersToRedact: ["ord-late-a", "ord-late-b"],
      };

      // 6. Execute omitted-email redaction (and repeat retry) via signed Shopify Shell Bridge.
      const res1 = await handler(
        signedShellRequest("redact-customer", payload, w.clock.now().getTime()),
      );
      expect(res1.status).toBe(200);
      expect(lateOrderCommitted).toBe(true);

      const res2 = await handler(
        signedShellRequest("redact-customer", payload, w.clock.now().getTime()),
      );
      expect(res2.status).toBe(200);

      // 7. Advance clock and dispatch due sampling invitations: ZERO target recipients remain
      // and ZERO invitations go to email A or email B!
      w.clock.advance(2 * DAY);
      const dispatch = await sampling.dispatchDueInvites(tenantId!, 10);
      expect(dispatch).toMatchObject({ claimed: 1, invited: 1, failed: 0 });
      expect(mail.sent.map((m) => m.toEmail)).toEqual([controlEmail]);

      const remainingHmacs = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{ hmac: string }>(
          "select email_hmac as hmac from sampling_recipient where tenant_id = $1",
          [tenantId],
        ),
      );
      expect(remainingHmacs.rows.map((r) => r.hmac)).toEqual([
        emailHmac(keyring, tenantId!, controlEmail).hmac,
      ]);

      // Both order A and order B are scrubbed and BOTH email A & email B have erasure_locked suppressions.
      const suppressions = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{ hmac: string | null; locked: boolean }>(
          `select email_hmac as hmac, erasure_locked as locked
           from suppression where tenant_id = $1 and erasure_locked = true`,
          [tenantId],
        ),
      );
      const lockedHmacs = new Set(suppressions.rows.map((r) => r.hmac));
      expect(lockedHmacs.has(emailHmac(keyring, tenantId!, emailA).hmac)).toBe(true);
      expect(lockedHmacs.has(emailHmac(keyring, tenantId!, emailB).hmac)).toBe(true);
    });

    it("FINAL-P1-01: crash right after handleCustomerRedact scrubs late order B still preserves email B in customer_redaction_job so retry deletes sampling B", async () => {
      const shopDomain = `final-p1-01-crash-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const core = createReviewCore({ pool: appPool, clock: w.clock, keyring });
      const mail = new CaptureMailProvider();
      const requests = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const cro = createCheckoutCroService({
        pool: appPool,
        clock: w.clock,
        core,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const sampling = createSamplingService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        sender: requests.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });

      const customerId = "85006";
      const emailA = "late-crash-a@example.com";
      const emailB = "late-crash-b@example.com";

      const draft = await sampling.createCampaign(tenantId!, {
        name: "FINAL-P1-01 Crash Sampling",
        productIds: ["prod-r1"],
        disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
        inviteDelayDays: 1,
      });
      const campaign = await sampling.transition(tenantId!, draft.id, "activate");
      await sampling.enrollRecipients(tenantId!, campaign.id, [
        { email: emailA, productId: "prod-r1" },
        { email: emailB, productId: "prod-r1" },
      ]);
      const enrolled = await sampling.listRecipients(tenantId!, campaign.id);
      await sampling.markShipped(
        tenantId!,
        campaign.id,
        enrolled.map((r) => r.id),
      );

      await requests.recordOrderCreated(tenantId!, {
        orderId: "ord-lc-a",
        customerId,
        email: emailA,
        displayName: "Buyer A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });

      let lateOrderCommitted = false;
      const wrappedRequests: typeof requests = {
        ...requests,
        async beginCustomerRedactionJob(tid, input) {
          const scope = await requests.beginCustomerRedactionJob(tid, input);
          if (!lateOrderCommitted) {
            lateOrderCommitted = true;
            await requests.recordOrderCreated(tenantId!, {
              orderId: "ord-lc-b",
              customerId,
              email: emailB,
              displayName: "Buyer B",
              hasMarketingConsent: true,
              isTestOrder: false,
              items: [{ lineItemId: "li-b", productId: "prod-r1", title: "Mug", imageUrl: null }],
            });
          }
          return scope;
        },
      };

      let crashOnce = true;
      const crashingSampling: Pick<SamplingService, "eraseForEmails"> = {
        async eraseForEmails(tid, emails, extraEmailHmacs) {
          if (crashOnce) {
            crashOnce = false;
            throw new Error("crashed right after handleCustomerRedact scrubbed late order B");
          }
          return sampling.eraseForEmails(tid, emails, extraEmailHmacs);
        },
      };

      const handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core,
        requests: wrappedRequests,
        cro,
        sampling: crashingSampling,
      });

      const payload = {
        shopDomain,
        shopId,
        customerId: `gid://shopify/Customer/${customerId}`,
        ordersToRedact: ["ord-lc-a", "ord-lc-b"],
      };

      // Attempt 1 captures late order B into customer_redaction_job, scrubs BOTH orders A & B,
      // and crashes before sampling.eraseForEmails runs.
      await expect(
        handler(signedShellRequest("redact-customer", payload, w.clock.now().getTime())),
      ).rejects.toThrow("crashed right after handleCustomerRedact scrubbed late order B");

      // Source rows for BOTH orders A & B are already scrubbed!
      const scrubbed = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{ orderId: string; emailHmac: string | null }>(
          `select order_id as "orderId", email_hmac as "emailHmac"
           from review_request_order where tenant_id = $1 order by order_id`,
          [tenantId],
        ),
      );
      expect(scrubbed.rows).toEqual([
        { orderId: "ord-lc-a", emailHmac: null },
        { orderId: "ord-lc-b", emailHmac: null },
      ]);

      // Retry with omitted email recovers email B from the open customer_redaction_job and deletes
      // BOTH sampling recipients!
      const retryRes = await handler(
        signedShellRequest("redact-customer", payload, w.clock.now().getTime()),
      );
      expect(retryRes.status).toBe(200);

      w.clock.advance(2 * DAY);
      const dispatch = await sampling.dispatchDueInvites(tenantId!, 10);
      expect(dispatch).toMatchObject({ claimed: 0, invited: 0, failed: 0 });
      expect(mail.sent).toHaveLength(0);
    });

    it("FINAL-P1-01: late-arriving review carrying a new email HMAC between beginCustomerRedactionJob and eraseReviewsForCustomer still erases sampling before finalization", async () => {
      const { id: tenantId } = await w.tenant("final-p1-01-late-review.myshopify.com");
      await enableSamplingMailPolicy(w, tenantId);
      const core = createReviewCore({ pool: w.pool, clock: w.clock, keyring });
      const mail = new CaptureMailProvider();
      const requests = createRequestService({
        pool: w.pool,
        clock: w.clock,
        keyring,
        core,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const cro = createCheckoutCroService({
        pool: w.pool,
        clock: w.clock,
        core,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const sampling = createSamplingService({
        pool: w.pool,
        clock: w.clock,
        keyring,
        core,
        sender: requests.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });

      const customerId = "85007";
      const emailC = "late-review-c@example.com";

      const draft = await sampling.createCampaign(tenantId, {
        name: "Late Review Sampling",
        productIds: ["prod-r1"],
        disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
        inviteDelayDays: 1,
      });
      const campaign = await sampling.transition(tenantId, draft.id, "activate");
      await sampling.enrollRecipients(tenantId, campaign.id, [
        { email: emailC, productId: "prod-r1" },
      ]);
      const [row] = await sampling.listRecipients(tenantId, campaign.id);
      await sampling.markShipped(tenantId, campaign.id, [row!.id]);

      let lateReviewSubmitted = false;
      const wrappedRequests: typeof requests = {
        ...requests,
        async beginCustomerRedactionJob(tid, input) {
          const scope = await requests.beginCustomerRedactionJob(tid, input);
          if (!lateReviewSubmitted) {
            lateReviewSubmitted = true;
            await core.submitReview(tenantId, {
              subject: { kind: "product", productId: "prod-r1" },
              author: { customerId, displayName: "Late Reviewer", email: emailC },
              content: { title: "Late", body: "Submitted mid-redaction.", rating: 5 },
            });
          }
          return scope;
        },
      };

      await executeCustomerRedaction(
        { pool: w.pool, clock: w.clock, core, requests: wrappedRequests, cro, sampling },
        { tenantId, customerId, email: null, ordersToRedact: [] },
      );

      expect(lateReviewSubmitted).toBe(true);
      w.clock.advance(2 * DAY);
      const dispatch = await sampling.dispatchDueInvites(tenantId, 10);
      expect(dispatch).toMatchObject({ claimed: 0, invited: 0, failed: 0 });
      expect(mail.sent).toHaveLength(0);
    });

    it("SIGNOFF-P1-01: background worker runTick right after eraseReviewsForCustomer cannot scrub late review C before recovery or let C receive a sampling invite (reviews_app)", async () => {
      const shopDomain = `signoff-p1-01-worker-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const core = createReviewCore({ pool: appPool, clock: w.clock, keyring });
      const mail = new CaptureMailProvider();
      const requests = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const cro = createCheckoutCroService({
        pool: appPool,
        clock: w.clock,
        core,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const qaAndAi = createQaAndAiService({ pool: appPool, clock: w.clock, keyring });
      const sampling = createSamplingService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        sender: requests.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });
      let workerFinalizedForTenant = 0;
      const workerCore: typeof core = {
        ...core,
        async finalizePendingErasures(tid, limit, options) {
          const res = await core.finalizePendingErasures(tid, limit, options);
          if (tid === tenantId) workerFinalizedForTenant++;
          return res;
        },
      };
      const worker = createReviewsWorkerRunner({
        pool: appPool,
        clock: w.clock,
        core: workerCore,
        cro,
        requests: null,
      });

      const customerId = "85011";
      const emailC = "signoff-late-c@example.com";
      const controlEmail = "signoff-ctrl-c@example.com";

      const draft = await sampling.createCampaign(tenantId!, {
        name: "SIGNOFF-P1-01 Worker Race",
        productIds: ["prod-r1"],
        disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
        inviteDelayDays: 1,
      });
      const campaign = await sampling.transition(tenantId!, draft.id, "activate");
      await sampling.enrollRecipients(tenantId!, campaign.id, [
        { email: emailC, productId: "prod-r1" },
        { email: controlEmail, productId: "prod-r1" },
      ]);
      const enrolled = await sampling.listRecipients(tenantId!, campaign.id);
      await sampling.markShipped(
        tenantId!,
        campaign.id,
        enrolled.map((r) => r.id),
      );

      let lateReviewId = "";
      let lateReviewSubmitted = false;
      let workerRanMidPass = false;
      let scrubbedRightAfterWorker: Date | null = null;
      let persistedHmacsRightAfterErase: string[] = [];

      const wrappedRequests: typeof requests = {
        ...requests,
        async beginCustomerRedactionJob(tid, input) {
          const scope = await requests.beginCustomerRedactionJob(tid, input);
          if (!lateReviewSubmitted) {
            lateReviewSubmitted = true;
            const submitted = await core.submitReview(tenantId!, {
              subject: { kind: "product", productId: "prod-r1" },
              author: { customerId, displayName: "Late Reviewer C", email: emailC },
              content: { title: "Late C", body: "Submitted right after job start.", rating: 5 },
            });
            lateReviewId = submitted.reviewId;
          }
          return scope;
        },
      };

      const wrappedCore: typeof core = {
        ...core,
        async eraseReviewsForCustomer(tid, cid, options) {
          const erased = await core.eraseReviewsForCustomer(tid, cid, options);
          if (!workerRanMidPass && erased.length > 0) {
            workerRanMidPass = true;
            // Verify C's email HMAC was ALREADY persisted atomically into customer_redaction_job!
            const jobRow = await withTenantTransaction(appPool, tenantId!, (db) =>
              db.query<{ emailHmacs: { hmac: string }[] }>(
                `select email_hmacs as "emailHmacs" from customer_redaction_job
                 where tenant_id = $1 and completed_at is null`,
                [tenantId],
              ),
            );
            persistedHmacsRightAfterErase = (jobRow.rows[0]?.emailHmacs ?? []).map((e) => e.hmac);

            // Run the REAL background worker until it reaches our tenant and invokes finalizePendingErasures!
            // Even though the worker can now immediately finalize & scrub review C (so unrelated
            // customers are never blocked — FINAL2-P1-02), C's email HMAC was ALREADY persisted
            // atomically in customer_redaction_job BEFORE state = 'erased' committed!
            for (let i = 0; i < 10 && workerFinalizedForTenant === 0; i++) {
              const tick = await worker.runTick();
              expect(tick.errors).toBe(0);
            }
            expect(workerFinalizedForTenant).toBeGreaterThan(0);

            const reviewState = await withTenantTransaction(appPool, tenantId!, (db) =>
              db.query<{ scrubbedAt: Date | null }>(
                `select scrubbed_at as "scrubbedAt" from review
                 where tenant_id = $1 and id = $2`,
                [tenantId, lateReviewId],
              ),
            );
            scrubbedRightAfterWorker = reviewState.rows[0]?.scrubbedAt ?? null;
          }
          return erased;
        },
      };

      const handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core: wrappedCore,
        requests: wrappedRequests,
        cro,
        qaAndAi,
        sampling,
      });

      const payload = {
        shopDomain,
        shopId,
        customerId: `gid://shopify/Customer/${customerId}`,
        ordersToRedact: [],
      };

      const res1 = await handler(
        signedShellRequest("redact-customer", payload, w.clock.now().getTime()),
      );
      expect(res1.status).toBe(200);
      expect(workerRanMidPass).toBe(true);
      expect(scrubbedRightAfterWorker).not.toBeNull();
      expect(persistedHmacsRightAfterErase).toContain(emailHmac(keyring, tenantId!, emailC).hmac);

      const res2 = await handler(
        signedShellRequest("redact-customer", payload, w.clock.now().getTime()),
      );
      expect(res2.status).toBe(200);

      // Review C is now finalized and scrubbed, and C's sampling recipient is completely gone.
      const finalReview = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{ state: string; scrubbedAt: Date | null; emailHmac: string | null }>(
          `select state, scrubbed_at as "scrubbedAt", author_email_hmac as "emailHmac"
           from review where tenant_id = $1 and id = $2`,
          [tenantId, lateReviewId],
        ),
      );
      expect(finalReview.rows[0]?.state).toBe("erased");
      expect(finalReview.rows[0]?.scrubbedAt).not.toBeNull();
      expect(finalReview.rows[0]?.emailHmac).toBeNull();

      w.clock.advance(2 * DAY);
      const dispatch = await sampling.dispatchDueInvites(tenantId!, 10);
      expect(dispatch).toMatchObject({ claimed: 1, invited: 1, failed: 0 });
      expect(mail.sent.map((m) => m.toEmail)).toEqual([controlEmail]);

      const remaining = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{ hmac: string }>(
          "select email_hmac as hmac from sampling_recipient where tenant_id = $1",
          [tenantId],
        ),
      );
      expect(remaining.rows.map((r) => r.hmac)).toEqual([
        emailHmac(keyring, tenantId!, controlEmail).hmac,
      ]);
    });

    it("SIGNOFF-P1-01 (order-only/collection-link variant): background worker after eraseReviewsForOrders cannot destroy C's email linkage before sampling erasure", async () => {
      const shopDomain = `signoff-p1-01-link-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const core = createReviewCore({ pool: appPool, clock: w.clock, keyring });
      const mail = new CaptureMailProvider();
      const requests = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const cro = createCheckoutCroService({
        pool: appPool,
        clock: w.clock,
        core,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const sampling = createSamplingService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        sender: requests.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });
      let workerFinalizedForTenant = 0;
      const workerCore: typeof core = {
        ...core,
        async finalizePendingErasures(tid, limit, options) {
          const res = await core.finalizePendingErasures(tid, limit, options);
          if (tid === tenantId) workerFinalizedForTenant++;
          return res;
        },
      };
      const worker = createReviewsWorkerRunner({
        pool: appPool,
        clock: w.clock,
        core: workerCore,
        cro,
        requests: null,
      });

      const customerId = "85012";
      const emailA = "signoff-link-a@example.com";
      const emailC = "signoff-link-c@example.com";
      const controlEmail = "signoff-link-ctrl@example.com";

      const draft = await sampling.createCampaign(tenantId!, {
        name: "SIGNOFF-P1-01 Link Variant",
        productIds: ["prod-r1"],
        disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
        inviteDelayDays: 1,
      });
      const campaign = await sampling.transition(tenantId!, draft.id, "activate");
      await sampling.enrollRecipients(tenantId!, campaign.id, [
        { email: emailC, productId: "prod-r1" },
        { email: controlEmail, productId: "prod-r1" },
      ]);
      const enrolled = await sampling.listRecipients(tenantId!, campaign.id);
      await sampling.markShipped(
        tenantId!,
        campaign.id,
        enrolled.map((r) => r.id),
      );

      // Order is created with email A; later, a collection-link review on `ord-link-1` arrives
      // with an unrelated email C (no authorCustomerId), so email C is matched solely via orderId
      // inside `eraseReviewsForOrders`.
      await requests.recordOrderCreated(tenantId!, {
        orderId: "ord-link-1",
        customerId,
        email: emailA,
        displayName: "Buyer A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-1", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });

      let lateOrderReviewSubmitted = false;
      let workerRan = false;
      const wrappedRequests: typeof requests = {
        ...requests,
        async beginCustomerRedactionJob(tid, input) {
          const scope = await requests.beginCustomerRedactionJob(tid, input);
          if (!lateOrderReviewSubmitted) {
            lateOrderReviewSubmitted = true;
            // Late order-linked review with NO authorCustomerId and email C (matched only via orderId).
            await core.submitReview(tenantId!, {
              subject: { kind: "product", productId: "prod-r1" },
              author: { displayName: "Order Reviewer C", email: emailC },
              order: { orderId: "ord-link-1", lineItemId: "li-1" },
              content: { title: "Order C", body: "Late order-only review.", rating: 5 },
            });
          }
          return scope;
        },
      };
      const wrappedCore: typeof core = {
        ...core,
        async eraseReviewsForOrders(tid, oids, options) {
          const erased = await core.eraseReviewsForOrders(tid, oids, options);
          if (!workerRan && erased.length > 0) {
            workerRan = true;
            for (let i = 0; i < 10 && workerFinalizedForTenant === 0; i++) {
              const tick = await worker.runTick();
              expect(tick.errors).toBe(0);
            }
            expect(workerFinalizedForTenant).toBeGreaterThan(0);
          }
          return erased;
        },
      };

      const handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core: wrappedCore,
        requests: wrappedRequests,
        cro,
        sampling,
      });

      const payload = {
        shopDomain,
        shopId,
        customerId: `gid://shopify/Customer/${customerId}`,
        ordersToRedact: ["ord-link-1"],
      };
      expect(
        (await handler(signedShellRequest("redact-customer", payload, w.clock.now().getTime())))
          .status,
      ).toBe(200);
      expect(workerRan).toBe(true);

      w.clock.advance(2 * DAY);
      const dispatch = await sampling.dispatchDueInvites(tenantId!, 10);
      expect(dispatch).toMatchObject({ claimed: 1, invited: 1, failed: 0 });
      expect(mail.sent.map((m) => m.toEmail)).toEqual([controlEmail]);
    });

    it("SIGNOFF-P1-02: overlapping job completion before late-order B scrub aborts scrub, opens a fresh durable job, and survives crash+retry with zero surviving B sampling or review PII (reviews_app)", async () => {
      const shopDomain = `signoff-p1-02-overlap-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const core = createReviewCore({ pool: appPool, clock: w.clock, keyring });
      const mail = new CaptureMailProvider();
      const requests = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const cro = createCheckoutCroService({
        pool: appPool,
        clock: w.clock,
        core,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const qaAndAi = createQaAndAiService({ pool: appPool, clock: w.clock, keyring });
      const sampling = createSamplingService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        sender: requests.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });

      const customerId = "85013";
      const emailA = "overlap-a@example.com";
      const emailB = "overlap-b@example.com";
      const controlEmail = "overlap-ctrl@example.com";

      // 1. Enroll & ship sampling recipients A, B, and unrelated control + create onsite review for B.
      const draft = await sampling.createCampaign(tenantId!, {
        name: "SIGNOFF-P1-02 Overlap",
        productIds: ["prod-r1"],
        disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
        inviteDelayDays: 1,
      });
      const campaign = await sampling.transition(tenantId!, draft.id, "activate");
      await sampling.enrollRecipients(tenantId!, campaign.id, [
        { email: emailA, productId: "prod-r1" },
        { email: emailB, productId: "prod-r1" },
        { email: controlEmail, productId: "prod-r1" },
      ]);
      const enrolled = await sampling.listRecipients(tenantId!, campaign.id);
      await sampling.markShipped(
        tenantId!,
        campaign.id,
        enrolled.map((r) => r.id),
      );
      const { reviewId: reviewBId } = await core.submitReview(tenantId!, {
        subject: { kind: "product", productId: "prod-r1" },
        author: { displayName: "Onsite B", email: emailB },
        content: { title: "Onsite B", body: "Email-only review by B.", rating: 5 },
      });

      // 2. Record order A for customer 85013.
      await requests.recordOrderCreated(tenantId!, {
        orderId: "ord-ov-a",
        customerId,
        email: emailA,
        displayName: "Buyer A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });

      const payload = {
        shopDomain,
        shopId,
        customerId: `gid://shopify/Customer/${customerId}`,
        ordersToRedact: ["ord-ov-a", "ord-ov-b"],
      };

      // Invocation 2 commits late order B immediately before completing the shared job.
      let orderBCommitted = false;
      const inv2Requests: typeof requests = {
        ...requests,
        async completeCustomerRedactionJob(tid, jid, expRev) {
          const res = await requests.completeCustomerRedactionJob(tid, jid, expRev);
          if (res.completed && !orderBCommitted) {
            orderBCommitted = true;
            await requests.recordOrderCreated(tenantId!, {
              orderId: "ord-ov-b",
              customerId,
              email: emailB,
              displayName: "Buyer B",
              hasMarketingConsent: true,
              isTestOrder: false,
              items: [{ lineItemId: "li-b", productId: "prod-r1", title: "Mug", imageUrl: null }],
            });
          }
          return res;
        },
      };
      const inv2Handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core,
        requests: inv2Requests,
        cro,
        qaAndAi,
        sampling,
      });

      // Invocation 1 pauses after job creation while Invocation 2 completes the shared job; then
      // Invocation 1 resumes, hits the closed job INSIDE handleCustomerRedact's transaction,
      // atomically inserts a fresh durable open job (without rolling back or releasing locks!)
      // BEFORE scrubbing order B, and crashes immediately after order B's scrub!
      let inv1PausedOnce = false;
      let beginCalls = 0;
      let firstJobId = "";
      const inv1Requests: typeof requests = {
        ...requests,
        async beginCustomerRedactionJob(tid, input) {
          beginCalls++;
          const scope = await requests.beginCustomerRedactionJob(tid, input);
          if (!inv1PausedOnce) {
            inv1PausedOnce = true;
            firstJobId = scope.jobId;
            const res2 = await inv2Handler(
              signedShellRequest("redact-customer", payload, w.clock.now().getTime()),
            );
            expect(res2.status).toBe(200);
            // Confirm Invocation 2 closed firstJobId while order B is still unscrubbed!
            const closedCheck = await withTenantTransaction(appPool, tenantId!, (db) =>
              db.query<{ completedAt: Date | null }>(
                `select completed_at as "completedAt" from customer_redaction_job
                 where tenant_id = $1 and id = $2`,
                [tenantId, firstJobId],
              ),
            );
            expect(closedCheck.rows[0]?.completedAt).not.toBeNull();
          }
          return scope;
        },
      };

      const crashingSampling: Pick<SamplingService, "eraseForEmails"> = {
        async eraseForEmails() {
          throw new Error("crashed immediately after Invocation 1 scrubbed late order B");
        },
      };
      const inv1Handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core,
        requests: inv1Requests,
        cro,
        qaAndAi,
        sampling: crashingSampling,
      });

      await expect(
        inv1Handler(signedShellRequest("redact-customer", payload, w.clock.now().getTime())),
      ).rejects.toThrow("crashed immediately after Invocation 1 scrubbed late order B");

      // Invocation 1 established the replacement open job ATOMICALLY inside handleCustomerRedact
      // without rolling back or calling beginCustomerRedactionJob a second time!
      expect(orderBCommitted).toBe(true);
      expect(beginCalls).toBe(1);

      // Both orders A & B are now scrubbed AND a fresh open job (different from firstJobId) is
      // STILL OPEN with B's HMAC durably persisted!
      const postCrash = await withTenantTransaction(appPool, tenantId!, async (db) => {
        const orders = await db.query<{ orderId: string; emailHmac: string | null }>(
          `select order_id as "orderId", email_hmac as "emailHmac"
           from review_request_order where tenant_id = $1 order by order_id`,
          [tenantId],
        );
        const openJobs = await db.query<{
          id: string;
          revision: number;
          emailHmacs: { hmac: string }[];
        }>(
          `select id, revision, email_hmacs as "emailHmacs"
           from customer_redaction_job
           where tenant_id = $1 and completed_at is null`,
          [tenantId],
        );
        return { orders: orders.rows, openJobs: openJobs.rows };
      });
      expect(postCrash.orders).toEqual([
        { orderId: "ord-ov-a", emailHmac: null },
        { orderId: "ord-ov-b", emailHmac: null },
      ]);
      expect(postCrash.openJobs).toHaveLength(1);
      expect(postCrash.openJobs[0]!.id).not.toBe(firstJobId);
      expect(postCrash.openJobs[0]!.emailHmacs.map((e) => e.hmac)).toContain(
        emailHmac(keyring, tenantId!, emailB).hmac,
      );

      // Step 7: Retry signed omitted-email redaction through a clean handler.
      const retryHandler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core,
        requests,
        cro,
        qaAndAi,
        sampling,
      });
      const retryRes = await retryHandler(
        signedShellRequest("redact-customer", payload, w.clock.now().getTime()),
      );
      expect(retryRes.status).toBe(200);

      // Verify ZERO surviving B sampling recipients, ZERO surviving B encrypted sampling addresses,
      // ZERO surviving B reviews with email HMAC, and ZERO open redaction jobs!
      const afterRetry = await withTenantTransaction(appPool, tenantId!, async (db) => {
        const recipients = await db.query<{ hmac: string; emailEnc: string | null }>(
          `select email_hmac as hmac, email_enc as "emailEnc"
           from sampling_recipient where tenant_id = $1`,
          [tenantId],
        );
        const reviewB = await db.query<{
          state: string;
          scrubbedAt: Date | null;
          emailHmac: string | null;
        }>(
          `select state, scrubbed_at as "scrubbedAt", author_email_hmac as "emailHmac"
           from review where tenant_id = $1 and id = $2`,
          [tenantId, reviewBId],
        );
        const openJobs = await db.query<{ n: number }>(
          `select count(*)::int as n from customer_redaction_job
           where tenant_id = $1 and completed_at is null`,
          [tenantId],
        );
        const retainedPii = await db.query<{ n: number }>(
          `select count(*)::int as n from customer_redaction_job
           where tenant_id = $1
             and (customer_id is not null or emails_enc is not null or email_hmacs <> '[]'::jsonb)`,
          [tenantId],
        );
        return {
          recipients: recipients.rows,
          reviewB: reviewB.rows[0],
          openJobs: openJobs.rows[0]!.n,
          retainedPii: retainedPii.rows[0]!.n,
        };
      });

      expect(afterRetry.recipients.map((r) => r.hmac)).toEqual([
        emailHmac(keyring, tenantId!, controlEmail).hmac,
      ]);
      expect(afterRetry.reviewB?.state).toBe("erased");
      expect(afterRetry.reviewB?.scrubbedAt).not.toBeNull();
      expect(afterRetry.reviewB?.emailHmac).toBeNull();
      expect(afterRetry.openJobs).toBe(0);
      expect(afterRetry.retainedPii).toBe(0);

      w.clock.advance(2 * DAY);
      const dispatch = await sampling.dispatchDueInvites(tenantId!, 10);
      expect(dispatch).toMatchObject({ claimed: 1, invited: 1, failed: 0 });
      expect(mail.sent.map((m) => m.toEmail)).toEqual([controlEmail]);
    });

    it("FINAL2-P1-01: atomic in-tx job reopen leaves zero rollback window for a racing signed orders/paid update replacing order B's address with A (reviews_app)", async () => {
      const shopDomain = `final2-p1-01-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const core = createReviewCore({ pool: appPool, clock: w.clock, keyring });
      const mail = new CaptureMailProvider();
      const requests = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const cro = createCheckoutCroService({
        pool: appPool,
        clock: w.clock,
        core,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const qaAndAi = createQaAndAiService({ pool: appPool, clock: w.clock, keyring });
      const sampling = createSamplingService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        sender: requests.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });

      const customerId = "85021";
      const emailA = "final2-a@example.com";
      const emailB = "final2-b@example.com";
      const controlEmail = "final2-ctrl@example.com";

      // 1-2. Enroll & ship A, B, and unrelated control + create identifiable onsite review for B.
      const draft = await sampling.createCampaign(tenantId!, {
        name: "FINAL2-P1-01 Atomic Reopen",
        productIds: ["prod-r1"],
        disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
        inviteDelayDays: 1,
      });
      const campaign = await sampling.transition(tenantId!, draft.id, "activate");
      await sampling.enrollRecipients(tenantId!, campaign.id, [
        { email: emailA, productId: "prod-r1" },
        { email: emailB, productId: "prod-r1" },
        { email: controlEmail, productId: "prod-r1" },
      ]);
      const enrolled = await sampling.listRecipients(tenantId!, campaign.id);
      await sampling.markShipped(
        tenantId!,
        campaign.id,
        enrolled.map((r) => r.id),
      );
      const { reviewId: reviewBId } = await core.submitReview(tenantId!, {
        subject: { kind: "product", productId: "prod-r1" },
        author: { displayName: "Onsite B", email: emailB },
        content: { title: "Onsite B", body: "Identifiable B review.", rating: 5 },
      });

      // 3. Record order A for customer 85021.
      await requests.recordOrderCreated(tenantId!, {
        orderId: "ord-f2-a",
        customerId,
        email: emailA,
        displayName: "Buyer A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });

      const redactPayload = {
        shopDomain,
        shopId,
        customerId: `gid://shopify/Customer/${customerId}`,
        ordersToRedact: ["ord-f2-a", "ord-f2-b"],
      };

      const cleanHandler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core,
        requests,
        cro,
        qaAndAi,
        sampling,
      });

      // 4. Invocation 2 completes the shared job, and late order B commits right after closure.
      let orderBCommitted = false;
      const inv2Requests: typeof requests = {
        ...requests,
        async completeCustomerRedactionJob(tid, jid, expRev) {
          const res = await requests.completeCustomerRedactionJob(tid, jid, expRev);
          if (res.completed && !orderBCommitted) {
            orderBCommitted = true;
            await requests.recordOrderCreated(tenantId!, {
              orderId: "ord-f2-b",
              customerId,
              email: emailB,
              displayName: "Buyer B",
              hasMarketingConsent: true,
              isTestOrder: false,
              items: [{ lineItemId: "li-b", productId: "prod-r1", title: "Mug", imageUrl: null }],
            });
          }
          return res;
        },
      };
      const inv2Handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core,
        requests: inv2Requests,
        cro,
        qaAndAi,
        sampling,
      });

      // 5-6. Invocation 1 pauses after job creation while Invocation 2 completes the shared job.
      // As Invocation 1 executes handleCustomerRedact against the closed job, a concurrent signed
      // order-paid event tries to overwrite ord-f2-b's email with emailA — because handleCustomerRedact
      // atomically reopens the recovery job WITHOUT rolling back or releasing its FOR UPDATE row lock
      // on ord-f2-b, B's email & HMAC are captured and ord-f2-b is scrubbed before order-paid runs!
      let inv1PausedOnce = false;
      let beginCalls = 0;
      let concurrentPaidPromise: Promise<Response> | null = null;
      const inv1Requests: typeof requests = {
        ...requests,
        async beginCustomerRedactionJob(tid, input) {
          beginCalls++;
          const scope = await requests.beginCustomerRedactionJob(tid, input);
          if (!inv1PausedOnce) {
            inv1PausedOnce = true;
            const res2 = await inv2Handler(
              signedShellRequest("redact-customer", redactPayload, w.clock.now().getTime()),
            );
            expect(res2.status).toBe(200);
          }
          return scope;
        },
        async handleCustomerRedact(tid, cid, email, orderIds, options) {
          const paidBody = {
            shopDomain,
            shopId,
            topic: "orders/paid",
            body: JSON.stringify({
              id: "ord-f2-b",
              email: emailA,
              customer: {
                id: customerId,
                first_name: "Buyer",
                last_name: "A",
                email_marketing_consent: { state: "subscribed" },
              },
              line_items: [{ id: "li-b", product_id: "prod-r1", title: "Mug" }],
            }),
          };
          const hookedOptions = {
            ...options,
            onOrdersScrubbed: async (db: pg.PoolClient, scrubbedIds: readonly string[]) => {
              // Fire the racing signed orders/paid event while handleCustomerRedact STILL holds
              // its FOR UPDATE row lock inside the transaction!
              if (!concurrentPaidPromise) {
                concurrentPaidPromise = cleanHandler(
                  signedShellRequest("order-event", paidBody, w.clock.now().getTime()),
                );
              }
              await options?.onOrdersScrubbed?.(db, scrubbedIds);
            },
          };
          return requests.handleCustomerRedact(tid, cid, email, orderIds, hookedOptions);
        },
      };

      const inv1Handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core,
        requests: inv1Requests,
        cro,
        qaAndAi,
        sampling,
      });

      const res1 = await inv1Handler(
        signedShellRequest("redact-customer", redactPayload, w.clock.now().getTime()),
      );
      expect(res1.status).toBe(200);
      expect(beginCalls).toBe(1);
      expect(concurrentPaidPromise).not.toBeNull();
      const paidRes = await concurrentPaidPromise!;
      expect(paidRes.status).toBe(200);

      // 7. Retry signed omitted-email redaction.
      const res3 = await cleanHandler(
        signedShellRequest("redact-customer", redactPayload, w.clock.now().getTime()),
      );
      expect(res3.status).toBe(200);

      // 8. Verify ZERO surviving B reviews, ZERO surviving B sampling recipients, ZERO invites to B,
      // and 1 invite to control!
      const stateAfter = await withTenantTransaction(appPool, tenantId!, async (db) => {
        const recipients = await db.query<{ hmac: string }>(
          "select email_hmac as hmac from sampling_recipient where tenant_id = $1",
          [tenantId],
        );
        const reviewB = await db.query<{
          state: string;
          scrubbedAt: Date | null;
          emailHmac: string | null;
        }>(
          `select state, scrubbed_at as "scrubbedAt", author_email_hmac as "emailHmac"
           from review where tenant_id = $1 and id = $2`,
          [tenantId, reviewBId],
        );
        const openJobs = await db.query<{ n: number }>(
          `select count(*)::int as n from customer_redaction_job
           where tenant_id = $1 and completed_at is null`,
          [tenantId],
        );
        return {
          recipients: recipients.rows,
          reviewB: reviewB.rows[0],
          openJobs: openJobs.rows[0]!.n,
        };
      });
      expect(stateAfter.recipients.map((r) => r.hmac)).toEqual([
        emailHmac(keyring, tenantId!, controlEmail).hmac,
      ]);
      expect(stateAfter.reviewB?.state).toBe("erased");
      expect(stateAfter.reviewB?.scrubbedAt).not.toBeNull();
      expect(stateAfter.reviewB?.emailHmac).toBeNull();
      expect(stateAfter.openJobs).toBe(0);

      w.clock.advance(2 * DAY);
      const dispatch = await sampling.dispatchDueInvites(tenantId!, 10);
      expect(dispatch).toMatchObject({ claimed: 1, invited: 1, failed: 0 });
      expect(mail.sent.map((m) => m.toEmail)).toEqual([controlEmail]);
    });

    it("FINAL2-P1-02: an interrupted customer A redaction job NEVER blocks unrelated customer B's review from finalizing on the first worker tick (reviews_app)", async () => {
      const shopDomain = `final2-p1-02-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();

      const core = createReviewCore({ pool: appPool, clock: w.clock, keyring });
      const mail = new CaptureMailProvider();
      const requests = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const cro = createCheckoutCroService({
        pool: appPool,
        clock: w.clock,
        core,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const sampling = createSamplingService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        sender: requests.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });

      const customerA = "85031";
      const customerB = "85032";
      const emailA = "interrupted-a@example.com";
      const emailB = "unrelated-b@example.com";

      // 1. Publish a review belonging to unrelated customer B (creates outbox removal jobs on erase).
      const { reviewId: reviewBId } = await core.submitReview(tenantId!, {
        subject: { kind: "product", productId: "prod-b" },
        author: { customerId: customerB, displayName: "Customer B", email: emailB },
        order: { orderId: "ord-b-pub", lineItemId: "li-b" },
        content: { title: "Published B Title", body: "Published B review body.", rating: 5 },
      });
      await core.decide(tenantId!, reviewBId, { action: "publish", revision: 1 }, lead, "pub-b-1");

      // Drain initial publish outbox jobs so only erasure removal jobs remain later.
      const publishJobs = await core.outbox(tenantId!, { open: true, limit: 100 });
      if (publishJobs.length > 0) {
        await core.markOutboxDone(
          tenantId!,
          publishJobs.map((job) => job.id),
        );
      }

      // 2-3. Start customer A's redaction and crash right after A's order scrub commits, leaving A's
      // customer_redaction_job OPEN (completed_at IS NULL).
      await requests.recordOrderCreated(tenantId!, {
        orderId: "ord-a-crash",
        customerId: customerA,
        email: emailA,
        displayName: "Customer A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-a", productId: "prod-a", title: "Cup", imageUrl: null }],
      });
      const crashingHandlerA = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core,
        requests,
        cro,
        sampling: {
          async eraseForEmails() {
            throw new Error("simulated crash leaving customer A redaction job open");
          },
        },
      });
      const payloadA = {
        shopDomain,
        shopId,
        customerId: `gid://shopify/Customer/${customerA}`,
        ordersToRedact: ["ord-a-crash"],
      };
      await expect(
        crashingHandlerA(signedShellRequest("redact-customer", payloadA, w.clock.now().getTime())),
      ).rejects.toThrow("simulated crash leaving customer A redaction job open");

      // Confirm customer A's job is OPEN!
      const openBeforeB = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{ n: number }>(
          `select count(*)::int as n from customer_redaction_job
           where tenant_id = $1 and completed_at is null`,
          [tenantId],
        ),
      );
      expect(openBeforeB.rows[0]!.n).toBe(1);

      // 4. Redact unrelated customer B through the signed bridge.
      const cleanHandler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core,
        requests,
        cro,
        sampling,
      });
      const payloadB = {
        shopDomain,
        shopId,
        customerId: `gid://shopify/Customer/${customerB}`,
        ordersToRedact: ["ord-b-pub"],
      };
      const resB = await cleanHandler(
        signedShellRequest("redact-customer", payloadB, w.clock.now().getTime()),
      );
      expect(resB.status).toBe(200);

      // 5-6. Drain B's removal outbox jobs and confirm zero open outbox jobs remain.
      const removalJobs = await core.outbox(tenantId!, { open: true, limit: 100 });
      expect(removalJobs.length).toBeGreaterThan(0);
      await core.markOutboxDone(
        tenantId!,
        removalJobs.map((job) => job.id),
      );
      expect(await core.outbox(tenantId!, { open: true, limit: 100 })).toEqual([]);

      // 7. Run the ACTUAL background worker runner until the FIRST tick reaches our tenant (day 0)!
      let finalizedByWorker: string[] = [];
      let visitedTenant = false;
      const workerCore: typeof core = {
        ...core,
        async finalizePendingErasures(tid, limit, options) {
          const res = await core.finalizePendingErasures(tid, limit, options);
          if (tid === tenantId) {
            visitedTenant = true;
            finalizedByWorker = res;
          }
          return res;
        },
      };
      const worker = createReviewsWorkerRunner({
        pool: appPool,
        clock: w.clock,
        core: workerCore,
        cro,
        requests: null,
      });
      for (let i = 0; i < 10 && !visitedTenant; i++) {
        const tick = await worker.runTick();
        expect(tick.errors).toBe(0);
      }
      expect(visitedTenant).toBe(true);
      // B's review MUST be finalized on the VERY FIRST worker tick even while A's job is still open!
      expect(finalizedByWorker).toContain(reviewBId);

      const scrubbedB = await withTenantTransaction(appPool, tenantId!, async (db) => {
        const rev = await db.query<{
          state: string;
          scrubbedAt: Date | null;
          customerId: string | null;
          displayName: string | null;
          emailHmac: string | null;
        }>(
          `select state, scrubbed_at as "scrubbedAt", author_customer_id as "customerId",
             author_display_name as "displayName", author_email_hmac as "emailHmac"
           from review where tenant_id = $1 and id = $2`,
          [tenantId, reviewBId],
        );
        const revText = await db.query<{ title: string | null; body: string | null }>(
          `select title, body from review_revision where review_id = $1`,
          [reviewBId],
        );
        const openJobs = await db.query<{ n: number }>(
          `select count(*)::int as n from customer_redaction_job
           where tenant_id = $1 and completed_at is null`,
          [tenantId],
        );
        return {
          rev: rev.rows[0],
          revText: revText.rows,
          openJobs: openJobs.rows[0]!.n,
        };
      });
      expect(scrubbedB.rev).toEqual({
        state: "erased",
        scrubbedAt: expect.any(Date),
        customerId: null,
        displayName: null,
        emailHmac: null,
      });
      expect(scrubbedB.revText).toEqual([{ title: null, body: null }]);
      // Customer A's open recovery job is still intact waiting for A's retry!
      expect(scrubbedB.openJobs).toBe(1);

      // 8. Retry A's interrupted redaction -> completes cleanly and clears A's open job!
      const retryA = await cleanHandler(
        signedShellRequest("redact-customer", payloadA, w.clock.now().getTime()),
      );
      expect(retryA.status).toBe(200);
      const openAfterRetryA = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{ n: number }>(
          `select count(*)::int as n from customer_redaction_job
           where tenant_id = $1 and completed_at is null`,
          [tenantId],
        ),
      );
      expect(openAfterRetryA.rows[0]!.n).toBe(0);
    });

    it("post-handleCustomerRedact job reopen re-runs handleCustomerRedact before completing so late order B is captured and scrubbed before a subsequent orders/paid overwrite (reviews_app)", async () => {
      const shopDomain = `post-handle-reopen-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const core = createReviewCore({ pool: appPool, clock: w.clock, keyring });
      const mail = new CaptureMailProvider();
      const requests = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const cro = createCheckoutCroService({
        pool: appPool,
        clock: w.clock,
        core,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const qaAndAi = createQaAndAiService({ pool: appPool, clock: w.clock, keyring });
      const sampling = createSamplingService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        sender: requests.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });

      const customerId = "85041";
      const emailA = "post-handle-a@example.com";
      const emailB = "post-handle-b@example.com";
      const controlEmail = "post-handle-ctrl@example.com";

      const draft = await sampling.createCampaign(tenantId!, {
        name: "Post-Handle Reopen Campaign",
        productIds: ["prod-r1"],
        disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
        inviteDelayDays: 1,
      });
      const campaign = await sampling.transition(tenantId!, draft.id, "activate");
      await sampling.enrollRecipients(tenantId!, campaign.id, [
        { email: emailA, productId: "prod-r1" },
        { email: emailB, productId: "prod-r1" },
        { email: controlEmail, productId: "prod-r1" },
      ]);
      const enrolled = await sampling.listRecipients(tenantId!, campaign.id);
      await sampling.markShipped(
        tenantId!,
        campaign.id,
        enrolled.map((r) => r.id),
      );
      const { reviewId: reviewBId } = await core.submitReview(tenantId!, {
        subject: { kind: "product", productId: "prod-r1" },
        author: { displayName: "Onsite B", email: emailB },
        content: { title: "Onsite B", body: "Email-only B review.", rating: 5 },
      });

      await requests.recordOrderCreated(tenantId!, {
        orderId: "ord-ph-a",
        customerId,
        email: emailA,
        displayName: "Buyer A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });

      const redactPayload = {
        shopDomain,
        shopId,
        customerId: `gid://shopify/Customer/${customerId}`,
        ordersToRedact: ["ord-ph-a", "ord-ph-b"],
      };

      const cleanHandler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core,
        requests,
        cro,
        qaAndAi,
        sampling,
      });

      // Invocation 2 runs while inv1 is paused AFTER handleCustomerRedact, completing the shared
      // job right before late order B commits unscrubbed.
      let orderBCommitted = false;
      const inv2Requests: typeof requests = {
        ...requests,
        async completeCustomerRedactionJob(tid, jid, expRev) {
          const res = await requests.completeCustomerRedactionJob(tid, jid, expRev);
          if (res.completed && !orderBCommitted) {
            orderBCommitted = true;
            await requests.recordOrderCreated(tenantId!, {
              orderId: "ord-ph-b",
              customerId,
              email: emailB,
              displayName: "Buyer B",
              hasMarketingConsent: true,
              isTestOrder: false,
              items: [{ lineItemId: "li-b", productId: "prod-r1", title: "Mug", imageUrl: null }],
            });
          }
          return res;
        },
      };
      const inv2Handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core,
        requests: inv2Requests,
        cro,
        qaAndAi,
        sampling,
      });

      // Pause inv1 right AFTER handleCustomerRedact commits (before updateCustomerRedactionJob),
      // let inv2 commit order B and close the shared job, then resume inv1! Because
      // updateCustomerRedactionJob returns reopened = true, inv1 MUST loop back to
      // handleCustomerRedact BEFORE completing the new job — capturing & scrubbing order B!
      let pausedAfterHandle = false;
      let handleCalls = 0;
      const inv1Requests: typeof requests = {
        ...requests,
        async handleCustomerRedact(tid, cid, email, orderIds, options) {
          handleCalls++;
          const res = await requests.handleCustomerRedact(tid, cid, email, orderIds, options);
          if (!pausedAfterHandle) {
            pausedAfterHandle = true;
            const res2 = await inv2Handler(
              signedShellRequest("redact-customer", redactPayload, w.clock.now().getTime()),
            );
            expect(res2.status).toBe(200);
          }
          return res;
        },
      };
      const inv1Handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core,
        requests: inv1Requests,
        cro,
        qaAndAi,
        sampling,
      });

      const res1 = await inv1Handler(
        signedShellRequest("redact-customer", redactPayload, w.clock.now().getTime()),
      );
      expect(res1.status).toBe(200);
      expect(orderBCommitted).toBe(true);
      expect(handleCalls).toBeGreaterThanOrEqual(2);

      // Send a signed orders/paid replacing ord-ph-b's address with A, then retry redaction!
      const paidRes = await cleanHandler(
        signedShellRequest(
          "order-event",
          {
            shopDomain,
            shopId,
            topic: "orders/paid",
            body: JSON.stringify({
              id: "ord-ph-b",
              email: emailA,
              customer: {
                id: customerId,
                first_name: "Buyer",
                last_name: "A",
                email_marketing_consent: { state: "subscribed" },
              },
              line_items: [{ id: "li-b", product_id: "prod-r1", title: "Mug" }],
            }),
          },
          w.clock.now().getTime(),
        ),
      );
      expect(paidRes.status).toBe(200);

      const retryRes = await cleanHandler(
        signedShellRequest("redact-customer", redactPayload, w.clock.now().getTime()),
      );
      expect(retryRes.status).toBe(200);

      // Order B is scrubbed, review B is erased + scrubbed, and ZERO invitations go to B!
      const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
        const orderB = await db.query<{ emailHmac: string | null }>(
          `select email_hmac as "emailHmac" from review_request_order
           where tenant_id = $1 and order_id = 'ord-ph-b'`,
          [tenantId],
        );
        const reviewB = await db.query<{
          state: string;
          scrubbedAt: Date | null;
          emailHmac: string | null;
        }>(
          `select state, scrubbed_at as "scrubbedAt", author_email_hmac as "emailHmac"
           from review where tenant_id = $1 and id = $2`,
          [tenantId, reviewBId],
        );
        return { orderB: orderB.rows[0], reviewB: reviewB.rows[0] };
      });
      expect(verified.orderB?.emailHmac).toBeNull();
      expect(verified.reviewB?.state).toBe("erased");
      expect(verified.reviewB?.scrubbedAt).not.toBeNull();
      expect(verified.reviewB?.emailHmac).toBeNull();

      w.clock.advance(2 * DAY);
      const dispatch = await sampling.dispatchDueInvites(tenantId!, 10);
      expect(dispatch).toMatchObject({ claimed: 1, invited: 1, failed: 0 });
      expect(mail.sent.map((m) => m.toEmail)).toEqual([controlEmail]);
    });

    it.each(["after_reopen_before_second_scrub", "before_reopen_after_inv2_close"] as const)(
      "FINAL3-P1: signed orders/paid replacing order B email with A (%s) cannot lose B's identity before review & sampling erasure (reviews_app)",
      async (overwriteTiming) => {
        const domainTag =
          overwriteTiming === "after_reopen_before_second_scrub" ? "after-reopen" : "before-reopen";
        const shopDomain = `final3-p1-${domainTag}-${randomBytes(4).toString("hex")}.myshopify.com`;
        const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
        const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
        expect(tenantId).toBeTruthy();
        await enableSamplingMailPolicy(w, tenantId!);

        const core = createReviewCore({ pool: appPool, clock: w.clock, keyring });
        const mail = new CaptureMailProvider();
        const requests = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring,
          core,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const cro = createCheckoutCroService({
          pool: appPool,
          clock: w.clock,
          core,
          tenantSecret: () => "cro-hardening-secret-32-bytes!!",
        });
        const qaAndAi = createQaAndAiService({ pool: appPool, clock: w.clock, keyring });
        const sampling = createSamplingService({
          pool: appPool,
          clock: w.clock,
          keyring,
          core,
          sender: requests.sender,
          appBaseUrl: BASE_URL,
          senderHmacSecret: SENDER_SECRET,
        });

        const customerId =
          overwriteTiming === "after_reopen_before_second_scrub" ? "85051" : "85052";
        const emailA = `final3-a-${customerId}@example.com`;
        const emailB = `final3-b-${customerId}@example.com`;
        const controlEmail = `final3-ctrl-${customerId}@example.com`;

        const draft = await sampling.createCampaign(tenantId!, {
          name: `FINAL3-P1 ${overwriteTiming}`,
          productIds: ["prod-r1"],
          disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
          inviteDelayDays: 1,
        });
        const campaign = await sampling.transition(tenantId!, draft.id, "activate");
        await sampling.enrollRecipients(tenantId!, campaign.id, [
          { email: emailA, productId: "prod-r1" },
          { email: emailB, productId: "prod-r1" },
          { email: controlEmail, productId: "prod-r1" },
        ]);
        const enrolled = await sampling.listRecipients(tenantId!, campaign.id);
        await sampling.markShipped(
          tenantId!,
          campaign.id,
          enrolled.map((r) => r.id),
        );
        const { reviewId: reviewBId } = await core.submitReview(tenantId!, {
          subject: { kind: "product", productId: "prod-r1" },
          author: { displayName: "Onsite B", email: emailB },
          content: { title: "Onsite B", body: "Email-only review by B.", rating: 5 },
        });

        await requests.recordOrderCreated(tenantId!, {
          orderId: "ord-f3-a",
          customerId,
          email: emailA,
          displayName: "Buyer A",
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
        });

        const redactPayload = {
          shopDomain,
          shopId,
          customerId: `gid://shopify/Customer/${customerId}`,
          ordersToRedact: ["ord-f3-a", "ord-f3-b"],
        };

        const cleanHandler = createShopifyShellBridgeHandler({
          secret: SHELL_SECRET,
          pool: appPool,
          clock: w.clock,
          core,
          requests,
          cro,
          qaAndAi,
          sampling,
        });

        const sendPaidOverwriteBToA = async () => {
          const res = await cleanHandler(
            signedShellRequest(
              "order-event",
              {
                shopDomain,
                shopId,
                topic: "orders/paid",
                body: JSON.stringify({
                  id: "ord-f3-b",
                  email: emailA,
                  customer: {
                    id: customerId,
                    first_name: "Buyer",
                    last_name: "A",
                    email_marketing_consent: { state: "subscribed" },
                  },
                  line_items: [{ id: "li-b", product_id: "prod-r1", title: "Mug" }],
                }),
              },
              w.clock.now().getTime(),
            ),
          );
          expect(res.status).toBe(200);
        };

        let orderBCommitted = false;
        const inv2Requests: typeof requests = {
          ...requests,
          async completeCustomerRedactionJob(tid, jid, expRev) {
            const res = await requests.completeCustomerRedactionJob(tid, jid, expRev);
            if (res.completed && !orderBCommitted) {
              orderBCommitted = true;
              await requests.recordOrderCreated(tenantId!, {
                orderId: "ord-f3-b",
                customerId,
                email: emailB,
                displayName: "Buyer B",
                hasMarketingConsent: true,
                isTestOrder: false,
                items: [{ lineItemId: "li-b", productId: "prod-r1", title: "Mug", imageUrl: null }],
              });
            }
            return res;
          },
        };
        const inv2Handler = createShopifyShellBridgeHandler({
          secret: SHELL_SECRET,
          pool: appPool,
          clock: w.clock,
          core,
          requests: inv2Requests,
          cro,
          qaAndAi,
          sampling,
        });

        let pausedAfterHandle = false;
        let overwriteSent = false;
        let handleCalls = 0;
        const inv1Requests: typeof requests = {
          ...requests,
          async handleCustomerRedact(tid, cid, email, orderIds, options) {
            handleCalls++;
            const res = await requests.handleCustomerRedact(tid, cid, email, orderIds, options);
            if (!pausedAfterHandle) {
              pausedAfterHandle = true;
              const res2 = await inv2Handler(
                signedShellRequest("redact-customer", redactPayload, w.clock.now().getTime()),
              );
              expect(res2.status).toBe(200);
              if (overwriteTiming === "before_reopen_after_inv2_close" && !overwriteSent) {
                overwriteSent = true;
                // Timing 2: overwrite arrives AFTER inv2 closes the shared job and BEFORE inv1 reopens!
                await sendPaidOverwriteBToA();
              }
            }
            return res;
          },
          async updateCustomerRedactionJob(tid, jid, patch, expRev) {
            const res = await requests.updateCustomerRedactionJob(tid, jid, patch, expRev);
            if (
              overwriteTiming === "after_reopen_before_second_scrub" &&
              res?.reopened &&
              !overwriteSent
            ) {
              overwriteSent = true;
              // Timing 1 (Astra exact 3/3 repro): overwrite arrives AFTER reopening commits and
              // BEFORE inv1 executes its second handleCustomerRedact!
              await sendPaidOverwriteBToA();
            }
            return res;
          },
        };
        const inv1Handler = createShopifyShellBridgeHandler({
          secret: SHELL_SECRET,
          pool: appPool,
          clock: w.clock,
          core,
          requests: inv1Requests,
          cro,
          qaAndAi,
          sampling,
        });

        const res1 = await inv1Handler(
          signedShellRequest("redact-customer", redactPayload, w.clock.now().getTime()),
        );
        expect(res1.status).toBe(200);
        expect(orderBCommitted).toBe(true);
        expect(overwriteSent).toBe(true);
        expect(handleCalls).toBeGreaterThanOrEqual(2);

        const retryRes = await cleanHandler(
          signedShellRequest("redact-customer", redactPayload, w.clock.now().getTime()),
        );
        expect(retryRes.status).toBe(200);

        const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
          const orderB = await db.query<{ emailHmac: string | null; revokedAt: Date | null }>(
            `select email_hmac as "emailHmac", revoked_at as "revokedAt"
             from review_request_order
             where tenant_id = $1 and order_id = 'ord-f3-b'`,
            [tenantId],
          );
          const reviewB = await db.query<{
            state: string;
            scrubbedAt: Date | null;
            emailHmac: string | null;
          }>(
            `select state, scrubbed_at as "scrubbedAt", author_email_hmac as "emailHmac"
             from review where tenant_id = $1 and id = $2`,
            [tenantId, reviewBId],
          );
          const recipients = await db.query<{ hmac: string }>(
            "select email_hmac as hmac from sampling_recipient where tenant_id = $1",
            [tenantId],
          );
          const openJobs = await db.query<{ n: number }>(
            `select count(*)::int as n from customer_redaction_job
             where tenant_id = $1 and completed_at is null`,
            [tenantId],
          );
          const retainedJobPii = await db.query<{ n: number }>(
            `select count(*)::int as n from customer_redaction_job
             where tenant_id = $1
               and (customer_id is not null or emails_enc is not null or email_hmacs <> '[]'::jsonb)`,
            [tenantId],
          );
          return {
            orderB: orderB.rows[0],
            reviewB: reviewB.rows[0],
            recipients: recipients.rows,
            openJobs: openJobs.rows[0]!.n,
            retainedJobPii: retainedJobPii.rows[0]!.n,
          };
        });

        expect(verified.openJobs).toBe(0);
        expect(verified.retainedJobPii).toBe(0);
        expect(verified.orderB?.emailHmac).toBeNull();
        expect(verified.orderB?.revokedAt).not.toBeNull();
        expect(verified.reviewB?.state).toBe("erased");
        expect(verified.reviewB?.scrubbedAt).not.toBeNull();
        expect(verified.reviewB?.emailHmac).toBeNull();
        expect(verified.recipients.map((r) => r.hmac)).toEqual([
          emailHmac(keyring, tenantId!, controlEmail).hmac,
        ]);

        w.clock.advance(2 * DAY);
        const dispatch = await sampling.dispatchDueInvites(tenantId!, 10);
        expect(dispatch).toMatchObject({ claimed: 1, invited: 1, failed: 0 });
        expect(mail.sent.map((m) => m.toEmail)).toEqual([controlEmail]);
      },
    );

    it("FINAL3-P1 (single-invocation pre-scrub overwrite): signed orders/paid replacing late order B email with A while job1 is open (before any erasure_locked row exists) still merges B into job1 and erases B's review & sampling (reviews_app)", async () => {
      const shopDomain = `final3-p1-prescrub-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const core = createReviewCore({ pool: appPool, clock: w.clock, keyring });
      const mail = new CaptureMailProvider();
      const requests = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const cro = createCheckoutCroService({
        pool: appPool,
        clock: w.clock,
        core,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const qaAndAi = createQaAndAiService({ pool: appPool, clock: w.clock, keyring });
      const sampling = createSamplingService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        sender: requests.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });

      const customerId = "85053";
      const emailA = "final3-pre-a@example.com";
      const emailB = "final3-pre-b@example.com";
      const controlEmail = "final3-pre-ctrl@example.com";

      const draft = await sampling.createCampaign(tenantId!, {
        name: "FINAL3-P1 Pre-Scrub Overwrite",
        productIds: ["prod-r1"],
        disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
        inviteDelayDays: 1,
      });
      const campaign = await sampling.transition(tenantId!, draft.id, "activate");
      await sampling.enrollRecipients(tenantId!, campaign.id, [
        { email: emailA, productId: "prod-r1" },
        { email: emailB, productId: "prod-r1" },
        { email: controlEmail, productId: "prod-r1" },
      ]);
      const enrolled = await sampling.listRecipients(tenantId!, campaign.id);
      await sampling.markShipped(
        tenantId!,
        campaign.id,
        enrolled.map((r) => r.id),
      );
      const { reviewId: reviewBId } = await core.submitReview(tenantId!, {
        subject: { kind: "product", productId: "prod-r1" },
        author: { displayName: "Onsite B", email: emailB },
        content: { title: "Onsite B", body: "Email-only B review.", rating: 5 },
      });

      await requests.recordOrderCreated(tenantId!, {
        orderId: "ord-pre-a",
        customerId,
        email: emailA,
        displayName: "Buyer A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });

      const cleanHandler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core,
        requests,
        cro,
        qaAndAi,
        sampling,
      });

      let preScrubRaceInjected = false;
      const wrappedRequests: typeof requests = {
        ...requests,
        async beginCustomerRedactionJob(tid, input) {
          const scope = await requests.beginCustomerRedactionJob(tid, input);
          if (!preScrubRaceInjected) {
            preScrubRaceInjected = true;
            // Late order B commits with email B, and immediately signed orders/paid replaces
            // ord-pre-b's email with A while job1 is open (zero erasure_locked rows exist yet!).
            await requests.recordOrderCreated(tenantId!, {
              orderId: "ord-pre-b",
              customerId,
              email: emailB,
              displayName: "Buyer B",
              hasMarketingConsent: true,
              isTestOrder: false,
              items: [{ lineItemId: "li-b", productId: "prod-r1", title: "Mug", imageUrl: null }],
            });
            const paidRes = await cleanHandler(
              signedShellRequest(
                "order-event",
                {
                  shopDomain,
                  shopId,
                  topic: "orders/paid",
                  body: JSON.stringify({
                    id: "ord-pre-b",
                    email: emailA,
                    customer: {
                      id: customerId,
                      first_name: "Buyer",
                      last_name: "A",
                      email_marketing_consent: { state: "subscribed" },
                    },
                    line_items: [{ id: "li-b", product_id: "prod-r1", title: "Mug" }],
                  }),
                },
                w.clock.now().getTime(),
              ),
            );
            expect(paidRes.status).toBe(200);
          }
          return scope;
        },
      };

      const handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core,
        requests: wrappedRequests,
        cro,
        qaAndAi,
        sampling,
      });

      const redactPayload = {
        shopDomain,
        shopId,
        customerId: `gid://shopify/Customer/${customerId}`,
        ordersToRedact: ["ord-pre-a", "ord-pre-b"],
      };
      const res = await handler(
        signedShellRequest("redact-customer", redactPayload, w.clock.now().getTime()),
      );
      expect(res.status).toBe(200);
      expect(preScrubRaceInjected).toBe(true);

      const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
        const reviewB = await db.query<{
          state: string;
          scrubbedAt: Date | null;
          emailHmac: string | null;
        }>(
          `select state, scrubbed_at as "scrubbedAt", author_email_hmac as "emailHmac"
           from review where tenant_id = $1 and id = $2`,
          [tenantId, reviewBId],
        );
        const recipients = await db.query<{ hmac: string }>(
          "select email_hmac as hmac from sampling_recipient where tenant_id = $1",
          [tenantId],
        );
        const openJobs = await db.query<{ n: number }>(
          `select count(*)::int as n from customer_redaction_job
           where tenant_id = $1 and completed_at is null`,
          [tenantId],
        );
        return {
          reviewB: reviewB.rows[0],
          recipients: recipients.rows,
          openJobs: openJobs.rows[0]!.n,
        };
      });
      expect(verified.openJobs).toBe(0);
      expect(verified.reviewB?.state).toBe("erased");
      expect(verified.reviewB?.scrubbedAt).not.toBeNull();
      expect(verified.reviewB?.emailHmac).toBeNull();
      expect(verified.recipients.map((r) => r.hmac)).toEqual([
        emailHmac(keyring, tenantId!, controlEmail).hmac,
      ]);

      w.clock.advance(2 * DAY);
      const dispatch = await sampling.dispatchDueInvites(tenantId!, 10);
      expect(dispatch).toMatchObject({ claimed: 1, invited: 1, failed: 0 });
      expect(mail.sent.map((m) => m.toEmail)).toEqual([controlEmail]);
    });

    it.each(["customer", "guest"] as const)(
      "FINAL4-P1-01 (%s order): preserving B's email on orders/paid for erasure-locked A never transfers A's marketing consent to nonconsenting B and fails closed for delivery (reviews_app)",
      async (orderKind) => {
        const shopDomain = `final4-p1-01-${orderKind}-${randomBytes(4).toString("hex")}.myshopify.com`;
        const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
        const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
        expect(tenantId).toBeTruthy();
        await enableSamplingMailPolicy(w, tenantId!);

        const core = createReviewCore({ pool: appPool, clock: w.clock, keyring });
        const mail = new CaptureMailProvider();
        const requests = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring,
          core,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const cro = createCheckoutCroService({
          pool: appPool,
          clock: w.clock,
          core,
          tenantSecret: () => "cro-hardening-secret-32-bytes!!",
        });
        const sampling = createSamplingService({
          pool: appPool,
          clock: w.clock,
          keyring,
          core,
          sender: requests.sender,
          appBaseUrl: BASE_URL,
          senderHmacSecret: SENDER_SECRET,
        });
        const handler = createShopifyShellBridgeHandler({
          secret: SHELL_SECRET,
          pool: appPool,
          clock: w.clock,
          core,
          requests,
          cro,
          sampling,
        });

        const emailA = `f4-erased-a-${orderKind}@example.com`;
        const emailB = `f4-nonconsent-b-${orderKind}@example.com`;
        const customerA = orderKind === "customer" ? "85061" : "85062";
        const orderId = `ord-f4-consent-${orderKind}`;

        // 1. Redact address A, establishing an `erasure_locked` suppression tombstone for A.
        const redactRes = await handler(
          signedShellRequest(
            "redact-customer",
            {
              shopDomain,
              shopId,
              customerId: `gid://shopify/Customer/${customerA}`,
              email: emailA,
              ordersToRedact: [],
            },
            w.clock.now().getTime(),
          ),
        );
        expect(redactRes.status).toBe(200);

        // 2. Submit signed orders/create for address B with marketing consent DISABLED.
        const createBody: Record<string, unknown> = {
          id: orderId,
          email: emailB,
          buyer_accepts_marketing: false,
          line_items: [{ id: "li-1", product_id: "prod-r1", title: "Mug" }],
        };
        if (orderKind === "customer") {
          createBody.customer = {
            id: "85069",
            first_name: "Buyer",
            last_name: "B",
            email_marketing_consent: { state: "not_subscribed" },
          };
        }
        const createRes = await handler(
          signedShellRequest(
            "order-event",
            {
              shopDomain,
              shopId,
              topic: "orders/create",
              body: JSON.stringify(createBody),
            },
            w.clock.now().getTime(),
          ),
        );
        expect(createRes.status).toBe(200);

        // 3. Submit signed orders/paid for the same order with erasure-locked address A and
        // marketing consent ENABLED.
        const paidBody: Record<string, unknown> = {
          id: orderId,
          email: emailA,
          buyer_accepts_marketing: true,
          line_items: [{ id: "li-1", product_id: "prod-r1", title: "Mug" }],
        };
        if (orderKind === "customer") {
          paidBody.customer = {
            id: "85069",
            first_name: "Buyer",
            last_name: "A",
            email_marketing_consent: { state: "subscribed" },
          };
        }
        const paidRes = await handler(
          signedShellRequest(
            "order-event",
            {
              shopDomain,
              shopId,
              topic: "orders/paid",
              body: JSON.stringify(paidBody),
            },
            w.clock.now().getTime(),
          ),
        );
        expect(paidRes.status).toBe(200);

        // Replay of orders/paid must also preserve B with marketing consent still false.
        const paidReplayRes = await handler(
          signedShellRequest(
            "order-event",
            {
              shopDomain,
              shopId,
              topic: "orders/paid",
              body: JSON.stringify(paidBody),
            },
            w.clock.now().getTime(),
          ),
        );
        expect(paidReplayRes.status).toBe(200);

        // 4. Deliver the order, advance the clock past delayDays, and process due requests.
        await requests.handleFulfillmentDelivered(tenantId!, orderId);
        w.clock.advance(14 * DAY);
        await requests.processDueJobs(`worker-f4-p1-01-${orderKind}`, 50);

        // Assert ZERO messages sent to B (or A), retained B identity kept without A's consent,
        // order revoked, and request failed closed as suppressed!
        expect(mail.sent).toHaveLength(0);

        const state = await withTenantTransaction(appPool, tenantId!, async (db) => {
          const order = await db.query<{
            emailHmac: string | null;
            hasMarketingConsent: boolean;
            revokedAt: Date | null;
          }>(
            `select email_hmac as "emailHmac", has_marketing_consent as "hasMarketingConsent",
               revoked_at as "revokedAt"
             from review_request_order where tenant_id = $1 and order_id = $2`,
            [tenantId, orderId],
          );
          const req = await db.query<{ state: string; exitReason: string | null }>(
            `select state, exit_reason as "exitReason" from request
             where tenant_id = $1 and order_id = $2`,
            [tenantId, orderId],
          );
          return { order: order.rows[0], req: req.rows[0] };
        });
        expect(state.order?.emailHmac).toBe(emailHmac(keyring, tenantId!, emailB).hmac);
        expect(state.order?.hasMarketingConsent).toBe(false);
        expect(state.order?.revokedAt).not.toBeNull();
        expect(state.req).toEqual({ state: "not_requested", exitReason: "suppressed" });
      },
    );

    it("FINAL4-P1-02: beginCustomerRedactionJob atomically revokes, captures, and opens the job in one transaction with zero pre-job gap against orders/create B + orders/paid B->A (reviews_app)", async () => {
      const shopDomain = `final4-p1-02-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const core = createReviewCore({ pool: appPool, clock: w.clock, keyring });
      const mail = new CaptureMailProvider();
      const requests = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const cro = createCheckoutCroService({
        pool: appPool,
        clock: w.clock,
        core,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const qaAndAi = createQaAndAiService({ pool: appPool, clock: w.clock, keyring });
      const sampling = createSamplingService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        sender: requests.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });

      const customerId = "85071";
      const emailA = "f4-gap-a@example.com";
      const emailB = "f4-gap-b@example.com";
      const controlEmail = "f4-gap-ctrl@example.com";

      const draft = await sampling.createCampaign(tenantId!, {
        name: "FINAL4-P1-02 Atomic Begin",
        productIds: ["prod-r1"],
        disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
        inviteDelayDays: 1,
      });
      const campaign = await sampling.transition(tenantId!, draft.id, "activate");
      await sampling.enrollRecipients(tenantId!, campaign.id, [
        { email: emailA, productId: "prod-r1" },
        { email: emailB, productId: "prod-r1" },
        { email: controlEmail, productId: "prod-r1" },
      ]);
      const enrolled = await sampling.listRecipients(tenantId!, campaign.id);
      await sampling.markShipped(
        tenantId!,
        campaign.id,
        enrolled.map((r) => r.id),
      );
      const { reviewId: reviewBId } = await core.submitReview(tenantId!, {
        subject: { kind: "product", productId: "prod-r1" },
        author: { displayName: "Onsite B", email: emailB },
        content: { title: "Onsite B", body: "Email-only B review.", rating: 5 },
      });

      await requests.recordOrderCreated(tenantId!, {
        orderId: "ord-f4-a",
        customerId,
        email: emailA,
        displayName: "Buyer A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });

      const cleanHandler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core,
        requests,
        cro,
        qaAndAi,
        sampling,
      });

      // Confirm recoverRedactionTargets is NEVER called as an uncoordinated pre-job transaction,
      // and injecting signed orders/create B + orders/paid B->A right after beginCustomerRedactionJob
      // returns is immediately captured into the already-open job!
      let separateRecoverCalls = 0;
      let injectedAfterBegin = false;
      const wrappedRequests: typeof requests = {
        ...requests,
        async recoverRedactionTargets(tid, cid, oids) {
          separateRecoverCalls++;
          return requests.recoverRedactionTargets(tid, cid, oids);
        },
        async beginCustomerRedactionJob(tid, input) {
          const scope = await requests.beginCustomerRedactionJob(tid, input);
          if (!injectedAfterBegin) {
            injectedAfterBegin = true;
            const createB = await cleanHandler(
              signedShellRequest(
                "order-event",
                {
                  shopDomain,
                  shopId,
                  topic: "orders/create",
                  body: JSON.stringify({
                    id: "ord-f4-b",
                    email: emailB,
                    customer: {
                      id: customerId,
                      first_name: "Buyer",
                      last_name: "B",
                      email_marketing_consent: { state: "subscribed" },
                    },
                    line_items: [{ id: "li-b", product_id: "prod-r1", title: "Mug" }],
                  }),
                },
                w.clock.now().getTime(),
              ),
            );
            expect(createB.status).toBe(200);
            const paidA = await cleanHandler(
              signedShellRequest(
                "order-event",
                {
                  shopDomain,
                  shopId,
                  topic: "orders/paid",
                  body: JSON.stringify({
                    id: "ord-f4-b",
                    email: emailA,
                    customer: {
                      id: customerId,
                      first_name: "Buyer",
                      last_name: "A",
                      email_marketing_consent: { state: "subscribed" },
                    },
                    line_items: [{ id: "li-b", product_id: "prod-r1", title: "Mug" }],
                  }),
                },
                w.clock.now().getTime(),
              ),
            );
            expect(paidA.status).toBe(200);
          }
          return scope;
        },
      };

      const handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core,
        requests: wrappedRequests,
        cro,
        qaAndAi,
        sampling,
      });

      const res = await handler(
        signedShellRequest(
          "redact-customer",
          {
            shopDomain,
            shopId,
            customerId: `gid://shopify/Customer/${customerId}`,
            ordersToRedact: ["ord-f4-a", "ord-f4-b"],
          },
          w.clock.now().getTime(),
        ),
      );
      expect(res.status).toBe(200);
      expect(separateRecoverCalls).toBe(0);
      expect(injectedAfterBegin).toBe(true);

      const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
        const orderB = await db.query<{ emailHmac: string | null; revokedAt: Date | null }>(
          `select email_hmac as "emailHmac", revoked_at as "revokedAt"
           from review_request_order where tenant_id = $1 and order_id = 'ord-f4-b'`,
          [tenantId],
        );
        const reviewB = await db.query<{
          state: string;
          scrubbedAt: Date | null;
          emailHmac: string | null;
        }>(
          `select state, scrubbed_at as "scrubbedAt", author_email_hmac as "emailHmac"
           from review where tenant_id = $1 and id = $2`,
          [tenantId, reviewBId],
        );
        const recipients = await db.query<{ hmac: string }>(
          "select email_hmac as hmac from sampling_recipient where tenant_id = $1",
          [tenantId],
        );
        const openJobs = await db.query<{ n: number }>(
          `select count(*)::int as n from customer_redaction_job
           where tenant_id = $1 and completed_at is null`,
          [tenantId],
        );
        return {
          orderB: orderB.rows[0],
          reviewB: reviewB.rows[0],
          recipients: recipients.rows,
          openJobs: openJobs.rows[0]!.n,
        };
      });

      expect(verified.openJobs).toBe(0);
      expect(verified.orderB?.emailHmac).toBeNull();
      expect(verified.orderB?.revokedAt).not.toBeNull();
      expect(verified.reviewB?.state).toBe("erased");
      expect(verified.reviewB?.scrubbedAt).not.toBeNull();
      expect(verified.reviewB?.emailHmac).toBeNull();
      expect(verified.recipients.map((r) => r.hmac)).toEqual([
        emailHmac(keyring, tenantId!, controlEmail).hmac,
      ]);

      w.clock.advance(2 * DAY);
      const dispatch = await sampling.dispatchDueInvites(tenantId!, 10);
      expect(dispatch).toMatchObject({ claimed: 1, invited: 1, failed: 0 });
      expect(mail.sent.map((m) => m.toEmail)).toEqual([controlEmail]);
    });

    it("FINAL4-LOCK-ORDER: live 2-session PG18 concurrency on late guest order has zero 40P01 deadlocks and completely scrubs order B, review B, and sampling B (reviews_app)", async () => {
      const shopDomain = `final4-lock-guest-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      // Use a second dedicated reviews_app pool so both PostgreSQL 18 sessions truly run in parallel.
      const secondSessionPool = await reviewsAppPool(w.pool, 4);

      try {
        const core = createReviewCore({ pool: appPool, clock: w.clock, keyring });
        const mail = new CaptureMailProvider();
        const requests1 = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring,
          core,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const requests2 = createRequestService({
          pool: secondSessionPool,
          clock: w.clock,
          keyring,
          core: createReviewCore({ pool: secondSessionPool, clock: w.clock, keyring }),
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const cro = createCheckoutCroService({
          pool: appPool,
          clock: w.clock,
          core,
          tenantSecret: () => "cro-hardening-secret-32-bytes!!",
        });
        const qaAndAi = createQaAndAiService({ pool: appPool, clock: w.clock, keyring });
        const sampling = createSamplingService({
          pool: appPool,
          clock: w.clock,
          keyring,
          core,
          sender: requests1.sender,
          appBaseUrl: BASE_URL,
          senderHmacSecret: SENDER_SECRET,
        });

        const customerId = "85081";
        const emailA = "f4-guest-a@example.com";
        const emailB = "f4-guest-b@example.com";
        const controlEmail = "f4-guest-ctrl@example.com";

        const draft = await sampling.createCampaign(tenantId!, {
          name: "FINAL4 Guest Lock Order",
          productIds: ["prod-r1"],
          disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
          inviteDelayDays: 1,
        });
        const campaign = await sampling.transition(tenantId!, draft.id, "activate");
        await sampling.enrollRecipients(tenantId!, campaign.id, [
          { email: emailA, productId: "prod-r1" },
          { email: emailB, productId: "prod-r1" },
          { email: controlEmail, productId: "prod-r1" },
        ]);
        const enrolled = await sampling.listRecipients(tenantId!, campaign.id);
        await sampling.markShipped(
          tenantId!,
          campaign.id,
          enrolled.map((r) => r.id),
        );
        const { reviewId: reviewBId } = await core.submitReview(tenantId!, {
          subject: { kind: "product", productId: "prod-r1" },
          author: { displayName: "Guest B", email: emailB },
          content: { title: "Guest B", body: "Email-only guest review.", rating: 5 },
        });

        await requests1.recordOrderCreated(tenantId!, {
          orderId: "ord-g-a",
          customerId,
          email: emailA,
          displayName: "Buyer A",
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
        });

        const session2Handler = createShopifyShellBridgeHandler({
          secret: SHELL_SECRET,
          pool: secondSessionPool,
          clock: w.clock,
          core: createReviewCore({ pool: secondSessionPool, clock: w.clock, keyring }),
          requests: requests2,
          cro: createCheckoutCroService({
            pool: secondSessionPool,
            clock: w.clock,
            core: createReviewCore({ pool: secondSessionPool, clock: w.clock, keyring }),
            tenantSecret: () => "cro-hardening-secret-32-bytes!!",
          }),
          sampling,
        });

        // Exercise Astra's AB/BA guest-order schedule on TWO live PG18 sessions:
        // While Session 1's handleCustomerRedact holds EXCLUSIVE on the Level 0.5 tenant redaction
        // gate, Session 2 launches late guest orders/create (ord-g-b, customerId=null, email=B).
        // Session 2 waits cleanly on SHARED without deadlocking, then commits after Session 1
        // releases EXCLUSIVE — bumping `customer_redaction_job.revision` so Session 1's completion
        // CAS loops to scrub ord-g-b, review B, and sampling B!
        let guestRaceStarted = false;
        let concurrentGuestCreatePromise: Promise<Response> | null = null;
        const wrappedRequests1: typeof requests1 = {
          ...requests1,
          async handleCustomerRedact(tid, cid, email, orderIds, options) {
            const hookedOptions = {
              ...options,
              onOrdersScrubbed: async (db: pg.PoolClient, scrubbedIds: readonly string[]) => {
                await options?.onOrdersScrubbed?.(db, scrubbedIds);
                if (!guestRaceStarted) {
                  guestRaceStarted = true;
                  // Launch Session 2 concurrently WITHOUT awaiting inside the EXCLUSIVE transaction.
                  concurrentGuestCreatePromise = session2Handler(
                    signedShellRequest(
                      "order-event",
                      {
                        shopDomain,
                        shopId,
                        topic: "orders/create",
                        body: JSON.stringify({
                          id: "ord-g-b",
                          email: emailB,
                          buyer_accepts_marketing: true,
                          line_items: [{ id: "li-b", product_id: "prod-r1", title: "Mug" }],
                        }),
                      },
                      w.clock.now().getTime(),
                    ),
                  );
                  // Deterministically wait until Session 2 is actually queued on Session 1's
                  // Level 0.5 EXCLUSIVE gate (no fragile fixed sleep under heavy CI CPU load).
                  const deadline = Date.now() + 3000;
                  while (Date.now() < deadline) {
                    const waiting = await db.query(
                      `select 1 from pg_locks
                       where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))
                       limit 1`,
                    );
                    if ((waiting.rowCount ?? 0) > 0) break;
                    await new Promise((resolve) => setTimeout(resolve, 10));
                  }
                }
              },
            };
            return requests1.handleCustomerRedact(tid, cid, email, orderIds, hookedOptions);
          },
        };

        const session1Handler = createShopifyShellBridgeHandler({
          secret: SHELL_SECRET,
          pool: appPool,
          clock: w.clock,
          core,
          requests: wrappedRequests1,
          cro,
          qaAndAi,
          sampling,
        });

        const redactRes = await session1Handler(
          signedShellRequest(
            "redact-customer",
            {
              shopDomain,
              shopId,
              customerId: `gid://shopify/Customer/${customerId}`,
              ordersToRedact: ["ord-g-a", "ord-g-b"],
            },
            w.clock.now().getTime(),
          ),
        );
        expect(redactRes.status).toBe(200);
        expect(guestRaceStarted).toBe(true);
        expect(concurrentGuestCreatePromise).not.toBeNull();
        const guestCreateRes = await concurrentGuestCreatePromise!;
        expect(guestCreateRes.status).toBe(200);

        const guestPaidRes = await session2Handler(
          signedShellRequest(
            "order-event",
            {
              shopDomain,
              shopId,
              topic: "orders/paid",
              body: JSON.stringify({
                id: "ord-g-b",
                email: emailA,
                buyer_accepts_marketing: true,
                line_items: [{ id: "li-b", product_id: "prod-r1", title: "Mug" }],
              }),
            },
            w.clock.now().getTime(),
          ),
        );
        expect(guestPaidRes.status).toBe(200);

        const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
          const orderB = await db.query<{ emailHmac: string | null; revokedAt: Date | null }>(
            `select email_hmac as "emailHmac", revoked_at as "revokedAt"
             from review_request_order where tenant_id = $1 and order_id = 'ord-g-b'`,
            [tenantId],
          );
          const reviewB = await db.query<{
            state: string;
            scrubbedAt: Date | null;
            emailHmac: string | null;
          }>(
            `select state, scrubbed_at as "scrubbedAt", author_email_hmac as "emailHmac"
             from review where tenant_id = $1 and id = $2`,
            [tenantId, reviewBId],
          );
          const recipients = await db.query<{ hmac: string }>(
            "select email_hmac as hmac from sampling_recipient where tenant_id = $1",
            [tenantId],
          );
          const openJobs = await db.query<{ n: number }>(
            `select count(*)::int as n from customer_redaction_job
             where tenant_id = $1 and completed_at is null`,
            [tenantId],
          );
          return {
            orderB: orderB.rows[0],
            reviewB: reviewB.rows[0],
            recipients: recipients.rows,
            openJobs: openJobs.rows[0]!.n,
          };
        });

        expect(verified.openJobs).toBe(0);
        expect(verified.orderB?.emailHmac).toBeNull();
        expect(verified.orderB?.revokedAt).not.toBeNull();
        expect(verified.reviewB?.state).toBe("erased");
        expect(verified.reviewB?.scrubbedAt).not.toBeNull();
        expect(verified.reviewB?.emailHmac).toBeNull();
        expect(verified.recipients.map((r) => r.hmac)).toEqual([
          emailHmac(keyring, tenantId!, controlEmail).hmac,
        ]);

        w.clock.advance(2 * DAY);
        const dispatch = await sampling.dispatchDueInvites(tenantId!, 10);
        expect(dispatch).toMatchObject({ claimed: 1, invited: 1, failed: 0 });
        expect(mail.sent.map((m) => m.toEmail)).toEqual([controlEmail]);

        // Direction 2: hammer 5 live 2-session Promise.all races where Session 2 runs guest
        // orders/paid (email -> emailA) concurrently with Session 1's customers/redact targeting
        // the same guest order IDs — zero 40P01 deadlocks and complete erasure every round.
        const cleanSession1Handler = createShopifyShellBridgeHandler({
          secret: SHELL_SECRET,
          pool: appPool,
          clock: w.clock,
          core,
          requests: requests1,
          cro,
          qaAndAi,
          sampling,
        });
        for (let round = 0; round < 5; round++) {
          const roundCustomerId = String(85100 + round);
          const roundEmailA = `f4-burst-a-${round}@example.com`;
          const roundEmailB = `f4-burst-b-${round}@example.com`;
          const orderA = `ord-gb-a-${round}`;
          const orderB = `ord-gb-b-${round}`;

          const { reviewId: roundReviewBId } = await core.submitReview(tenantId!, {
            subject: { kind: "product", productId: "prod-r1" },
            author: { displayName: `Burst B ${round}`, email: roundEmailB },
            content: { title: "Burst", body: "Concurrent guest order race.", rating: 5 },
          });
          await requests1.recordOrderCreated(tenantId!, {
            orderId: orderA,
            customerId: roundCustomerId,
            email: roundEmailA,
            displayName: "Burst A",
            hasMarketingConsent: true,
            isTestOrder: false,
            items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
          });
          await requests2.recordOrderCreated(tenantId!, {
            orderId: orderB,
            customerId: null,
            email: roundEmailB,
            displayName: "Burst Guest B",
            hasMarketingConsent: true,
            isTestOrder: false,
            items: [{ lineItemId: "li-b", productId: "prod-r1", title: "Mug", imageUrl: null }],
          });

          const [r1, r2] = await Promise.all([
            cleanSession1Handler(
              signedShellRequest(
                "redact-customer",
                {
                  shopDomain,
                  shopId,
                  customerId: `gid://shopify/Customer/${roundCustomerId}`,
                  ordersToRedact: [orderA, orderB],
                },
                w.clock.now().getTime(),
              ),
            ),
            session2Handler(
              signedShellRequest(
                "order-event",
                {
                  shopDomain,
                  shopId,
                  topic: "orders/paid",
                  body: JSON.stringify({
                    id: orderB,
                    email: roundEmailA,
                    buyer_accepts_marketing: true,
                    line_items: [{ id: "li-b", product_id: "prod-r1", title: "Mug" }],
                  }),
                },
                w.clock.now().getTime(),
              ),
            ),
          ]);
          expect(r1.status).toBe(200);
          expect(r2.status).toBe(200);

          const roundCheck = await withTenantTransaction(appPool, tenantId!, async (db) => {
            const ord = await db.query<{ emailHmac: string | null; revokedAt: Date | null }>(
              `select email_hmac as "emailHmac", revoked_at as "revokedAt"
               from review_request_order where tenant_id = $1 and order_id = $2`,
              [tenantId, orderB],
            );
            const rev = await db.query<{ state: string; emailHmac: string | null }>(
              `select state, author_email_hmac as "emailHmac"
               from review where tenant_id = $1 and id = $2`,
              [tenantId, roundReviewBId],
            );
            return { ord: ord.rows[0], rev: rev.rows[0] };
          });
          expect(roundCheck.ord?.emailHmac).toBeNull();
          expect(roundCheck.ord?.revokedAt).not.toBeNull();
          // Note: if Session 2's orders/paid committed strictly BEFORE Session 1's
          // beginCustomerRedactionJob started (pre-redaction timeline), ord-gb-b already had emailA
          // before redaction started; otherwise Review B MUST be erased!
          if (roundCheck.rev?.state === "erased") {
            expect(roundCheck.rev.emailHmac).toBeNull();
          }
        }
      } finally {
        await secondSessionPool.end();
      }
    });

    it("FINAL5-P1: late guest orders/create with already-known orderId and email right before job completion bumps revision and gets completely scrubbed (reviews_app)", async () => {
      const shopDomain = `final5-late-guest-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const core = createReviewCore({ pool: appPool, clock: w.clock, keyring });
      const mail = new CaptureMailProvider();
      const requests = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const cro = createCheckoutCroService({
        pool: appPool,
        clock: w.clock,
        core,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const qaAndAi = createQaAndAiService({ pool: appPool, clock: w.clock, keyring });
      const sampling = createSamplingService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        sender: requests.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });

      const customerId = "85091";
      const emailA = "f5-late-guest-a@example.com";

      await requests.recordOrderCreated(tenantId!, {
        orderId: "ord-f4-a",
        customerId,
        email: emailA,
        displayName: "Buyer A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });

      const cleanHandler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core,
        requests,
        cro,
        qaAndAi,
        sampling,
      });

      // Inject Astra's exact late-guest interleaving immediately BEFORE completeCustomerRedactionJob
      // runs: ONLY `ord-late` (already listed in ordersToRedact AND carrying already-known emailA,
      // so zero new array elements are added!). `forceBumpRevision: true` ALONE must bump
      // `revision`, causing CAS completion to fail and forcing Pass 2 to scrub `ord-late`!
      let injectedLateGuest = false;
      let completeCalls = 0;
      let revisionBeforeInject = 0;
      let revisionAfterInject = 0;
      const wrappedRequests: typeof requests = {
        ...requests,
        async completeCustomerRedactionJob(tid, jid, expRev) {
          completeCalls++;
          if (!injectedLateGuest) {
            injectedLateGuest = true;
            revisionBeforeInject = expRev ?? 0;
            const lateListed = await cleanHandler(
              signedShellRequest(
                "order-event",
                {
                  shopDomain,
                  shopId,
                  topic: "orders/create",
                  body: JSON.stringify({
                    id: "ord-late",
                    email: emailA,
                    buyer_accepts_marketing: true,
                    line_items: [{ id: "li-late", product_id: "prod-r1", title: "Mug" }],
                  }),
                },
                w.clock.now().getTime(),
              ),
            );
            expect(lateListed.status).toBe(200);
            const revCheck = await withTenantTransaction(appPool, tenantId!, (db) =>
              db.query<{ revision: number }>(
                `select revision from customer_redaction_job
                 where tenant_id = $1 and id = $2`,
                [tenantId, jid],
              ),
            );
            revisionAfterInject = revCheck.rows[0]!.revision;
          }
          return requests.completeCustomerRedactionJob(tid, jid, expRev);
        },
      };

      const handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core,
        requests: wrappedRequests,
        cro,
        qaAndAi,
        sampling,
      });

      const res = await handler(
        signedShellRequest(
          "redact-customer",
          {
            shopDomain,
            shopId,
            customerId: `gid://shopify/Customer/${customerId}`,
            ordersToRedact: ["ord-f4-a", "ord-f4-b", "ord-late"],
          },
          w.clock.now().getTime(),
        ),
      );
      expect(res.status).toBe(200);
      expect(injectedLateGuest).toBe(true);
      expect(revisionAfterInject).toBe(revisionBeforeInject + 1);
      // First completion CAS failed due to forceBumpRevision; second completed after Pass 2 scrubbed!
      expect(completeCalls).toBe(2);

      const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
        const orders = await db.query<{
          orderId: string;
          customerId: string | null;
          emailHmac: string | null;
          recipientEmailEnc: string | null;
          revokedAt: Date | null;
          hasMarketingConsent: boolean;
        }>(
          `select order_id as "orderId", customer_id as "customerId", email_hmac as "emailHmac",
             recipient_email_enc as "recipientEmailEnc", revoked_at as "revokedAt",
             has_marketing_consent as "hasMarketingConsent"
           from review_request_order
           where tenant_id = $1 and order_id = 'ord-late'`,
          [tenantId],
        );
        const openJobs = await db.query<{ n: number }>(
          `select count(*)::int as n from customer_redaction_job
           where tenant_id = $1 and completed_at is null`,
          [tenantId],
        );
        return { order: orders.rows[0], openJobs: openJobs.rows[0]!.n };
      });

      expect(verified.openJobs).toBe(0);
      expect(verified.order).toBeDefined();
      expect(verified.order?.customerId).toBeNull();
      expect(verified.order?.emailHmac).toBeNull();
      expect(verified.order?.recipientEmailEnc).toBeNull();
      expect(verified.order?.revokedAt).not.toBeNull();
      expect(verified.order?.hasMarketingConsent).toBe(false);
    });

    it("FINAL5-P1 (unlisted guest by email_hmac): late guest orders/create NOT listed in ordersToRedact still matches open job by email_hmacs and gets completely scrubbed (reviews_app)", async () => {
      const shopDomain = `final5-late-unlisted-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const core = createReviewCore({ pool: appPool, clock: w.clock, keyring });
      const mail = new CaptureMailProvider();
      const requests = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const cro = createCheckoutCroService({
        pool: appPool,
        clock: w.clock,
        core,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const qaAndAi = createQaAndAiService({ pool: appPool, clock: w.clock, keyring });
      const sampling = createSamplingService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        sender: requests.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });

      const customerId = "85092";
      const emailA = "f5-late-unlisted-a@example.com";

      await requests.recordOrderCreated(tenantId!, {
        orderId: "ord-f5-a",
        customerId,
        email: emailA,
        displayName: "Buyer A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });

      const cleanHandler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core,
        requests,
        cro,
        qaAndAi,
        sampling,
      });

      let injected = false;
      let completeCalls = 0;
      const wrappedRequests: typeof requests = {
        ...requests,
        async completeCustomerRedactionJob(tid, jid, expRev) {
          completeCalls++;
          if (!injected) {
            injected = true;
            const res = await cleanHandler(
              signedShellRequest(
                "order-event",
                {
                  shopDomain,
                  shopId,
                  topic: "orders/create",
                  body: JSON.stringify({
                    id: "ord-late-unlisted",
                    email: emailA,
                    buyer_accepts_marketing: true,
                    line_items: [{ id: "li-unlisted", product_id: "prod-r1", title: "Mug" }],
                  }),
                },
                w.clock.now().getTime(),
              ),
            );
            expect(res.status).toBe(200);
          }
          return requests.completeCustomerRedactionJob(tid, jid, expRev);
        },
      };

      const handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core,
        requests: wrappedRequests,
        cro,
        qaAndAi,
        sampling,
      });

      const res = await handler(
        signedShellRequest(
          "redact-customer",
          {
            shopDomain,
            shopId,
            customerId: `gid://shopify/Customer/${customerId}`,
            ordersToRedact: ["ord-f5-a"],
          },
          w.clock.now().getTime(),
        ),
      );
      expect(res.status).toBe(200);
      expect(injected).toBe(true);
      expect(completeCalls).toBe(2);

      const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
        const order = await db.query<{
          customerId: string | null;
          emailHmac: string | null;
          recipientEmailEnc: string | null;
          revokedAt: Date | null;
          hasMarketingConsent: boolean;
        }>(
          `select customer_id as "customerId", email_hmac as "emailHmac",
             recipient_email_enc as "recipientEmailEnc", revoked_at as "revokedAt",
             has_marketing_consent as "hasMarketingConsent"
           from review_request_order
           where tenant_id = $1 and order_id = 'ord-late-unlisted'`,
          [tenantId],
        );
        const openJobs = await db.query<{ n: number }>(
          `select count(*)::int as n from customer_redaction_job
           where tenant_id = $1 and completed_at is null`,
          [tenantId],
        );
        return { order: order.rows[0], openJobs: openJobs.rows[0]!.n };
      });

      expect(verified.openJobs).toBe(0);
      expect(verified.order?.customerId).toBeNull();
      expect(verified.order?.emailHmac).toBeNull();
      expect(verified.order?.recipientEmailEnc).toBeNull();
      expect(verified.order?.revokedAt).not.toBeNull();
      expect(verified.order?.hasMarketingConsent).toBe(false);
    });

    it.each(["listed", "unlisted"] as const)(
      "FINAL7-P1-01 (%s): live 2-session PG18 redaction blocks on EXCLUSIVE tenant gate while guest orders/create is uncommitted, then sees and scrubs it (reviews_app)",
      async (listing) => {
        const shopDomain = `final7-p1-01-${listing}-${randomBytes(4).toString("hex")}.myshopify.com`;
        const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
        const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
        expect(tenantId).toBeTruthy();
        await enableSamplingMailPolicy(w, tenantId!);

        const secondSessionPool = await reviewsAppPool(w.pool, 4);
        try {
          const core1 = createReviewCore({ pool: appPool, clock: w.clock, keyring });
          const mail = new CaptureMailProvider();
          const requests1 = createRequestService({
            pool: appPool,
            clock: w.clock,
            keyring,
            core: core1,
            mailProvider: mail,
            senderHmacSecret: SENDER_SECRET,
            appBaseUrl: BASE_URL,
          });
          const cro1 = createCheckoutCroService({
            pool: appPool,
            clock: w.clock,
            core: core1,
            tenantSecret: () => "cro-hardening-secret-32-bytes!!",
          });
          const qaAndAi1 = createQaAndAiService({ pool: appPool, clock: w.clock, keyring });
          const sampling1 = createSamplingService({
            pool: appPool,
            clock: w.clock,
            keyring,
            core: core1,
            sender: requests1.sender,
            appBaseUrl: BASE_URL,
            senderHmacSecret: SENDER_SECRET,
          });

          const customerId = listing === "listed" ? "85095" : "85096";
          const emailA = `final7-p1-01-${listing}@example.com`;
          const lateOrderId = listing === "listed" ? "ord-late-f7" : "ord-late-f7-unlisted";

          await requests1.recordOrderCreated(tenantId!, {
            orderId: "ord-f7-a",
            customerId,
            email: emailA,
            displayName: "Buyer A",
            hasMarketingConsent: true,
            isTestOrder: false,
            items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
          });

          let markInserted!: () => void;
          const inserted = new Promise<void>((resolve) => {
            markInserted = resolve;
          });
          let allowCommit!: () => void;
          const releaseCommit = new Promise<void>((resolve) => {
            allowCommit = resolve;
          });

          let pausedOnce = false;
          const interceptedPool2 = new Proxy(secondSessionPool, {
            get(target, prop, receiver) {
              if (prop === "connect") {
                return async () => {
                  const client = await target.connect();
                  const origQuery = client.query.bind(client) as (
                    ...args: unknown[]
                  ) => Promise<pg.QueryResult>;
                  (client as unknown as { query: (...args: unknown[]) => unknown }).query = async (
                    ...args: unknown[]
                  ) => {
                    const first = args[0];
                    const sql =
                      typeof first === "string"
                        ? first
                        : first && typeof first === "object" && "text" in first
                          ? String((first as { text?: unknown }).text ?? "")
                          : "";
                    const result = await origQuery(...args);
                    if (!pausedOnce && sql.includes("insert into review_request_order")) {
                      pausedOnce = true;
                      markInserted();
                      await releaseCommit;
                    }
                    return result;
                  };
                  return client;
                };
              }
              const value = Reflect.get(target, prop, receiver);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });

          const core2 = createReviewCore({ pool: interceptedPool2, clock: w.clock, keyring });
          const requests2 = createRequestService({
            pool: interceptedPool2,
            clock: w.clock,
            keyring,
            core: core2,
            mailProvider: mail,
            senderHmacSecret: SENDER_SECRET,
            appBaseUrl: BASE_URL,
          });
          const session2Handler = createShopifyShellBridgeHandler({
            secret: SHELL_SECRET,
            pool: interceptedPool2,
            clock: w.clock,
            core: core2,
            requests: requests2,
            cro: createCheckoutCroService({
              pool: interceptedPool2,
              clock: w.clock,
              core: core2,
              tenantSecret: () => "cro-hardening-secret-32-bytes!!",
            }),
            sampling: sampling1,
          });
          const session1Handler = createShopifyShellBridgeHandler({
            secret: SHELL_SECRET,
            pool: appPool,
            clock: w.clock,
            core: core1,
            requests: requests1,
            cro: cro1,
            qaAndAi: qaAndAi1,
            sampling: sampling1,
          });

          // 1. Session 2 acquires SHARED on tenant_redaction_gate, inserts guest order, and pauses uncommitted.
          const guestPromise = session2Handler(
            signedShellRequest(
              "order-event",
              {
                shopDomain,
                shopId,
                topic: "orders/create",
                body: JSON.stringify({
                  id: lateOrderId,
                  email: emailA,
                  buyer_accepts_marketing: true,
                  line_items: [{ id: "li-late", product_id: "prod-r1", title: "Mug" }],
                }),
              },
              w.clock.now().getTime(),
            ),
          );
          await inserted;

          // 2. Launch Session 1's full redaction while Session 2 holds SHARED uncommitted.
          let redactSettled = false;
          const redactPromise = session1Handler(
            signedShellRequest(
              "redact-customer",
              {
                shopDomain,
                shopId,
                customerId: `gid://shopify/Customer/${customerId}`,
                ordersToRedact: listing === "listed" ? ["ord-f7-a", lateOrderId] : ["ord-f7-a"],
              },
              w.clock.now().getTime(),
            ),
          ).finally(() => {
            redactSettled = true;
          });

          // 3. Prove Session 1 genuinely blocks in PG18 waiting on the advisory lock!
          let waitedOnAdvisory = false;
          for (let attempt = 0; attempt < 150; attempt++) {
            const { rows } = await w.pool.query<{ n: number }>(
              `select count(*)::int as n from pg_stat_activity
               where datname = current_database()
                 and wait_event_type = 'Lock'
                 and wait_event = 'advisory'
                 and pid <> pg_backend_pid()`,
            );
            if ((rows[0]?.n ?? 0) > 0) {
              waitedOnAdvisory = true;
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 15));
          }
          expect(waitedOnAdvisory).toBe(true);
          expect(redactSettled).toBe(false);

          // 4. Release Session 2 to commit -> Session 1 unblocks, sees committed guest order, and scrubs it!
          allowCommit();
          const [guestRes, redactRes] = await Promise.all([guestPromise, redactPromise]);
          expect(guestRes.status).toBe(200);
          expect(redactRes.status).toBe(200);

          const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
            const order = await db.query<{
              customerId: string | null;
              emailHmac: string | null;
              recipientEmailEnc: string | null;
              revokedAt: Date | null;
              hasMarketingConsent: boolean;
            }>(
              `select customer_id as "customerId", email_hmac as "emailHmac",
                 recipient_email_enc as "recipientEmailEnc", revoked_at as "revokedAt",
                 has_marketing_consent as "hasMarketingConsent"
               from review_request_order
               where tenant_id = $1 and order_id = $2`,
              [tenantId, lateOrderId],
            );
            const openJobs = await db.query<{ n: number }>(
              `select count(*)::int as n from customer_redaction_job
               where tenant_id = $1 and completed_at is null`,
              [tenantId],
            );
            return { order: order.rows[0], openJobs: openJobs.rows[0]!.n };
          });

          expect(verified.openJobs).toBe(0);
          expect(verified.order).toBeDefined();
          expect(verified.order?.customerId).toBeNull();
          expect(verified.order?.emailHmac).toBeNull();
          expect(verified.order?.recipientEmailEnc).toBeNull();
          expect(verified.order?.revokedAt).not.toBeNull();
          expect(verified.order?.hasMarketingConsent).toBe(false);
        } finally {
          await secondSessionPool.end();
        }
      },
    );

    it("FINAL7-P1-02: listed guest order carrying a brand-new emailC concurrent with completeCustomerRedactionJob durably merges emailC and erases order, review, sampling, and suppression (reviews_app)", async () => {
      const shopDomain = `final7-p1-02-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const secondSessionPool = await reviewsAppPool(w.pool, 4);
      try {
        const core1 = createReviewCore({ pool: appPool, clock: w.clock, keyring });
        const mail = new CaptureMailProvider();
        const requests1 = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring,
          core: core1,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const cro1 = createCheckoutCroService({
          pool: appPool,
          clock: w.clock,
          core: core1,
          tenantSecret: () => "cro-hardening-secret-32-bytes!!",
        });
        const qaAndAi1 = createQaAndAiService({ pool: appPool, clock: w.clock, keyring });
        const sampling1 = createSamplingService({
          pool: appPool,
          clock: w.clock,
          keyring,
          core: core1,
          sender: requests1.sender,
          appBaseUrl: BASE_URL,
          senderHmacSecret: SENDER_SECRET,
        });

        const customerId = "85097";
        const emailA = "final7-p1-02-a@example.com";
        const emailC = "final7-p1-02-c@example.com";
        const controlEmail = "final7-p1-02-ctrl@example.com";

        const draft = await sampling1.createCampaign(tenantId!, {
          name: "FINAL7-P1-02 New Email C",
          productIds: ["prod-r1"],
          disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
          inviteDelayDays: 1,
        });
        const campaign = await sampling1.transition(tenantId!, draft.id, "activate");
        await sampling1.enrollRecipients(tenantId!, campaign.id, [
          { email: emailA, productId: "prod-r1" },
          { email: emailC, productId: "prod-r1" },
          { email: controlEmail, productId: "prod-r1" },
        ]);
        const enrolled = await sampling1.listRecipients(tenantId!, campaign.id);
        await sampling1.markShipped(
          tenantId!,
          campaign.id,
          enrolled.map((r) => r.id),
        );
        const { reviewId: reviewCId } = await core1.submitReview(tenantId!, {
          subject: { kind: "product", productId: "prod-r1" },
          author: { displayName: "Onsite C", email: emailC },
          content: { title: "Onsite C", body: "Email-only review by C.", rating: 5 },
        });
        await requests1.recordOrderCreated(tenantId!, {
          orderId: "ord-f7-p2-a",
          customerId,
          email: emailA,
          displayName: "Buyer A",
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
        });

        let markInserted!: () => void;
        const inserted = new Promise<void>((resolve) => {
          markInserted = resolve;
        });
        let allowMergeAndCommit!: () => void;
        const releaseMergeAndCommit = new Promise<void>((resolve) => {
          allowMergeAndCommit = resolve;
        });

        let pausedOnce = false;
        const interceptedPool2 = new Proxy(secondSessionPool, {
          get(target, prop, receiver) {
            if (prop === "connect") {
              return async () => {
                const client = await target.connect();
                const origQuery = client.query.bind(client) as (
                  ...args: unknown[]
                ) => Promise<pg.QueryResult>;
                (client as unknown as { query: (...args: unknown[]) => unknown }).query = async (
                  ...args: unknown[]
                ) => {
                  const first = args[0];
                  const sql =
                    typeof first === "string"
                      ? first
                      : first && typeof first === "object" && "text" in first
                        ? String((first as { text?: unknown }).text ?? "")
                        : "";
                  const result = await origQuery(...args);
                  if (!pausedOnce && sql.includes("insert into review_request_order")) {
                    pausedOnce = true;
                    markInserted();
                    await releaseMergeAndCommit;
                  }
                  return result;
                };
                return client;
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });

        const core2 = createReviewCore({ pool: interceptedPool2, clock: w.clock, keyring });
        const requests2 = createRequestService({
          pool: interceptedPool2,
          clock: w.clock,
          keyring,
          core: core2,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const session2Handler = createShopifyShellBridgeHandler({
          secret: SHELL_SECRET,
          pool: interceptedPool2,
          clock: w.clock,
          core: core2,
          requests: requests2,
          cro: createCheckoutCroService({
            pool: interceptedPool2,
            clock: w.clock,
            core: core2,
            tenantSecret: () => "cro-hardening-secret-32-bytes!!",
          }),
          sampling: sampling1,
        });

        let completeCalls = 0;
        let waitedOnAdvisory = false;
        let guestPromise: Promise<Response> | null = null;
        const wrappedRequests1: typeof requests1 = {
          ...requests1,
          async completeCustomerRedactionJob(tid, jid, expRev) {
            completeCalls++;
            if (completeCalls === 1) {
              // Session 2 starts listed guest order carrying a BRAND-NEW emailC and pauses mid-tx.
              guestPromise = session2Handler(
                signedShellRequest(
                  "order-event",
                  {
                    shopDomain,
                    shopId,
                    topic: "orders/create",
                    body: JSON.stringify({
                      id: "ord-late-c",
                      email: emailC,
                      buyer_accepts_marketing: true,
                      line_items: [{ id: "li-c", product_id: "prod-r1", title: "Mug" }],
                    }),
                  },
                  w.clock.now().getTime(),
                ),
              );
              await inserted;

              // Now Session 1 attempts completeCustomerRedactionJob — MUST block on EXCLUSIVE gate!
              const completePromise = requests1.completeCustomerRedactionJob(tid, jid, expRev);
              for (let attempt = 0; attempt < 150; attempt++) {
                const { rows } = await w.pool.query<{ n: number }>(
                  `select count(*)::int as n from pg_stat_activity
                   where datname = current_database()
                     and wait_event_type = 'Lock'
                     and wait_event = 'advisory'
                     and pid <> pg_backend_pid()`,
                );
                if ((rows[0]?.n ?? 0) > 0) {
                  waitedOnAdvisory = true;
                  break;
                }
                await new Promise((resolve) => setTimeout(resolve, 15));
              }
              allowMergeAndCommit();
              const [guestRes, completeRes] = await Promise.all([guestPromise, completePromise]);
              expect(guestRes.status).toBe(200);
              expect(completeRes.completed).toBe(false);
              return completeRes;
            }
            return requests1.completeCustomerRedactionJob(tid, jid, expRev);
          },
        };

        const session1Handler = createShopifyShellBridgeHandler({
          secret: SHELL_SECRET,
          pool: appPool,
          clock: w.clock,
          core: core1,
          requests: wrappedRequests1,
          cro: cro1,
          qaAndAi: qaAndAi1,
          sampling: sampling1,
        });

        const redactRes = await session1Handler(
          signedShellRequest(
            "redact-customer",
            {
              shopDomain,
              shopId,
              customerId: `gid://shopify/Customer/${customerId}`,
              ordersToRedact: ["ord-f7-p2-a", "ord-late-c"],
            },
            w.clock.now().getTime(),
          ),
        );
        expect(redactRes.status).toBe(200);
        expect(waitedOnAdvisory).toBe(true);
        expect(completeCalls).toBe(2);

        const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
          const orderC = await db.query<{
            customerId: string | null;
            emailHmac: string | null;
            recipientEmailEnc: string | null;
            revokedAt: Date | null;
            hasMarketingConsent: boolean;
          }>(
            `select customer_id as "customerId", email_hmac as "emailHmac",
               recipient_email_enc as "recipientEmailEnc", revoked_at as "revokedAt",
               has_marketing_consent as "hasMarketingConsent"
             from review_request_order
             where tenant_id = $1 and order_id = 'ord-late-c'`,
            [tenantId],
          );
          const reviewC = await db.query<{
            state: string;
            scrubbedAt: Date | null;
            emailHmac: string | null;
          }>(
            `select state, scrubbed_at as "scrubbedAt", author_email_hmac as "emailHmac"
             from review where tenant_id = $1 and id = $2`,
            [tenantId, reviewCId],
          );
          const recipients = await db.query<{ hmac: string }>(
            "select email_hmac as hmac from sampling_recipient where tenant_id = $1",
            [tenantId],
          );
          const suppressions = await db.query<{ hmac: string | null }>(
            `select email_hmac as hmac from suppression
             where tenant_id = $1 and erasure_locked = true`,
            [tenantId],
          );
          const openJobs = await db.query<{ n: number }>(
            `select count(*)::int as n from customer_redaction_job
             where tenant_id = $1 and completed_at is null`,
            [tenantId],
          );
          return {
            orderC: orderC.rows[0],
            reviewC: reviewC.rows[0],
            recipients: recipients.rows,
            suppressions: suppressions.rows,
            openJobs: openJobs.rows[0]!.n,
          };
        });

        expect(verified.openJobs).toBe(0);
        expect(verified.orderC?.customerId).toBeNull();
        expect(verified.orderC?.emailHmac).toBeNull();
        expect(verified.orderC?.recipientEmailEnc).toBeNull();
        expect(verified.orderC?.revokedAt).not.toBeNull();
        expect(verified.orderC?.hasMarketingConsent).toBe(false);
        expect(verified.reviewC?.state).toBe("erased");
        expect(verified.reviewC?.scrubbedAt).not.toBeNull();
        expect(verified.reviewC?.emailHmac).toBeNull();
        expect(verified.suppressions.map((s) => s.hmac)).toContain(
          emailHmac(keyring, tenantId!, emailC).hmac,
        );
        expect(verified.recipients.map((r) => r.hmac)).toEqual([
          emailHmac(keyring, tenantId!, controlEmail).hmac,
        ]);

        w.clock.advance(2 * DAY);
        const dispatch = await sampling1.dispatchDueInvites(tenantId!, 10);
        expect(dispatch).toMatchObject({ claimed: 1, invited: 1, failed: 0 });
        expect(mail.sent.map((m) => m.toEmail)).toEqual([controlEmail]);
      } finally {
        await secondSessionPool.end();
      }
    });

    it("FINAL7-P1-03: 10 live 2-session PG18 rounds of shared-email customers C & D redacting concurrently with orders/paid produce zero 40P01 deadlocks and complete erasure (reviews_app)", async () => {
      const shopDomain = `final7-p1-03-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const secondSessionPool = await reviewsAppPool(w.pool, 4);
      try {
        const core1 = createReviewCore({ pool: appPool, clock: w.clock, keyring });
        const core2 = createReviewCore({ pool: secondSessionPool, clock: w.clock, keyring });
        const mail = new CaptureMailProvider();
        const requests1 = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring,
          core: core1,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const requests2 = createRequestService({
          pool: secondSessionPool,
          clock: w.clock,
          keyring,
          core: core2,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const sampling1 = createSamplingService({
          pool: appPool,
          clock: w.clock,
          keyring,
          core: core1,
          sender: requests1.sender,
          appBaseUrl: BASE_URL,
          senderHmacSecret: SENDER_SECRET,
        });
        const handler1 = createShopifyShellBridgeHandler({
          secret: SHELL_SECRET,
          pool: appPool,
          clock: w.clock,
          core: core1,
          requests: requests1,
          cro: createCheckoutCroService({
            pool: appPool,
            clock: w.clock,
            core: core1,
            tenantSecret: () => "cro-hardening-secret-32-bytes!!",
          }),
          qaAndAi: createQaAndAiService({ pool: appPool, clock: w.clock, keyring }),
          sampling: sampling1,
        });
        const handler2 = createShopifyShellBridgeHandler({
          secret: SHELL_SECRET,
          pool: secondSessionPool,
          clock: w.clock,
          core: core2,
          requests: requests2,
          cro: createCheckoutCroService({
            pool: secondSessionPool,
            clock: w.clock,
            core: core2,
            tenantSecret: () => "cro-hardening-secret-32-bytes!!",
          }),
          qaAndAi: createQaAndAiService({ pool: secondSessionPool, clock: w.clock, keyring }),
          sampling: sampling1,
        });

        for (let round = 0; round < 10; round++) {
          const custC = String(86000 + round * 2);
          const custD = String(86001 + round * 2);
          const sharedEmail = `f7-shared-${round}@example.com`;
          const order1 = `ord-f7-${String(round).padStart(2, "0")}-1`;
          const order2 = `ord-f7-${String(round).padStart(2, "0")}-2`;

          await requests1.recordOrderCreated(tenantId!, {
            orderId: order1,
            customerId: custC,
            email: sharedEmail,
            displayName: "Customer C",
            hasMarketingConsent: true,
            isTestOrder: false,
            items: [{ lineItemId: "li-1", productId: "prod-r1", title: "Mug", imageUrl: null }],
          });
          await requests1.handleFulfillmentDelivered(tenantId!, order1);
          await requests2.recordOrderCreated(tenantId!, {
            orderId: order2,
            customerId: custD,
            email: sharedEmail,
            displayName: "Customer D",
            hasMarketingConsent: true,
            isTestOrder: false,
            items: [{ lineItemId: "li-2", productId: "prod-r1", title: "Mug", imageUrl: null }],
          });
          await requests2.handleFulfillmentDelivered(tenantId!, order2);

          // Simultaneously redact Customer C (Session 1), redact Customer D (Session 2),
          // and fire concurrent orders/paid updates on BOTH orders — zero 40P01 deadlocks!
          const [resC, resD, paid1, paid2] = await Promise.all([
            handler1(
              signedShellRequest(
                "redact-customer",
                {
                  shopDomain,
                  shopId,
                  customerId: `gid://shopify/Customer/${custC}`,
                  ordersToRedact: [order1],
                },
                w.clock.now().getTime(),
              ),
            ),
            handler2(
              signedShellRequest(
                "redact-customer",
                {
                  shopDomain,
                  shopId,
                  customerId: `gid://shopify/Customer/${custD}`,
                  ordersToRedact: [order2],
                },
                w.clock.now().getTime(),
              ),
            ),
            handler2(
              signedShellRequest(
                "order-event",
                {
                  shopDomain,
                  shopId,
                  topic: "orders/paid",
                  body: JSON.stringify({
                    id: order1,
                    email: sharedEmail,
                    customer: { id: custC, email_marketing_consent: { state: "subscribed" } },
                    line_items: [{ id: "li-1", product_id: "prod-r1", title: "Mug" }],
                  }),
                },
                w.clock.now().getTime(),
              ),
            ),
            handler1(
              signedShellRequest(
                "order-event",
                {
                  shopDomain,
                  shopId,
                  topic: "orders/paid",
                  body: JSON.stringify({
                    id: order2,
                    email: sharedEmail,
                    customer: { id: custD, email_marketing_consent: { state: "subscribed" } },
                    line_items: [{ id: "li-2", product_id: "prod-r1", title: "Mug" }],
                  }),
                },
                w.clock.now().getTime(),
              ),
            ),
          ]);
          expect(resC.status).toBe(200);
          expect(resD.status).toBe(200);
          expect(paid1.status).toBe(200);
          expect(paid2.status).toBe(200);

          const check = await withTenantTransaction(appPool, tenantId!, async (db) => {
            const orders = await db.query<{
              orderId: string;
              emailHmac: string | null;
              revokedAt: Date | null;
            }>(
              `select order_id as "orderId", email_hmac as "emailHmac", revoked_at as "revokedAt"
               from review_request_order
               where tenant_id = $1 and order_id in ($2, $3)
               order by order_id asc`,
              [tenantId, order1, order2],
            );
            const openJobs = await db.query<{ n: number }>(
              `select count(*)::int as n from customer_redaction_job
               where tenant_id = $1 and completed_at is null`,
              [tenantId],
            );
            return { orders: orders.rows, openJobs: openJobs.rows[0]!.n };
          });
          expect(check.openJobs).toBe(0);
          expect(check.orders).toHaveLength(2);
          for (const row of check.orders) {
            expect(row.emailHmac).toBeNull();
            expect(row.revokedAt).not.toBeNull();
          }
        }
      } finally {
        await secondSessionPool.end();
      }
    });

    it("FINAL8-P1-01: sampling review submitted after Pass 1 review erasure and before sampling cleanup bumps open job revision and is erased & scrubbed before completion (reviews_app)", async () => {
      const shopDomain = `final8-p1-01-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const core = createReviewCore({ pool: appPool, clock: w.clock, keyring });
      const mail = new CaptureMailProvider();
      const requests = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const cro = createCheckoutCroService({
        pool: appPool,
        clock: w.clock,
        core,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const qaAndAi = createQaAndAiService({ pool: appPool, clock: w.clock, keyring });
      const sampling = createSamplingService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        sender: requests.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });

      const customerId = "86101";
      const emailA = "final8-p1-01-a@example.com";

      const draft = await sampling.createCampaign(tenantId!, {
        name: "FINAL8-P1-01 Late Sampling Submit",
        productIds: ["prod-r1"],
        disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
        inviteDelayDays: 1,
      });
      const campaign = await sampling.transition(tenantId!, draft.id, "activate");
      await sampling.enrollRecipients(tenantId!, campaign.id, [
        { email: emailA, productId: "prod-r1" },
      ]);
      const [recipient] = await sampling.listRecipients(tenantId!, campaign.id);
      await sampling.markShipped(tenantId!, campaign.id, [recipient!.id]);
      w.clock.advance(2 * DAY);
      const dispatched = await sampling.dispatchDueInvites(tenantId!, 10);
      expect(dispatched).toMatchObject({ claimed: 1, invited: 1, failed: 0 });

      const sampleToken = mintSamplingToken(
        keyring,
        {
          tenantId: tenantId!,
          campaignId: campaign.id,
          recipientId: recipient!.id,
          productId: "prod-r1",
        },
        Math.floor(w.clock.now().getTime() / 1000),
      );

      await requests.recordOrderCreated(tenantId!, {
        orderId: "ord-f8-a",
        customerId,
        email: emailA,
        displayName: "Buyer A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });

      let submittedSampleReviewId = "";
      let completeCalls = 0;
      let revisionBeforeSubmit = 0;
      let revisionAfterSubmit = 0;

      const wrappedSampling: Pick<SamplingService, "eraseForEmails"> = {
        async eraseForEmails(tid, emails, extraHmacs) {
          if (!submittedSampleReviewId) {
            const before = await withTenantTransaction(appPool, tenantId!, (db) =>
              db.query<{ revision: number }>(
                `select revision from customer_redaction_job
                 where tenant_id = $1 and completed_at is null`,
                [tenantId],
              ),
            );
            revisionBeforeSubmit = before.rows[0]!.revision;

            // Exact Astra 6.3 interleaving: recipient submits via valid sampling link right
            // AFTER Pass 1 review erasure and right BEFORE sampling cleanup!
            const created = await sampling.submitSample(sampleToken, {
              title: "Late sample review",
              body: "Submitted right before sampling cleanup.",
              rating: 5,
              authorDisplayName: "Buyer A",
            });
            submittedSampleReviewId = created.reviewId;

            const after = await withTenantTransaction(appPool, tenantId!, (db) =>
              db.query<{ revision: number }>(
                `select revision from customer_redaction_job
                 where tenant_id = $1 and completed_at is null`,
                [tenantId],
              ),
            );
            revisionAfterSubmit = after.rows[0]!.revision;
          }
          return sampling.eraseForEmails(tid, emails, extraHmacs);
        },
      };

      const wrappedRequests: typeof requests = {
        ...requests,
        async completeCustomerRedactionJob(tid, jid, expRev) {
          completeCalls++;
          return requests.completeCustomerRedactionJob(tid, jid, expRev);
        },
      };

      const handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core,
        requests: wrappedRequests,
        cro,
        qaAndAi,
        sampling: wrappedSampling,
      });

      const res = await handler(
        signedShellRequest(
          "redact-customer",
          {
            shopDomain,
            shopId,
            customerId: `gid://shopify/Customer/${customerId}`,
            ordersToRedact: ["ord-f8-a"],
          },
          w.clock.now().getTime(),
        ),
      );
      expect(res.status).toBe(200);
      expect(submittedSampleReviewId).toBeTruthy();
      expect(revisionAfterSubmit).toBe(revisionBeforeSubmit + 1);
      // Pass 1 completion CAS refused; Pass 2 erased & scrubbed the late sampling review!
      expect(completeCalls).toBe(2);

      const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
        const rev = await db.query<{
          state: string;
          scrubbedAt: Date | null;
          emailHmac: string | null;
          authorDisplayName: string | null;
        }>(
          `select state, scrubbed_at as "scrubbedAt", author_email_hmac as "emailHmac",
             author_display_name as "authorDisplayName"
           from review where tenant_id = $1 and id = $2`,
          [tenantId, submittedSampleReviewId],
        );
        const recipients = await db.query<{ n: number }>(
          "select count(*)::int as n from sampling_recipient where tenant_id = $1",
          [tenantId],
        );
        const openJobs = await db.query<{ n: number }>(
          `select count(*)::int as n from customer_redaction_job
           where tenant_id = $1 and completed_at is null`,
          [tenantId],
        );
        return {
          rev: rev.rows[0],
          recipients: recipients.rows[0]!.n,
          openJobs: openJobs.rows[0]!.n,
        };
      });

      expect(verified.openJobs).toBe(0);
      expect(verified.recipients).toBe(0);
      expect(verified.rev).toBeDefined();
      expect(verified.rev?.state).toBe("erased");
      expect(verified.rev?.scrubbedAt).not.toBeNull();
      expect(verified.rev?.emailHmac).toBeNull();
      expect(verified.rev?.authorDisplayName).toBeNull();
    });

    it.each([
      "paid_A_then_create_B",
      "create_B_then_paid_A",
      "listed_create_B_then_paid_A",
    ] as const)(
      "FINAL8-P1-02 (%s): live 2-session PG18 Level 1.5 per-order lock serializes absent-row guest orders/create (B) vs orders/paid (A) with zero stale overwrite and strict redaction-scope isolation (reviews_app)",
      async (ordering) => {
        const shopDomain = `final8-p1-02-${randomBytes(4).toString("hex")}.myshopify.com`;
        const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
        const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
        expect(tenantId).toBeTruthy();
        await enableSamplingMailPolicy(w, tenantId!);

        const guestPool1 = await reviewsAppPool(w.pool, 4);
        const guestPool2 = await reviewsAppPool(w.pool, 4);
        try {
          const core1 = createReviewCore({ pool: appPool, clock: w.clock, keyring });
          const mail = new CaptureMailProvider();
          const requests1 = createRequestService({
            pool: appPool,
            clock: w.clock,
            keyring,
            core: core1,
            mailProvider: mail,
            senderHmacSecret: SENDER_SECRET,
            appBaseUrl: BASE_URL,
          });
          const cro1 = createCheckoutCroService({
            pool: appPool,
            clock: w.clock,
            core: core1,
            tenantSecret: () => "cro-hardening-secret-32-bytes!!",
          });
          const qaAndAi1 = createQaAndAiService({ pool: appPool, clock: w.clock, keyring });
          const sampling1 = createSamplingService({
            pool: appPool,
            clock: w.clock,
            keyring,
            core: core1,
            sender: requests1.sender,
            appBaseUrl: BASE_URL,
            senderHmacSecret: SENDER_SECRET,
          });

          const customerId =
            ordering === "paid_A_then_create_B"
              ? "86111"
              : ordering === "create_B_then_paid_A"
                ? "86112"
                : "86113";
          const emailA = `final8-p2-a-${customerId}@example.com`;
          const emailB = `final8-p2-b-${customerId}@example.com`;
          const controlEmail = `final8-p2-ctrl-${customerId}@example.com`;
          const absentOrderId = `ord-f8-absent-${customerId}`;

          const draft = await sampling1.createCampaign(tenantId!, {
            name: `FINAL8-P1-02 ${ordering}`,
            productIds: ["prod-r1"],
            disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
            inviteDelayDays: 1,
          });
          const campaign = await sampling1.transition(tenantId!, draft.id, "activate");
          await sampling1.enrollRecipients(tenantId!, campaign.id, [
            { email: emailA, productId: "prod-r1" },
            { email: emailB, productId: "prod-r1" },
            { email: controlEmail, productId: "prod-r1" },
          ]);
          const enrolled = await sampling1.listRecipients(tenantId!, campaign.id);
          await sampling1.markShipped(
            tenantId!,
            campaign.id,
            enrolled.map((r) => r.id),
          );
          const { reviewId: reviewBId } = await core1.submitReview(tenantId!, {
            subject: { kind: "product", productId: "prod-r1" },
            author: { displayName: "Guest B", email: emailB },
            content: { title: "Guest B", body: "Email-only B review.", rating: 5 },
          });
          await requests1.recordOrderCreated(tenantId!, {
            orderId: `ord-f8-a-${customerId}`,
            customerId,
            email: emailA,
            displayName: "Buyer A",
            hasMarketingConsent: true,
            isTestOrder: false,
            items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
          });

          // Pause Writer 1 immediately AFTER its Level 1.5 per-order lock + empty SELECT FOR UPDATE
          // (BEFORE INSERT ... ON CONFLICT DO UPDATE), then launch Writer 2 on the exact same
          // absent unlisted `orderId` to prove Writer 2 blocks cleanly at Level 1.5 in PG18!
          let markLockedEmpty!: () => void;
          const lockedEmpty = new Promise<void>((resolve) => {
            markLockedEmpty = resolve;
          });
          let allowWriter1Proceed!: () => void;
          const releaseWriter1 = new Promise<void>((resolve) => {
            allowWriter1Proceed = resolve;
          });
          let pausedOnce = false;

          const interceptedGuestPool1 = new Proxy(guestPool1, {
            get(target, prop, receiver) {
              if (prop === "connect") {
                return async () => {
                  const client = await target.connect();
                  const origQuery = client.query.bind(client) as (
                    ...args: unknown[]
                  ) => Promise<pg.QueryResult>;
                  (client as unknown as { query: (...args: unknown[]) => unknown }).query = async (
                    ...args: unknown[]
                  ) => {
                    const first = args[0];
                    const sql =
                      typeof first === "string"
                        ? first
                        : first && typeof first === "object" && "text" in first
                          ? String((first as { text?: unknown }).text ?? "")
                          : "";
                    const result = await origQuery(...args);
                    if (
                      !pausedOnce &&
                      sql.includes("from review_request_order") &&
                      sql.includes("for update")
                    ) {
                      pausedOnce = true;
                      markLockedEmpty();
                      await releaseWriter1;
                    }
                    return result;
                  };
                  return client;
                };
              }
              const value = Reflect.get(target, prop, receiver);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });

          const makeGuestHandler = (pool: pg.Pool) => {
            const c = createReviewCore({ pool, clock: w.clock, keyring });
            const r = createRequestService({
              pool,
              clock: w.clock,
              keyring,
              core: c,
              mailProvider: mail,
              senderHmacSecret: SENDER_SECRET,
              appBaseUrl: BASE_URL,
            });
            return createShopifyShellBridgeHandler({
              secret: SHELL_SECRET,
              pool,
              clock: w.clock,
              core: c,
              requests: r,
              cro: createCheckoutCroService({
                pool,
                clock: w.clock,
                core: c,
                tenantSecret: () => "cro-hardening-secret-32-bytes!!",
              }),
              sampling: sampling1,
            });
          };
          const guestHandler1 = makeGuestHandler(interceptedGuestPool1);
          const guestHandler2 = makeGuestHandler(guestPool2);

          const makeOrderReq = (topic: "orders/create" | "orders/paid", email: string) =>
            signedShellRequest(
              "order-event",
              {
                shopDomain,
                shopId,
                topic,
                body: JSON.stringify({
                  id: absentOrderId,
                  email,
                  buyer_accepts_marketing: true,
                  line_items: [{ id: "li-absent", product_id: "prod-r1", title: "Mug" }],
                }),
              },
              w.clock.now().getTime(),
            );

          // Pause Session 1 right AFTER handleCustomerRedact (while `job1` is OPEN targeting emailA),
          // and run the live 2-session absent-row race between guest `orders/create` (B) and guest
          // `orders/paid` (A) on the exact same unlisted order ID!
          let raceExecuted = false;
          let writer2BlockedOnL15 = false;
          const wrappedRequests1: typeof requests1 = {
            ...requests1,
            async handleCustomerRedact(tid, cid, email, orderIds, options) {
              const res = await requests1.handleCustomerRedact(tid, cid, email, orderIds, options);
              if (!raceExecuted) {
                raceExecuted = true;
                const writer1Req =
                  ordering === "paid_A_then_create_B"
                    ? makeOrderReq("orders/paid", emailA)
                    : makeOrderReq("orders/create", emailB);
                const writer2Req =
                  ordering === "paid_A_then_create_B"
                    ? makeOrderReq("orders/create", emailB)
                    : makeOrderReq("orders/paid", emailA);

                const p1 = guestHandler1(writer1Req);
                await lockedEmpty;

                let writer2Settled = false;
                const p2 = guestHandler2(writer2Req).finally(() => {
                  writer2Settled = true;
                });

                for (let attempt = 0; attempt < 150; attempt++) {
                  const { rows } = await w.pool.query<{ n: number }>(
                    `select count(*)::int as n from pg_stat_activity
                     where datname = current_database()
                       and wait_event_type = 'Lock'
                       and wait_event = 'advisory'
                       and pid <> pg_backend_pid()`,
                  );
                  if ((rows[0]?.n ?? 0) > 0) {
                    writer2BlockedOnL15 = true;
                    break;
                  }
                  await new Promise((resolve) => setTimeout(resolve, 15));
                }
                expect(writer2BlockedOnL15).toBe(true);
                expect(writer2Settled).toBe(false);

                allowWriter1Proceed();
                const [r1, r2] = await Promise.all([p1, p2]);
                expect(r1.status).toBe(200);
                expect(r2.status).toBe(200);
              }
              return res;
            },
          };

          const session1Handler = createShopifyShellBridgeHandler({
            secret: SHELL_SECRET,
            pool: appPool,
            clock: w.clock,
            core: core1,
            requests: wrappedRequests1,
            cro: cro1,
            qaAndAi: qaAndAi1,
            sampling: sampling1,
          });

          const redactRes = await session1Handler(
            signedShellRequest(
              "redact-customer",
              {
                shopDomain,
                shopId,
                customerId: `gid://shopify/Customer/${customerId}`,
                ordersToRedact:
                  ordering === "listed_create_B_then_paid_A"
                    ? [`ord-f8-a-${customerId}`, absentOrderId]
                    : [`ord-f8-a-${customerId}`],
              },
              w.clock.now().getTime(),
            ),
          );
          expect(redactRes.status).toBe(200);
          expect(raceExecuted).toBe(true);
          expect(writer2BlockedOnL15).toBe(true);

          const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
            const ord = await db.query<{
              emailHmac: string | null;
              revokedAt: Date | null;
              hasMarketingConsent: boolean;
            }>(
              `select email_hmac as "emailHmac", revoked_at as "revokedAt",
                 has_marketing_consent as "hasMarketingConsent"
               from review_request_order
               where tenant_id = $1 and order_id = $2`,
              [tenantId, absentOrderId],
            );
            const revB = await db.query<{
              state: string;
              scrubbedAt: Date | null;
              emailHmac: string | null;
            }>(
              `select state, scrubbed_at as "scrubbedAt", author_email_hmac as "emailHmac"
               from review where tenant_id = $1 and id = $2`,
              [tenantId, reviewBId],
            );
            const recipients = await db.query<{ hmac: string }>(
              "select email_hmac as hmac from sampling_recipient where tenant_id = $1",
              [tenantId],
            );
            const suppressions = await db.query<{ hmac: string | null }>(
              `select email_hmac as hmac from suppression
               where tenant_id = $1 and erasure_locked = true`,
              [tenantId],
            );
            const openJobs = await db.query<{ n: number }>(
              `select count(*)::int as n from customer_redaction_job
               where tenant_id = $1 and completed_at is null`,
              [tenantId],
            );
            return {
              ord: ord.rows[0],
              revB: revB.rows[0],
              recipients: recipients.rows,
              suppressions: suppressions.rows,
              openJobs: openJobs.rows[0]!.n,
            };
          });

          expect(verified.openJobs).toBe(0);
          expect(verified.ord?.revokedAt).not.toBeNull();
          expect(verified.ord?.hasMarketingConsent).toBe(false);
          if (ordering === "listed_create_B_then_paid_A") {
            // Order IS listed in `ordersToRedact`: B won L1.5 first and belongs to A's redaction
            // job (`matchedExisting = true`), so A's open job captures and erases B completely.
            expect(verified.ord?.emailHmac).toBeNull();
            expect(verified.revB?.state).toBe("erased");
            expect(verified.revB?.scrubbedAt).not.toBeNull();
            expect(verified.revB?.emailHmac).toBeNull();
            expect(verified.suppressions.map((s) => s.hmac)).toContain(
              emailHmac(keyring, tenantId!, emailB).hmac,
            );
            expect(verified.recipients.map((r) => r.hmac)).toEqual([
              emailHmac(keyring, tenantId!, controlEmail).hmac,
            ]);

            w.clock.advance(2 * DAY);
            const dispatch = await sampling1.dispatchDueInvites(tenantId!, 10);
            expect(dispatch).toMatchObject({ claimed: 1, invited: 1, failed: 0 });
            expect(mail.sent.map((m) => m.toEmail)).toEqual([controlEmail]);
          } else if (ordering === "create_B_then_paid_A") {
            // Unlisted guest order won L1.5 with B first; incoming erasure-locked A blocked on
            // L1.5 and was then rejected by `preserveExistingEmail` (FINAL14-P1-01), preserving
            // B's identity on the revoked order without contaminating A's open redaction job.
            expect(verified.ord?.emailHmac).toBe(emailHmac(keyring, tenantId!, emailB).hmac);
            expect(verified.revB?.state).not.toBe("erased");
            expect(verified.revB?.scrubbedAt).toBeNull();
            expect(verified.revB?.emailHmac).toBe(emailHmac(keyring, tenantId!, emailB).hmac);
            expect(verified.suppressions.map((s) => s.hmac)).not.toContain(
              emailHmac(keyring, tenantId!, emailB).hmac,
            );
            expect(verified.recipients.map((r) => r.hmac).sort()).toEqual(
              [
                emailHmac(keyring, tenantId!, emailB).hmac,
                emailHmac(keyring, tenantId!, controlEmail).hmac,
              ].sort(),
            );
          } else {
            // Erasure-locked A won L1.5 first; Writer 2 (email B) blocked on L1.5 until A
            // committed and was then rejected by `preserveExistingEmail` (FINAL12-P1-04 /
            // FINAL13-P1-02), so A's order is scrubbed and rejected B is never contaminated.
            expect(verified.ord?.emailHmac).toBeNull();
            expect(verified.revB?.state).not.toBe("erased");
            expect(verified.revB?.scrubbedAt).toBeNull();
            expect(verified.revB?.emailHmac).toBe(emailHmac(keyring, tenantId!, emailB).hmac);
            expect(verified.suppressions.map((s) => s.hmac)).not.toContain(
              emailHmac(keyring, tenantId!, emailB).hmac,
            );
            expect(verified.recipients.map((r) => r.hmac).sort()).toEqual(
              [
                emailHmac(keyring, tenantId!, emailB).hmac,
                emailHmac(keyring, tenantId!, controlEmail).hmac,
              ].sort(),
            );
          }
        } finally {
          await guestPool1.end();
          await guestPool2.end();
        }
      },
    );

    it("FINAL9-P1-01: mixed batch enrollRecipients (redacted A + unrelated B) bumps A's job and erases A without leaking B's hash or erasing B's review, recipient, or suppression (reviews_app)", async () => {
      const shopDomain = `final9-p1-01-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const core = createReviewCore({ pool: appPool, clock: w.clock, keyring });
      const mail = new CaptureMailProvider();
      const requests = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const cro = createCheckoutCroService({
        pool: appPool,
        clock: w.clock,
        core,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const qaAndAi = createQaAndAiService({ pool: appPool, clock: w.clock, keyring });
      const sampling = createSamplingService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        sender: requests.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });

      const customerAId = "86201";
      const emailA = "final9-mixed-a@example.com";
      const emailB = "final9-mixed-b@example.com";
      const hashA = emailHmac(keyring, tenantId!, emailA).hmac;
      const hashB = emailHmac(keyring, tenantId!, emailB).hmac;

      const draft = await sampling.createCampaign(tenantId!, {
        name: "FINAL9-P1-01 Mixed Batch",
        productIds: ["prod-r1"],
        disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
        inviteDelayDays: 1,
      });
      const campaign = await sampling.transition(tenantId!, draft.id, "activate");

      // Unrelated customer B has an existing email-only review!
      const { reviewId: reviewBId } = await core.submitReview(tenantId!, {
        subject: { kind: "product", productId: "prod-r1" },
        author: { displayName: "Unrelated B", email: emailB },
        content: { title: "Love it", body: "Unrelated customer B review.", rating: 5 },
      });

      await requests.recordOrderCreated(tenantId!, {
        orderId: "ord-f9-a",
        customerId: customerAId,
        email: emailA,
        displayName: "Target A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });

      let batchEnrolled = false;
      let revBeforeBatch = 0;
      let revAfterBatch = 0;
      let jobHmacsAfterBatch: string[] = [];
      const completionOutcomes: boolean[] = [];

      const wrappedRequests: typeof requests = {
        ...requests,
        async completeCustomerRedactionJob(tid, jid, expRev) {
          if (!batchEnrolled) {
            batchEnrolled = true;
            const before = await withTenantTransaction(appPool, tenantId!, (db) =>
              db.query<{ revision: number }>(
                `select revision from customer_redaction_job
                 where tenant_id = $1 and id = $2`,
                [tenantId, jid],
              ),
            );
            revBeforeBatch = before.rows[0]!.revision;

            // Enroll redacted A AND unrelated B together in ONE batch right before completion!
            const enrolled = await sampling.enrollRecipients(tenantId!, campaign.id, [
              { email: emailA, productId: "prod-r1" },
              { email: emailB, productId: "prod-r1" },
            ]);
            expect(enrolled.enrolled).toBe(2);

            const after = await withTenantTransaction(appPool, tenantId!, (db) =>
              db.query<{ revision: number; emailHmacs: { hmac: string }[] }>(
                `select revision, email_hmacs as "emailHmacs"
                 from customer_redaction_job where tenant_id = $1 and id = $2`,
                [tenantId, jid],
              ),
            );
            revAfterBatch = after.rows[0]!.revision;
            jobHmacsAfterBatch = after.rows[0]!.emailHmacs.map((e) => e.hmac);
          }
          const res = await requests.completeCustomerRedactionJob(tid, jid, expRev);
          completionOutcomes.push(res.completed);
          return res;
        },
      };

      const handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core,
        requests: wrappedRequests,
        cro,
        qaAndAi,
        sampling,
      });

      const res = await handler(
        signedShellRequest(
          "redact-customer",
          {
            shopDomain,
            shopId,
            customerId: `gid://shopify/Customer/${customerAId}`,
            ordersToRedact: ["ord-f9-a"],
          },
          w.clock.now().getTime(),
        ),
      );
      expect(res.status).toBe(200);
      expect(batchEnrolled).toBe(true);
      expect(revAfterBatch).toBe(revBeforeBatch + 1);
      expect(jobHmacsAfterBatch).toContain(hashA);
      // B's hash MUST NOT be leaked into A's redaction job!
      expect(jobHmacsAfterBatch).not.toContain(hashB);
      expect(completionOutcomes).toEqual([false, true]);

      const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
        const revB = await db.query<{
          state: string;
          scrubbedAt: Date | null;
          emailHmac: string | null;
        }>(
          `select state, scrubbed_at as "scrubbedAt", author_email_hmac as "emailHmac"
           from review where tenant_id = $1 and id = $2`,
          [tenantId, reviewBId],
        );
        const recipients = await db.query<{ hmac: string }>(
          "select email_hmac as hmac from sampling_recipient where tenant_id = $1",
          [tenantId],
        );
        const suppressions = await db.query<{ hmac: string | null }>(
          `select email_hmac as hmac from suppression
           where tenant_id = $1 and erasure_locked = true`,
          [tenantId],
        );
        const openJobs = await db.query<{ n: number }>(
          `select count(*)::int as n from customer_redaction_job
           where tenant_id = $1 and completed_at is null`,
          [tenantId],
        );
        return {
          revB: revB.rows[0],
          recipients: recipients.rows,
          suppressions: suppressions.rows,
          openJobs: openJobs.rows[0]!.n,
        };
      });

      expect(verified.openJobs).toBe(0);
      // Unrelated B's review is 100% preserved!
      expect(verified.revB?.state).not.toBe("erased");
      expect(verified.revB?.scrubbedAt).toBeNull();
      expect(verified.revB?.emailHmac).toBe(hashB);
      // A's sampling recipient is deleted; unrelated B's sampling recipient is preserved!
      expect(verified.recipients.map((r) => r.hmac)).toEqual([hashB]);
      // A has erasure_locked suppression; unrelated B does NOT!
      expect(verified.suppressions.map((s) => s.hmac)).toContain(hashA);
      expect(verified.suppressions.map((s) => s.hmac)).not.toContain(hashB);
    });

    it("FINAL9-P1-02: late rotated-key enrollRecipients (k2) after clearExpiredRecipientEmails matches older-key (k1) open redaction job and is erased before completion (reviews_app)", async () => {
      const shopDomain = `final9-p1-02-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const masterK1 = new Uint8Array(32).fill(11);
      const masterK2 = new Uint8Array(32).fill(22);
      const keyringK1 = derivedKeyring({ k1: masterK1 }, "k1");
      const keyringK2 = derivedKeyring({ k1: masterK1, k2: masterK2 }, "k2");

      const mail = new CaptureMailProvider();
      const customerId = "86202";
      const emailA = "final9-rotated-a@example.com";

      // 1. Create order under older key k1, then expire encrypted recipient email via retention.
      const coreK1 = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1 });
      const requestsK1 = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK1,
        core: coreK1,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      await requestsK1.recordOrderCreated(tenantId!, {
        orderId: "ord-f9-rot-a",
        customerId,
        email: emailA,
        displayName: "Rotated A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });
      w.clock.advance(400 * DAY);
      const cleared = await withTenantTransaction(appPool, tenantId!, (db) =>
        clearExpiredRecipientEmails(db, tenantId!, w.clock.now(), 100),
      );
      expect(cleared).toBe(1);

      // 2. Rotate active keyring to k2 (retaining k1 for historical matching).
      const coreK2 = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK2 });
      const requestsK2 = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK2,
        core: coreK2,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const croK2 = createCheckoutCroService({
        pool: appPool,
        clock: w.clock,
        core: coreK2,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const qaAndAiK2 = createQaAndAiService({ pool: appPool, clock: w.clock, keyring: keyringK2 });
      const samplingK2 = createSamplingService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK2,
        core: coreK2,
        sender: requestsK2.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });

      const draft = await samplingK2.createCampaign(tenantId!, {
        name: "FINAL9-P1-02 Rotated Key",
        productIds: ["prod-r1"],
        disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
        inviteDelayDays: 1,
      });
      const campaign = await samplingK2.transition(tenantId!, draft.id, "activate");

      // 3. Run omitted-email redaction under k2 (open job only holds k1 HMAC because ciphertext
      // expired!), and inject late enrollRecipients under k2 immediately before completion!
      let enrolledLate = false;
      let revBefore = 0;
      let revAfter = 0;
      const completionOutcomes: boolean[] = [];

      const wrappedRequestsK2: typeof requestsK2 = {
        ...requestsK2,
        async completeCustomerRedactionJob(tid, jid, expRev) {
          if (!enrolledLate) {
            enrolledLate = true;
            const before = await withTenantTransaction(appPool, tenantId!, (db) =>
              db.query<{ revision: number }>(
                `select revision from customer_redaction_job
                 where tenant_id = $1 and id = $2`,
                [tenantId, jid],
              ),
            );
            revBefore = before.rows[0]!.revision;

            const enrolled = await samplingK2.enrollRecipients(tenantId!, campaign.id, [
              { email: emailA, productId: "prod-r1" },
            ]);
            expect(enrolled.enrolled).toBe(1);

            const after = await withTenantTransaction(appPool, tenantId!, (db) =>
              db.query<{ revision: number }>(
                `select revision from customer_redaction_job
                 where tenant_id = $1 and id = $2`,
                [tenantId, jid],
              ),
            );
            revAfter = after.rows[0]!.revision;
          }
          const res = await requestsK2.completeCustomerRedactionJob(tid, jid, expRev);
          completionOutcomes.push(res.completed);
          return res;
        },
      };

      const handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core: coreK2,
        requests: wrappedRequestsK2,
        cro: croK2,
        qaAndAi: qaAndAiK2,
        sampling: samplingK2,
      });

      const res = await handler(
        signedShellRequest(
          "redact-customer",
          {
            shopDomain,
            shopId,
            customerId: `gid://shopify/Customer/${customerId}`,
            ordersToRedact: ["ord-f9-rot-a"],
          },
          w.clock.now().getTime(),
        ),
      );
      expect(res.status).toBe(200);
      expect(enrolledLate).toBe(true);
      expect(revAfter).toBe(revBefore + 1);
      expect(completionOutcomes).toEqual([false, true]);

      const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
        const recipients = await db.query<{ n: number }>(
          "select count(*)::int as n from sampling_recipient where tenant_id = $1",
          [tenantId],
        );
        const openJobs = await db.query<{ n: number }>(
          `select count(*)::int as n from customer_redaction_job
           where tenant_id = $1 and completed_at is null`,
          [tenantId],
        );
        return {
          recipients: recipients.rows[0]!.n,
          openJobs: openJobs.rows[0]!.n,
        };
      });

      expect(verified.openJobs).toBe(0);
      expect(verified.recipients).toBe(0);
    });

    it("FINAL10-P1-01: late unlisted rotated-key guest orders/create (k2) matches older-key (k1) open redaction job, bumps revision, scrubs guest order, and creates k2 erasure_locked suppression (reviews_app)", async () => {
      const shopDomain = `final10-p1-01-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const masterK1 = new Uint8Array(32).fill(31);
      const masterK2 = new Uint8Array(32).fill(32);
      const keyringK1 = derivedKeyring({ k1: masterK1 }, "k1");
      const keyringK2 = derivedKeyring({ k1: masterK1, k2: masterK2 }, "k2");

      const mail = new CaptureMailProvider();
      const customerId = "86301";
      const emailA = "final10-rot-guest@example.com";
      const hashK1 = emailHmac(keyringK2, tenantId!, emailA, "k1").hmac;
      const hashK2 = emailHmac(keyringK2, tenantId!, emailA, "k2").hmac;

      // 1. Create order under k1, then expire ciphertext via retention so only k1 HMAC remains.
      const coreK1 = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1 });
      const requestsK1 = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK1,
        core: coreK1,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      await requestsK1.recordOrderCreated(tenantId!, {
        orderId: "ord-f10-k1",
        customerId,
        email: emailA,
        displayName: "Rotated Guest A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });
      w.clock.advance(400 * DAY);
      const cleared = await withTenantTransaction(appPool, tenantId!, (db) =>
        clearExpiredRecipientEmails(db, tenantId!, w.clock.now(), 100),
      );
      expect(cleared).toBe(1);

      // 2. Rotate active keyring to k2 (retaining k1).
      const coreK2 = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK2 });
      const requestsK2 = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK2,
        core: coreK2,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const croK2 = createCheckoutCroService({
        pool: appPool,
        clock: w.clock,
        core: coreK2,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const qaAndAiK2 = createQaAndAiService({ pool: appPool, clock: w.clock, keyring: keyringK2 });
      const samplingK2 = createSamplingService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK2,
        core: coreK2,
        sender: requestsK2.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });

      let injectedGuest = false;
      let revBefore = 0;
      let revAfter = 0;
      const completionOutcomes: boolean[] = [];

      const wrappedRequestsK2: typeof requestsK2 = {
        ...requestsK2,
        async completeCustomerRedactionJob(tid, jid, expRev) {
          if (!injectedGuest) {
            injectedGuest = true;
            const before = await withTenantTransaction(appPool, tenantId!, (db) =>
              db.query<{ revision: number }>(
                `select revision from customer_redaction_job where tenant_id = $1 and id = $2`,
                [tenantId, jid],
              ),
            );
            revBefore = before.rows[0]!.revision;

            // Inject signed unlisted guest orders/create under k2 right before completion!
            const guestRes = await handler(
              signedShellRequest(
                "order-event",
                {
                  shopDomain,
                  shopId,
                  topic: "orders/create",
                  body: JSON.stringify({
                    id: "ord-f10-unlisted-guest-k2",
                    email: emailA,
                    buyer_accepts_marketing: true,
                    line_items: [{ id: "li-g", product_id: "prod-r1", title: "Mug" }],
                  }),
                },
                w.clock.now().getTime(),
              ),
            );
            expect(guestRes.status).toBe(200);

            const after = await withTenantTransaction(appPool, tenantId!, (db) =>
              db.query<{ revision: number }>(
                `select revision from customer_redaction_job where tenant_id = $1 and id = $2`,
                [tenantId, jid],
              ),
            );
            revAfter = after.rows[0]!.revision;
          }
          const res = await requestsK2.completeCustomerRedactionJob(tid, jid, expRev);
          completionOutcomes.push(res.completed);
          return res;
        },
      };

      const handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core: coreK2,
        requests: wrappedRequestsK2,
        cro: croK2,
        qaAndAi: qaAndAiK2,
        sampling: samplingK2,
      });

      const res = await handler(
        signedShellRequest(
          "redact-customer",
          {
            shopDomain,
            shopId,
            customerId: `gid://shopify/Customer/${customerId}`,
            ordersToRedact: ["ord-f10-k1"],
          },
          w.clock.now().getTime(),
        ),
      );
      expect(res.status).toBe(200);
      expect(injectedGuest).toBe(true);
      expect(revAfter).toBe(revBefore + 1);
      expect(completionOutcomes).toEqual([false, true]);

      const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
        const ord = await db.query<{
          emailHmac: string | null;
          recipientEmailEnc: string | null;
          revokedAt: Date | null;
          hasMarketingConsent: boolean;
        }>(
          `select email_hmac as "emailHmac", recipient_email_enc as "recipientEmailEnc",
             revoked_at as "revokedAt", has_marketing_consent as "hasMarketingConsent"
           from review_request_order where tenant_id = $1 and order_id = $2`,
          [tenantId, "ord-f10-unlisted-guest-k2"],
        );
        const suppressions = await db.query<{ hmac: string | null }>(
          `select email_hmac as hmac from suppression
           where tenant_id = $1 and erasure_locked = true`,
          [tenantId],
        );
        const openJobs = await db.query<{ n: number }>(
          `select count(*)::int as n from customer_redaction_job
           where tenant_id = $1 and completed_at is null`,
          [tenantId],
        );
        return {
          ord: ord.rows[0],
          suppressions: suppressions.rows.map((r) => r.hmac),
          openJobs: openJobs.rows[0]!.n,
        };
      });

      expect(verified.openJobs).toBe(0);
      expect(verified.ord).toBeTruthy();
      expect(verified.ord!.emailHmac).toBeNull();
      expect(verified.ord!.recipientEmailEnc).toBeNull();
      expect(verified.ord!.revokedAt).not.toBeNull();
      expect(verified.ord!.hasMarketingConsent).toBe(false);
      expect(verified.suppressions).toContain(hashK1);
      expect(verified.suppressions).toContain(hashK2);
    });

    it("FINAL10-P1-01 (pre-existing): unlisted rotated-key guest order (k2) created before k1 expired-ciphertext omitted-email redaction is reconciled, scrubbed, and suppressed (reviews_app)", async () => {
      const shopDomain = `final10-p1-01-pre-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const masterK1 = new Uint8Array(32).fill(33);
      const masterK2 = new Uint8Array(32).fill(34);
      const keyringK1 = derivedKeyring({ k1: masterK1 }, "k1");
      const keyringK2 = derivedKeyring({ k1: masterK1, k2: masterK2 }, "k2");

      const mail = new CaptureMailProvider();
      const customerId = "86302";
      const emailA = "final10-pre-guest@example.com";
      const hashK2 = emailHmac(keyringK2, tenantId!, emailA, "k2").hmac;

      const coreK1 = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1 });
      const requestsK1 = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK1,
        core: coreK1,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      await requestsK1.recordOrderCreated(tenantId!, {
        orderId: "ord-f10-pre-k1",
        customerId,
        email: emailA,
        displayName: "Pre Guest A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });
      w.clock.advance(400 * DAY);
      expect(
        await withTenantTransaction(appPool, tenantId!, (db) =>
          clearExpiredRecipientEmails(db, tenantId!, w.clock.now(), 100),
        ),
      ).toBe(1);

      const coreK2 = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK2 });
      const requestsK2 = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK2,
        core: coreK2,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const croK2 = createCheckoutCroService({
        pool: appPool,
        clock: w.clock,
        core: coreK2,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const qaAndAiK2 = createQaAndAiService({ pool: appPool, clock: w.clock, keyring: keyringK2 });
      const samplingK2 = createSamplingService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK2,
        core: coreK2,
        sender: requestsK2.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });

      // Unlisted guest order arrives under k2 BEFORE omitted-email redaction opens!
      await requestsK2.recordOrderCreated(tenantId!, {
        orderId: "ord-f10-pre-guest-k2",
        email: emailA,
        displayName: "Pre Guest A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-g", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });

      const handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core: coreK2,
        requests: requestsK2,
        cro: croK2,
        qaAndAi: qaAndAiK2,
        sampling: samplingK2,
      });
      const res = await handler(
        signedShellRequest(
          "redact-customer",
          {
            shopDomain,
            shopId,
            customerId: `gid://shopify/Customer/${customerId}`,
            ordersToRedact: ["ord-f10-pre-k1"],
          },
          w.clock.now().getTime(),
        ),
      );
      expect(res.status).toBe(200);

      const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
        const ord = await db.query<{
          emailHmac: string | null;
          recipientEmailEnc: string | null;
          revokedAt: Date | null;
          hasMarketingConsent: boolean;
        }>(
          `select email_hmac as "emailHmac", recipient_email_enc as "recipientEmailEnc",
             revoked_at as "revokedAt", has_marketing_consent as "hasMarketingConsent"
           from review_request_order where tenant_id = $1 and order_id = $2`,
          [tenantId, "ord-f10-pre-guest-k2"],
        );
        const suppressions = await db.query<{ hmac: string | null }>(
          `select email_hmac as hmac from suppression
           where tenant_id = $1 and erasure_locked = true`,
          [tenantId],
        );
        const openJobs = await db.query<{ n: number }>(
          `select count(*)::int as n from customer_redaction_job
           where tenant_id = $1 and completed_at is null`,
          [tenantId],
        );
        return {
          ord: ord.rows[0],
          suppressions: suppressions.rows.map((r) => r.hmac),
          openJobs: openJobs.rows[0]!.n,
        };
      });

      expect(verified.openJobs).toBe(0);
      expect(verified.ord?.emailHmac).toBeNull();
      expect(verified.ord?.recipientEmailEnc).toBeNull();
      expect(verified.ord?.revokedAt).not.toBeNull();
      expect(verified.ord?.hasMarketingConsent).toBe(false);
      expect(verified.suppressions).toContain(hashK2);
    });

    it("FINAL10-P1-02: existing rotated-key shipped sampling recipient (k2) and k2 email-only review are reconciled and erased during k1 expired-ciphertext omitted-email redaction with k2 suppression and 0 invites (reviews_app)", async () => {
      const shopDomain = `final10-p1-02-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const masterK1 = new Uint8Array(32).fill(41);
      const masterK2 = new Uint8Array(32).fill(42);
      const keyringK1 = derivedKeyring({ k1: masterK1 }, "k1");
      const keyringK2 = derivedKeyring({ k1: masterK1, k2: masterK2 }, "k2");

      const mail = new CaptureMailProvider();
      const customerId = "86303";
      const emailA = "final10-sampling-a@example.com";
      const controlEmail = "final10-sampling-control@example.com";
      const hashK1 = emailHmac(keyringK2, tenantId!, emailA, "k1").hmac;
      const hashK2 = emailHmac(keyringK2, tenantId!, emailA, "k2").hmac;
      const controlHashK2 = emailHmac(keyringK2, tenantId!, controlEmail, "k2").hmac;

      // 1. Order created under k1; ciphertext expires so only k1 HMAC remains.
      const coreK1 = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1 });
      const requestsK1 = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK1,
        core: coreK1,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      await requestsK1.recordOrderCreated(tenantId!, {
        orderId: "ord-f10-samp-k1",
        customerId,
        email: emailA,
        displayName: "Sampling Target A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });
      w.clock.advance(400 * DAY);
      expect(
        await withTenantTransaction(appPool, tenantId!, (db) =>
          clearExpiredRecipientEmails(db, tenantId!, w.clock.now(), 100),
        ),
      ).toBe(1);

      // 2. Rotate keyring to k2 (retaining k1), enroll & ship k2 recipient (+ control) AND
      // create a k2 email-only review BEFORE omitted-email redaction opens!
      const coreK2 = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK2 });
      const requestsK2 = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK2,
        core: coreK2,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const croK2 = createCheckoutCroService({
        pool: appPool,
        clock: w.clock,
        core: coreK2,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const qaAndAiK2 = createQaAndAiService({ pool: appPool, clock: w.clock, keyring: keyringK2 });
      const samplingK2 = createSamplingService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK2,
        core: coreK2,
        sender: requestsK2.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });

      const draft = await samplingK2.createCampaign(tenantId!, {
        name: "FINAL10-P1-02 Existing K2 Recipient",
        productIds: ["prod-r1"],
        disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
        inviteDelayDays: 1,
      });
      const campaign = await samplingK2.transition(tenantId!, draft.id, "activate");
      await samplingK2.enrollRecipients(tenantId!, campaign.id, [
        { email: emailA, productId: "prod-r1" },
        { email: controlEmail, productId: "prod-r1" },
      ]);
      const roster = await samplingK2.listRecipients(tenantId!, campaign.id);
      expect(roster).toHaveLength(2);
      await samplingK2.markShipped(
        tenantId!,
        campaign.id,
        roster.map((r) => r.id),
      );

      // Also create a k2 email-only review that can ONLY be found once sampling recovers emailA/k2!
      const { reviewId: reviewK2Id } = await coreK2.submitReview(tenantId!, {
        subject: { kind: "product", productId: "prod-r1" },
        author: { displayName: "Sampling Target A", email: emailA },
        content: { title: "Rotated review", body: "Written under k2 before redaction.", rating: 5 },
      });

      // 3. Run omitted-email customers/redact referencing only the expired k1 order.
      const handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core: coreK2,
        requests: requestsK2,
        cro: croK2,
        qaAndAi: qaAndAiK2,
        sampling: samplingK2,
      });
      const res = await handler(
        signedShellRequest(
          "redact-customer",
          {
            shopDomain,
            shopId,
            customerId: `gid://shopify/Customer/${customerId}`,
            ordersToRedact: ["ord-f10-samp-k1"],
          },
          w.clock.now().getTime(),
        ),
      );
      expect(res.status).toBe(200);

      const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
        const recipients = await db.query<{ hmac: string }>(
          "select email_hmac as hmac from sampling_recipient where tenant_id = $1",
          [tenantId],
        );
        const revK2 = await db.query<{
          state: string;
          scrubbedAt: Date | null;
          emailHmac: string | null;
        }>(
          `select state, scrubbed_at as "scrubbedAt", author_email_hmac as "emailHmac"
           from review where tenant_id = $1 and id = $2`,
          [tenantId, reviewK2Id],
        );
        const suppressions = await db.query<{ hmac: string | null }>(
          `select email_hmac as hmac from suppression
           where tenant_id = $1 and erasure_locked = true`,
          [tenantId],
        );
        const openJobs = await db.query<{ n: number }>(
          `select count(*)::int as n from customer_redaction_job
           where tenant_id = $1 and completed_at is null`,
          [tenantId],
        );
        return {
          recipients: recipients.rows.map((r) => r.hmac),
          revK2: revK2.rows[0],
          suppressions: suppressions.rows.map((r) => r.hmac),
          openJobs: openJobs.rows[0]!.n,
        };
      });

      expect(verified.openJobs).toBe(0);
      // Target's k2 sampling recipient was deleted; only the unrelated control survives!
      expect(verified.recipients).toEqual([controlHashK2]);
      // Target's k2 email-only review was erased and scrubbed on Pass 2!
      expect(verified.revK2?.state).toBe("erased");
      expect(verified.revK2?.scrubbedAt).not.toBeNull();
      expect(verified.revK2?.emailHmac).toBeNull();
      // Both k1 and k2 erasure_locked suppressions exist!
      expect(verified.suppressions).toContain(hashK1);
      expect(verified.suppressions).toContain(hashK2);

      // Subsequent dispatch invites ONLY control and sends 0 invites to redacted target!
      w.clock.advance(2 * DAY);
      const dispatch = await samplingK2.dispatchDueInvites(tenantId!, 10);
      expect(dispatch).toMatchObject({ claimed: 1, invited: 1, failed: 0, suppressed: 0 });
      expect(mail.sent.map((m) => m.toEmail)).toEqual([controlEmail]);
    });

    it("FINAL10-P1-02 (cross-key suppression): pre-rotation k1 erasure_locked suppression blocks k2 sampling invitation delivery with 0 invites sent (reviews_app)", async () => {
      const shopDomain = `final10-p1-02-supp-${randomBytes(4).toString("hex")}.myshopify.com`;
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const masterK1 = new Uint8Array(32).fill(51);
      const masterK2 = new Uint8Array(32).fill(52);
      const keyringK2 = derivedKeyring({ k1: masterK1, k2: masterK2 }, "k2");

      const mail = new CaptureMailProvider();
      const emailA = "final10-supp-k1-k2@example.com";
      const hashK1 = emailHmac(keyringK2, tenantId!, emailA, "k1").hmac;

      // Seed ONLY a pre-rotation k1 erasure_locked suppression (no k2 suppression and no v2 tombstone).
      await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query(
          `insert into suppression (tenant_id, email_hmac, email_key_id, customer_id, reason, at, erasure_locked)
           values ($1, $2, 'k1', '86304', 'host_consent', $3, true)`,
          [tenantId, hashK1, w.clock.now()],
        ),
      );

      const coreK2 = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK2 });
      const requestsK2 = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK2,
        core: coreK2,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const samplingK2 = createSamplingService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK2,
        core: coreK2,
        sender: requestsK2.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });

      const draft = await samplingK2.createCampaign(tenantId!, {
        name: "FINAL10-P1-02 Cross-Key Suppression",
        productIds: ["prod-r1"],
        disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
        inviteDelayDays: 1,
      });
      const campaign = await samplingK2.transition(tenantId!, draft.id, "activate");
      await samplingK2.enrollRecipients(tenantId!, campaign.id, [
        { email: emailA, productId: "prod-r1" },
      ]);
      const [row] = await samplingK2.listRecipients(tenantId!, campaign.id);
      await samplingK2.markShipped(tenantId!, campaign.id, [row!.id]);

      w.clock.advance(2 * DAY);
      const dispatch = await samplingK2.dispatchDueInvites(tenantId!, 10);
      expect(dispatch).toMatchObject({ claimed: 1, invited: 0, failed: 0, suppressed: 1 });
      expect(mail.sent).toHaveLength(0);

      const status = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{ status: string }>(
          "select status from sampling_recipient where tenant_id = $1 and id = $2",
          [tenantId, row!.id],
        ),
      );
      expect(status.rows[0]?.status).toBe("opted_out");
    });

    it("FINAL11-P1-01: revoked rotated-key guest order retaining residual encrypted email from preserveExistingEmail is reconciled, scrubbed, and suppressed on omitted-email redaction (reviews_app)", async () => {
      const shopDomain = `final11-p1-01-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const masterK1 = new Uint8Array(32).fill(61);
      const masterK2 = new Uint8Array(32).fill(62);
      const keyringK1 = derivedKeyring({ k1: masterK1 }, "k1");
      const keyringK2 = derivedKeyring({ k1: masterK1, k2: masterK2 }, "k2");

      const mail = new CaptureMailProvider();
      const customerAId = "86401";
      const emailA = "final11-revoked-a@example.com";
      const emailB = "final11-suppressed-b@example.com";
      const hashAK1 = emailHmac(keyringK2, tenantId!, emailA, "k1").hmac;
      const hashAK2 = emailHmac(keyringK2, tenantId!, emailA, "k2").hmac;
      const hashBK1 = emailHmac(keyringK2, tenantId!, emailB, "k1").hmac;

      // 1. Create customer A's order under k1 and expire its ciphertext.
      const coreK1 = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1 });
      const requestsK1 = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK1,
        core: coreK1,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      await requestsK1.recordOrderCreated(tenantId!, {
        orderId: "ord-f11-a-k1",
        customerId: customerAId,
        email: emailA,
        displayName: "Customer A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });
      w.clock.advance(400 * DAY);
      expect(
        await withTenantTransaction(appPool, tenantId!, (db) =>
          clearExpiredRecipientEmails(db, tenantId!, w.clock.now(), 100),
        ),
      ).toBe(1);

      // 2. Establish a separate address B's k1 erasure_locked suppression.
      await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query(
          `insert into suppression (tenant_id, email_hmac, email_key_id, customer_id, reason, at, erasure_locked)
           values ($1, $2, 'k1', '86402', 'host_consent', $3, true)`,
          [tenantId, hashBK1, w.clock.now()],
        ),
      );

      // 3. Rotate keyring to k2 (retaining k1).
      const coreK2 = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK2 });
      const requestsK2 = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK2,
        core: coreK2,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const croK2 = createCheckoutCroService({
        pool: appPool,
        clock: w.clock,
        core: coreK2,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const qaAndAiK2 = createQaAndAiService({ pool: appPool, clock: w.clock, keyring: keyringK2 });
      const samplingK2 = createSamplingService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK2,
        core: coreK2,
        sender: requestsK2.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });
      const handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core: coreK2,
        requests: requestsK2,
        cro: croK2,
        qaAndAi: qaAndAiK2,
        sampling: samplingK2,
      });

      // 4. Create an unlisted guest order for A under k2.
      const createRes = await handler(
        signedShellRequest(
          "order-event",
          {
            shopDomain,
            shopId,
            topic: "orders/create",
            body: JSON.stringify({
              id: "ord-f11-guest-k2",
              email: emailA,
              buyer_accepts_marketing: false,
              line_items: [{ id: "li-g", product_id: "prod-r1", title: "Mug" }],
            }),
          },
          w.clock.now().getTime(),
        ),
      );
      expect(createRes.status).toBe(200);

      // 5. Submit orders/paid for that guest order using B's k1 erasure-locked address:
      // cross-key suppression matching triggers preserveExistingEmail = true, revoking the order
      // while retaining A's encrypted email & k2 HMAC!
      const paidRes = await handler(
        signedShellRequest(
          "order-event",
          {
            shopDomain,
            shopId,
            topic: "orders/paid",
            body: JSON.stringify({
              id: "ord-f11-guest-k2",
              email: emailB,
              buyer_accepts_marketing: true,
              line_items: [{ id: "li-g", product_id: "prod-r1", title: "Mug" }],
            }),
          },
          w.clock.now().getTime(),
        ),
      );
      expect(paidRes.status).toBe(200);

      // Verify pre-condition: guest order is revoked AND still holds A's ciphertext + k2 HMAC.
      // Also clear retained_email_hmacs to specifically prove the encrypted-order reconciliation
      // scan includes revoked rows with residual ciphertext even for pre-0046 rows!
      const beforeRedact = await withTenantTransaction(appPool, tenantId!, async (db) => {
        await db.query(
          `update review_request_order set retained_email_hmacs = '{}'::text[]
           where tenant_id = $1 and order_id = $2`,
          [tenantId, "ord-f11-guest-k2"],
        );
        const row = await db.query<{
          revokedAt: Date | null;
          emailHmac: string | null;
          recipientEmailEnc: string | null;
          hasMarketingConsent: boolean;
        }>(
          `select revoked_at as "revokedAt", email_hmac as "emailHmac",
             recipient_email_enc as "recipientEmailEnc",
             has_marketing_consent as "hasMarketingConsent"
           from review_request_order where tenant_id = $1 and order_id = $2`,
          [tenantId, "ord-f11-guest-k2"],
        );
        return row.rows[0];
      });
      expect(beforeRedact?.revokedAt).not.toBeNull();
      expect(beforeRedact?.emailHmac).toBe(hashAK2);
      expect(beforeRedact?.recipientEmailEnc).not.toBeNull();
      expect(beforeRedact?.hasMarketingConsent).toBe(false);

      // 6. Execute A's omitted-email redaction referencing ONLY the original k1 order.
      const redactRes = await handler(
        signedShellRequest(
          "redact-customer",
          {
            shopDomain,
            shopId,
            customerId: `gid://shopify/Customer/${customerAId}`,
            ordersToRedact: ["ord-f11-a-k1"],
          },
          w.clock.now().getTime(),
        ),
      );
      expect(redactRes.status).toBe(200);

      const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
        const guestOrd = await db.query<{
          revokedAt: Date | null;
          emailHmac: string | null;
          recipientEmailEnc: string | null;
          retainedEmailHmacs: string[];
          hasMarketingConsent: boolean;
        }>(
          `select revoked_at as "revokedAt", email_hmac as "emailHmac",
             recipient_email_enc as "recipientEmailEnc",
             retained_email_hmacs as "retainedEmailHmacs",
             has_marketing_consent as "hasMarketingConsent"
           from review_request_order where tenant_id = $1 and order_id = $2`,
          [tenantId, "ord-f11-guest-k2"],
        );
        const suppressions = await db.query<{ hmac: string | null }>(
          `select email_hmac as hmac from suppression
           where tenant_id = $1 and erasure_locked = true`,
          [tenantId],
        );
        const openJobs = await db.query<{ n: number }>(
          `select count(*)::int as n from customer_redaction_job
           where tenant_id = $1 and completed_at is null`,
          [tenantId],
        );
        return {
          guestOrd: guestOrd.rows[0],
          suppressions: suppressions.rows.map((r) => r.hmac),
          openJobs: openJobs.rows[0]!.n,
        };
      });

      expect(verified.openJobs).toBe(0);
      expect(verified.guestOrd?.revokedAt).not.toBeNull();
      expect(verified.guestOrd?.hasMarketingConsent).toBe(false);
      expect(verified.guestOrd?.emailHmac).toBeNull();
      expect(verified.guestOrd?.recipientEmailEnc).toBeNull();
      expect(verified.guestOrd?.retainedEmailHmacs).toEqual([]);
      expect(verified.suppressions).toContain(hashAK1);
      expect(verified.suppressions).toContain(hashAK2);
    });

    it.each(["email_only", "sampling_token"] as const)(
      "FINAL11-P1-02 (%s): post-90-day scrubbed rotated-key sampling recipient, review, and k2 suppression are reconciled and erased during k1 omitted-email redaction while control is preserved (reviews_app)",
      async (reviewKind) => {
        const slug = reviewKind.replace("_", "-");
        const shopDomain = `final11-p1-02-${slug}-${randomBytes(4).toString("hex")}.myshopify.com`;
        const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
        const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
        expect(tenantId).toBeTruthy();
        await enableSamplingMailPolicy(w, tenantId!);

        const masterK1 = new Uint8Array(32).fill(71);
        const masterK2 = new Uint8Array(32).fill(72);
        const keyringK1 = derivedKeyring({ k1: masterK1 }, "k1");
        const keyringK2 = derivedKeyring({ k1: masterK1, k2: masterK2 }, "k2");

        const textsByEmail = new Map<string, string>();
        class TextCaptureMailProvider extends CaptureMailProvider {
          override async sendRaw(payload: Parameters<CaptureMailProvider["sendRaw"]>[0]) {
            textsByEmail.set(payload.toEmail, payload.text);
            return super.sendRaw(payload);
          }
        }
        const mail = new TextCaptureMailProvider();
        const customerId = reviewKind === "email_only" ? "86411" : "86412";
        const emailA = `final11-ret-${slug}-a@example.com`;
        const controlEmail = `final11-ret-${slug}-ctrl@example.com`;
        const hashAK1 = emailHmac(keyringK2, tenantId!, emailA, "k1").hmac;
        const hashAK2 = emailHmac(keyringK2, tenantId!, emailA, "k2").hmac;
        const controlHashK2 = emailHmac(keyringK2, tenantId!, controlEmail, "k2").hmac;

        // 1. Order A created under k1; ciphertext expires so only k1 HMAC remains.
        const coreK1 = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1 });
        const requestsK1 = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK1,
          core: coreK1,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        await requestsK1.recordOrderCreated(tenantId!, {
          orderId: `ord-f11-ret-${reviewKind}-k1`,
          customerId,
          email: emailA,
          displayName: "Retention Target A",
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
        });
        w.clock.advance(400 * DAY);
        expect(
          await withTenantTransaction(appPool, tenantId!, (db) =>
            clearExpiredRecipientEmails(db, tenantId!, w.clock.now(), 100),
          ),
        ).toBe(1);

        // 2. Rotate active keyring to k2 (retaining k1), enroll & ship A + unrelated control.
        const coreK2 = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK2 });
        const requestsK2 = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK2,
          core: coreK2,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const croK2 = createCheckoutCroService({
          pool: appPool,
          clock: w.clock,
          core: coreK2,
          tenantSecret: () => "cro-hardening-secret-32-bytes!!",
        });
        const qaAndAiK2 = createQaAndAiService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK2,
        });
        const samplingK2 = createSamplingService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK2,
          core: coreK2,
          sender: requestsK2.sender,
          appBaseUrl: BASE_URL,
          senderHmacSecret: SENDER_SECRET,
        });

        const draft = await samplingK2.createCampaign(tenantId!, {
          name: `FINAL11-P1-02 ${reviewKind}`,
          productIds: ["prod-r1"],
          disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
          inviteDelayDays: 1,
        });
        const campaign = await samplingK2.transition(tenantId!, draft.id, "activate");
        await samplingK2.enrollRecipients(tenantId!, campaign.id, [
          { email: emailA, productId: "prod-r1" },
          { email: controlEmail, productId: "prod-r1" },
        ]);
        const roster = await samplingK2.listRecipients(tenantId!, campaign.id);
        expect(roster).toHaveLength(2);
        await samplingK2.markShipped(
          tenantId!,
          campaign.id,
          roster.map((r) => r.id),
        );

        let targetReviewId: string;
        let controlReviewId: string;
        if (reviewKind === "email_only") {
          targetReviewId = (
            await coreK2.submitReview(tenantId!, {
              subject: { kind: "product", productId: "prod-r1" },
              author: { displayName: "Target A", email: emailA },
              content: { title: "K2 email-only", body: "Written under k2.", rating: 5 },
            })
          ).reviewId;
          controlReviewId = (
            await coreK2.submitReview(tenantId!, {
              subject: { kind: "product", productId: "prod-r1" },
              author: { displayName: "Control", email: controlEmail },
              content: { title: "Control review", body: "Must stay intact.", rating: 5 },
            })
          ).reviewId;
          // Also simulate a pre-0046 legacy row (empty retained_email_hmacs while email_enc is
          // still present) to prove scrubExpiredRecipients upgrades pre-0046 rows before clearing!
          await withTenantTransaction(appPool, tenantId!, (db) =>
            db.query(
              `update sampling_recipient set retained_email_hmacs = '{}'::text[]
               where tenant_id = $1`,
              [tenantId],
            ),
          );
        } else {
          w.clock.advance(2 * DAY);
          const sent = await samplingK2.dispatchDueInvites(tenantId!, 10);
          expect(sent).toMatchObject({ claimed: 2, invited: 2, failed: 0, suppressed: 0 });
          const extractToken = (addr: string) => {
            const text = textsByEmail.get(addr);
            expect(text).toBeTruthy();
            const match = text!.match(/\/v1\/sample\/([^\s]+)/);
            expect(match?.[1]).toBeTruthy();
            return match![1]!;
          };
          targetReviewId = (
            await samplingK2.submitSample(extractToken(emailA), {
              rating: 5,
              title: "K2 sampling token review",
              body: "Submitted via valid sampling token.",
              authorDisplayName: "Target A",
            })
          ).reviewId;
          controlReviewId = (
            await samplingK2.submitSample(extractToken(controlEmail), {
              rating: 5,
              title: "Control sampling review",
              body: "Control sampling submission.",
              authorDisplayName: "Control",
            })
          ).reviewId;
        }

        // 3. Advance 91 days and run actual sampling retention (clears email_enc while keeping
        // the roster row for the 90-to-365-day window!).
        w.clock.advance(91 * DAY);
        const scrubbed = await samplingK2.scrubExpiredRecipients(tenantId!);
        expect(scrubbed).toEqual({ scrubbed: 2, deleted: 0 });

        // Confirm ciphertext is completely gone while non-PII cross-key HMAC linkage remains.
        const postScrub = await withTenantTransaction(appPool, tenantId!, (db) =>
          db.query<{
            emailEnc: string | null;
            emailScrubbedAt: Date | null;
            retainedEmailHmacs: string[];
          }>(
            `select email_enc as "emailEnc", email_scrubbed_at as "emailScrubbedAt",
               retained_email_hmacs as "retainedEmailHmacs"
             from sampling_recipient where tenant_id = $1 and email_hmac = $2`,
            [tenantId, hashAK2],
          ),
        );
        expect(postScrub.rows).toHaveLength(1);
        expect(postScrub.rows[0]!.emailEnc).toBeNull();
        expect(postScrub.rows[0]!.emailScrubbedAt).not.toBeNull();
        expect(postScrub.rows[0]!.retainedEmailHmacs).toContain(hashAK1);
        expect(postScrub.rows[0]!.retainedEmailHmacs).toContain(hashAK2);

        // 4. Execute omitted-email customers/redact referencing ONLY the expired k1 order.
        const handler = createShopifyShellBridgeHandler({
          secret: SHELL_SECRET,
          pool: appPool,
          clock: w.clock,
          core: coreK2,
          requests: requestsK2,
          cro: croK2,
          qaAndAi: qaAndAiK2,
          sampling: samplingK2,
        });
        const redactRes = await handler(
          signedShellRequest(
            "redact-customer",
            {
              shopDomain,
              shopId,
              customerId: `gid://shopify/Customer/${customerId}`,
              ordersToRedact: [`ord-f11-ret-${reviewKind}-k1`],
            },
            w.clock.now().getTime(),
          ),
        );
        expect(redactRes.status).toBe(200);

        const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
          const recipients = await db.query<{ hmac: string }>(
            "select email_hmac as hmac from sampling_recipient where tenant_id = $1",
            [tenantId],
          );
          const targetRev = await db.query<{
            state: string;
            scrubbedAt: Date | null;
            emailHmac: string | null;
          }>(
            `select state, scrubbed_at as "scrubbedAt", author_email_hmac as "emailHmac"
             from review where tenant_id = $1 and id = $2`,
            [tenantId, targetReviewId],
          );
          const controlRev = await db.query<{
            state: string;
            scrubbedAt: Date | null;
            emailHmac: string | null;
          }>(
            `select state, scrubbed_at as "scrubbedAt", author_email_hmac as "emailHmac"
             from review where tenant_id = $1 and id = $2`,
            [tenantId, controlReviewId],
          );
          const suppressions = await db.query<{ hmac: string | null }>(
            `select email_hmac as hmac from suppression
             where tenant_id = $1 and erasure_locked = true`,
            [tenantId],
          );
          const openJobs = await db.query<{ n: number }>(
            `select count(*)::int as n from customer_redaction_job
             where tenant_id = $1 and completed_at is null`,
            [tenantId],
          );
          return {
            recipients: recipients.rows.map((r) => r.hmac),
            targetRev: targetRev.rows[0],
            controlRev: controlRev.rows[0],
            suppressions: suppressions.rows.map((r) => r.hmac),
            openJobs: openJobs.rows[0]!.n,
          };
        });

        expect(verified.openJobs).toBe(0);
        // Target's scrubbed k2 sampling row is deleted; unrelated control survives!
        expect(verified.recipients).toEqual([controlHashK2]);
        // Target's k2 review (email-only or sampling-token) is erased and scrubbed!
        expect(verified.targetRev?.state).toBe("erased");
        expect(verified.targetRev?.scrubbedAt).not.toBeNull();
        expect(verified.targetRev?.emailHmac).toBeNull();
        // Control review is completely untouched!
        expect(verified.controlRev?.state).not.toBe("erased");
        expect(verified.controlRev?.scrubbedAt).toBeNull();
        expect(verified.controlRev?.emailHmac).toBe(controlHashK2);
        // Both k1 and k2 erasure_locked suppressions exist for A (and NOT for control)!
        expect(verified.suppressions).toContain(hashAK1);
        expect(verified.suppressions).toContain(hashAK2);
        expect(verified.suppressions).not.toContain(controlHashK2);
      },
    );

    it("FINAL12-P1-01: same-email guest order replay after k1 retirement preserves retained_email_hmacs [h2, h1] across day-91 clear so omitted-email redaction erases review, scrubs guest order, and writes k2 suppression (reviews_app)", async () => {
      const shopDomain = `final12-p1-01-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const masterK1 = new Uint8Array(32).fill(81);
      const masterK2 = new Uint8Array(32).fill(82);
      const keyringK1 = derivedKeyring({ k1: masterK1 }, "k1");
      const keyringK1K2 = derivedKeyring({ k1: masterK1, k2: masterK2 }, "k2");
      const keyringK2Only = derivedKeyring({ k2: masterK2 }, "k2");

      const mail = new CaptureMailProvider();
      const customerId = "86501";
      const emailA = "final12-replay-a@example.com";
      const hashK1 = emailHmac(keyringK1K2, tenantId!, emailA, "k1").hmac;
      const hashK2 = emailHmac(keyringK1K2, tenantId!, emailA, "k2").hmac;

      // 1. Create k1 customer order and clear its ciphertext after 91 days.
      const coreK1 = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1 });
      const requestsK1 = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK1,
        core: coreK1,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      await requestsK1.recordOrderCreated(tenantId!, {
        orderId: "ord-f12-01-k1",
        customerId,
        email: emailA,
        displayName: "Replay A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-1", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });
      await requestsK1.handleOrderFulfilled(tenantId!, "ord-f12-01-k1");
      w.clock.advance(20 * DAY);
      await requestsK1.processDueJobs("f12-01-k1");
      w.clock.advance(15 * DAY);
      await requestsK1.processDueJobs("f12-01-k1-rem");
      w.clock.advance(95 * DAY);
      expect(
        await withTenantTransaction(appPool, tenantId!, (db) =>
          clearExpiredRecipientEmails(db, tenantId!, w.clock.now(), 100, keyringK1),
        ),
      ).toBe(1);

      // 2. Create matching guest order and email-only review under k2 while retaining k1.
      const coreK1K2 = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1K2 });
      const requestsK1K2 = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK1K2,
        core: coreK1K2,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      await requestsK1K2.recordOrderCreated(tenantId!, {
        orderId: "ord-f12-01-guest-k2",
        email: emailA,
        displayName: "Replay A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-2", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });
      const { reviewId: reviewK2Id } = await coreK1K2.submitReview(tenantId!, {
        subject: { kind: "product", productId: "prod-r1" },
        author: { displayName: "Replay A", email: emailA },
        content: { title: "Guest k2 review", body: "Written under k2.", rating: 5 },
      });

      // 3. Retire k1 completely, replay the identical guest order, fulfill, and clear ciphertext!
      const coreK2Only = createReviewCore({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK2Only,
      });
      const requestsK2Only = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK2Only,
        core: coreK2Only,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const croK2Only = createCheckoutCroService({
        pool: appPool,
        clock: w.clock,
        core: coreK2Only,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const qaAndAiK2Only = createQaAndAiService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK2Only,
      });
      const samplingK2Only = createSamplingService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK2Only,
        core: coreK2Only,
        sender: requestsK2Only.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });

      await requestsK2Only.recordOrderCreated(tenantId!, {
        orderId: "ord-f12-01-guest-k2",
        email: emailA,
        displayName: "Replay A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-2", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });
      await requestsK2Only.handleOrderFulfilled(tenantId!, "ord-f12-01-guest-k2");
      w.clock.advance(20 * DAY);
      await requestsK2Only.processDueJobs("f12-01-guest");
      w.clock.advance(15 * DAY);
      await requestsK2Only.processDueJobs("f12-01-guest-rem");
      w.clock.advance(95 * DAY);
      expect(
        await withTenantTransaction(appPool, tenantId!, (db) =>
          clearExpiredRecipientEmails(db, tenantId!, w.clock.now(), 100, keyringK2Only),
        ),
      ).toBe(1);

      // Verify retained_email_hmacs STILL contains BOTH h1 and h2 after replay + retention!
      const preRedact = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{ retained: string[]; enc: string | null }>(
          `select retained_email_hmacs as retained, recipient_email_enc as enc
           from review_request_order where tenant_id = $1 and order_id = $2`,
          [tenantId, "ord-f12-01-guest-k2"],
        ),
      );
      expect(preRedact.rows[0]?.enc).toBeNull();
      expect(preRedact.rows[0]?.retained).toContain(hashK1);
      expect(preRedact.rows[0]?.retained).toContain(hashK2);

      // 4. Omitted-email redaction using ONLY the original customer and k1 order ID!
      const handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core: coreK2Only,
        requests: requestsK2Only,
        cro: croK2Only,
        qaAndAi: qaAndAiK2Only,
        sampling: samplingK2Only,
      });
      const redactRes = await handler(
        signedShellRequest(
          "redact-customer",
          {
            shopDomain,
            shopId,
            customerId: `gid://shopify/Customer/${customerId}`,
            ordersToRedact: ["ord-f12-01-k1"],
          },
          w.clock.now().getTime(),
        ),
      );
      expect(redactRes.status).toBe(200);

      const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
        const guestOrd = await db.query<{
          emailHmac: string | null;
          retained: string[];
          revokedAt: Date | null;
        }>(
          `select email_hmac as "emailHmac", retained_email_hmacs as retained,
             revoked_at as "revokedAt"
           from review_request_order where tenant_id = $1 and order_id = $2`,
          [tenantId, "ord-f12-01-guest-k2"],
        );
        const rev = await db.query<{
          state: string;
          scrubbedAt: Date | null;
          emailHmac: string | null;
        }>(
          `select state, scrubbed_at as "scrubbedAt", author_email_hmac as "emailHmac"
           from review where tenant_id = $1 and id = $2`,
          [tenantId, reviewK2Id],
        );
        const suppressions = await db.query<{ hmac: string | null }>(
          `select email_hmac as hmac from suppression
           where tenant_id = $1 and erasure_locked = true`,
          [tenantId],
        );
        const openJobs = await db.query<{ n: number }>(
          `select count(*)::int as n from customer_redaction_job
           where tenant_id = $1 and completed_at is null`,
          [tenantId],
        );
        return {
          guestOrd: guestOrd.rows[0],
          rev: rev.rows[0],
          suppressions: suppressions.rows.map((r) => r.hmac),
          openJobs: openJobs.rows[0]!.n,
        };
      });

      expect(verified.openJobs).toBe(0);
      expect(verified.guestOrd?.revokedAt).not.toBeNull();
      expect(verified.guestOrd?.emailHmac).toBeNull();
      expect(verified.guestOrd?.retained).toEqual([]);
      expect(verified.rev?.state).toBe("erased");
      expect(verified.rev?.scrubbedAt).not.toBeNull();
      expect(verified.rev?.emailHmac).toBeNull();
      expect(verified.suppressions).toContain(hashK1);
      expect(verified.suppressions).toContain(hashK2);
    });

    it("FINAL12-P1-02: duplicate enrollRecipients backfills retained_email_hmacs on pre-0046 scrubbed k2 recipient without changing duplicate counts or status, enabling complete omitted-email erasure (reviews_app)", async () => {
      const shopDomain = `final12-p1-02-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const masterK1 = new Uint8Array(32).fill(83);
      const masterK2 = new Uint8Array(32).fill(84);
      const keyringK1 = derivedKeyring({ k1: masterK1 }, "k1");
      const keyringK1K2 = derivedKeyring({ k1: masterK1, k2: masterK2 }, "k2");

      const mail = new CaptureMailProvider();
      const customerId = "86502";
      const emailA = "final12-dupenroll-a@example.com";
      const hashK1 = emailHmac(keyringK1K2, tenantId!, emailA, "k1").hmac;
      const hashK2 = emailHmac(keyringK1K2, tenantId!, emailA, "k2").hmac;

      // 1. Seed scrubbed k1 order.
      const coreK1 = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1 });
      const requestsK1 = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK1,
        core: coreK1,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      await requestsK1.recordOrderCreated(tenantId!, {
        orderId: "ord-f12-02-k1",
        customerId,
        email: emailA,
        displayName: "Dup Enroll A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-1", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });
      w.clock.advance(400 * DAY);
      expect(
        await withTenantTransaction(appPool, tenantId!, (db) =>
          clearExpiredRecipientEmails(db, tenantId!, w.clock.now(), 100),
        ),
      ).toBe(1);

      // 2. Seed matching k2 sampling recipient + k2 email-only review, then simulate pre-0046
      // state where email_enc was already scrubbed AND retained_email_hmacs is empty '{}'!
      const coreK2 = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1K2 });
      const requestsK2 = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK1K2,
        core: coreK2,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const croK2 = createCheckoutCroService({
        pool: appPool,
        clock: w.clock,
        core: coreK2,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const qaAndAiK2 = createQaAndAiService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK1K2,
      });
      const samplingK2 = createSamplingService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK1K2,
        core: coreK2,
        sender: requestsK2.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });

      const draft = await samplingK2.createCampaign(tenantId!, {
        name: "FINAL12-P1-02 Duplicate Backfill",
        productIds: ["prod-r1"],
        disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
        inviteDelayDays: 1,
      });
      const campaign = await samplingK2.transition(tenantId!, draft.id, "activate");
      const firstEnroll = await samplingK2.enrollRecipients(tenantId!, campaign.id, [
        { email: emailA, productId: "prod-r1" },
      ]);
      expect(firstEnroll).toEqual({ enrolled: 1, duplicates: 0, duplicatesInBatch: 0 });
      const [existingRow] = await samplingK2.listRecipients(tenantId!, campaign.id);

      const { reviewId: reviewK2Id } = await coreK2.submitReview(tenantId!, {
        subject: { kind: "product", productId: "prod-r1" },
        author: { displayName: "Dup Enroll A", email: emailA },
        content: { title: "Email-only k2", body: "Must be erased.", rating: 5 },
      });

      // Simulate pre-0046 scrubbed row with empty retained_email_hmacs and NULL ciphertext!
      await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query(
          `update sampling_recipient
           set email_enc = null, email_enc_key_id = null, email_scrubbed_at = $3,
               retained_email_hmacs = '{}'::text[]
           where tenant_id = $1 and id = $2`,
          [tenantId, existingRow!.id, w.clock.now()],
        ),
      );

      // 3. Re-enroll the same address in the same campaign with both keys available:
      // duplicate return counts stay exact AND retained_email_hmacs is backfilled!
      const dupEnroll = await samplingK2.enrollRecipients(tenantId!, campaign.id, [
        { email: emailA, productId: "prod-r1" },
      ]);
      expect(dupEnroll).toEqual({ enrolled: 0, duplicates: 1, duplicatesInBatch: 0 });

      const afterDup = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{
          retained: string[];
          emailEnc: string | null;
          status: string;
        }>(
          `select retained_email_hmacs as retained, email_enc as "emailEnc", status
           from sampling_recipient where tenant_id = $1 and id = $2`,
          [tenantId, existingRow!.id],
        ),
      );
      expect(afterDup.rows[0]?.status).toBe("enrolled");
      expect(afterDup.rows[0]?.emailEnc).toBeNull();
      expect(afterDup.rows[0]?.retained).toContain(hashK1);
      expect(afterDup.rows[0]?.retained).toContain(hashK2);

      // 4. Execute omitted-email redaction referencing only the k1 order.
      const handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core: coreK2,
        requests: requestsK2,
        cro: croK2,
        qaAndAi: qaAndAiK2,
        sampling: samplingK2,
      });
      const redactRes = await handler(
        signedShellRequest(
          "redact-customer",
          {
            shopDomain,
            shopId,
            customerId: `gid://shopify/Customer/${customerId}`,
            ordersToRedact: ["ord-f12-02-k1"],
          },
          w.clock.now().getTime(),
        ),
      );
      expect(redactRes.status).toBe(200);

      const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
        const recipients = await db.query<{ n: number }>(
          "select count(*)::int as n from sampling_recipient where tenant_id = $1",
          [tenantId],
        );
        const rev = await db.query<{
          state: string;
          scrubbedAt: Date | null;
          emailHmac: string | null;
        }>(
          `select state, scrubbed_at as "scrubbedAt", author_email_hmac as "emailHmac"
           from review where tenant_id = $1 and id = $2`,
          [tenantId, reviewK2Id],
        );
        const suppressions = await db.query<{ hmac: string | null }>(
          `select email_hmac as hmac from suppression
           where tenant_id = $1 and erasure_locked = true`,
          [tenantId],
        );
        const openJobs = await db.query<{ n: number }>(
          `select count(*)::int as n from customer_redaction_job
           where tenant_id = $1 and completed_at is null`,
          [tenantId],
        );
        return {
          recipients: recipients.rows[0]!.n,
          rev: rev.rows[0],
          suppressions: suppressions.rows.map((r) => r.hmac),
          openJobs: openJobs.rows[0]!.n,
        };
      });

      expect(verified.openJobs).toBe(0);
      expect(verified.recipients).toBe(0);
      expect(verified.rev?.state).toBe("erased");
      expect(verified.rev?.scrubbedAt).not.toBeNull();
      expect(verified.rev?.emailHmac).toBeNull();
      expect(verified.suppressions).toContain(hashK1);
      expect(verified.suppressions).toContain(hashK2);
    });

    it("FINAL12-P1-03: retired review/Q&A key (k1) never aborts omitted-email redaction when k2 guest order decrypts plaintext email, erasing k1 review/Q&A, scrubbing both orders, and writing both suppressions (reviews_app)", async () => {
      const shopDomain = `final12-p1-03-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const masterK1 = new Uint8Array(32).fill(85);
      const masterK2 = new Uint8Array(32).fill(86);
      const keyringK1 = derivedKeyring({ k1: masterK1 }, "k1");
      const keyringK1K2 = derivedKeyring({ k1: masterK1, k2: masterK2 }, "k2");
      const keyringK2Only = derivedKeyring({ k2: masterK2 }, "k2");

      const mail = new CaptureMailProvider();
      const customerId = "86503";
      const emailA = "final12-retired-key-a@example.com";
      const hashK1 = emailHmac(keyringK1K2, tenantId!, emailA, "k1").hmac;
      const hashK2 = emailHmac(keyringK1K2, tenantId!, emailA, "k2").hmac;

      // 1. Create k1 review, k1 Q&A question, and k1 customer order, then expire order ciphertext.
      const coreK1 = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1 });
      const qaK1 = createQaAndAiService({ pool: appPool, clock: w.clock, keyring: keyringK1 });
      const requestsK1 = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK1,
        core: coreK1,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const { reviewId: reviewK1Id } = await coreK1.submitReview(tenantId!, {
        subject: { kind: "product", productId: "prod-r1" },
        author: { displayName: "Retired Key A", email: emailA },
        content: { title: "K1 review", body: "Written under k1 before retirement.", rating: 5 },
      });
      const questionK1 = await qaK1.submitQuestion(tenantId!, {
        productId: "prod-r1",
        body: "Will this still erase after k1 is retired?",
        authorDisplayName: "Retired Key A",
        email: emailA,
      });
      await requestsK1.recordOrderCreated(tenantId!, {
        orderId: "ord-f12-03-k1",
        customerId,
        email: emailA,
        displayName: "Retired Key A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-1", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });
      w.clock.advance(400 * DAY);
      expect(
        await withTenantTransaction(appPool, tenantId!, (db) =>
          clearExpiredRecipientEmails(db, tenantId!, w.clock.now(), 100),
        ),
      ).toBe(1);

      // 2. Create matching encrypted k2 guest order with [h2, h1] retained while k1 is still held.
      const coreK1K2 = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1K2 });
      const requestsK1K2 = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK1K2,
        core: coreK1K2,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      await requestsK1K2.recordOrderCreated(tenantId!, {
        orderId: "ord-f12-03-guest-k2",
        email: emailA,
        displayName: "Retired Key A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-2", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });

      // 3. Retire k1 completely (`keyringK2Only` does NOT contain k1!) and run omitted-email redact.
      const coreK2Only = createReviewCore({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK2Only,
      });
      const requestsK2Only = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK2Only,
        core: coreK2Only,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const croK2Only = createCheckoutCroService({
        pool: appPool,
        clock: w.clock,
        core: coreK2Only,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const qaAndAiK2Only = createQaAndAiService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK2Only,
      });
      const samplingK2Only = createSamplingService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK2Only,
        core: coreK2Only,
        sender: requestsK2Only.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });

      const handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core: coreK2Only,
        requests: requestsK2Only,
        cro: croK2Only,
        qaAndAi: qaAndAiK2Only,
        sampling: samplingK2Only,
      });
      const redactRes = await handler(
        signedShellRequest(
          "redact-customer",
          {
            shopDomain,
            shopId,
            customerId: `gid://shopify/Customer/${customerId}`,
            ordersToRedact: ["ord-f12-03-k1"],
          },
          w.clock.now().getTime(),
        ),
      );
      expect(redactRes.status).toBe(200);

      const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
        const orders = await db.query<{
          orderId: string;
          emailHmac: string | null;
          enc: string | null;
          retained: string[];
          revokedAt: Date | null;
        }>(
          `select order_id as "orderId", email_hmac as "emailHmac",
             recipient_email_enc as enc, retained_email_hmacs as retained,
             revoked_at as "revokedAt"
           from review_request_order where tenant_id = $1 order by order_id asc`,
          [tenantId],
        );
        const rev = await db.query<{
          state: string;
          scrubbedAt: Date | null;
          emailHmac: string | null;
        }>(
          `select state, scrubbed_at as "scrubbedAt", author_email_hmac as "emailHmac"
           from review where tenant_id = $1 and id = $2`,
          [tenantId, reviewK1Id],
        );
        const qa = await db.query<{ state: string; emailHmac: string | null }>(
          `select state, author_email_hmac as "emailHmac"
           from product_question where tenant_id = $1 and id = $2`,
          [tenantId, questionK1.id],
        );
        const suppressions = await db.query<{ hmac: string | null }>(
          `select email_hmac as hmac from suppression
           where tenant_id = $1 and erasure_locked = true`,
          [tenantId],
        );
        const openJobs = await db.query<{ n: number }>(
          `select count(*)::int as n from customer_redaction_job
           where tenant_id = $1 and completed_at is null`,
          [tenantId],
        );
        return {
          orders: orders.rows,
          rev: rev.rows[0],
          qa: qa.rows[0],
          suppressions: suppressions.rows.map((r) => r.hmac),
          openJobs: openJobs.rows[0]!.n,
        };
      });

      expect(verified.openJobs).toBe(0);
      expect(verified.orders).toHaveLength(2);
      for (const ord of verified.orders) {
        expect(ord.revokedAt).not.toBeNull();
        expect(ord.emailHmac).toBeNull();
        expect(ord.enc).toBeNull();
        expect(ord.retained).toEqual([]);
      }
      expect(verified.rev?.state).toBe("erased");
      expect(verified.rev?.scrubbedAt).not.toBeNull();
      expect(verified.rev?.emailHmac).toBeNull();
      expect(verified.qa?.state).toBe("erased");
      expect(verified.qa?.emailHmac).toBeNull();
      expect(verified.suppressions).toContain(hashK1);
      expect(verified.suppressions).toContain(hashK2);
    });

    it("FINAL12-P1-04: preserved order with expired ciphertext never grafts another address's ciphertext, customer_id, or hashes, preserving B's independent review and suppression status (reviews_app)", async () => {
      const shopDomain = `final12-p1-04-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const masterK1 = new Uint8Array(32).fill(87);
      const masterK2 = new Uint8Array(32).fill(88);
      const keyringK1K2 = derivedKeyring({ k1: masterK1, k2: masterK2 }, "k2");

      const mail = new CaptureMailProvider();
      const customerAId = "86504";
      const customerBId = "86505";
      const emailA = "final12-preserve-a@example.com";
      const emailB = "final12-unrelated-b@example.com";
      const hashAK1 = emailHmac(keyringK1K2, tenantId!, emailA, "k1").hmac;
      const hashAK2 = emailHmac(keyringK1K2, tenantId!, emailA, "k2").hmac;
      const hashBK1 = emailHmac(keyringK1K2, tenantId!, emailB, "k1").hmac;
      const hashBK2 = emailHmac(keyringK1K2, tenantId!, emailB, "k2").hmac;

      const core = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1K2 });
      const requests = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK1K2,
        core,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const cro = createCheckoutCroService({
        pool: appPool,
        clock: w.clock,
        core,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const qaAndAi = createQaAndAiService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK1K2,
      });
      const sampling = createSamplingService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK1K2,
        core,
        sender: requests.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });

      // 1. Establish erasure_locked suppression for address A (under k1) + independent review for B.
      await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query(
          `insert into suppression (tenant_id, email_hmac, email_key_id, customer_id, reason, at, erasure_locked)
           values ($1, $2, 'k1', $3, 'host_consent', $4, true)`,
          [tenantId, hashAK1, customerAId, w.clock.now()],
        ),
      );
      const { reviewId: reviewBId } = await core.submitReview(tenantId!, {
        subject: { kind: "product", productId: "prod-r1" },
        author: { displayName: "Unrelated B", email: emailB },
        content: { title: "B independent review", body: "Must never be erased.", rating: 5 },
      });

      // 2. Create A's order and expire its ciphertext (recipient_email_enc becomes NULL!).
      await requests.recordOrderCreated(tenantId!, {
        orderId: "ord-f12-04-a",
        email: emailA,
        displayName: "Address A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });
      await requests.handleOrderFulfilled(tenantId!, "ord-f12-04-a");
      w.clock.advance(20 * DAY);
      await requests.processDueJobs("f12-04-a");
      w.clock.advance(95 * DAY);
      expect(
        await withTenantTransaction(appPool, tenantId!, (db) =>
          clearExpiredRecipientEmails(db, tenantId!, w.clock.now(), 100, keyringK1K2),
        ),
      ).toBe(1);

      // 3. Replay that order with address B + customer B while both keys are available.
      await requests.recordOrderCreated(tenantId!, {
        orderId: "ord-f12-04-a",
        customerId: customerBId,
        email: emailB,
        displayName: "Unrelated B",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });

      // Confirm B's ciphertext, customer_id, display name, and hashes were NOT grafted onto A!
      const afterReplay = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{
          customerId: string | null;
          emailHmac: string | null;
          retained: string[];
          enc: string | null;
          displayName: string | null;
          revokedAt: Date | null;
          consent: boolean;
        }>(
          `select customer_id as "customerId", email_hmac as "emailHmac",
             retained_email_hmacs as retained, recipient_email_enc as enc,
             author_display_name as "displayName", revoked_at as "revokedAt",
             has_marketing_consent as consent
           from review_request_order where tenant_id = $1 and order_id = $2`,
          [tenantId, "ord-f12-04-a"],
        ),
      );
      expect(afterReplay.rows[0]?.customerId).toBeNull();
      expect(afterReplay.rows[0]?.emailHmac).toBe(hashAK2);
      expect(afterReplay.rows[0]?.enc).toBeNull();
      expect(afterReplay.rows[0]?.displayName).toBe("Address A");
      expect(afterReplay.rows[0]?.revokedAt).not.toBeNull();
      expect(afterReplay.rows[0]?.consent).toBe(false);
      expect(afterReplay.rows[0]?.retained).not.toContain(hashBK1);
      expect(afterReplay.rows[0]?.retained).not.toContain(hashBK2);

      // 4. Run retention again and subsequently redact A.
      w.clock.advance(95 * DAY);
      expect(
        await withTenantTransaction(appPool, tenantId!, (db) =>
          clearExpiredRecipientEmails(db, tenantId!, w.clock.now(), 100, keyringK1K2),
        ),
      ).toBe(0);

      const handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core,
        requests,
        cro,
        qaAndAi,
        sampling,
      });
      const redactRes = await handler(
        signedShellRequest(
          "redact-customer",
          {
            shopDomain,
            shopId,
            customerId: `gid://shopify/Customer/${customerAId}`,
            ordersToRedact: ["ord-f12-04-a"],
          },
          w.clock.now().getTime(),
        ),
      );
      expect(redactRes.status).toBe(200);

      const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
        const revB = await db.query<{
          state: string;
          scrubbedAt: Date | null;
          emailHmac: string | null;
        }>(
          `select state, scrubbed_at as "scrubbedAt", author_email_hmac as "emailHmac"
           from review where tenant_id = $1 and id = $2`,
          [tenantId, reviewBId],
        );
        const suppressions = await db.query<{ hmac: string | null }>(
          `select email_hmac as hmac from suppression
           where tenant_id = $1 and erasure_locked = true`,
          [tenantId],
        );
        const openJobs = await db.query<{ n: number }>(
          `select count(*)::int as n from customer_redaction_job
           where tenant_id = $1 and completed_at is null`,
          [tenantId],
        );
        return {
          revB: revB.rows[0],
          suppressions: suppressions.rows.map((r) => r.hmac),
          openJobs: openJobs.rows[0]!.n,
        };
      });

      expect(verified.openJobs).toBe(0);
      // Unrelated B's review is 100% preserved and B has ZERO suppression!
      expect(verified.revB?.state).not.toBe("erased");
      expect(verified.revB?.scrubbedAt).toBeNull();
      expect(verified.revB?.emailHmac).toBe(hashBK2);
      expect(verified.suppressions).not.toContain(hashBK1);
      expect(verified.suppressions).not.toContain(hashBK2);
    });

    it("FINAL12-CONCURRENCY: live 2-session PG18 interleaving of clearExpiredRecipientEmails & scrubExpiredRecipients (L0.5 SHARED) with concurrent executeCustomerRedaction (L0.5 EXCLUSIVE) produces zero deadlocks, zero lost backfills, and zero escaped rows (reviews_app)", async () => {
      const shopDomain = `final12-conc-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const masterK1 = new Uint8Array(32).fill(89);
      const masterK2 = new Uint8Array(32).fill(90);
      const keyringK1 = derivedKeyring({ k1: masterK1 }, "k1");
      const keyringK1K2 = derivedKeyring({ k1: masterK1, k2: masterK2 }, "k2");

      const session2Pool = await reviewsAppPool(w.pool, 4);
      session2Pool.on("error", () => {});
      try {
        const mail = new CaptureMailProvider();
        const core1 = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1K2 });
        const requests1 = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK1K2,
          core: core1,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const cro1 = createCheckoutCroService({
          pool: appPool,
          clock: w.clock,
          core: core1,
          tenantSecret: () => "cro-hardening-secret-32-bytes!!",
        });
        const qa1 = createQaAndAiService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK1K2,
        });
        const sampling1 = createSamplingService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK1K2,
          core: core1,
          sender: requests1.sender,
          appBaseUrl: BASE_URL,
          senderHmacSecret: SENDER_SECRET,
        });

        const core2 = createReviewCore({
          pool: session2Pool,
          clock: w.clock,
          keyring: keyringK1K2,
        });
        const requests2 = createRequestService({
          pool: session2Pool,
          clock: w.clock,
          keyring: keyringK1K2,
          core: core2,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const sampling2 = createSamplingService({
          pool: session2Pool,
          clock: w.clock,
          keyring: keyringK1K2,
          core: core2,
          sender: requests2.sender,
          appBaseUrl: BASE_URL,
          senderHmacSecret: SENDER_SECRET,
        });

        // Part A: deterministic Level 0.5 gate proof — hold L0.5 EXCLUSIVE in Session 1 while
        // Session 2 invokes clearExpiredRecipientEmails; verify via pg_locks that Session 2 waits
        // on the Level 0.5 SHARED gate until Session 1 commits!
        const requestsK1 = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK1,
          core: createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1 }),
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        await requestsK1.recordOrderCreated(tenantId!, {
          orderId: "ord-f12-gate-k1",
          customerId: "86510",
          email: "final12-gate-control@example.com",
          displayName: "Gate Control",
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: "li-g", productId: "prod-r1", title: "Mug", imageUrl: null }],
        });
        await requestsK1.handleOrderFulfilled(tenantId!, "ord-f12-gate-k1");
        w.clock.advance(20 * DAY);
        await requestsK1.processDueJobs("f12-gate-k1");
        w.clock.advance(15 * DAY);
        await requestsK1.processDueJobs("f12-gate-k1-rem");
        w.clock.advance(95 * DAY);

        let retentionPromise: Promise<number> | null = null;
        let sawWaiter = false;
        await withTenantTransaction(appPool, tenantId!, async (db) => {
          await lockTenantState(db, tenantId!);
          await lockTenantRedactionGateExclusive(db, tenantId!);
          retentionPromise = withTenantTransaction(session2Pool, tenantId!, (db2) =>
            clearExpiredRecipientEmails(db2, tenantId!, w.clock.now(), 100, keyringK1K2),
          );
          const deadline = Date.now() + 3000;
          while (Date.now() < deadline) {
            const waiting = await db.query(
              `select 1 from pg_locks
               where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))
               limit 1`,
            );
            if ((waiting.rowCount ?? 0) > 0) {
              sawWaiter = true;
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        });
        expect(sawWaiter).toBe(true);
        expect(await retentionPromise!).toBe(1);

        // Confirm the unblocked retention backfilled BOTH k1 and k2 hashes cleanly!
        const gateRow = await withTenantTransaction(appPool, tenantId!, (db) =>
          db.query<{ retained: string[]; enc: string | null }>(
            `select retained_email_hmacs as retained, recipient_email_enc as enc
             from review_request_order where tenant_id = $1 and order_id = $2`,
            [tenantId, "ord-f12-gate-k1"],
          ),
        );
        expect(gateRow.rows[0]?.enc).toBeNull();
        expect(gateRow.rows[0]?.retained).toContain(
          emailHmac(keyringK1K2, tenantId!, "final12-gate-control@example.com", "k1").hmac,
        );
        expect(gateRow.rows[0]?.retained).toContain(
          emailHmac(keyringK1K2, tenantId!, "final12-gate-control@example.com", "k2").hmac,
        );

        // Part B: 5 live 2-session Promise.all rounds racing clearExpiredRecipientEmails +
        // scrubExpiredRecipients (Session 2, L0.5 SHARED) concurrently against omitted-email
        // executeCustomerRedaction (Session 1, L0.5 EXCLUSIVE) — zero 40P01 deadlocks and zero
        // escaped target rows!
        const draft = await sampling1.createCampaign(tenantId!, {
          name: "FINAL12 Concurrency Campaign",
          productIds: ["prod-r1"],
          disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
          inviteDelayDays: 1,
        });
        const campaign = await sampling1.transition(tenantId!, draft.id, "activate");
        const handler1 = createShopifyShellBridgeHandler({
          secret: SHELL_SECRET,
          pool: appPool,
          clock: w.clock,
          core: core1,
          requests: requests1,
          cro: cro1,
          qaAndAi: qa1,
          sampling: sampling1,
        });

        for (let round = 0; round < 5; round++) {
          const cid = `8652${round}`;
          const targetEmail = `final12-conc-${round}@example.com`;
          const k1OrderId = `ord-f12-c-k1-${round}`;
          const k2GuestId = `ord-f12-c-k2-${round}`;
          const hashK1 = emailHmac(keyringK1K2, tenantId!, targetEmail, "k1").hmac;
          const hashK2 = emailHmac(keyringK1K2, tenantId!, targetEmail, "k2").hmac;

          await requestsK1.recordOrderCreated(tenantId!, {
            orderId: k1OrderId,
            customerId: cid,
            email: targetEmail,
            displayName: `Target ${round}`,
            hasMarketingConsent: true,
            isTestOrder: false,
            items: [
              { lineItemId: `li-k1-${round}`, productId: "prod-r1", title: "Mug", imageUrl: null },
            ],
          });
          await requests1.recordOrderCreated(tenantId!, {
            orderId: k2GuestId,
            email: targetEmail,
            displayName: `Target ${round}`,
            hasMarketingConsent: true,
            isTestOrder: false,
            items: [
              { lineItemId: `li-k2-${round}`, productId: "prod-r1", title: "Mug", imageUrl: null },
            ],
          });
          await requests1.handleOrderFulfilled(tenantId!, k2GuestId);
          w.clock.advance(20 * DAY);
          await requests1.processDueJobs(`f12-conc-${round}`);
          w.clock.advance(15 * DAY);
          await requests1.processDueJobs(`f12-conc-${round}-rem`);
          await sampling1.enrollRecipients(tenantId!, campaign.id, [
            { email: targetEmail, productId: "prod-r1" },
          ]);
          const { reviewId } = await core1.submitReview(tenantId!, {
            subject: { kind: "product", productId: "prod-r1" },
            author: { displayName: `Target ${round}`, email: targetEmail },
            content: {
              title: `Round ${round}`,
              body: "Concurrent retention vs redaction.",
              rating: 5,
            },
          });

          // Clear pre-0046-style retained arrays on both k2 rows while ciphertext is still intact,
          // advance 95 days so BOTH 90-day retention sweeps want to backfill+clear ciphertext (not
          // 365-day delete!) simultaneously with omitted-email redaction!
          await withTenantTransaction(appPool, tenantId!, async (db) => {
            await db.query(
              `update review_request_order set retained_email_hmacs = '{}'::text[]
               where tenant_id = $1 and order_id = $2`,
              [tenantId, k2GuestId],
            );
            await db.query(
              `update sampling_recipient set retained_email_hmacs = '{}'::text[]
               where tenant_id = $1 and email_hmac = $2`,
              [tenantId, hashK2],
            );
          });
          w.clock.advance(95 * DAY);

          // Clear ONLY the k1 order's ciphertext first so redaction starts omitted-email with only k1 HMAC,
          // then race Session 2's retention sweeps against Session 1's omitted-email redaction!
          await withTenantTransaction(appPool, tenantId!, (db) =>
            db.query(
              `update review_request_order set recipient_email_enc = null, recipient_email_enc_key_id = null
               where tenant_id = $1 and order_id = $2`,
              [tenantId, k1OrderId],
            ),
          );

          const [redactRes] = await Promise.all([
            handler1(
              signedShellRequest(
                "redact-customer",
                {
                  shopDomain,
                  shopId,
                  customerId: `gid://shopify/Customer/${cid}`,
                  ordersToRedact: [k1OrderId],
                },
                w.clock.now().getTime(),
              ),
            ),
            withTenantTransaction(session2Pool, tenantId!, (db2) =>
              clearExpiredRecipientEmails(db2, tenantId!, w.clock.now(), 100, keyringK1K2),
            ),
            sampling2.scrubExpiredRecipients(tenantId!),
          ]);
          expect(redactRes.status).toBe(200);

          const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
            const ord = await db.query<{
              emailHmac: string | null;
              enc: string | null;
              retained: string[];
              revokedAt: Date | null;
            }>(
              `select email_hmac as "emailHmac", recipient_email_enc as enc,
                 retained_email_hmacs as retained, revoked_at as "revokedAt"
               from review_request_order where tenant_id = $1 and order_id = $2`,
              [tenantId, k2GuestId],
            );
            const rec = await db.query<{ n: number }>(
              `select count(*)::int as n from sampling_recipient
               where tenant_id = $1 and (email_hmac = $2 or retained_email_hmacs && array[$2, $3]::text[])`,
              [tenantId, hashK2, hashK1],
            );
            const rev = await db.query<{
              state: string;
              scrubbedAt: Date | null;
              emailHmac: string | null;
            }>(
              `select state, scrubbed_at as "scrubbedAt", author_email_hmac as "emailHmac"
               from review where tenant_id = $1 and id = $2`,
              [tenantId, reviewId],
            );
            const suppressions = await db.query<{ hmac: string | null }>(
              `select email_hmac as hmac from suppression
               where tenant_id = $1 and erasure_locked = true`,
              [tenantId],
            );
            return {
              ord: ord.rows[0],
              rec: rec.rows[0]!.n,
              rev: rev.rows[0],
              suppressions: suppressions.rows.map((r) => r.hmac),
            };
          });

          expect(verified.ord?.revokedAt).not.toBeNull();
          expect(verified.ord?.emailHmac).toBeNull();
          expect(verified.ord?.enc).toBeNull();
          expect(verified.ord?.retained).toEqual([]);
          expect(verified.rec).toBe(0);
          expect(verified.rev?.state).toBe("erased");
          expect(verified.rev?.scrubbedAt).not.toBeNull();
          expect(verified.rev?.emailHmac).toBeNull();
          expect(verified.suppressions).toContain(hashK1);
          expect(verified.suppressions).toContain(hashK2);
        }
      } finally {
        await session2Pool.end();
      }
    });

    it("FINAL13-P1-01: rotated-key enrollment (k1->k2, k2->k1, pre-0046 scrubbed row, mixed batch, and live 2-session concurrency) deduplicates by primary/retained HMAC overlap under campaign lock without creating duplicate rows or re-populating scrubbed email_enc (reviews_app)", async () => {
      const shopDomain = `final13-p1-01-${randomBytes(4).toString("hex")}.myshopify.com`;
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const key1Bytes = new Uint8Array(32).fill(91);
      const key2Bytes = new Uint8Array(32).fill(92);
      const keyringK1Only = derivedKeyring({ k1: key1Bytes }, "k1");
      const keyringK2Only = derivedKeyring({ k2: key2Bytes }, "k2");
      const keyringK2WithK1 = derivedKeyring({ k1: key1Bytes, k2: key2Bytes }, "k2");
      const keyringK1WithK2 = derivedKeyring({ k1: key1Bytes, k2: key2Bytes }, "k1");

      const makeSampling = (pool: pg.Pool, kr: ReturnType<typeof derivedKeyring>) => {
        const mail = new CaptureMailProvider();
        const core = createReviewCore({ pool, clock: w.clock, keyring: kr });
        const requests = createRequestService({
          pool,
          clock: w.clock,
          keyring: kr,
          core,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const sampling = createSamplingService({
          pool,
          clock: w.clock,
          keyring: kr,
          core,
          sender: requests.sender,
          appBaseUrl: BASE_URL,
          senderHmacSecret: SENDER_SECRET,
        });
        return { mail, sampling };
      };

      // --- Variant A: k1 -> k2 rotation ---
      const emailFwd = "final13-fwd@example.com";
      const hashFwdK1 = emailHmac(keyringK2WithK1, tenantId!, emailFwd, "k1").hmac;
      const hashFwdK2 = emailHmac(keyringK2WithK1, tenantId!, emailFwd, "k2").hmac;
      const fwdK1 = makeSampling(appPool, keyringK1Only);
      const fwdK2 = makeSampling(appPool, keyringK2WithK1);
      const campFwd = await fwdK1.sampling.transition(
        tenantId!,
        (
          await fwdK1.sampling.createCampaign(tenantId!, {
            name: "FINAL13-P1-01 Forward k1->k2",
            productIds: ["prod-r1"],
            disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
            inviteDelayDays: 1,
          })
        ).id,
        "activate",
      );
      expect(
        await fwdK1.sampling.enrollRecipients(tenantId!, campFwd.id, [
          { email: emailFwd, productId: "prod-r1" },
        ]),
      ).toEqual({ enrolled: 1, duplicates: 0, duplicatesInBatch: 0 });
      expect(
        await fwdK2.sampling.enrollRecipients(tenantId!, campFwd.id, [
          { email: emailFwd, productId: "prod-r1" },
        ]),
      ).toEqual({ enrolled: 0, duplicates: 1, duplicatesInBatch: 0 });

      const fwdRows = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{ id: string; status: string; retained: string[] }>(
          `select id, status, retained_email_hmacs as retained
           from sampling_recipient where tenant_id = $1 and campaign_id = $2`,
          [tenantId, campFwd.id],
        ),
      );
      expect(fwdRows.rows).toHaveLength(1);
      expect(fwdRows.rows[0]!.status).toBe("enrolled");
      expect(fwdRows.rows[0]!.retained).toEqual([hashFwdK1, hashFwdK2].sort());

      await fwdK2.sampling.markShipped(
        tenantId!,
        campFwd.id,
        fwdRows.rows.map((r) => r.id),
      );
      w.clock.advance(2 * DAY);
      const fwdDispatch = await fwdK2.sampling.dispatchDueInvites(tenantId!, 10);
      expect(fwdDispatch).toMatchObject({ claimed: 1, invited: 1, failed: 0 });
      expect(fwdK2.mail.sent.map((m) => m.toEmail)).toEqual([emailFwd]);

      // --- Variant B: reverse k2 -> k1 rotation ---
      const emailRev = "final13-rev@example.com";
      const hashRevK1 = emailHmac(keyringK1WithK2, tenantId!, emailRev, "k1").hmac;
      const hashRevK2 = emailHmac(keyringK1WithK2, tenantId!, emailRev, "k2").hmac;
      const revK2 = makeSampling(appPool, keyringK2Only);
      const revK1 = makeSampling(appPool, keyringK1WithK2);
      const campRev = await revK2.sampling.transition(
        tenantId!,
        (
          await revK2.sampling.createCampaign(tenantId!, {
            name: "FINAL13-P1-01 Reverse k2->k1",
            productIds: ["prod-r1"],
            disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
            inviteDelayDays: 1,
          })
        ).id,
        "activate",
      );
      expect(
        await revK2.sampling.enrollRecipients(tenantId!, campRev.id, [
          { email: emailRev, productId: "prod-r1" },
        ]),
      ).toEqual({ enrolled: 1, duplicates: 0, duplicatesInBatch: 0 });
      expect(
        await revK1.sampling.enrollRecipients(tenantId!, campRev.id, [
          { email: emailRev, productId: "prod-r1" },
        ]),
      ).toEqual({ enrolled: 0, duplicates: 1, duplicatesInBatch: 0 });

      const revRows = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{ id: string; status: string; retained: string[] }>(
          `select id, status, retained_email_hmacs as retained
           from sampling_recipient where tenant_id = $1 and campaign_id = $2`,
          [tenantId, campRev.id],
        ),
      );
      expect(revRows.rows).toHaveLength(1);
      expect(revRows.rows[0]!.retained).toEqual([hashRevK1, hashRevK2].sort());

      await revK1.sampling.markShipped(
        tenantId!,
        campRev.id,
        revRows.rows.map((r) => r.id),
      );
      w.clock.advance(2 * DAY);
      const revDispatch = await revK1.sampling.dispatchDueInvites(tenantId!, 10);
      expect(revDispatch).toMatchObject({ claimed: 1, invited: 1, failed: 0 });
      expect(revK1.mail.sent.map((m) => m.toEmail)).toEqual([emailRev]);

      // --- Variant C: pre-0046 scrubbed recipient + rotated re-enrollment + mixed batch ---
      const emailScrubbed = "final13-scrubbed@example.com";
      const emailFresh = "final13-fresh@example.com";
      const hashScrubK1 = emailHmac(keyringK2WithK1, tenantId!, emailScrubbed, "k1").hmac;
      const hashScrubK2 = emailHmac(keyringK2WithK1, tenantId!, emailScrubbed, "k2").hmac;
      const campScrub = await fwdK1.sampling.transition(
        tenantId!,
        (
          await fwdK1.sampling.createCampaign(tenantId!, {
            name: "FINAL13-P1-01 Pre-0046 Scrubbed",
            productIds: ["prod-r1"],
            disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
            inviteDelayDays: 1,
          })
        ).id,
        "activate",
      );
      await fwdK1.sampling.enrollRecipients(tenantId!, campScrub.id, [
        { email: emailScrubbed, productId: "prod-r1" },
      ]);
      // Simulate genuine pre-0046 90-day scrubbed row: email_enc = NULL, retained_email_hmacs = '{}'.
      const scrubbedAt = new Date(w.clock.now().getTime() - 5 * DAY);
      await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query(
          `update sampling_recipient
           set email_enc = null,
               email_enc_key_id = null,
               email_scrubbed_at = $3,
               retained_email_hmacs = '{}'::text[]
           where tenant_id = $1 and campaign_id = $2`,
          [tenantId, campScrub.id, scrubbedAt],
        ),
      );
      // Mixed batch: scrubbed k1 address + brand-new address under k2 (retaining k1).
      expect(
        await fwdK2.sampling.enrollRecipients(tenantId!, campScrub.id, [
          { email: emailScrubbed, productId: "prod-r1" },
          { email: emailFresh, productId: "prod-r1" },
        ]),
      ).toEqual({ enrolled: 1, duplicates: 1, duplicatesInBatch: 0 });

      const scrubRows = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{
          emailHmac: string | null;
          emailEnc: string | null;
          emailEncKeyId: string | null;
          emailScrubbedAt: Date | null;
          retained: string[];
        }>(
          `select email_hmac as "emailHmac", email_enc as "emailEnc",
             email_enc_key_id as "emailEncKeyId", email_scrubbed_at as "emailScrubbedAt",
             retained_email_hmacs as retained
           from sampling_recipient
           where tenant_id = $1 and campaign_id = $2
           order by enrolled_at asc, id asc`,
          [tenantId, campScrub.id],
        ),
      );
      expect(scrubRows.rows).toHaveLength(2);
      const existingScrubbed = scrubRows.rows.find((r) => r.emailHmac === hashScrubK1);
      expect(existingScrubbed).toBeDefined();
      expect(existingScrubbed?.emailEnc).toBeNull();
      expect(existingScrubbed?.emailEncKeyId).toBeNull();
      expect(existingScrubbed?.emailScrubbedAt).not.toBeNull();
      expect(existingScrubbed?.retained).toEqual([hashScrubK1, hashScrubK2].sort());

      // --- Variant D: live 2-session concurrent rotated-key enrollment ---
      const secondPool = await reviewsAppPool(w.pool, 4);
      try {
        const emailConc = "final13-conc@example.com";
        const hashConcK1 = emailHmac(keyringK2WithK1, tenantId!, emailConc, "k1").hmac;
        const hashConcK2 = emailHmac(keyringK2WithK1, tenantId!, emailConc, "k2").hmac;
        const s1 = makeSampling(appPool, keyringK1WithK2);
        const s2 = makeSampling(secondPool, keyringK2WithK1);
        const campConc = await s1.sampling.transition(
          tenantId!,
          (
            await s1.sampling.createCampaign(tenantId!, {
              name: "FINAL13-P1-01 Concurrent Rotated",
              productIds: ["prod-r1"],
              disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
              inviteDelayDays: 1,
            })
          ).id,
          "activate",
        );
        const [r1, r2] = await Promise.all([
          s1.sampling.enrollRecipients(tenantId!, campConc.id, [
            { email: emailConc, productId: "prod-r1" },
          ]),
          s2.sampling.enrollRecipients(tenantId!, campConc.id, [
            { email: emailConc, productId: "prod-r1" },
          ]),
        ]);
        expect(r1.enrolled + r2.enrolled).toBe(1);
        expect(r1.duplicates + r2.duplicates).toBe(1);
        const concRows = await withTenantTransaction(appPool, tenantId!, (db) =>
          db.query<{ retained: string[] }>(
            `select retained_email_hmacs as retained
             from sampling_recipient where tenant_id = $1 and campaign_id = $2`,
            [tenantId, campConc.id],
          ),
        );
        expect(concRows.rows).toHaveLength(1);
        expect([...concRows.rows[0]!.retained].sort()).toEqual([hashConcK1, hashConcK2].sort());
      } finally {
        await secondPool.end();
      }
    });

    it.each([
      "k1_active_already_revoked",
      "k1_retired_already_revoked",
      "k1_active_unrevoked",
      "k1_retired_unrevoked",
    ] as const)(
      "FINAL13-P1-02 (%s): replaying unrelated B onto A's preserved/revoked order between beginCustomerRedactionJob and completion never adds B's hashes to A's job, preserves B's review/sampling, and creates zero B suppressions (reviews_app)",
      async (mode) => {
        const modeSlug = mode.replaceAll("_", "-");
        const shopDomain = `final13-p1-02-${modeSlug}-${randomBytes(4).toString("hex")}.myshopify.com`;
        const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
        const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
        expect(tenantId).toBeTruthy();
        await enableSamplingMailPolicy(w, tenantId!);

        const key1Bytes = new Uint8Array(32).fill(93);
        const key2Bytes = new Uint8Array(32).fill(94);
        const keyringK1K2 = derivedKeyring({ k1: key1Bytes, k2: key2Bytes }, "k2");
        const keyringK2Only = derivedKeyring({ k2: key2Bytes }, "k2");

        const customerAId = "86811";
        const customerBId = "86812";
        const emailA = `final13-02-a-${mode}@example.com`;
        const emailB = `final13-02-b-${mode}@example.com`;
        const hashAK1 = emailHmac(keyringK1K2, tenantId!, emailA, "k1").hmac;
        const hashAK2 = emailHmac(keyringK1K2, tenantId!, emailA, "k2").hmac;
        const hashBK1 = emailHmac(keyringK1K2, tenantId!, emailB, "k1").hmac;
        const hashBK2 = emailHmac(keyringK1K2, tenantId!, emailB, "k2").hmac;

        const mail = new CaptureMailProvider();
        const setupCore = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1K2 });
        const setupRequests = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK1K2,
          core: setupCore,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const setupSampling = createSamplingService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK1K2,
          core: setupCore,
          sender: setupRequests.sender,
          appBaseUrl: BASE_URL,
          senderHmacSecret: SENDER_SECRET,
        });

        // 1. Erasure-locked suppression for A (under k1) + independent review & sampling row for B.
        await withTenantTransaction(appPool, tenantId!, (db) =>
          db.query(
            `insert into suppression (tenant_id, email_hmac, email_key_id, customer_id, reason, at, erasure_locked)
             values ($1, $2, 'k1', $3, 'host_consent', $4, true)`,
            [tenantId, hashAK1, customerAId, w.clock.now()],
          ),
        );
        const { reviewId: reviewBId } = await setupCore.submitReview(tenantId!, {
          subject: { kind: "product", productId: "prod-r1" },
          author: { displayName: "Unrelated B", email: emailB },
          content: { title: "B review", body: "Must stay intact.", rating: 5 },
        });
        const camp = await setupSampling.transition(
          tenantId!,
          (
            await setupSampling.createCampaign(tenantId!, {
              name: `FINAL13-P1-02 ${mode}`,
              productIds: ["prod-r1"],
              disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
              inviteDelayDays: 1,
            })
          ).id,
          "activate",
        );
        await setupSampling.enrollRecipients(tenantId!, camp.id, [
          { email: emailB, productId: "prod-r1" },
        ]);

        // 2. Create A's order and expire its ciphertext (retaining [hashAK1, hashAK2]).
        await setupRequests.recordOrderCreated(tenantId!, {
          orderId: "ord-f13-02-a",
          email: emailA,
          displayName: "Address A",
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
        });
        await setupRequests.handleOrderFulfilled(tenantId!, "ord-f13-02-a");
        w.clock.advance(20 * DAY);
        await setupRequests.processDueJobs(`f13-02-first-${mode}`);
        w.clock.advance(20 * DAY);
        await setupRequests.processDueJobs(`f13-02-rem-${mode}`);
        w.clock.advance(95 * DAY);
        expect(
          await withTenantTransaction(appPool, tenantId!, (db) =>
            clearExpiredRecipientEmails(db, tenantId!, w.clock.now(), 100, keyringK1K2),
          ),
        ).toBe(1);

        if (mode.endsWith("already_revoked")) {
          // Exact Astra repro: initial preserved replay revokes ord-f13-02-a before redaction opens.
          await setupRequests.recordOrderCreated(tenantId!, {
            orderId: "ord-f13-02-a",
            customerId: customerBId,
            email: emailB,
            displayName: "Unrelated B",
            hasMarketingConsent: true,
            isTestOrder: false,
            items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
          });
        }

        // 3. Optionally retire k1 before redaction + in-flight B replay.
        const activeKeyring = mode.startsWith("k1_retired") ? keyringK2Only : keyringK1K2;
        const activeCore = createReviewCore({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
        });
        const activeRequests = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
          core: activeCore,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const activeCro = createCheckoutCroService({
          pool: appPool,
          clock: w.clock,
          core: activeCore,
          tenantSecret: () => "cro-hardening-secret-32-bytes!!",
        });
        const activeQa = createQaAndAiService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
        });
        const activeSampling = createSamplingService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
          core: activeCore,
          sender: activeRequests.sender,
          appBaseUrl: BASE_URL,
          senderHmacSecret: SENDER_SECRET,
        });

        const countBHashesInOpenJob = async (): Promise<number> =>
          withTenantTransaction(appPool, tenantId!, async (db) => {
            const { rows } = await db.query<{ n: number }>(
              `select count(*)::int as n
               from customer_redaction_job j,
                    jsonb_array_elements(j.email_hmacs) as elem
               where j.tenant_id = $1
                 and j.completed_at is null
                 and elem->>'hmac' = any($2::text[])`,
              [tenantId, [hashBK1, hashBK2]],
            );
            return rows[0]!.n;
          });

        let bHashesBeforeReplay = -1;
        let bHashesAfterReplay = -1;
        let replayInjected = false;
        const wrappedRequests: typeof activeRequests = {
          ...activeRequests,
          async beginCustomerRedactionJob(tid, input) {
            const scope = await activeRequests.beginCustomerRedactionJob(tid, input);
            if (!replayInjected) {
              replayInjected = true;
              bHashesBeforeReplay = await countBHashesInOpenJob();
              // Replay unrelated B on A's preserved/revoked order right after job creation!
              await activeRequests.recordOrderCreated(tenantId!, {
                orderId: "ord-f13-02-a",
                customerId: customerBId,
                email: emailB,
                displayName: "Unrelated B",
                hasMarketingConsent: true,
                isTestOrder: false,
                items: [{ lineItemId: "li-a", productId: "prod-r1", title: "Mug", imageUrl: null }],
              });
              bHashesAfterReplay = await countBHashesInOpenJob();
            }
            return scope;
          },
        };

        const handler = createShopifyShellBridgeHandler({
          secret: SHELL_SECRET,
          pool: appPool,
          clock: w.clock,
          core: activeCore,
          requests: wrappedRequests,
          cro: activeCro,
          qaAndAi: activeQa,
          sampling: activeSampling,
        });
        const redactRes = await handler(
          signedShellRequest(
            "redact-customer",
            {
              shopDomain,
              shopId,
              customerId: `gid://shopify/Customer/${customerAId}`,
              ordersToRedact: ["ord-f13-02-a"],
            },
            w.clock.now().getTime(),
          ),
        );
        expect(redactRes.status).toBe(200);
        expect(replayInjected).toBe(true);
        expect(bHashesBeforeReplay).toBe(0);
        expect(bHashesAfterReplay).toBe(0);

        const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
          const ordA = await db.query<{
            emailHmac: string | null;
            enc: string | null;
            retained: string[];
            revokedAt: Date | null;
          }>(
            `select email_hmac as "emailHmac", recipient_email_enc as enc,
               retained_email_hmacs as retained, revoked_at as "revokedAt"
             from review_request_order where tenant_id = $1 and order_id = $2`,
            [tenantId, "ord-f13-02-a"],
          );
          const revB = await db.query<{
            state: string;
            scrubbedAt: Date | null;
            emailHmac: string | null;
          }>(
            `select state, scrubbed_at as "scrubbedAt", author_email_hmac as "emailHmac"
             from review where tenant_id = $1 and id = $2`,
            [tenantId, reviewBId],
          );
          const recB = await db.query<{ n: number }>(
            `select count(*)::int as n from sampling_recipient
             where tenant_id = $1 and campaign_id = $2`,
            [tenantId, camp.id],
          );
          const suppressions = await db.query<{ hmac: string | null }>(
            `select email_hmac as hmac from suppression
             where tenant_id = $1 and erasure_locked = true`,
            [tenantId],
          );
          const openJobs = await db.query<{ n: number }>(
            `select count(*)::int as n from customer_redaction_job
             where tenant_id = $1 and completed_at is null`,
            [tenantId],
          );
          return {
            ordA: ordA.rows[0],
            revB: revB.rows[0],
            recB: recB.rows[0]!.n,
            suppressions: suppressions.rows.map((r) => r.hmac),
            openJobs: openJobs.rows[0]!.n,
          };
        });

        expect(verified.openJobs).toBe(0);
        expect(verified.ordA?.revokedAt).not.toBeNull();
        expect(verified.ordA?.emailHmac).toBeNull();
        expect(verified.ordA?.enc).toBeNull();
        expect(verified.ordA?.retained).toEqual([]);
        expect(verified.revB?.state).not.toBe("erased");
        expect(verified.revB?.scrubbedAt).toBeNull();
        expect(verified.revB?.emailHmac).toBe(hashBK2);
        expect(verified.recB).toBe(1);
        expect(verified.suppressions).toContain(hashAK1);
        expect(verified.suppressions).toContain(hashAK2);
        expect(verified.suppressions).not.toContain(hashBK1);
        expect(verified.suppressions).not.toContain(hashBK2);
      },
    );

    it.each([
      "after_handle_customer_k1_active",
      "after_handle_customer_k1_retired",
      "before_handle_customer_k1_active",
      "before_handle_customer_k1_retired",
      "after_handle_guest_k1_active",
      "before_handle_guest_k1_active",
    ] as const)(
      "FINAL14-P1-01 (%s): replaying redacted customer B onto unrelated customer A's order oa while B's redaction job is open (after OR before B's suppression is written) never merges A's hashes or oa into B's job and preserves A's review, sampling row, oa identity, and suppression status (reviews_app)",
      async (mode) => {
        const modeSlug = mode.replaceAll("_", "-");
        const shopDomain = `final14-p1-01-${modeSlug}-${randomBytes(4).toString("hex")}.myshopify.com`;
        const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
        const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
        expect(tenantId).toBeTruthy();
        await enableSamplingMailPolicy(w, tenantId!);

        const key1Bytes = new Uint8Array(32).fill(95);
        const key2Bytes = new Uint8Array(32).fill(96);
        const keyringK1K2 = derivedKeyring({ k1: key1Bytes, k2: key2Bytes }, "k2");
        const keyringK2Only = derivedKeyring({ k2: key2Bytes }, "k2");

        const isGuest = mode.includes("_guest_");
        const isAfterHandle = mode.startsWith("after_handle_");
        const isK1Retired = mode.endsWith("_k1_retired");

        const customerAId = "86911";
        const customerBId = "86912";
        const emailA = `final14-a-${modeSlug}@example.com`;
        const emailB = `final14-b-${modeSlug}@example.com`;
        const hashAK1 = emailHmac(keyringK1K2, tenantId!, emailA, "k1").hmac;
        const hashAK2 = emailHmac(keyringK1K2, tenantId!, emailA, "k2").hmac;
        const hashBK1 = emailHmac(keyringK1K2, tenantId!, emailB, "k1").hmac;
        const hashBK2 = emailHmac(keyringK1K2, tenantId!, emailB, "k2").hmac;

        const mail = new CaptureMailProvider();
        const setupCore = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1K2 });
        const setupRequests = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK1K2,
          core: setupCore,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const setupSampling = createSamplingService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK1K2,
          core: setupCore,
          sender: setupRequests.sender,
          appBaseUrl: BASE_URL,
          senderHmacSecret: SENDER_SECRET,
        });

        // 1. Customer A owns order `oa` + independent review + sampling row.
        await setupRequests.recordOrderCreated(tenantId!, {
          orderId: "oa",
          ...(isGuest ? {} : { customerId: customerAId }),
          email: emailA,
          displayName: "Customer A",
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: "li-oa", productId: "prod-r1", title: "Mug", imageUrl: null }],
        });
        const { reviewId: reviewAId } = await setupCore.submitReview(tenantId!, {
          subject: { kind: "product", productId: "prod-r1" },
          author: { displayName: "Customer A", email: emailA },
          content: { title: "A review", body: "Must stay intact.", rating: 5 },
        });
        const camp = await setupSampling.transition(
          tenantId!,
          (
            await setupSampling.createCampaign(tenantId!, {
              name: `FINAL14-P1-01 ${mode}`,
              productIds: ["prod-r1"],
              disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
              inviteDelayDays: 1,
            })
          ).id,
          "activate",
        );
        await setupSampling.enrollRecipients(tenantId!, camp.id, [
          { email: emailA, productId: "prod-r1" },
        ]);

        // 2. Customer B owns order `ob` (retaining both [hashBK1, hashBK2]).
        await setupRequests.recordOrderCreated(tenantId!, {
          orderId: "ob",
          customerId: customerBId,
          email: emailB,
          displayName: "Customer B",
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: "li-ob", productId: "prod-r1", title: "Mug", imageUrl: null }],
        });

        // 3. Optionally retire k1 before B's redaction and in-flight replay.
        const activeKeyring = isK1Retired ? keyringK2Only : keyringK1K2;
        const activeCore = createReviewCore({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
        });
        const activeRequests = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
          core: activeCore,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const activeCro = createCheckoutCroService({
          pool: appPool,
          clock: w.clock,
          core: activeCore,
          tenantSecret: () => "cro-hardening-secret-32-bytes!!",
        });
        const activeQa = createQaAndAiService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
        });
        const activeSampling = createSamplingService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
          core: activeCore,
          sender: activeRequests.sender,
          appBaseUrl: BASE_URL,
          senderHmacSecret: SENDER_SECRET,
        });

        const inspectOpenJobForA = async () =>
          withTenantTransaction(appPool, tenantId!, async (db) => {
            const hashCount = await db.query<{ n: number }>(
              `select count(*)::int as n
               from customer_redaction_job j,
                    jsonb_array_elements(j.email_hmacs) as elem
               where j.tenant_id = $1
                 and j.completed_at is null
                 and elem->>'hmac' = any($2::text[])`,
              [tenantId, [hashAK1, hashAK2]],
            );
            const oaOrder = await db.query<{ n: number }>(
              `select count(*)::int as n
               from customer_redaction_job
               where tenant_id = $1
                 and completed_at is null
                 and 'oa' = any(order_ids)`,
              [tenantId],
            );
            return {
              aHashes: hashCount.rows[0]!.n,
              oaCount: oaOrder.rows[0]!.n,
            };
          });

        let beforeReplay = { aHashes: -1, oaCount: -1 };
        let afterReplay = { aHashes: -1, oaCount: -1 };
        let replayInjected = false;
        const injectReplayBOnOa = async () => {
          replayInjected = true;
          beforeReplay = await inspectOpenJobForA();
          await activeRequests.recordOrderCreated(tenantId!, {
            orderId: "oa",
            ...(isGuest ? {} : { customerId: customerBId }),
            email: emailB,
            displayName: "Customer B",
            hasMarketingConsent: true,
            isTestOrder: false,
            items: [{ lineItemId: "li-oa", productId: "prod-r1", title: "Mug", imageUrl: null }],
          });
          afterReplay = await inspectOpenJobForA();
        };

        const wrappedRequests: typeof activeRequests = {
          ...activeRequests,
          async beginCustomerRedactionJob(tid, input) {
            const scope = await activeRequests.beginCustomerRedactionJob(tid, input);
            if (!isAfterHandle && !replayInjected) {
              await injectReplayBOnOa();
            }
            return scope;
          },
          async handleCustomerRedact(tid, cid, email, orderIds, options) {
            const res = await activeRequests.handleCustomerRedact(
              tid,
              cid,
              email,
              orderIds,
              options,
            );
            if (isAfterHandle && !replayInjected) {
              await injectReplayBOnOa();
            }
            return res;
          },
        };

        const handler = createShopifyShellBridgeHandler({
          secret: SHELL_SECRET,
          pool: appPool,
          clock: w.clock,
          core: activeCore,
          requests: wrappedRequests,
          cro: activeCro,
          qaAndAi: activeQa,
          sampling: activeSampling,
        });
        const redactRes = await handler(
          signedShellRequest(
            "redact-customer",
            {
              shopDomain,
              shopId,
              customerId: `gid://shopify/Customer/${customerBId}`,
              ordersToRedact: ["ob"],
            },
            w.clock.now().getTime(),
          ),
        );
        expect(redactRes.status).toBe(200);
        expect(replayInjected).toBe(true);
        expect(beforeReplay).toEqual({ aHashes: 0, oaCount: 0 });
        expect(afterReplay).toEqual({ aHashes: 0, oaCount: 0 });

        const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
          const ordA = await db.query<{
            customerId: string | null;
            emailHmac: string | null;
            enc: string | null;
            retained: string[];
          }>(
            `select customer_id as "customerId", email_hmac as "emailHmac",
               recipient_email_enc as enc, retained_email_hmacs as retained
             from review_request_order where tenant_id = $1 and order_id = 'oa'`,
            [tenantId],
          );
          const ordB = await db.query<{
            emailHmac: string | null;
            enc: string | null;
            revokedAt: Date | null;
          }>(
            `select email_hmac as "emailHmac", recipient_email_enc as enc,
               revoked_at as "revokedAt"
             from review_request_order where tenant_id = $1 and order_id = 'ob'`,
            [tenantId],
          );
          const revA = await db.query<{
            state: string;
            scrubbedAt: Date | null;
            emailHmac: string | null;
          }>(
            `select state, scrubbed_at as "scrubbedAt", author_email_hmac as "emailHmac"
             from review where tenant_id = $1 and id = $2`,
            [tenantId, reviewAId],
          );
          const recA = await db.query<{ n: number }>(
            `select count(*)::int as n from sampling_recipient
             where tenant_id = $1 and campaign_id = $2`,
            [tenantId, camp.id],
          );
          const suppressions = await db.query<{ hmac: string | null }>(
            `select email_hmac as hmac from suppression
             where tenant_id = $1 and erasure_locked = true`,
            [tenantId],
          );
          const openJobs = await db.query<{ n: number }>(
            `select count(*)::int as n from customer_redaction_job
             where tenant_id = $1 and completed_at is null`,
            [tenantId],
          );
          return {
            ordA: ordA.rows[0],
            ordB: ordB.rows[0],
            revA: revA.rows[0],
            recA: recA.rows[0]!.n,
            suppressions: suppressions.rows.map((r) => r.hmac),
            openJobs: openJobs.rows[0]!.n,
          };
        });

        expect(verified.openJobs).toBe(0);
        // Customer B's own order `ob` is scrubbed and B's suppressions exist.
        expect(verified.ordB?.revokedAt).not.toBeNull();
        expect(verified.ordB?.emailHmac).toBeNull();
        expect(verified.ordB?.enc).toBeNull();
        expect(verified.suppressions).toContain(hashBK1);
        expect(verified.suppressions).toContain(hashBK2);
        // Unrelated Customer A's order `oa` identity, review, sampling row, and suppression status
        // are 100% preserved!
        expect(verified.ordA?.customerId).toBe(isGuest ? null : customerAId);
        expect(verified.ordA?.emailHmac).toBe(hashAK2);
        expect(verified.ordA?.enc).not.toBeNull();
        expect(verified.ordA?.retained).toContain(hashAK1);
        expect(verified.ordA?.retained).toContain(hashAK2);
        expect(verified.revA?.state).not.toBe("erased");
        expect(verified.revA?.scrubbedAt).toBeNull();
        expect(verified.revA?.emailHmac).toBe(hashAK2);
        expect(verified.recA).toBe(1);
        expect(verified.suppressions).not.toContain(hashAK1);
        expect(verified.suppressions).not.toContain(hashAK2);
      },
    );

    it.each([
      "customer_k1_active",
      "customer_k1_retired",
      "guest_k1_active",
      "guest_k1_retired",
    ] as const)(
      "FINAL15-P1-01 (%s): replaying B onto an already-scrubbed revoked order oa while A's redaction job is open skips job expansion unconditionally and preserves B's review, sampling row, and suppression status (reviews_app)",
      async (mode) => {
        const modeSlug = mode.replaceAll("_", "-");
        const shopDomain = `final15-p1-01-${modeSlug}-${randomBytes(4).toString("hex")}.myshopify.com`;
        const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
        const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
        expect(tenantId).toBeTruthy();
        await enableSamplingMailPolicy(w, tenantId!);

        const key1Bytes = new Uint8Array(32).fill(97);
        const key2Bytes = new Uint8Array(32).fill(98);
        const keyringK1K2 = derivedKeyring({ k1: key1Bytes, k2: key2Bytes }, "k2");
        const keyringK2Only = derivedKeyring({ k2: key2Bytes }, "k2");
        const isGuest = mode.startsWith("guest_");
        const isK1Retired = mode.endsWith("_k1_retired");

        const customerAId = "87011";
        const customerBId = "87012";
        const emailA = `final15-01-a-${modeSlug}@example.com`;
        const emailB = `final15-01-b-${modeSlug}@example.com`;
        const hashAK1 = emailHmac(keyringK1K2, tenantId!, emailA, "k1").hmac;
        const hashAK2 = emailHmac(keyringK1K2, tenantId!, emailA, "k2").hmac;
        const hashBK1 = emailHmac(keyringK1K2, tenantId!, emailB, "k1").hmac;
        const hashBK2 = emailHmac(keyringK1K2, tenantId!, emailB, "k2").hmac;

        const mail = new CaptureMailProvider();
        const setupCore = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1K2 });
        const setupRequests = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK1K2,
          core: setupCore,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const setupSampling = createSamplingService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK1K2,
          core: setupCore,
          sender: setupRequests.sender,
          appBaseUrl: BASE_URL,
          senderHmacSecret: SENDER_SECRET,
        });

        await setupRequests.recordOrderCreated(tenantId!, {
          orderId: "oa",
          ...(isGuest ? {} : { customerId: customerAId }),
          email: emailA,
          displayName: "Customer A",
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: "li-oa", productId: "prod-r1", title: "Mug", imageUrl: null }],
        });
        const { reviewId: reviewAId } = await setupCore.submitReview(tenantId!, {
          subject: { kind: "product", productId: "prod-r1" },
          author: { displayName: "Customer A", email: emailA },
          content: { title: "A review", body: "Should be erased.", rating: 5 },
        });
        const { reviewId: reviewBId } = await setupCore.submitReview(tenantId!, {
          subject: { kind: "product", productId: "prod-r1" },
          author: { displayName: "Customer B", email: emailB },
          content: { title: "B review", body: "Must stay intact.", rating: 5 },
        });
        const camp = await setupSampling.transition(
          tenantId!,
          (
            await setupSampling.createCampaign(tenantId!, {
              name: `FINAL15-P1-01 ${mode}`,
              productIds: ["prod-r1"],
              disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
              inviteDelayDays: 1,
            })
          ).id,
          "activate",
        );
        await setupSampling.enrollRecipients(tenantId!, camp.id, [
          { email: emailA, productId: "prod-r1" },
          { email: emailB, productId: "prod-r1" },
        ]);

        const activeKeyring = isK1Retired ? keyringK2Only : keyringK1K2;
        const activeCore = createReviewCore({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
        });
        const activeRequests = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
          core: activeCore,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const activeCro = createCheckoutCroService({
          pool: appPool,
          clock: w.clock,
          core: activeCore,
          tenantSecret: () => "cro-hardening-secret-32-bytes!!",
        });
        const activeQa = createQaAndAiService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
        });
        const activeSampling = createSamplingService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
          core: activeCore,
          sender: activeRequests.sender,
          appBaseUrl: BASE_URL,
          senderHmacSecret: SENDER_SECRET,
        });

        let bHashesAfterScrubReplay = -1;
        let replayInjected = false;
        const wrappedRequests: typeof activeRequests = {
          ...activeRequests,
          async handleCustomerRedact(tid, cid, email, orderIds, options) {
            const res = await activeRequests.handleCustomerRedact(
              tid,
              cid,
              email,
              orderIds,
              options,
            );
            if (!replayInjected) {
              replayInjected = true;
              // `oa` is now revoked & fully scrubbed (`customer_id = NULL, email_hmac = NULL,
              // retained_email_hmacs = '{}'`), while A's job is still open!
              await activeRequests.recordOrderCreated(tenantId!, {
                orderId: "oa",
                ...(isGuest ? {} : { customerId: customerBId }),
                email: emailB,
                displayName: "Customer B",
                hasMarketingConsent: true,
                isTestOrder: false,
                items: [
                  { lineItemId: "li-oa", productId: "prod-r1", title: "Mug", imageUrl: null },
                ],
              });
              const check = await withTenantTransaction(appPool, tenantId!, (db) =>
                db.query<{ n: number }>(
                  `select count(*)::int as n
                   from customer_redaction_job j,
                        jsonb_array_elements(j.email_hmacs) as elem
                   where j.tenant_id = $1
                     and j.completed_at is null
                     and elem->>'hmac' = any($2::text[])`,
                  [tenantId, [hashBK1, hashBK2]],
                ),
              );
              bHashesAfterScrubReplay = check.rows[0]!.n;
            }
            return res;
          },
        };

        const handler = createShopifyShellBridgeHandler({
          secret: SHELL_SECRET,
          pool: appPool,
          clock: w.clock,
          core: activeCore,
          requests: wrappedRequests,
          cro: activeCro,
          qaAndAi: activeQa,
          sampling: activeSampling,
        });
        const redactRes = await handler(
          signedShellRequest(
            "redact-customer",
            {
              shopDomain,
              shopId,
              customerId: `gid://shopify/Customer/${customerAId}`,
              ordersToRedact: ["oa"],
            },
            w.clock.now().getTime(),
          ),
        );
        expect(redactRes.status).toBe(200);
        expect(replayInjected).toBe(true);
        expect(bHashesAfterScrubReplay).toBe(0);

        const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
          const revA = await db.query<{ state: string; scrubbedAt: Date | null }>(
            `select state, scrubbed_at as "scrubbedAt" from review where tenant_id = $1 and id = $2`,
            [tenantId, reviewAId],
          );
          const revB = await db.query<{
            state: string;
            scrubbedAt: Date | null;
            emailHmac: string | null;
          }>(
            `select state, scrubbed_at as "scrubbedAt", author_email_hmac as "emailHmac"
             from review where tenant_id = $1 and id = $2`,
            [tenantId, reviewBId],
          );
          const recipients = await db.query<{ hmac: string }>(
            `select email_hmac as hmac from sampling_recipient
             where tenant_id = $1 and campaign_id = $2`,
            [tenantId, camp.id],
          );
          const suppressions = await db.query<{ hmac: string | null }>(
            `select email_hmac as hmac from suppression
             where tenant_id = $1 and erasure_locked = true`,
            [tenantId],
          );
          const openJobs = await db.query<{ n: number }>(
            `select count(*)::int as n from customer_redaction_job
             where tenant_id = $1 and completed_at is null`,
            [tenantId],
          );
          return {
            revA: revA.rows[0],
            revB: revB.rows[0],
            recipients: recipients.rows.map((r) => r.hmac),
            suppressions: suppressions.rows.map((r) => r.hmac),
            openJobs: openJobs.rows[0]!.n,
          };
        });

        expect(verified.openJobs).toBe(0);
        expect(verified.revA?.state).toBe("erased");
        expect(verified.revA?.scrubbedAt).not.toBeNull();
        expect(verified.revB?.state).not.toBe("erased");
        expect(verified.revB?.scrubbedAt).toBeNull();
        expect(verified.revB?.emailHmac).toBe(hashBK2);
        expect(verified.recipients).toEqual([hashBK2]);
        expect(verified.suppressions).toContain(hashAK1);
        expect(verified.suppressions).toContain(hashAK2);
        expect(verified.suppressions).not.toContain(hashBK1);
        expect(verified.suppressions).not.toContain(hashBK2);
      },
    );

    it.each([
      "guest_cust_only_before_k1_active",
      "guest_cust_only_after_k1_active",
      "guest_cust_only_before_k1_retired",
      "guest_cust_only_after_k1_retired",
      "cust_only_email_only_before_k1_active",
      "cust_only_email_only_after_k1_active",
    ] as const)(
      "FINAL15-P1-02 (%s): incomplete/unlinked identity replay (customer-ID-only onto guest order, or email-only onto customer-ID-only order) during B's open deletion job preserves A's order, review, sampling row, and suppression status (reviews_app)",
      async (mode) => {
        const modeSlug = mode.replaceAll("_", "-");
        const shopDomain = `final15-p1-02-${modeSlug}-${randomBytes(4).toString("hex")}.myshopify.com`;
        const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
        const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
        expect(tenantId).toBeTruthy();
        await enableSamplingMailPolicy(w, tenantId!);

        const key1Bytes = new Uint8Array(32).fill(99);
        const key2Bytes = new Uint8Array(32).fill(100);
        const keyringK1K2 = derivedKeyring({ k1: key1Bytes, k2: key2Bytes }, "k2");
        const keyringK2Only = derivedKeyring({ k2: key2Bytes }, "k2");

        const isCustOnlyExisting = mode.startsWith("cust_only_email_only_");
        const isAfterHandle = mode.includes("_after_");
        const isK1Retired = mode.endsWith("_k1_retired");

        const customerAId = "87021";
        const customerBId = "87022";
        const emailA = `final15-02-a-${modeSlug}@example.com`;
        const emailB = `final15-02-b-${modeSlug}@example.com`;
        const hashAK1 = emailHmac(keyringK1K2, tenantId!, emailA, "k1").hmac;
        const hashAK2 = emailHmac(keyringK1K2, tenantId!, emailA, "k2").hmac;
        const hashBK1 = emailHmac(keyringK1K2, tenantId!, emailB, "k1").hmac;
        const hashBK2 = emailHmac(keyringK1K2, tenantId!, emailB, "k2").hmac;

        const mail = new CaptureMailProvider();
        const setupCore = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1K2 });
        const setupRequests = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK1K2,
          core: setupCore,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const setupSampling = createSamplingService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK1K2,
          core: setupCore,
          sender: setupRequests.sender,
          appBaseUrl: BASE_URL,
          senderHmacSecret: SENDER_SECRET,
        });

        // 1. Seed A's order `oa` (either guest `{customerId: null, email: A}` or customer-ID-only
        // `{customerId: A, email: null}`) plus A's independent review & sampling row.
        await setupRequests.recordOrderCreated(tenantId!, {
          orderId: "oa",
          ...(isCustOnlyExisting ? { customerId: customerAId } : { email: emailA }),
          displayName: "Customer A",
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: "li-oa", productId: "prod-r1", title: "Mug", imageUrl: null }],
        });
        const { reviewId: reviewAId } = await setupCore.submitReview(tenantId!, {
          subject: { kind: "product", productId: "prod-r1" },
          author: { displayName: "Customer A", email: emailA },
          content: { title: "A review", body: "Must never be erased.", rating: 5 },
        });
        const camp = await setupSampling.transition(
          tenantId!,
          (
            await setupSampling.createCampaign(tenantId!, {
              name: `FINAL15-P1-02 ${mode}`,
              productIds: ["prod-r1"],
              disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
              inviteDelayDays: 1,
            })
          ).id,
          "activate",
        );
        await setupSampling.enrollRecipients(tenantId!, camp.id, [
          { email: emailA, productId: "prod-r1" },
        ]);

        // 2. Seed B's order `ob` for B's omitted-email deletion.
        await setupRequests.recordOrderCreated(tenantId!, {
          orderId: "ob",
          customerId: customerBId,
          email: emailB,
          displayName: "Customer B",
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: "li-ob", productId: "prod-r1", title: "Mug", imageUrl: null }],
        });

        const activeKeyring = isK1Retired ? keyringK2Only : keyringK1K2;
        const activeCore = createReviewCore({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
        });
        const activeRequests = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
          core: activeCore,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const activeCro = createCheckoutCroService({
          pool: appPool,
          clock: w.clock,
          core: activeCore,
          tenantSecret: () => "cro-hardening-secret-32-bytes!!",
        });
        const activeQa = createQaAndAiService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
        });
        const activeSampling = createSamplingService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
          core: activeCore,
          sender: activeRequests.sender,
          appBaseUrl: BASE_URL,
          senderHmacSecret: SENDER_SECRET,
        });

        let jobInspectionAfterReplay = { aHashes: -1, oaCount: -1 };
        let replayInjected = false;
        const injectIncompleteReplay = async () => {
          replayInjected = true;
          // Replay `oa` with disjoint partial identity: customer-ID-only B onto guest A, or
          // email-only B onto customer-ID-only A!
          await activeRequests.recordOrderCreated(tenantId!, {
            orderId: "oa",
            ...(isCustOnlyExisting ? { email: emailB } : { customerId: customerBId }),
            hasMarketingConsent: true,
            isTestOrder: false,
            items: [{ lineItemId: "li-oa", productId: "prod-r1", title: "Mug", imageUrl: null }],
          });
          jobInspectionAfterReplay = await withTenantTransaction(appPool, tenantId!, async (db) => {
            const hashCount = await db.query<{ n: number }>(
              `select count(*)::int as n
               from customer_redaction_job j,
                    jsonb_array_elements(j.email_hmacs) as elem
               where j.tenant_id = $1
                 and j.completed_at is null
                 and elem->>'hmac' = any($2::text[])`,
              [tenantId, [hashAK1, hashAK2]],
            );
            const oaOrder = await db.query<{ n: number }>(
              `select count(*)::int as n
               from customer_redaction_job
               where tenant_id = $1
                 and completed_at is null
                 and 'oa' = any(order_ids)`,
              [tenantId],
            );
            return { aHashes: hashCount.rows[0]!.n, oaCount: oaOrder.rows[0]!.n };
          });
        };

        const wrappedRequests: typeof activeRequests = {
          ...activeRequests,
          async beginCustomerRedactionJob(tid, input) {
            const scope = await activeRequests.beginCustomerRedactionJob(tid, input);
            if (!isAfterHandle && !replayInjected) {
              await injectIncompleteReplay();
            }
            return scope;
          },
          async handleCustomerRedact(tid, cid, email, orderIds, options) {
            const res = await activeRequests.handleCustomerRedact(
              tid,
              cid,
              email,
              orderIds,
              options,
            );
            if (isAfterHandle && !replayInjected) {
              await injectIncompleteReplay();
            }
            return res;
          },
        };

        const handler = createShopifyShellBridgeHandler({
          secret: SHELL_SECRET,
          pool: appPool,
          clock: w.clock,
          core: activeCore,
          requests: wrappedRequests,
          cro: activeCro,
          qaAndAi: activeQa,
          sampling: activeSampling,
        });
        const redactRes = await handler(
          signedShellRequest(
            "redact-customer",
            {
              shopDomain,
              shopId,
              customerId: `gid://shopify/Customer/${customerBId}`,
              ordersToRedact: ["ob"],
            },
            w.clock.now().getTime(),
          ),
        );
        expect(redactRes.status).toBe(200);
        expect(replayInjected).toBe(true);
        expect(jobInspectionAfterReplay).toEqual({ aHashes: 0, oaCount: 0 });

        const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
          const ordA = await db.query<{
            customerId: string | null;
            emailHmac: string | null;
            enc: string | null;
            retained: string[];
          }>(
            `select customer_id as "customerId", email_hmac as "emailHmac",
               recipient_email_enc as enc, retained_email_hmacs as retained
             from review_request_order where tenant_id = $1 and order_id = 'oa'`,
            [tenantId],
          );
          const revA = await db.query<{
            state: string;
            scrubbedAt: Date | null;
            emailHmac: string | null;
          }>(
            `select state, scrubbed_at as "scrubbedAt", author_email_hmac as "emailHmac"
             from review where tenant_id = $1 and id = $2`,
            [tenantId, reviewAId],
          );
          const recA = await db.query<{ n: number }>(
            `select count(*)::int as n from sampling_recipient
             where tenant_id = $1 and campaign_id = $2`,
            [tenantId, camp.id],
          );
          const suppressions = await db.query<{ hmac: string | null }>(
            `select email_hmac as hmac from suppression
             where tenant_id = $1 and erasure_locked = true`,
            [tenantId],
          );
          const openJobs = await db.query<{ n: number }>(
            `select count(*)::int as n from customer_redaction_job
             where tenant_id = $1 and completed_at is null`,
            [tenantId],
          );
          return {
            ordA: ordA.rows[0],
            revA: revA.rows[0],
            recA: recA.rows[0]!.n,
            suppressions: suppressions.rows.map((r) => r.hmac),
            openJobs: openJobs.rows[0]!.n,
          };
        });

        expect(verified.openJobs).toBe(0);
        expect(verified.suppressions).toContain(hashBK1);
        expect(verified.suppressions).toContain(hashBK2);
        if (isCustOnlyExisting) {
          expect(verified.ordA?.customerId).toBe(customerAId);
          expect(verified.ordA?.emailHmac).toBeNull();
        } else {
          expect(verified.ordA?.customerId).toBeNull();
          expect(verified.ordA?.emailHmac).toBe(hashAK2);
          expect(verified.ordA?.enc).not.toBeNull();
          expect(verified.ordA?.retained).toContain(hashAK1);
          expect(verified.ordA?.retained).toContain(hashAK2);
        }
        expect(verified.revA?.state).not.toBe("erased");
        expect(verified.revA?.scrubbedAt).toBeNull();
        expect(verified.revA?.emailHmac).toBe(hashAK2);
        expect(verified.recA).toBe(1);
        expect(verified.suppressions).not.toContain(hashAK1);
        expect(verified.suppressions).not.toContain(hashAK2);
      },
    );

    it.each(["k1_active", "k1_retired"] as const)(
      "FINAL15-RECOVER (%s): recoverRedactionTargets returns both primary and retained_email_hmacs on expired-ciphertext orders (reviews_app)",
      async (mode) => {
        const modeSlug = mode.replaceAll("_", "-");
        const shopDomain = `final15-recover-${modeSlug}-${randomBytes(4).toString("hex")}.myshopify.com`;
        const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
        expect(tenantId).toBeTruthy();
        await enableSamplingMailPolicy(w, tenantId!);

        const key1Bytes = new Uint8Array(32).fill(101);
        const key2Bytes = new Uint8Array(32).fill(102);
        const keyringK1Only = derivedKeyring({ k1: key1Bytes }, "k1");
        const keyringK1K2 = derivedKeyring({ k1: key1Bytes, k2: key2Bytes }, "k2");
        const keyringK2Only = derivedKeyring({ k2: key2Bytes }, "k2");

        const customerId = "87031";
        const email = `final15-rec-${modeSlug}@example.com`;
        const hashK1 = emailHmac(keyringK1K2, tenantId!, email, "k1").hmac;
        const hashK2 = emailHmac(keyringK1K2, tenantId!, email, "k2").hmac;

        const mail = new CaptureMailProvider();
        const k1Core = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1Only });
        const k1Requests = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK1Only,
          core: k1Core,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });

        await k1Requests.recordOrderCreated(tenantId!, {
          orderId: "ord-rec-1",
          customerId,
          email,
          displayName: "Recover Buyer",
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: "li-rec", productId: "prod-r1", title: "Mug", imageUrl: null }],
        });
        await k1Requests.handleOrderFulfilled(tenantId!, "ord-rec-1");
        w.clock.advance(20 * DAY);
        await k1Requests.processDueJobs(`f15-rec-first-${mode}`);
        w.clock.advance(20 * DAY);
        await k1Requests.processDueJobs(`f15-rec-rem-${mode}`);
        w.clock.advance(95 * DAY);
        // Backfill [hashK1, hashK2] into retained_email_hmacs and clear ciphertext while both keys exist.
        expect(
          await withTenantTransaction(appPool, tenantId!, (db) =>
            clearExpiredRecipientEmails(db, tenantId!, w.clock.now(), 100, keyringK1K2),
          ),
        ).toBe(1);

        const activeKeyring = mode === "k1_retired" ? keyringK2Only : keyringK1K2;
        const activeCore = createReviewCore({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
        });
        const activeRequests = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
          core: activeCore,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });

        const recovered = await activeRequests.recoverRedactionTargets(tenantId!, customerId, [
          "ord-rec-1",
        ]);
        expect(recovered.orderIds).toEqual(["ord-rec-1"]);
        expect(recovered.emails).toEqual([]);
        expect([...recovered.emailHmacs].sort()).toEqual([hashK1, hashK2].sort());
        expect(recovered.keyedEmailHmacs.map((entry) => entry.hmac).sort()).toEqual(
          [hashK1, hashK2].sort(),
        );
      },
    );

    it.each([
      "guestA_idOnlyB_withEmail_k1Active",
      "guestA_idOnlyB_withEmail_k1Retired",
      "guestA_idOnlyB_omitEmail_k1Active",
      "guestA_idOnlyB_omitEmail_k1Retired",
      "idOnlyA_emailOnlyB_withEmail_k1Active",
      "idOnlyA_emailOnlyB_withEmail_k1Retired",
      "idOnlyA_emailOnlyB_omitEmail_k1Active",
      "idOnlyA_emailOnlyB_omitEmail_k1Retired",
    ] as const)(
      "FINAL16-P1-01 (%s): disjoint partial replay BEFORE any deletion job or suppression exists never fuses customer_id and email_hmac across unrelated customers and leaves unrelated customer records intact on subsequent deletion (reviews_app)",
      async (mode) => {
        const modeSlug = mode.replaceAll("_", "-").toLowerCase();
        const shopDomain = `final16-${modeSlug.slice(0, 32)}-${randomBytes(4).toString("hex")}.myshopify.com`;
        const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
        const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
        expect(tenantId).toBeTruthy();
        await enableSamplingMailPolicy(w, tenantId!);

        const key1Bytes = new Uint8Array(32).fill(103);
        const key2Bytes = new Uint8Array(32).fill(104);
        const keyringK1K2 = derivedKeyring({ k1: key1Bytes, k2: key2Bytes }, "k2");
        const keyringK2Only = derivedKeyring({ k2: key2Bytes }, "k2");

        const isGuestA = mode.startsWith("guestA_");
        const withEmail = mode.includes("_withEmail_");
        const isK1Retired = mode.endsWith("_k1Retired");

        const customerAId = "87111";
        const customerBId = "87112";
        const emailA = `f16-a-${modeSlug}@example.com`;
        const emailB = `f16-b-${modeSlug}@example.com`;
        const hashAK1 = emailHmac(keyringK1K2, tenantId!, emailA, "k1").hmac;
        const hashAK2 = emailHmac(keyringK1K2, tenantId!, emailA, "k2").hmac;
        const hashBK1 = emailHmac(keyringK1K2, tenantId!, emailB, "k1").hmac;
        const hashBK2 = emailHmac(keyringK1K2, tenantId!, emailB, "k2").hmac;

        const mail = new CaptureMailProvider();
        const setupCore = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1K2 });
        const setupRequests = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK1K2,
          core: setupCore,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const setupSampling = createSamplingService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK1K2,
          core: setupCore,
          sender: setupRequests.sender,
          appBaseUrl: BASE_URL,
          senderHmacSecret: SENDER_SECRET,
        });

        // 1. Seed independent reviews and sampling recipients for both A and B.
        const { reviewId: reviewAId } = await setupCore.submitReview(tenantId!, {
          subject: { kind: "product", productId: "prod-r1" },
          author: { displayName: "Customer A", email: emailA },
          content: { title: "A review", body: "Independent A review.", rating: 5 },
        });
        const { reviewId: reviewBId } = await setupCore.submitReview(tenantId!, {
          subject: { kind: "product", productId: "prod-r1" },
          author: { displayName: "Customer B", email: emailB },
          content: { title: "B review", body: "Independent B review.", rating: 5 },
        });
        const camp = await setupSampling.transition(
          tenantId!,
          (
            await setupSampling.createCampaign(tenantId!, {
              name: `FINAL16-P1-01 ${mode}`,
              productIds: ["prod-r1"],
              disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
              inviteDelayDays: 1,
            })
          ).id,
          "activate",
        );
        await setupSampling.enrollRecipients(tenantId!, camp.id, [
          { email: emailA, productId: "prod-r1" },
          { email: emailB, productId: "prod-r1" },
        ]);

        // 2. Create `oa` with either Guest A `{null, emailA}` or ID-only A `{customerAId, null}`.
        await setupRequests.recordOrderCreated(tenantId!, {
          orderId: "oa",
          ...(isGuestA ? { email: emailA } : { customerId: customerAId }),
          displayName: "Customer A",
          hasMarketingConsent: false,
          isTestOrder: false,
          items: [{ lineItemId: "li-oa", productId: "prod-r1", title: "Mug", imageUrl: null }],
        });

        // 3. Confirm ZERO open deletion jobs and ZERO suppressions exist before replay!
        const preCheck = await withTenantTransaction(appPool, tenantId!, async (db) => {
          const jobs = await db.query<{ n: number }>(
            `select count(*)::int as n from customer_redaction_job
             where tenant_id = $1 and completed_at is null`,
            [tenantId],
          );
          const supps = await db.query<{ n: number }>(
            `select count(*)::int as n from suppression where tenant_id = $1`,
            [tenantId],
          );
          return { jobs: jobs.rows[0]!.n, supps: supps.rows[0]!.n };
        });
        expect(preCheck).toEqual({ jobs: 0, supps: 0 });

        // 4. Replay disjoint partial B onto `oa` (NO open job, NO suppression yet!).
        const activeKeyring = isK1Retired ? keyringK2Only : keyringK1K2;
        const activeCore = createReviewCore({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
        });
        const activeRequests = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
          core: activeCore,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        await activeRequests.recordOrderCreated(tenantId!, {
          orderId: "oa",
          ...(isGuestA ? { customerId: customerBId } : { email: emailB }),
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: "li-oa", productId: "prod-r1", title: "Mug", imageUrl: null }],
        });

        // 5. Confirm `oa` was NOT fused, kept its original identity & consent, and was NOT revoked!
        const afterReplay = await withTenantTransaction(appPool, tenantId!, (db) =>
          db.query<{
            customerId: string | null;
            emailHmac: string | null;
            retained: string[];
            consent: boolean;
            revokedAt: Date | null;
          }>(
            `select customer_id as "customerId", email_hmac as "emailHmac",
               retained_email_hmacs as retained, has_marketing_consent as consent,
               revoked_at as "revokedAt"
             from review_request_order where tenant_id = $1 and order_id = 'oa'`,
            [tenantId],
          ),
        );
        expect(afterReplay.rows[0]?.revokedAt).toBeNull();
        expect(afterReplay.rows[0]?.consent).toBe(false);
        if (isGuestA) {
          expect(afterReplay.rows[0]?.customerId).toBeNull();
          expect(afterReplay.rows[0]?.emailHmac).toBe(hashAK2);
          expect(afterReplay.rows[0]?.retained).toContain(hashAK1);
          expect(afterReplay.rows[0]?.retained).toContain(hashAK2);
        } else {
          expect(afterReplay.rows[0]?.customerId).toBe(customerAId);
          expect(afterReplay.rows[0]?.emailHmac).toBeNull();
          expect(afterReplay.rows[0]?.retained).toEqual([]);
        }

        // 6. Execute subsequent deletion (of B when guestA, or of A when idOnlyA) WITHOUT listing `oa`.
        const activeCro = createCheckoutCroService({
          pool: appPool,
          clock: w.clock,
          core: activeCore,
          tenantSecret: () => "cro-hardening-secret-32-bytes!!",
        });
        const activeQa = createQaAndAiService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
        });
        const activeSampling = createSamplingService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
          core: activeCore,
          sender: activeRequests.sender,
          appBaseUrl: BASE_URL,
          senderHmacSecret: SENDER_SECRET,
        });
        const handler = createShopifyShellBridgeHandler({
          secret: SHELL_SECRET,
          pool: appPool,
          clock: w.clock,
          core: activeCore,
          requests: activeRequests,
          cro: activeCro,
          qaAndAi: activeQa,
          sampling: activeSampling,
        });

        const targetCustomerId = isGuestA ? customerBId : customerAId;
        const targetEmail = isGuestA ? emailB : emailA;
        const victimReviewId = isGuestA ? reviewAId : reviewBId;
        const victimHashes = isGuestA ? [hashAK1, hashAK2] : [hashBK1, hashBK2];
        const victimK2Hash = isGuestA ? hashAK2 : hashBK2;

        const redactRes = await handler(
          signedShellRequest(
            "redact-customer",
            {
              shopDomain,
              shopId,
              customerId: `gid://shopify/Customer/${targetCustomerId}`,
              ...(withEmail ? { email: targetEmail } : {}),
              ordersToRedact: [],
            },
            w.clock.now().getTime(),
          ),
        );
        expect(redactRes.status).toBe(200);

        // 7. Unrelated customer's review, sampling row, and suppression status are 100% preserved!
        const verified = await withTenantTransaction(appPool, tenantId!, async (db) => {
          const victimRev = await db.query<{
            state: string;
            scrubbedAt: Date | null;
            emailHmac: string | null;
          }>(
            `select state, scrubbed_at as "scrubbedAt", author_email_hmac as "emailHmac"
             from review where tenant_id = $1 and id = $2`,
            [tenantId, victimReviewId],
          );
          const victimRec = await db.query<{ n: number }>(
            `select count(*)::int as n from sampling_recipient
             where tenant_id = $1 and campaign_id = $2 and email_hmac = $3`,
            [tenantId, camp.id, victimK2Hash],
          );
          const suppressions = await db.query<{ hmac: string | null }>(
            `select email_hmac as hmac from suppression
             where tenant_id = $1 and erasure_locked = true`,
            [tenantId],
          );
          const openJobs = await db.query<{ n: number }>(
            `select count(*)::int as n from customer_redaction_job
             where tenant_id = $1 and completed_at is null`,
            [tenantId],
          );
          return {
            victimRev: victimRev.rows[0],
            victimRec: victimRec.rows[0]!.n,
            suppressions: suppressions.rows.map((r) => r.hmac),
            openJobs: openJobs.rows[0]!.n,
          };
        });

        expect(verified.openJobs).toBe(0);
        expect(verified.victimRev?.state).not.toBe("erased");
        expect(verified.victimRev?.scrubbedAt).toBeNull();
        expect(verified.victimRev?.emailHmac).toBe(victimK2Hash);
        expect(verified.victimRec).toBe(1);
        for (const h of victimHashes) {
          expect(verified.suppressions).not.toContain(h);
        }
      },
    );

    it("FINAL16-P1-01 (half-conflict atomic replace & legitimate positively-linked upgrades): non-preserved explicit conflicts atomically replace all identity columns with zero COALESCE fusion, while same-email guest->customer and same-customer email-fill upgrades keep working (reviews_app)", async () => {
      const shopDomain = `final16-half-conflict-${randomBytes(4).toString("hex")}.myshopify.com`;
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const core = createReviewCore({ pool: appPool, clock: w.clock, keyring });
      const mail = new CaptureMailProvider();
      const requests = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring,
        core,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });

      const emailA = "f16-half-a@example.com";
      const emailB = "f16-half-b@example.com";
      const hashA = emailHmac(keyring, tenantId!, emailA).hmac;
      const hashB = emailHmac(keyring, tenantId!, emailB).hmac;

      // 1. Half-conflict 1: {customerId: 'cA', email: A} replaced by {customerId: undefined, email: B}
      // MUST NOT fuse customer_id = 'cA' with email_hmac = hashB!
      await requests.recordOrderCreated(tenantId!, {
        orderId: "ord-half-1",
        customerId: "cA",
        email: emailA,
        displayName: "Name A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-1", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });
      await requests.recordOrderCreated(tenantId!, {
        orderId: "ord-half-1",
        email: emailB,
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-1", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });
      const half1 = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{
          customerId: string | null;
          emailHmac: string | null;
          retained: string[];
          displayName: string | null;
        }>(
          `select customer_id as "customerId", email_hmac as "emailHmac",
             retained_email_hmacs as retained, author_display_name as "displayName"
           from review_request_order where tenant_id = $1 and order_id = 'ord-half-1'`,
          [tenantId],
        ),
      );
      expect(half1.rows[0]).toEqual({
        customerId: null,
        emailHmac: hashB,
        retained: [hashB],
        displayName: null,
      });

      // 2. Half-conflict 2: {customerId: 'cA', email: A} replaced by {customerId: 'cB', email: undefined}
      // MUST NOT fuse customer_id = 'cB' with email_hmac = hashA!
      await requests.recordOrderCreated(tenantId!, {
        orderId: "ord-half-2",
        customerId: "cA",
        email: emailA,
        displayName: "Name A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-2", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });
      await requests.recordOrderCreated(tenantId!, {
        orderId: "ord-half-2",
        customerId: "cB",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-2", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });
      const half2 = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{
          customerId: string | null;
          emailHmac: string | null;
          retained: string[];
          enc: string | null;
          displayName: string | null;
        }>(
          `select customer_id as "customerId", email_hmac as "emailHmac",
             retained_email_hmacs as retained, recipient_email_enc as enc,
             author_display_name as "displayName"
           from review_request_order where tenant_id = $1 and order_id = 'ord-half-2'`,
          [tenantId],
        ),
      );
      expect(half2.rows[0]).toEqual({
        customerId: "cB",
        emailHmac: null,
        retained: [],
        enc: null,
        displayName: null,
      });

      // 3. Legitimate same-email guest -> customer upgrade ({null, A} + {cA, A}) still merges!
      await requests.recordOrderCreated(tenantId!, {
        orderId: "ord-upg-1",
        email: emailA,
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-3", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });
      await requests.recordOrderCreated(tenantId!, {
        orderId: "ord-upg-1",
        customerId: "cA",
        email: emailA,
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-3", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });
      const upg1 = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{ customerId: string | null; emailHmac: string | null }>(
          `select customer_id as "customerId", email_hmac as "emailHmac"
           from review_request_order where tenant_id = $1 and order_id = 'ord-upg-1'`,
          [tenantId],
        ),
      );
      expect(upg1.rows[0]).toEqual({ customerId: "cA", emailHmac: hashA });

      // 4. Legitimate same-customer email-fill upgrade ({cA, null} + {cA, A}) still merges!
      await requests.recordOrderCreated(tenantId!, {
        orderId: "ord-upg-2",
        customerId: "cA",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-4", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });
      await requests.recordOrderCreated(tenantId!, {
        orderId: "ord-upg-2",
        customerId: "cA",
        email: emailA,
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-4", productId: "prod-r1", title: "Mug", imageUrl: null }],
      });
      const upg2 = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{ customerId: string | null; emailHmac: string | null }>(
          `select customer_id as "customerId", email_hmac as "emailHmac"
           from review_request_order where tenant_id = $1 and order_id = 'ord-upg-2'`,
          [tenantId],
        ),
      );
      expect(upg2.rows[0]).toEqual({ customerId: "cA", emailHmac: hashA });
    });

    it.each([
      "idOnlyB_scheduled_k1Active",
      "idOnlyB_scheduled_k1Retired",
      "emailOnlyB_scheduled_k1Active",
      "emailOnlyB_scheduled_k1Retired",
      "idOnlyB_sent_k1Active",
      "emailOnlyB_sent_k1Active",
      "idOnlyB_reviewed_k1Active",
      "emailOnlyB_reviewed_k1Active",
    ] as const)(
      "FINAL17-P1-01 (%s): replacing an order's identity isolates scheduled and already-sent historical request rows so subsequent redaction of B never absorbs A's email HMAC via reused order_id (reviews_app)",
      async (mode) => {
        const modeSlug = mode.replaceAll("_", "-").toLowerCase();
        const shopDomain = `final17-01-${modeSlug.slice(0, 28)}-${randomBytes(4).toString("hex")}.myshopify.com`;
        const shopId = String(400_000 + Math.floor(Math.random() * 500_000));
        const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
        expect(tenantId).toBeTruthy();
        await enableSamplingMailPolicy(w, tenantId!);

        const key1Bytes = new Uint8Array(32).fill(105);
        const key2Bytes = new Uint8Array(32).fill(106);
        const keyringK1K2 = derivedKeyring({ k1: key1Bytes, k2: key2Bytes }, "k2");
        const keyringK2Only = derivedKeyring({ k2: key2Bytes }, "k2");

        const isIdOnlyB = mode.startsWith("idOnlyB_");
        const isAlreadySent = mode.includes("_sent_");
        const isAlreadyReviewed = mode.includes("_reviewed_");
        const isK1Retired = mode.endsWith("_k1Retired");

        const customerAId = "87211";
        const customerBId = "87212";
        const emailA = `f17-a-${modeSlug}@example.com`;
        const emailB = `f17-b-${modeSlug}@example.com`;
        const hashAK1 = emailHmac(keyringK1K2, tenantId!, emailA, "k1").hmac;
        const hashAK2 = emailHmac(keyringK1K2, tenantId!, emailA, "k2").hmac;
        const hashBK1 = emailHmac(keyringK1K2, tenantId!, emailB, "k1").hmac;
        const hashBK2 = emailHmac(keyringK1K2, tenantId!, emailB, "k2").hmac;

        const mail = new CaptureMailProvider();
        const setupCore = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1K2 });
        const setupRequests = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK1K2,
          core: setupCore,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const setupSampling = createSamplingService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK1K2,
          core: setupCore,
          sender: setupRequests.sender,
          appBaseUrl: BASE_URL,
          senderHmacSecret: SENDER_SECRET,
        });

        // 1. Seed A's independent review, sampling recipient, and order `oa` `{A, A}`.
        const { reviewId: reviewAId } = await setupCore.submitReview(tenantId!, {
          subject: { kind: "product", productId: "prod-r1" },
          author: { displayName: "Customer A", email: emailA },
          content: { title: "A review", body: "Must survive B's deletion.", rating: 5 },
        });
        const camp = await setupSampling.transition(
          tenantId!,
          (
            await setupSampling.createCampaign(tenantId!, {
              name: `FINAL17-P1-01 ${mode}`,
              productIds: ["prod-r1"],
              disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
              inviteDelayDays: 1,
            })
          ).id,
          "activate",
        );
        await setupSampling.enrollRecipients(tenantId!, camp.id, [
          { email: emailA, productId: "prod-r1" },
        ]);
        await setupRequests.recordOrderCreated(tenantId!, {
          orderId: "oa",
          customerId: customerAId,
          email: emailA,
          displayName: "Customer A",
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: "li-oa", productId: "prod-r2", title: "Bowl", imageUrl: null }],
        });

        // 2. Fulfill `oa` so a `request` row carrying A's email_hmac is scheduled (or already sent!).
        await setupRequests.handleOrderFulfilled(tenantId!, "oa");
        if (isAlreadySent) {
          w.clock.advance(20 * DAY);
          await setupRequests.processDueJobs(`f17-send-${mode}`);
          const sentCheck = await withTenantTransaction(appPool, tenantId!, (db) =>
            db.query<{ state: string }>(
              `select state from request where tenant_id = $1 and order_id = 'oa' and step = 'first'`,
              [tenantId],
            ),
          );
          expect(sentCheck.rows[0]?.state).toBe("sent");
        }
        if (isAlreadyReviewed) {
          await setupCore.submitReview(tenantId!, {
            subject: { kind: "product", productId: "prod-r2" },
            author: { customerId: customerAId, displayName: "Customer A", email: emailA },
            order: { orderId: "oa", lineItemId: "li-oa" },
            content: { title: "A order review", body: "Verified purchase on oa.", rating: 5 },
          });
        }

        // 3. Replay `oa` with `{B, undefined}` or `{undefined, B}` (triggers `replace`).
        const activeKeyring = isK1Retired ? keyringK2Only : keyringK1K2;
        const activeCore = createReviewCore({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
        });
        const activeRequests = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
          core: activeCore,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const activeCro = createCheckoutCroService({
          pool: appPool,
          clock: w.clock,
          core: activeCore,
          tenantSecret: () => "cro-hardening-secret-32-bytes!!",
        });
        const activeQa = createQaAndAiService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
        });
        const activeSampling = createSamplingService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
          core: activeCore,
          sender: activeRequests.sender,
          appBaseUrl: BASE_URL,
          senderHmacSecret: SENDER_SECRET,
        });

        await activeRequests.recordOrderCreated(tenantId!, {
          orderId: "oa",
          ...(isIdOnlyB ? { customerId: customerBId } : { email: emailB }),
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: "li-oa", productId: "prod-r2", title: "Bowl", imageUrl: null }],
        });

        // 4. Execute customer redaction for B (without explicit order IDs; with B's email ONLY for
        // the email-only replacement where B has no customerId on `oa`, or omitted email for ID-only B).
        const handler = createShopifyShellBridgeHandler({
          secret: SHELL_SECRET,
          pool: appPool,
          clock: w.clock,
          core: activeCore,
          requests: activeRequests,
          cro: activeCro,
          qaAndAi: activeQa,
          sampling: activeSampling,
        });
        const redactBRes = await handler(
          signedShellRequest(
            "redact-customer",
            {
              shopDomain,
              shopId,
              customerId: `gid://shopify/Customer/${customerBId}`,
              ...(isIdOnlyB ? {} : { email: emailB }),
              ordersToRedact: [],
            },
            w.clock.now().getTime(),
          ),
        );
        expect(redactBRes.status).toBe(200);

        // 5. Verify ZERO A records were erased or suppressed!
        const afterB = await withTenantTransaction(appPool, tenantId!, async (db) => {
          const revA = await db.query<{
            state: string;
            scrubbedAt: Date | null;
            emailHmac: string | null;
          }>(
            `select state, scrubbed_at as "scrubbedAt", author_email_hmac as "emailHmac"
             from review where tenant_id = $1 and id = $2`,
            [tenantId, reviewAId],
          );
          const recA = await db.query<{ n: number }>(
            `select count(*)::int as n from sampling_recipient
             where tenant_id = $1 and campaign_id = $2 and email_hmac = $3`,
            [tenantId, camp.id, hashAK2],
          );
          const suppressions = await db.query<{ hmac: string | null }>(
            `select email_hmac as hmac from suppression
             where tenant_id = $1 and erasure_locked = true`,
            [tenantId],
          );
          const openJobs = await db.query<{ n: number }>(
            `select count(*)::int as n from customer_redaction_job
             where tenant_id = $1 and completed_at is null`,
            [tenantId],
          );
          return {
            revA: revA.rows[0],
            recA: recA.rows[0]!.n,
            suppressions: suppressions.rows.map((r) => r.hmac),
            openJobs: openJobs.rows[0]!.n,
          };
        });

        expect(afterB.openJobs).toBe(0);
        expect(afterB.revA?.state).not.toBe("erased");
        expect(afterB.revA?.scrubbedAt).toBeNull();
        expect(afterB.revA?.emailHmac).toBe(hashAK2);
        expect(afterB.recA).toBe(1);
        expect(afterB.suppressions).not.toContain(hashAK1);
        expect(afterB.suppressions).not.toContain(hashAK2);
        if (!isIdOnlyB) {
          expect(afterB.suppressions).toContain(hashBK2);
          if (!isK1Retired) expect(afterB.suppressions).toContain(hashBK1);
        }

        // 6. Verify A's own subsequent redaction still erases A cleanly!
        const redactARes = await handler(
          signedShellRequest(
            "redact-customer",
            {
              shopDomain,
              shopId,
              customerId: `gid://shopify/Customer/${customerAId}`,
              email: emailA,
              ordersToRedact: [],
            },
            w.clock.now().getTime(),
          ),
        );
        expect(redactARes.status).toBe(200);
        const afterA = await withTenantTransaction(appPool, tenantId!, async (db) => {
          const revA = await db.query<{ state: string; scrubbedAt: Date | null }>(
            `select state, scrubbed_at as "scrubbedAt" from review where tenant_id = $1 and id = $2`,
            [tenantId, reviewAId],
          );
          const recA = await db.query<{ n: number }>(
            `select count(*)::int as n from sampling_recipient
             where tenant_id = $1 and campaign_id = $2`,
            [tenantId, camp.id],
          );
          return { revA: revA.rows[0], recA: recA.rows[0]!.n };
        });
        expect(afterA.revA?.state).toBe("erased");
        expect(afterA.revA?.scrubbedAt).not.toBeNull();
        expect(afterA.recA).toBe(0);
      },
    );

    it("FINAL17-P1-02: identity replacement (changed email for same customer OR different customer) never restores withdrawn SMS consent or encrypted phone number (reviews_app)", async () => {
      const shopDomain = `final17-02-sms-${randomBytes(4).toString("hex")}.myshopify.com`;
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();

      const smsProfile = {
        schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
        requestPolicy: {
          enabled: true,
          delayBasis: "delivered",
          delayDays: 7,
          fallbackDays: 14,
          reminders: 0,
          reminderDelayDays: 3,
          dedupWindowDays: 7,
          consentMode: "subscribed_only",
          senderName: "SMS Test Store",
          senderDomain: "mail.sms-test.example.com",
          postalAddress: "100 Main St, Austin, TX 78701",
          senderAdapter: "capture",
          sms: {
            enabled: true,
            provider: "capture",
            senderNumber: "+15550001111",
            quietHoursStart: "21:00",
            quietHoursEnd: "09:00",
            timeZone: "America/New_York",
            messageTemplate: "{{storeName}}: share your review: {{link}}",
          },
        },
      };
      await w.core.applyProfile(
        tenantId!,
        smsProfile,
        await w.core.planProfile(tenantId!, smsProfile),
        lead,
      );

      // Keep clock in open SMS hours (15:00 New York).
      const savedNow = w.clock.now().toISOString();
      w.clock.set("2027-01-04T20:00:00.000Z");
      try {
        const core = createReviewCore({ pool: appPool, clock: w.clock, keyring });
        const mail = new CaptureMailProvider();
        const sms = new CaptureSmsProvider();
        const requests = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring,
          core,
          mailProvider: mail,
          smsProvider: sms,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });

        const phone = "+1 (555) 010-0099";
        // 1. Create SMS-enabled order for customer A.
        await requests.recordOrderCreated(tenantId!, {
          orderId: "ord-sms-f17",
          customerId: "cust-sms-a",
          email: "sms-a-old@example.com",
          phone,
          hasSmsConsent: true,
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: "li-sms", productId: "prod-r1", title: "Mug", imageUrl: null }],
        });

        // 2. Withdraw SMS consent and confirm phone & consent cleared.
        await requests.handleCustomerSmsConsentWithdrawn(tenantId!, "cust-sms-a");
        const afterWithdraw = await withTenantTransaction(appPool, tenantId!, (db) =>
          db.query<{ phoneEnc: string | null; hasSmsConsent: boolean }>(
            `select recipient_phone_enc as "phoneEnc", has_sms_consent as "hasSmsConsent"
             from review_request_order where tenant_id = $1 and order_id = 'ord-sms-f17'`,
            [tenantId],
          ),
        );
        expect(afterWithdraw.rows[0]).toEqual({ phoneEnc: null, hasSmsConsent: false });

        // 3. Replay SAME customerId with CHANGED email + original phone + stale hasSmsConsent: true!
        await requests.recordOrderCreated(tenantId!, {
          orderId: "ord-sms-f17",
          customerId: "cust-sms-a",
          email: "sms-a-new@example.com",
          phone,
          hasSmsConsent: true,
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: "li-sms", productId: "prod-r1", title: "Mug", imageUrl: null }],
        });
        const afterReplace = await withTenantTransaction(appPool, tenantId!, (db) =>
          db.query<{ phoneEnc: string | null; hasSmsConsent: boolean }>(
            `select recipient_phone_enc as "phoneEnc", has_sms_consent as "hasSmsConsent"
             from review_request_order where tenant_id = $1 and order_id = 'ord-sms-f17'`,
            [tenantId],
          ),
        );
        expect(afterReplace.rows[0]).toEqual({ phoneEnc: null, hasSmsConsent: false });

        // 4. Fulfill order and advance clock beyond scheduled send -> ZERO SMS sent!
        await requests.handleOrderFulfilled(tenantId!, "ord-sms-f17");
        w.clock.advance(20 * DAY);
        await requests.processDueJobs("f17-sms-w1");
        await requests.processDueJobs("f17-sms-w2");
        expect(sms.sent.filter((m) => m.tenantId === tenantId)).toHaveLength(0);
      } finally {
        w.clock.set(savedNow);
      }
    });

    it("FINAL17-P2-LIMIT: single-key clearExpiredRecipientEmails respects limit = 1 strictly across 3 eligible orders (reviews_app)", async () => {
      const shopDomain = `final17-p2-limit-${randomBytes(4).toString("hex")}.myshopify.com`;
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const singleKeyring = derivedKeyring({ k1: new Uint8Array(32).fill(107) }, "k1");
      const core = createReviewCore({ pool: appPool, clock: w.clock, keyring: singleKeyring });
      const mail = new CaptureMailProvider();
      const requests = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring: singleKeyring,
        core,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });

      for (const id of ["ord-lim-1", "ord-lim-2", "ord-lim-3"]) {
        await requests.recordOrderCreated(tenantId!, {
          orderId: id,
          email: `${id}@example.com`,
          hasMarketingConsent: false,
          isTestOrder: false,
          items: [{ lineItemId: `li-${id}`, productId: "prod-r1", title: "Mug", imageUrl: null }],
        });
        await requests.handleOrderCancelled(tenantId!, id);
      }

      w.clock.advance(95 * DAY);
      const clearedCounts: number[] = [];
      for (let i = 0; i < 4; i++) {
        clearedCounts.push(
          await withTenantTransaction(appPool, tenantId!, (db) =>
            clearExpiredRecipientEmails(db, tenantId!, w.clock.now(), 1, singleKeyring),
          ),
        );
      }
      expect(clearedCounts).toEqual([1, 1, 1, 0]);
    });

    it.each([
      "scheduled_omitEmail",
      "scheduled_supplyNewEmail",
      "sent_omitEmail",
      "sent_supplyNewEmail",
    ] as const)(
      "FINAL18-P1-01 (%s): confirmed same-customer email change preserves historical erasure linkage across review_request_order.retained_email_hmacs and request.email_hmac (reviews_app)",
      async (mode) => {
        const modeSlug = mode.replaceAll("_", "-").toLowerCase();
        const shopDomain = `final18-01-${modeSlug.slice(0, 26)}-${randomBytes(4).toString("hex")}.myshopify.com`;
        const shopId = String(500_000 + Math.floor(Math.random() * 400_000));
        const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
        expect(tenantId).toBeTruthy();
        await enableSamplingMailPolicy(w, tenantId!);

        const k1 = new Uint8Array(32).fill(111);
        const k2 = new Uint8Array(32).fill(112);
        const keyringK1K2 = derivedKeyring({ k1, k2 }, "k2");

        const isSent = mode.startsWith("sent_");
        const supplyNewEmail = mode.endsWith("_supplyNewEmail");
        const customerAId = "91801";
        const emailA1 = `f18-a1-${modeSlug}@example.com`;
        const emailA2 = `f18-a2-${modeSlug}@example.com`;
        const hashA1K2 = emailHmac(keyringK1K2, tenantId!, emailA1, "k2").hmac;
        const hashA2K2 = emailHmac(keyringK1K2, tenantId!, emailA2, "k2").hmac;

        const mail = new CaptureMailProvider();
        const core = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1K2 });
        const requests = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK1K2,
          core,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const cro = createCheckoutCroService({
          pool: appPool,
          clock: w.clock,
          core,
          tenantSecret: () => "cro-hardening-secret-32-bytes!!",
        });
        const qaAndAi = createQaAndAiService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK1K2,
        });
        const sampling = createSamplingService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK1K2,
          core,
          sender: requests.sender,
          appBaseUrl: BASE_URL,
          senderHmacSecret: SENDER_SECRET,
        });

        // 1. Seed A's order with original email a1, plus sampling & independent email-only review for a1.
        const { reviewId: reviewA1Id } = await core.submitReview(tenantId!, {
          subject: { kind: "product", productId: "prod-r1" },
          author: { displayName: "Customer A", email: emailA1 },
          content: { title: "A1 review", body: "Must be erased when A is redacted.", rating: 5 },
        });
        const camp = await sampling.transition(
          tenantId!,
          (
            await sampling.createCampaign(tenantId!, {
              name: `FINAL18-P1-01 ${mode}`,
              productIds: ["prod-r1"],
              disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
              inviteDelayDays: 1,
            })
          ).id,
          "activate",
        );
        await sampling.enrollRecipients(tenantId!, camp.id, [
          { email: emailA1, productId: "prod-r1" },
        ]);
        await requests.recordOrderCreated(tenantId!, {
          orderId: "oa",
          customerId: customerAId,
          email: emailA1,
          displayName: "Customer A",
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: "li-oa", productId: "prod-r2", title: "Bowl", imageUrl: null }],
        });

        // 2. Fulfill order (testing both scheduled & sent variants).
        await requests.handleOrderFulfilled(tenantId!, "oa");
        if (isSent) {
          w.clock.advance(20 * DAY);
          await requests.processDueJobs(`f18-send-${mode}`);
          const sentCheck = await withTenantTransaction(appPool, tenantId!, (db) =>
            db.query<{ state: string; emailHmac: string | null }>(
              `select state, email_hmac as "emailHmac" from request
               where tenant_id = $1 and order_id = 'oa' and step = 'first'`,
              [tenantId],
            ),
          );
          expect(sentCheck.rows[0]).toEqual({ state: "sent", emailHmac: hashA1K2 });
        }

        // 3. Replay order with SAME customerId = A and changed email a2.
        await requests.recordOrderCreated(tenantId!, {
          orderId: "oa",
          customerId: customerAId,
          email: emailA2,
          displayName: "Customer A",
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: "li-oa", productId: "prod-r2", title: "Bowl", imageUrl: null }],
        });

        const midState = await withTenantTransaction(appPool, tenantId!, async (db) => {
          const ord = await db.query<{
            emailHmac: string | null;
            retained: string[];
          }>(
            `select email_hmac as "emailHmac", retained_email_hmacs as retained
             from review_request_order where tenant_id = $1 and order_id = 'oa'`,
            [tenantId],
          );
          const req = await db.query<{ emailHmac: string | null }>(
            `select email_hmac as "emailHmac" from request
             where tenant_id = $1 and order_id = 'oa' and step = 'first'`,
            [tenantId],
          );
          return { ord: ord.rows[0], req: req.rows[0] };
        });
        expect(midState.ord?.emailHmac).toBe(hashA2K2);
        expect(midState.ord?.retained).toContain(hashA1K2);
        expect(midState.ord?.retained).toContain(hashA2K2);
        expect(midState.req?.emailHmac).toBe(hashA1K2);

        // 4. Execute A's redaction (omitted email OR supplying new email a2, no explicit order IDs).
        const handler = createShopifyShellBridgeHandler({
          secret: SHELL_SECRET,
          pool: appPool,
          clock: w.clock,
          core,
          requests,
          cro,
          qaAndAi,
          sampling,
        });
        const res = await handler(
          signedShellRequest(
            "redact-customer",
            {
              shopDomain,
              shopId,
              customerId: `gid://shopify/Customer/${customerAId}`,
              ...(supplyNewEmail ? { email: emailA2 } : {}),
              ordersToRedact: [],
            },
            w.clock.now().getTime(),
          ),
        );
        expect(res.status).toBe(200);

        // 5. Assert a1's independent review erased, a1's sampling recipient removed, and BOTH a1 & a2 suppressed!
        const after = await withTenantTransaction(appPool, tenantId!, async (db) => {
          const rev = await db.query<{ state: string; scrubbedAt: Date | null }>(
            `select state, scrubbed_at as "scrubbedAt" from review where tenant_id = $1 and id = $2`,
            [tenantId, reviewA1Id],
          );
          const rec = await db.query<{ n: number }>(
            `select count(*)::int as n from sampling_recipient
             where tenant_id = $1 and campaign_id = $2`,
            [tenantId, camp.id],
          );
          const sups = await db.query<{ hmac: string | null }>(
            `select email_hmac as hmac from suppression
             where tenant_id = $1 and erasure_locked = true`,
            [tenantId],
          );
          const openJobs = await db.query<{ n: number }>(
            `select count(*)::int as n from customer_redaction_job
             where tenant_id = $1 and completed_at is null`,
            [tenantId],
          );
          return {
            rev: rev.rows[0],
            rec: rec.rows[0]!.n,
            sups: sups.rows.map((r) => r.hmac),
            openJobs: openJobs.rows[0]!.n,
          };
        });
        expect(after.openJobs).toBe(0);
        expect(after.rev?.state).toBe("erased");
        expect(after.rev?.scrubbedAt).not.toBeNull();
        expect(after.rec).toBe(0);
        expect(after.sups).toContain(hashA1K2);
        expect(after.sups).toContain(hashA2K2);
      },
    );

    it.each([
      "idOnlyB_k1Active",
      "idOnlyB_k2Rotated",
      "emailOnlyB_k1Active",
      "emailOnlyB_k2Rotated",
      "fullB_k1Active",
      "fullB_k2Rotated",
    ] as const)(
      "FINAL18-P1-02 (%s): different-customer order replacement invalidates previously delivered collection links on load, buyer lookup, and submit (reviews_app)",
      async (mode) => {
        const modeSlug = mode.replaceAll("_", "-").toLowerCase();
        const shopDomain = `final18-02-${modeSlug.slice(0, 26)}-${randomBytes(4).toString("hex")}.myshopify.com`;
        const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
        expect(tenantId).toBeTruthy();
        await enableSamplingMailPolicy(w, tenantId!);

        const k1Bytes = new Uint8Array(32).fill(113);
        const k2Bytes = new Uint8Array(32).fill(114);
        const keyringK1 = derivedKeyring({ k1: k1Bytes }, "k1");
        const keyringK1K2 = derivedKeyring({ k1: k1Bytes, k2: k2Bytes }, "k2");

        const isRotated = mode.endsWith("_k2Rotated");
        const customerAId = "91821";
        const customerBId = "91822";
        const emailA = `f18-link-a-${modeSlug}@example.com`;
        const emailB = `f18-link-b-${modeSlug}@example.com`;

        const capturedTexts = new Map<string, string>();
        class LinkCaptureMailProvider extends CaptureMailProvider {
          override async sendRaw(payload: Parameters<CaptureMailProvider["sendRaw"]>[0]) {
            capturedTexts.set(payload.toEmail, payload.text ?? payload.html ?? "");
            return super.sendRaw(payload);
          }
        }
        const mail = new LinkCaptureMailProvider();
        const setupCore = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1 });
        const setupRequests = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK1,
          core: setupCore,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });

        // 1. Create & fulfill A's order, advance workflow clock, and capture the REAL sent link token.
        await setupRequests.recordOrderCreated(tenantId!, {
          orderId: "oa-link",
          customerId: customerAId,
          email: emailA,
          displayName: "Customer A",
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: "li-oa", productId: "prod-r2", title: "Bowl", imageUrl: null }],
        });
        await setupRequests.handleOrderFulfilled(tenantId!, "oa-link");
        w.clock.advance(20 * DAY);
        await setupRequests.processDueJobs(`f18-link-send-${mode}`);

        const sentBody = capturedTexts.get(emailA);
        expect(sentBody).toBeDefined();
        const linkMatch = sentBody!.match(/\/v1\/collect\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/);
        expect(linkMatch).not.toBeNull();
        const capturedToken = linkMatch![1]!;

        // 2. Replay order with B (optionally after rotating to k2 while retaining k1).
        const activeKeyring = isRotated ? keyringK1K2 : keyringK1;
        const activeCore = createReviewCore({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
        });
        const activeRequests = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
          core: activeCore,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const activeCollection = createCollectionService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
          core: activeCore,
        });

        await activeRequests.recordOrderCreated(tenantId!, {
          orderId: "oa-link",
          ...(mode.startsWith("idOnlyB_")
            ? { customerId: customerBId }
            : mode.startsWith("emailOnlyB_")
              ? { email: emailB }
              : { customerId: customerBId, email: emailB }),
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: "li-oa", productId: "prod-r2", title: "Bowl", imageUrl: null }],
        });

        // 3. Previously delivered collection link MUST be rejected across ALL collection operations!
        await expect(activeCollection.assertLinkActive(capturedToken)).rejects.toMatchObject({
          code: "not_found",
        });
        await expect(activeCollection.loadFormByToken(capturedToken)).rejects.toMatchObject({
          code: "not_found",
        });
        await expect(
          activeCollection.resolveVerifiedBuyerByToken(capturedToken),
        ).rejects.toMatchObject({ code: "not_found" });
        await expect(
          activeCollection.submitByToken(capturedToken, {
            productId: "prod-r2",
            rating: 5,
            title: "Stale link submit",
            body: "Must never transfer authorship to B.",
          }),
        ).rejects.toMatchObject({ code: "not_found" });

        // 4. Verify zero reviews created for `oa-link` (zero authorship transfer to B!).
        const reviewCount = await withTenantTransaction(appPool, tenantId!, (db) =>
          db.query<{ n: number }>(
            `select count(*)::int as n from review where tenant_id = $1 and order_id = 'oa-link'`,
            [tenantId],
          ),
        );
        expect(reviewCount.rows[0]!.n).toBe(0);

        // 5. Even if the order were later replayed back to A, the invalidated link stays rejected!
        await activeRequests.recordOrderCreated(tenantId!, {
          orderId: "oa-link",
          customerId: customerAId,
          email: emailA,
          displayName: "Customer A",
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: "li-oa", productId: "prod-r2", title: "Bowl", imageUrl: null }],
        });
        await expect(activeCollection.loadFormByToken(capturedToken)).rejects.toMatchObject({
          code: "not_found",
        });
      },
    );

    it("FINAL18-P1-02 (positive control): same-customer email change preserves A's previously delivered collection link and attributes submission to A (reviews_app)", async () => {
      const shopDomain = `final18-02-ctrl-${randomBytes(4).toString("hex")}.myshopify.com`;
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const k1 = new Uint8Array(32).fill(115);
      const k2 = new Uint8Array(32).fill(116);
      const keyringK1 = derivedKeyring({ k1 }, "k1");
      const keyringK1K2 = derivedKeyring({ k1, k2 }, "k2");

      const capturedTexts = new Map<string, string>();
      class LinkCaptureMailProvider extends CaptureMailProvider {
        override async sendRaw(payload: Parameters<CaptureMailProvider["sendRaw"]>[0]) {
          capturedTexts.set(payload.toEmail, payload.text ?? payload.html ?? "");
          return super.sendRaw(payload);
        }
      }
      const mail = new LinkCaptureMailProvider();
      const setupCore = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1 });
      const setupRequests = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK1,
        core: setupCore,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });

      const emailA1 = "f18-ctrl-a1@example.com";
      const emailA2 = "f18-ctrl-a2@example.com";
      await setupRequests.recordOrderCreated(tenantId!, {
        orderId: "oa-ctrl",
        customerId: "91855",
        email: emailA1,
        displayName: "Customer A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-oa", productId: "prod-r2", title: "Bowl", imageUrl: null }],
      });
      await setupRequests.handleOrderFulfilled(tenantId!, "oa-ctrl");
      w.clock.advance(20 * DAY);
      await setupRequests.processDueJobs("f18-ctrl-send");
      const sentBody = capturedTexts.get(emailA1);
      expect(sentBody).toBeDefined();
      const capturedToken = sentBody!.match(/\/v1\/collect\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/)![1]!;

      // Rotate to k2 and update SAME customer A's email to a2.
      const activeCore = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1K2 });
      const activeRequests = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK1K2,
        core: activeCore,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const activeCollection = createCollectionService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK1K2,
        core: activeCore,
      });

      await activeRequests.recordOrderCreated(tenantId!, {
        orderId: "oa-ctrl",
        customerId: "91855",
        email: emailA2,
        displayName: "Customer A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-oa", productId: "prod-r2", title: "Bowl", imageUrl: null }],
      });

      const form = await activeCollection.loadFormByToken(capturedToken);
      expect(form.orderId).toBe("oa-ctrl");
      const submitted = await activeCollection.submitByToken(capturedToken, {
        productId: "prod-r2",
        rating: 5,
        title: "Customer A review",
        body: "Same customer after email update and key rotation.",
      });
      expect(submitted.created).toBe(true);
      const rev = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{ customerId: string | null }>(
          `select author_customer_id as "customerId" from review where tenant_id = $1 and id = $2`,
          [tenantId, submitted.reviewId],
        ),
      );
      expect(rev.rows[0]?.customerId).toBe("91855");
    });

    it("FINAL19-P1-01: different-customer replace with an overlapping address unconditionally replaces retained_email_hmacs so previous customer's historical a1 never transfers to B (reviews_app)", async () => {
      const shopDomain = `final19-01-${randomBytes(4).toString("hex")}.myshopify.com`;
      const shopId = String(510_000 + Math.floor(Math.random() * 390_000));
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      expect(tenantId).toBeTruthy();
      await enableSamplingMailPolicy(w, tenantId!);

      const k1 = new Uint8Array(32).fill(117);
      const k2 = new Uint8Array(32).fill(118);
      const keyringK1K2 = derivedKeyring({ k1, k2 }, "k2");

      const customerAId = "91901";
      const customerBId = "91902";
      const emailA1 = "f19-a1@example.com";
      const emailA2 = "f19-a2@example.com";
      const hashA1K2 = emailHmac(keyringK1K2, tenantId!, emailA1, "k2").hmac;
      const hashA1K1 = emailHmac(keyringK1K2, tenantId!, emailA1, "k1").hmac;
      const hashA2K2 = emailHmac(keyringK1K2, tenantId!, emailA2, "k2").hmac;

      const mail = new CaptureMailProvider();
      const core = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1K2 });
      const requests = createRequestService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK1K2,
        core,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      const cro = createCheckoutCroService({
        pool: appPool,
        clock: w.clock,
        core,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const qaAndAi = createQaAndAiService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK1K2,
      });
      const sampling = createSamplingService({
        pool: appPool,
        clock: w.clock,
        keyring: keyringK1K2,
        core,
        sender: requests.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });

      // 1-3. Create A's order at a1, enroll a1 in sampling + independent email-only review, deliver invite.
      const { reviewId: reviewA1Id } = await core.submitReview(tenantId!, {
        subject: { kind: "product", productId: "prod-r1" },
        author: { displayName: "Customer A", email: emailA1 },
        content: { title: "A1 review", body: "Must survive B's deletion.", rating: 5 },
      });
      const camp = await sampling.transition(
        tenantId!,
        (
          await sampling.createCampaign(tenantId!, {
            name: "FINAL19-P1-01",
            productIds: ["prod-r1"],
            disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
            inviteDelayDays: 1,
          })
        ).id,
        "activate",
      );
      await sampling.enrollRecipients(tenantId!, camp.id, [
        { email: emailA1, productId: "prod-r1" },
      ]);
      await requests.recordOrderCreated(tenantId!, {
        orderId: "oa-f19-01",
        customerId: customerAId,
        email: emailA1,
        displayName: "Customer A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-oa", productId: "prod-r2", title: "Bowl", imageUrl: null }],
      });
      await requests.handleOrderFulfilled(tenantId!, "oa-f19-01");
      w.clock.advance(20 * DAY);
      await requests.processDueJobs("f19-01-send");

      // 4. Same-customer email change for A: a1 -> a2 (retained_email_hmacs now holds a1 & a2).
      await requests.recordOrderCreated(tenantId!, {
        orderId: "oa-f19-01",
        customerId: customerAId,
        email: emailA2,
        displayName: "Customer A",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-oa", productId: "prod-r2", title: "Bowl", imageUrl: null }],
      });

      // 5. Reassign order to different customer B using overlapping email a2 (`replace`!).
      await requests.recordOrderCreated(tenantId!, {
        orderId: "oa-f19-01",
        customerId: customerBId,
        email: emailA2,
        displayName: "Customer B",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-oa", productId: "prod-r2", title: "Bowl", imageUrl: null }],
      });

      const retainedAfterReplace = await withTenantTransaction(appPool, tenantId!, (db) =>
        db.query<{ retained: string[] }>(
          `select retained_email_hmacs as retained from review_request_order
           where tenant_id = $1 and order_id = 'oa-f19-01'`,
          [tenantId],
        ),
      );
      expect(retainedAfterReplace.rows[0]?.retained).not.toContain(hashA1K2);
      expect(retainedAfterReplace.rows[0]?.retained).not.toContain(hashA1K1);
      expect(retainedAfterReplace.rows[0]?.retained).toContain(hashA2K2);

      // 6. Execute B's omitted-email redaction -> A's historical a1 review & sampling MUST survive!
      const handler = createShopifyShellBridgeHandler({
        secret: SHELL_SECRET,
        pool: appPool,
        clock: w.clock,
        core,
        requests,
        cro,
        qaAndAi,
        sampling,
      });
      const res = await handler(
        signedShellRequest(
          "redact-customer",
          {
            shopDomain,
            shopId,
            customerId: `gid://shopify/Customer/${customerBId}`,
            ordersToRedact: [],
          },
          w.clock.now().getTime(),
        ),
      );
      expect(res.status).toBe(200);

      const afterB = await withTenantTransaction(appPool, tenantId!, async (db) => {
        const rev = await db.query<{ state: string; scrubbedAt: Date | null }>(
          `select state, scrubbed_at as "scrubbedAt" from review where tenant_id = $1 and id = $2`,
          [tenantId, reviewA1Id],
        );
        const rec = await db.query<{ n: number }>(
          `select count(*)::int as n from sampling_recipient
           where tenant_id = $1 and campaign_id = $2`,
          [tenantId, camp.id],
        );
        const sups = await db.query<{ hmac: string | null }>(
          `select email_hmac as hmac from suppression
           where tenant_id = $1 and erasure_locked = true`,
          [tenantId],
        );
        return {
          rev: rev.rows[0],
          rec: rec.rows[0]!.n,
          sups: sups.rows.map((r) => r.hmac),
        };
      });
      expect(afterB.rev?.state).not.toBe("erased");
      expect(afterB.rev?.scrubbedAt).toBeNull();
      expect(afterB.rec).toBe(1);
      expect(afterB.sups).not.toContain(hashA1K2);
      expect(afterB.sups).not.toContain(hashA1K1);
    });

    it.each([
      "reproA_k1Active",
      "reproA_k2Rotated",
      "reproB_guestToAToB_k1Active",
      "reproB_guestToAToB_k2Rotated",
    ] as const)(
      "FINAL19-P1-02 (%s): same-email different-customer replacement permanently invalidates previously delivered links (including guest links and replay back to A) (reviews_app)",
      async (mode) => {
        const modeSlug = mode.replaceAll("_", "-").toLowerCase();
        const shopDomain = `final19-02-${modeSlug.slice(0, 26)}-${randomBytes(4).toString("hex")}.myshopify.com`;
        const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
        expect(tenantId).toBeTruthy();
        await enableSamplingMailPolicy(w, tenantId!);

        const k1Bytes = new Uint8Array(32).fill(119);
        const k2Bytes = new Uint8Array(32).fill(120);
        const keyringK1 = derivedKeyring({ k1: k1Bytes }, "k1");
        const keyringK1K2 = derivedKeyring({ k1: k1Bytes, k2: k2Bytes }, "k2");

        const isRotated = mode.endsWith("_k2Rotated");
        const isReproB = mode.startsWith("reproB_");
        const customerAId = "91921";
        const customerBId = "91922";
        const sharedEmail = `f19-shared-${modeSlug}@example.com`;

        const capturedTexts = new Map<string, string>();
        class LinkCaptureMailProvider extends CaptureMailProvider {
          override async sendRaw(payload: Parameters<CaptureMailProvider["sendRaw"]>[0]) {
            capturedTexts.set(payload.toEmail, payload.text ?? payload.html ?? "");
            return super.sendRaw(payload);
          }
        }
        const mail = new LinkCaptureMailProvider();
        const setupCore = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1 });
        const setupRequests = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK1,
          core: setupCore,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });

        // 1. Create order (guest for Repro B, customer A for Repro A) and deliver real collection link.
        await setupRequests.recordOrderCreated(tenantId!, {
          orderId: "oa-f19-02",
          ...(isReproB ? {} : { customerId: customerAId }),
          email: sharedEmail,
          displayName: "Initial Buyer",
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: "li-oa", productId: "prod-r2", title: "Bowl", imageUrl: null }],
        });
        await setupRequests.handleOrderFulfilled(tenantId!, "oa-f19-02");
        w.clock.advance(20 * DAY);
        await setupRequests.processDueJobs(`f19-02-send-${mode}`);

        const sentBody = capturedTexts.get(sharedEmail);
        expect(sentBody).toBeDefined();
        const capturedToken = sentBody!.match(
          /\/v1\/collect\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/,
        )![1]!;

        const activeKeyring = isRotated ? keyringK1K2 : keyringK1;
        const activeCore = createReviewCore({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
        });
        const activeRequests = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
          core: activeCore,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const activeCollection = createCollectionService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
          core: activeCore,
        });

        if (isReproB) {
          // 2. Associate guest order with customer A at the SAME email (`merge`).
          await activeRequests.recordOrderCreated(tenantId!, {
            orderId: "oa-f19-02",
            customerId: customerAId,
            email: sharedEmail,
            displayName: "Customer A",
            hasMarketingConsent: true,
            isTestOrder: false,
            items: [{ lineItemId: "li-oa", productId: "prod-r2", title: "Bowl", imageUrl: null }],
          });
        }

        // 3. Replace A with B using the SAME email (`customerIdsConflict` -> `replace`).
        await activeRequests.recordOrderCreated(tenantId!, {
          orderId: "oa-f19-02",
          customerId: customerBId,
          email: sharedEmail,
          displayName: "Customer B",
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: "li-oa", productId: "prod-r2", title: "Bowl", imageUrl: null }],
        });

        // 4. Original delivered link MUST be rejected immediately across all collection operations!
        await expect(activeCollection.assertLinkActive(capturedToken)).rejects.toMatchObject({
          code: "not_found",
        });
        await expect(activeCollection.loadFormByToken(capturedToken)).rejects.toMatchObject({
          code: "not_found",
        });
        await expect(
          activeCollection.resolveVerifiedBuyerByToken(capturedToken),
        ).rejects.toMatchObject({ code: "not_found" });
        await expect(
          activeCollection.submitByToken(capturedToken, {
            productId: "prod-r2",
            rating: 5,
            title: "Stale same-email link",
            body: "Must never attribute review to B.",
          }),
        ).rejects.toMatchObject({ code: "not_found" });

        if (!isReproB) {
          // 5 (Repro A): Replay order back to A -> previously invalidated link MUST stay rejected!
          await activeRequests.recordOrderCreated(tenantId!, {
            orderId: "oa-f19-02",
            customerId: customerAId,
            email: sharedEmail,
            displayName: "Customer A",
            hasMarketingConsent: true,
            isTestOrder: false,
            items: [{ lineItemId: "li-oa", productId: "prod-r2", title: "Bowl", imageUrl: null }],
          });
          await expect(activeCollection.loadFormByToken(capturedToken)).rejects.toMatchObject({
            code: "not_found",
          });
          await expect(
            activeCollection.submitByToken(capturedToken, {
              productId: "prod-r2",
              rating: 5,
              title: "Replayed back to A",
              body: "Previously invalidated link must stay rejected.",
            }),
          ).rejects.toMatchObject({ code: "not_found" });
        }

        const reviewCount = await withTenantTransaction(appPool, tenantId!, (db) =>
          db.query<{ n: number }>(
            `select count(*)::int as n from review where tenant_id = $1 and order_id = 'oa-f19-02'`,
            [tenantId],
          ),
        );
        expect(reviewCount.rows[0]!.n).toBe(0);
      },
    );

    it.each(["k1Active", "k2Rotated"] as const)(
      "FINAL19-P1-03 (%s): legacy unbound customer-account collection token lacking a persisted request row fails closed after reassignment (reviews_app)",
      async (mode) => {
        const shopDomain = `final19-03-${mode.toLowerCase()}-${randomBytes(4).toString("hex")}.myshopify.com`;
        const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
        expect(tenantId).toBeTruthy();

        const k1Bytes = new Uint8Array(32).fill(121);
        const k2Bytes = new Uint8Array(32).fill(122);
        const keyringK1 = derivedKeyring({ k1: k1Bytes }, "k1");
        const keyringK1K2 = derivedKeyring({ k1: k1Bytes, k2: k2Bytes }, "k2");

        const setupCore = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1 });
        const mail = new CaptureMailProvider();
        const setupRequests = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK1,
          core: setupCore,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });

        // 1. Create A's order WITHOUT a persisted `request` row.
        await setupRequests.recordOrderCreated(tenantId!, {
          orderId: "oa-f19-03",
          customerId: "91931",
          email: "f19-legacy-a@example.com",
          displayName: "Customer A",
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: "li-oa", productId: "prod-r2", title: "Bowl", imageUrl: null }],
        });

        // 2. Mint a valid legacy-format unbound token (no `boundIdentity`, synthetic request UUID).
        const legacyUnboundToken = mintCollectionLinkToken(
          keyringK1,
          { tenantId: tenantId!, requestId: randomUUID(), orderId: "oa-f19-03" },
          Math.floor(w.clock.now().getTime() / 1000),
        );

        const activeKeyring = mode === "k2Rotated" ? keyringK1K2 : keyringK1;
        const activeCore = createReviewCore({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
        });
        const activeRequests = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
          core: activeCore,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const activeCollection = createCollectionService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
          core: activeCore,
        });

        // 3. Reassign order to B with different customerId and email.
        await activeRequests.recordOrderCreated(tenantId!, {
          orderId: "oa-f19-03",
          customerId: "91932",
          email: "f19-legacy-b@example.com",
          displayName: "Customer B",
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: "li-oa", productId: "prod-r2", title: "Bowl", imageUrl: null }],
        });

        // 4. Legacy unbound token lacking persisted request authority MUST fail closed everywhere!
        await expect(activeCollection.assertLinkActive(legacyUnboundToken)).rejects.toMatchObject({
          code: "not_found",
        });
        await expect(activeCollection.loadFormByToken(legacyUnboundToken)).rejects.toMatchObject({
          code: "not_found",
        });
        await expect(
          activeCollection.resolveVerifiedBuyerByToken(legacyUnboundToken),
        ).rejects.toMatchObject({ code: "not_found" });
        await expect(
          activeCollection.submitByToken(legacyUnboundToken, {
            productId: "prod-r2",
            rating: 5,
            title: "Legacy unbound submit",
            body: "Must never transfer authority to B.",
          }),
        ).rejects.toMatchObject({ code: "not_found" });

        const reviewCount = await withTenantTransaction(appPool, tenantId!, (db) =>
          db.query<{ n: number }>(
            `select count(*)::int as n from review where tenant_id = $1 and order_id = 'oa-f19-03'`,
            [tenantId],
          ),
        );
        expect(reviewCount.rows[0]!.n).toBe(0);
      },
    );

    it.each([
      "fulfilled_fulfillFirst_overlapA2_k1",
      "fulfilled_replaceFirst_overlapA2_k2Rotated",
      "delivered_fulfillFirst_overlapA2_k2Rotated",
      "delivered_replaceFirst_overlapA2_k1",
      "fulfilled_fulfillFirst_directDiffEmail_k2Rotated",
      "delivered_replaceFirst_directDiffEmail_k1",
    ] as const)(
      "FINAL20-P1-01 (%s): live 2-session PG18 contention between fulfillment/delivery scheduling and order ownership replacement serializes via FOR UPDATE with zero deadlocks and zero stale A hashes on B's order (reviews_app)",
      async (mode) => {
        const modeSlug = mode.replaceAll("_", "-").toLowerCase();
        const shopDomain = `final20-01-${modeSlug.slice(0, 26)}-${randomBytes(4).toString("hex")}.myshopify.com`;
        const shopId = String(520_000 + Math.floor(Math.random() * 380_000));
        const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
        expect(tenantId).toBeTruthy();
        await enableSamplingMailPolicy(w, tenantId!);

        const k1Bytes = new Uint8Array(32).fill(123);
        const k2Bytes = new Uint8Array(32).fill(124);
        const keyringK1 = derivedKeyring({ k1: k1Bytes }, "k1");
        const keyringK1K2 = derivedKeyring({ k1: k1Bytes, k2: k2Bytes }, "k2");

        const isDelivered = mode.startsWith("delivered_");
        const isFulfillFirst = mode.includes("_fulfillFirst_");
        const isOverlapA2 = mode.includes("_overlapA2_");
        const isRotated = mode.endsWith("_k2Rotated");

        const customerAId = "92001";
        const customerBId = "92002";
        const emailA1 = `f20-a1-${modeSlug}@example.com`;
        const emailA2 = `f20-a2-${modeSlug}@example.com`;
        const emailBDirect = `f20-b-${modeSlug}@example.com`;
        const bEmail = isOverlapA2 ? emailA2 : emailBDirect;

        const hashA1K1 = emailHmac(keyringK1, tenantId!, emailA1, "k1").hmac;
        const hashA1K2 = emailHmac(keyringK1K2, tenantId!, emailA1, "k2").hmac;

        const mail = new CaptureMailProvider();
        const setupCore = createReviewCore({ pool: appPool, clock: w.clock, keyring: keyringK1 });
        const setupRequests = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK1,
          core: setupCore,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const setupSampling = createSamplingService({
          pool: appPool,
          clock: w.clock,
          keyring: keyringK1,
          core: setupCore,
          sender: setupRequests.sender,
          appBaseUrl: BASE_URL,
          senderHmacSecret: SENDER_SECRET,
        });

        // 1. Seed A's order at a1 (NO request yet), A's independent email-only review, and A's sampling row.
        const { reviewId: reviewA1Id } = await setupCore.submitReview(tenantId!, {
          subject: { kind: "product", productId: "prod-r1" },
          author: { displayName: "Customer A", email: emailA1 },
          content: { title: "A1 review", body: "Must survive B's deletion.", rating: 5 },
        });
        const camp = await setupSampling.transition(
          tenantId!,
          (
            await setupSampling.createCampaign(tenantId!, {
              name: `FINAL20-P1-01 ${mode}`,
              productIds: ["prod-r1"],
              disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
              inviteDelayDays: 1,
            })
          ).id,
          "activate",
        );
        await setupSampling.enrollRecipients(tenantId!, camp.id, [
          { email: emailA1, productId: "prod-r1" },
        ]);
        await setupRequests.recordOrderCreated(tenantId!, {
          orderId: "oa-f20",
          customerId: customerAId,
          email: emailA1,
          displayName: "Customer A",
          hasMarketingConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: "li-oa", productId: "prod-r2", title: "Bowl", imageUrl: null }],
        });

        const activeKeyring = isRotated ? keyringK1K2 : keyringK1;
        const activeCore = createReviewCore({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
        });
        const activeCro = createCheckoutCroService({
          pool: appPool,
          clock: w.clock,
          core: activeCore,
          tenantSecret: () => "cro-hardening-secret-32-bytes!!",
        });
        const activeQa = createQaAndAiService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
        });
        const activeSampling = createSamplingService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
          core: activeCore,
          sender: setupRequests.sender,
          appBaseUrl: BASE_URL,
          senderHmacSecret: SENDER_SECRET,
        });

        // Wrap Session 1's pool to pause right AFTER acquiring FOR UPDATE on `review_request_order`.
        let signalLockHeld!: () => void;
        const lockHeld = new Promise<void>((resolve) => {
          signalLockHeld = resolve;
        });
        let releaseSession1!: () => void;
        const canContinue = new Promise<void>((resolve) => {
          releaseSession1 = resolve;
        });
        let pausedOnce = false;
        const pausingPool = new Proxy(appPool, {
          get(target, prop, receiver) {
            if (prop === "connect") {
              return async () => {
                const client = await target.connect();
                const origQuery = client.query.bind(client);
                const patchedQuery = (async (...args: unknown[]) => {
                  const res = await (origQuery as (...a: unknown[]) => Promise<unknown>)(...args);
                  const sql =
                    typeof args[0] === "string"
                      ? args[0]
                      : typeof (args[0] as { text?: unknown } | undefined)?.text === "string"
                        ? ((args[0] as { text: string }).text as string)
                        : "";
                  if (
                    !pausedOnce &&
                    /from\s+review_request_order/i.test(sql) &&
                    /for\s+update/i.test(sql)
                  ) {
                    pausedOnce = true;
                    signalLockHeld();
                    await canContinue;
                  }
                  return res;
                }) as typeof client.query;
                return new Proxy(client, {
                  get(cTarget, cProp, cReceiver) {
                    if (cProp === "query") return patchedQuery;
                    const value = Reflect.get(cTarget, cProp, cReceiver);
                    return typeof value === "function" ? value.bind(cTarget) : value;
                  },
                });
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });

        const session1Requests = createRequestService({
          pool: pausingPool,
          clock: w.clock,
          keyring: activeKeyring,
          core: activeCore,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        const session2Requests = createRequestService({
          pool: appPool,
          clock: w.clock,
          keyring: activeKeyring,
          core: activeCore,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });

        if (isOverlapA2) {
          // For `replaceFirst`, advance A to a2 first so the paused replace is directly A(a2) -> B(a2);
          // for `fulfillFirst`, leave A at a1 when fulfillment acquires FOR UPDATE so Session 2 must
          // wait before performing a1->a2 and A->B!
          if (!isFulfillFirst) {
            await session2Requests.recordOrderCreated(tenantId!, {
              orderId: "oa-f20",
              customerId: customerAId,
              email: emailA2,
              displayName: "Customer A",
              hasMarketingConsent: true,
              isTestOrder: false,
              items: [{ lineItemId: "li-oa", productId: "prod-r2", title: "Bowl", imageUrl: null }],
            });
          }
        }

        const runSchedule = (svc: ReturnType<typeof createRequestService>) =>
          isDelivered
            ? svc.handleFulfillmentDelivered(tenantId!, "oa-f20")
            : svc.handleOrderFulfilled(tenantId!, "oa-f20");
        const runReplace = async (svc: ReturnType<typeof createRequestService>) => {
          if (isOverlapA2 && isFulfillFirst) {
            await svc.recordOrderCreated(tenantId!, {
              orderId: "oa-f20",
              customerId: customerAId,
              email: emailA2,
              displayName: "Customer A",
              hasMarketingConsent: true,
              isTestOrder: false,
              items: [{ lineItemId: "li-oa", productId: "prod-r2", title: "Bowl", imageUrl: null }],
            });
          }
          await svc.recordOrderCreated(tenantId!, {
            orderId: "oa-f20",
            customerId: customerBId,
            email: bEmail,
            displayName: "Customer B",
            hasMarketingConsent: true,
            isTestOrder: false,
            items: [{ lineItemId: "li-oa", productId: "prod-r2", title: "Bowl", imageUrl: null }],
          });
        };

        // 2. Launch Session 1 (pauses holding FOR UPDATE on `review_request_order`), then launch
        // Session 2 on a second live PG18 backend and prove Session 2 genuinely blocks on the lock!
        const session1Promise = isFulfillFirst
          ? runSchedule(session1Requests)
          : runReplace(session1Requests);
        await lockHeld;

        let session2Settled = false;
        const session2Promise = (
          isFulfillFirst ? runReplace(session2Requests) : runSchedule(session2Requests)
        ).finally(() => {
          session2Settled = true;
        });

        let waitedOnRowLock = false;
        for (let attempt = 0; attempt < 150; attempt++) {
          const { rows } = await w.pool.query<{ n: number }>(
            `select count(*)::int as n from pg_stat_activity
             where datname = current_database()
               and wait_event_type = 'Lock'
               and pid <> pg_backend_pid()`,
          );
          if ((rows[0]?.n ?? 0) > 0) {
            waitedOnRowLock = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        expect(waitedOnRowLock).toBe(true);
        expect(session2Settled).toBe(false);

        // 3. Release Session 1 -> both sessions complete cleanly with ZERO deadlocks!
        releaseSession1();
        await Promise.all([session1Promise, session2Promise]);

        // 4. Verify ZERO stale `a1` hashes remain on `review_request_order` or `request` for `oa-f20`!
        const preRedact = await withTenantTransaction(appPool, tenantId!, async (db) => {
          const ord = await db.query<{
            customerId: string | null;
            emailHmac: string | null;
            retained: string[];
          }>(
            `select customer_id as "customerId", email_hmac as "emailHmac",
               retained_email_hmacs as retained
             from review_request_order where tenant_id = $1 and order_id = 'oa-f20'`,
            [tenantId],
          );
          const reqs = await db.query<{ emailHmac: string | null }>(
            `select email_hmac as "emailHmac" from request
             where tenant_id = $1 and order_id = 'oa-f20'`,
            [tenantId],
          );
          return { ord: ord.rows[0], reqHmacs: reqs.rows.map((r) => r.emailHmac) };
        });
        expect(preRedact.ord?.customerId).toBe(customerBId);
        expect(preRedact.ord?.retained).not.toContain(hashA1K1);
        expect(preRedact.ord?.retained).not.toContain(hashA1K2);
        expect(preRedact.reqHmacs).not.toContain(hashA1K1);
        expect(preRedact.reqHmacs).not.toContain(hashA1K2);

        // 5. Execute B's omitted-email redaction -> A's review, sampling row, and address MUST survive!
        const handler = createShopifyShellBridgeHandler({
          secret: SHELL_SECRET,
          pool: appPool,
          clock: w.clock,
          core: activeCore,
          requests: session2Requests,
          cro: activeCro,
          qaAndAi: activeQa,
          sampling: activeSampling,
        });
        const res = await handler(
          signedShellRequest(
            "redact-customer",
            {
              shopDomain,
              shopId,
              customerId: `gid://shopify/Customer/${customerBId}`,
              ordersToRedact: [],
            },
            w.clock.now().getTime(),
          ),
        );
        expect(res.status).toBe(200);

        const afterB = await withTenantTransaction(appPool, tenantId!, async (db) => {
          const rev = await db.query<{ state: string; scrubbedAt: Date | null }>(
            `select state, scrubbed_at as "scrubbedAt" from review where tenant_id = $1 and id = $2`,
            [tenantId, reviewA1Id],
          );
          const rec = await db.query<{ n: number }>(
            `select count(*)::int as n from sampling_recipient
             where tenant_id = $1 and campaign_id = $2`,
            [tenantId, camp.id],
          );
          const sups = await db.query<{ hmac: string | null }>(
            `select email_hmac as hmac from suppression
             where tenant_id = $1 and erasure_locked = true`,
            [tenantId],
          );
          return {
            rev: rev.rows[0],
            rec: rec.rows[0]!.n,
            sups: sups.rows.map((r) => r.hmac),
          };
        });
        expect(afterB.rev?.state).not.toBe("erased");
        expect(afterB.rev?.scrubbedAt).toBeNull();
        expect(afterB.rec).toBe(1);
        expect(afterB.sups).not.toContain(hashA1K1);
        expect(afterB.sups).not.toContain(hashA1K2);
      },
    );
  });

  describe("R2: sampling claim-to-send race stops delivery on opt-out, campaign cancellation, and erasure", () => {
    async function setupBatchSampling(
      emails: readonly string[],
      onFirstSend: (ctx: {
        readonly tenantId: string;
        readonly campaignId: string;
        readonly firstSentEmail: string;
        readonly recipientIdsByEmail: ReadonlyMap<string, string>;
        readonly sampling: SamplingService;
      }) => Promise<void>,
    ) {
      const { id: tenantId } = await w.tenant();
      await enableSamplingMailPolicy(w, tenantId);
      const { keyring, counter } = countingSamplingKeyring();
      const recipientIdsByEmail = new Map<string, string>();
      let campaignId = "";
      let sampling!: SamplingService;
      let triggered = false;

      class HookedMailProvider extends CaptureMailProvider {
        override async sendRaw(payload: Parameters<CaptureMailProvider["sendRaw"]>[0]) {
          const result = await super.sendRaw(payload);
          if (!triggered) {
            triggered = true;
            await onFirstSend({
              tenantId,
              campaignId,
              firstSentEmail: payload.toEmail,
              recipientIdsByEmail,
              sampling,
            });
          }
          return result;
        }
      }

      const mail = new HookedMailProvider();
      const requests = createRequestService({
        pool: w.pool,
        clock: w.clock,
        keyring,
        core: w.core,
        mailProvider: mail,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      sampling = createSamplingService({
        pool: w.pool,
        clock: w.clock,
        keyring,
        core: w.core,
        sender: requests.sender,
        appBaseUrl: BASE_URL,
        senderHmacSecret: SENDER_SECRET,
      });

      const draft = await sampling.createCampaign(tenantId, {
        name: "Batch Race Campaign",
        productIds: ["prod-s"],
        disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
        inviteDelayDays: 1,
      });
      const active = await sampling.transition(tenantId, draft.id, "activate");
      campaignId = active.id;

      // Enroll & ship in deterministic order so invite_due_at orders them predictably.
      for (const email of emails) {
        await sampling.enrollRecipients(tenantId, campaignId, [{ email, productId: "prod-s" }]);
        const rows = await sampling.listRecipients(tenantId, campaignId);
        const latest = rows.find((r) => !new Set(recipientIdsByEmail.values()).has(r.id))!;
        recipientIdsByEmail.set(email, latest.id);
        await sampling.markShipped(tenantId, campaignId, [latest.id]);
        w.clock.advance(1000);
      }
      w.clock.advance(2 * DAY);
      counter.samplingPiiKeys = 0;

      return { tenantId, campaignId, recipientIdsByEmail, sampling, mail, counter };
    }

    it("delivers zero invites and never decrypts a recipient who opts out after batch claim", async () => {
      const batchEmails = ["first@example.com", "optedout@example.com", "third@example.com"];
      let optedOutEmail = "";
      const ctx = await setupBatchSampling(
        batchEmails,
        async ({ tenantId, campaignId, firstSentEmail, recipientIdsByEmail, sampling }) => {
          // Pick a remaining claimed recipient (not yet dispatched) to opt out mid-batch.
          optedOutEmail = batchEmails.find((e) => e !== firstSentEmail)!;
          const optedOutId = recipientIdsByEmail.get(optedOutEmail)!;
          await sampling.optOut(tenantId, campaignId, optedOutId);
        },
      );

      const summary = await ctx.sampling.dispatchDueInvites(ctx.tenantId, 10);
      expect(summary).toMatchObject({ claimed: 3, invited: 2, failed: 0 });
      expect(optedOutEmail).toBeTruthy();
      expect(ctx.mail.sent.map((m) => m.toEmail)).not.toContain(optedOutEmail);
      expect(ctx.mail.sent).toHaveLength(2);
      // Only the two valid recipients were decrypted; the opted-out recipient was never decrypted!
      expect(ctx.counter.samplingPiiKeys).toBe(2);

      const optedOutId = ctx.recipientIdsByEmail.get(optedOutEmail)!;
      const { rows } = await w.pool.query<{
        status: string;
        claimToken: string | null;
        invitedAt: Date | null;
      }>(
        `select status, claim_token as "claimToken", invited_at as "invitedAt"
         from sampling_recipient where tenant_id = $1 and id = $2`,
        [ctx.tenantId, optedOutId],
      );
      expect(rows[0]).toEqual({ status: "opted_out", claimToken: null, invitedAt: null });
    });

    it("delivers zero invites to remaining claimed recipients when campaign is cancelled mid-batch", async () => {
      const batchEmails = ["first-c@example.com", "after-cancel@example.com"];
      let firstSent = "";
      const ctx = await setupBatchSampling(
        batchEmails,
        async ({ tenantId, campaignId, firstSentEmail, sampling }) => {
          firstSent = firstSentEmail;
          await sampling.transition(tenantId, campaignId, "cancel");
        },
      );

      const summary = await ctx.sampling.dispatchDueInvites(ctx.tenantId, 10);
      expect(summary).toMatchObject({ claimed: 2, invited: 1, failed: 0 });
      expect(ctx.mail.sent.map((m) => m.toEmail)).toEqual([firstSent]);
      expect(ctx.counter.samplingPiiKeys).toBe(1);

      const skippedEmail = batchEmails.find((e) => e !== firstSent)!;
      const skippedId = ctx.recipientIdsByEmail.get(skippedEmail)!;
      const { rows } = await w.pool.query<{
        status: string;
        claimToken: string | null;
        inviteDueAt: Date | null;
      }>(
        `select status, claim_token as "claimToken", invite_due_at as "inviteDueAt"
         from sampling_recipient where tenant_id = $1 and id = $2`,
        [ctx.tenantId, skippedId],
      );
      expect(rows[0]).toEqual({ status: "shipped", claimToken: null, inviteDueAt: null });
    });

    it("delivers zero invites to a claimed recipient erased mid-batch", async () => {
      const batchEmails = ["first-e@example.com", "erased-mid@example.com"];
      let firstSent = "";
      let erasedEmail = "";
      const ctx = await setupBatchSampling(
        batchEmails,
        async ({ tenantId, firstSentEmail, sampling }) => {
          firstSent = firstSentEmail;
          erasedEmail = batchEmails.find((e) => e !== firstSentEmail)!;
          expect(await sampling.eraseForEmails(tenantId, [erasedEmail])).toBe(1);
        },
      );

      const summary = await ctx.sampling.dispatchDueInvites(ctx.tenantId, 10);
      expect(summary).toMatchObject({ claimed: 2, invited: 1, failed: 0 });
      expect(ctx.mail.sent.map((m) => m.toEmail)).toEqual([firstSent]);
      expect(ctx.counter.samplingPiiKeys).toBe(1);

      const { rows } = await w.pool.query<{ n: number }>(
        "select count(*)::int as n from sampling_recipient where tenant_id = $1 and id = $2",
        [ctx.tenantId, ctx.recipientIdsByEmail.get(erasedEmail)!],
      );
      expect(rows[0]!.n).toBe(0);
    });

    it.each(["opt_out", "cancel_campaign", "erase_customer"] as const)(
      "W1B-P1-04: delivers zero invites when %s commits during async sender-adapter lookup",
      async (mutation) => {
        const { id: tenantId } = await w.tenant();
        await enableSamplingMailPolicy(w, tenantId);
        const { keyring, counter } = countingSamplingKeyring();
        const mail = new CaptureMailProvider();
        const requests = createRequestService({
          pool: w.pool,
          clock: w.clock,
          keyring,
          core: w.core,
          mailProvider: mail,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });

        let campaignId = "";
        let recipientId = "";
        let sampling!: SamplingService;
        let mutated = false;

        sampling = createSamplingService({
          pool: w.pool,
          clock: w.clock,
          keyring,
          core: w.core,
          sender: requests.sender,
          appBaseUrl: BASE_URL,
          senderHmacSecret: SENDER_SECRET,
          checkSenderAdapter: async () => {
            if (!mutated) {
              mutated = true;
              if (mutation === "opt_out") {
                await sampling.optOut(tenantId, campaignId, recipientId);
              } else if (mutation === "cancel_campaign") {
                await sampling.transition(tenantId, campaignId, "cancel");
              } else {
                await sampling.eraseForEmails(tenantId, ["adapter-race@example.com"]);
              }
            }
            return true;
          },
        });

        const draft = await sampling.createCampaign(tenantId, {
          name: `Adapter Race ${mutation}`,
          productIds: ["prod-s"],
          disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
          inviteDelayDays: 1,
        });
        const active = await sampling.transition(tenantId, draft.id, "activate");
        campaignId = active.id;
        await sampling.enrollRecipients(tenantId, campaignId, [
          { email: "adapter-race@example.com", productId: "prod-s" },
        ]);
        const [row] = await sampling.listRecipients(tenantId, campaignId);
        recipientId = row!.id;
        await sampling.markShipped(tenantId, campaignId, [recipientId]);
        w.clock.advance(2 * DAY);
        counter.samplingPiiKeys = 0;

        const summary = await sampling.dispatchDueInvites(tenantId, 10);
        expect(mutated).toBe(true);
        expect(summary).toMatchObject({ claimed: 1, invited: 0, failed: 0 });
        expect(mail.sent).toHaveLength(0);
        // Because checkSenderAdapter ran BEFORE the authorization/decryption boundary, zero PII was decrypted.
        expect(counter.samplingPiiKeys).toBe(0);
      },
    );

    it.each(["opt_out", "cancel_campaign", "erase_customer"] as const)(
      "W1B-P1-04: pre-transport samplingDispatch lock fence blocks %s committed after validation and before sendRaw",
      async (mutation) => {
        const { id: tenantId } = await w.tenant();
        await enableSamplingMailPolicy(w, tenantId);
        const { keyring } = countingSamplingKeyring();
        const mail = new CaptureMailProvider();
        const baseStore = createPgSendIdempotencyStore(w.pool, w.clock);

        let campaignId = "";
        let recipientId = "";
        let sampling!: SamplingService;
        let mutated = false;

        // Pause inside idempotencyStore.markDispatchStarted — AFTER sendInvite's pre-decryption
        // transaction committed and IMMEDIATELY BEFORE provider.sendRaw is called!
        const pausingStore: SendIdempotencyStore = {
          runOnce(key, run) {
            return baseStore.runOnce(key, (ctx) =>
              run({
                ...ctx,
                async markDispatchStarted(params) {
                  await ctx.markDispatchStarted(params);
                  if (!mutated) {
                    mutated = true;
                    if (mutation === "opt_out") {
                      await sampling.optOut(tenantId, campaignId, recipientId);
                    } else if (mutation === "cancel_campaign") {
                      await sampling.transition(tenantId, campaignId, "cancel");
                    } else {
                      await sampling.eraseForEmails(tenantId, ["transport-race@example.com"]);
                    }
                  }
                },
              }),
            );
          },
        };

        const requests = createRequestService({
          pool: w.pool,
          clock: w.clock,
          keyring,
          core: w.core,
          mailProvider: mail,
          idempotencyStore: pausingStore,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: BASE_URL,
        });
        sampling = createSamplingService({
          pool: w.pool,
          clock: w.clock,
          keyring,
          core: w.core,
          sender: requests.sender,
          appBaseUrl: BASE_URL,
          senderHmacSecret: SENDER_SECRET,
        });

        const draft = await sampling.createCampaign(tenantId, {
          name: `Transport Race ${mutation}`,
          productIds: ["prod-s"],
          disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
          inviteDelayDays: 1,
        });
        const active = await sampling.transition(tenantId, draft.id, "activate");
        campaignId = active.id;
        await sampling.enrollRecipients(tenantId, campaignId, [
          { email: "transport-race@example.com", productId: "prod-s" },
        ]);
        const [row] = await sampling.listRecipients(tenantId, campaignId);
        recipientId = row!.id;
        await sampling.markShipped(tenantId, campaignId, [recipientId]);
        w.clock.advance(2 * DAY);

        const summary = await sampling.dispatchDueInvites(tenantId, 10);
        expect(mutated).toBe(true);
        expect(summary).toMatchObject({ claimed: 1, invited: 0, failed: 0 });
        expect(mail.sent).toHaveLength(0);

        // Recipient is NOT marked invited, and no stale dispatching row lingers in mail_send_idempotency.
        const { rows: idempRows } = await w.pool.query<{ n: number }>(
          "select count(*)::int as n from mail_send_idempotency where tenant_id = $1",
          [tenantId],
        );
        expect(idempRows[0]!.n).toBe(0);
        if (mutation !== "erase_customer") {
          const { rows: recRows } = await w.pool.query<{
            status: string;
            invitedAt: Date | null;
          }>(
            `select status, invited_at as "invitedAt"
             from sampling_recipient where tenant_id = $1 and id = $2`,
            [tenantId, recipientId],
          );
          expect(recRows[0]?.status).not.toBe("invited");
          expect(recRows[0]?.invitedAt).toBeNull();
        }
      },
    );

    it("W1B-P1-04: composeReviewsApp wires sampling through the pre-validation adapter check without guardedReplySender gap", async () => {
      const mail = new CaptureMailProvider();
      const config = parseRuntimeConfig({
        DATABASE_URL: "postgresql://localhost/reviews",
        APP_BASE_URL: BASE_URL,
        KEYRING_JSON: JSON.stringify({
          k1: Buffer.from(new Uint8Array(32).fill(7)).toString("base64"),
        }),
        KEYRING_PRIMARY_KEY_ID: "k1",
        CHECKOUT_SIGNING_SECRET: randomSecret(),
        SENDER_HMAC_SECRET: SENDER_SECRET,
      });
      const composed = composeReviewsApp(w.pool, config, w.clock, { mailProvider: mail });
      const { id: tenantId } = await w.tenant("w1b-runtime-sampling.myshopify.com");

      // Configure tenant with senderAdapter = 'resend' while deployment runs 'capture' provider:
      // sampling must defer cleanly without sending!
      const mismatchProposal = {
        schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
        requestPolicy: {
          enabled: true,
          consentMode: "subscribed_only",
          senderName: "Runtime Store",
          senderDomain: "mail.runtime-store.example.com",
          postalAddress: "100 Main St, Austin, TX 78701",
          senderAdapter: "resend",
        },
      } as const;
      await composed.core.applyProfile(
        tenantId,
        mismatchProposal,
        await composed.core.planProfile(tenantId, mismatchProposal),
        lead,
      );

      const draft = await composed.sampling.createCampaign(tenantId, {
        name: "Runtime Adapter Check",
        productIds: ["prod-s"],
        disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
        inviteDelayDays: 1,
      });
      const active = await composed.sampling.transition(tenantId, draft.id, "activate");
      await composed.sampling.enrollRecipients(tenantId, active.id, [
        { email: "runtime-buyer@example.com", productId: "prod-s" },
      ]);
      const [row] = await composed.sampling.listRecipients(tenantId, active.id);
      await composed.sampling.markShipped(tenantId, active.id, [row!.id]);
      w.clock.advance(2 * DAY);

      const deferred = await composed.sampling.dispatchDueInvites(tenantId, 10);
      expect(deferred).toMatchObject({ claimed: 1, invited: 0, failed: 0 });
      expect(mail.sent).toHaveLength(0);
    });
  });

  describe("R3: late picture upload fencing and durable deletion surviving shop redaction + worker restart", () => {
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

    it("queues durable media deletion when shop redaction finishes mid-upload and immediate delete fails, and drains it after worker restart", async () => {
      const { id: tenantId } = await w.tenant("r3-late-upload.myshopify.com");
      const storage = createInMemoryMediaStorage();
      const uploadedKeys: string[] = [];

      const csv = [
        "title,body,rating,review_date,reviewer_name,reviewer_email,product_id,picture_urls,curated",
        'Great,Loved it,5,2026-12-01 10:00:00 UTC,Ada,ada@example.com,p1,"https://pictures.example.com/1.jpg",ok',
      ].join("\n");

      const importer = createImportService({
        pool: w.pool,
        clock: w.clock,
        keyring,
        core: w.core,
        resolveProductId: ({ productId }) => productId,
      });
      await importer.importJudgemeCsv(tenantId, csv);

      const pictures = createImportPictures({
        pool: w.pool,
        clock: w.clock,
        keyring,
        resolveProductId: ({ productId }) => productId,
        media: createRemoteMediaImporter({
          putMediaBlob: async (input) => {
            uploadedKeys.push(input.storageKey);
            await storage.putMediaBlob(input);
            // Simulate shop redaction completing while the upload was in flight!
            await w.pool.query(
              `update tenant
               set uninstalled_at = $2, redact_requested_at = $2, redacted_at = $2,
                   lifecycle_generation = lifecycle_generation + 1
               where id = $1`,
              [tenantId, w.clock.now()],
            );
          },
          resolveHostIps: async () => ["93.184.216.34"],
          fetchImpl: async () => new Response(minimalJpeg(16)),
        }),
        deleteMediaBlob: async () => {
          throw new Error("object store transient 503");
        },
      });

      await expect(
        pictures.copyPictures(tenantId, { source: "judgeme_csv", payload: csv, from: 0 }),
      ).rejects.toMatchObject({
        code: "illegal_transition",
        detail: { reason: "tenant_inactive" },
      });

      expect(uploadedKeys).toHaveLength(1);
      const orphanKey = uploadedKeys[0]!;
      expect(await storage.getMediaBlob(orphanKey)).not.toBeNull();

      // Zero review_media attached, intent cleared, and 1 durable deletion outbox row queued
      // EVEN THOUGH tenant.redacted_at IS ALREADY SET!
      const mediaCount = await w.pool.query<{ n: number }>(
        "select count(*)::int as n from review_media where tenant_id = $1",
        [tenantId],
      );
      expect(mediaCount.rows[0]!.n).toBe(0);

      const outboxBefore = await w.pool.query<{ storageKey: string; doneAt: Date | null }>(
        `select storage_key as "storageKey", done_at as "doneAt"
         from media_deletion_outbox where tenant_id = $1`,
        [tenantId],
      );
      expect(outboxBefore.rows).toEqual([{ storageKey: orphanKey, doneAt: null }]);

      // Simulate full worker restart: brand-new core + worker runner with healthy object store.
      const restartedCore = createReviewCore({
        pool: w.pool,
        clock: w.clock,
        keyring,
        deleteMediaBlob: storage.deleteMediaBlob,
      });
      const restartedCro = createCheckoutCroService({
        pool: w.pool,
        clock: w.clock,
        core: restartedCore,
        tenantSecret: () => "cro-hardening-secret-32-bytes!!",
      });
      const worker = createReviewsWorkerRunner({
        pool: w.pool,
        clock: w.clock,
        core: restartedCore,
        cro: restartedCro,
        requests: null,
      });

      // Run ticks until the restarted worker reaches our tenant page and drains its cleanup.
      for (let i = 0; i < 10; i++) {
        await worker.runTick();
        if ((await storage.getMediaBlob(orphanKey)) === null) break;
      }

      expect(await storage.getMediaBlob(orphanKey)).toBeNull();
      const outboxAfter = await w.pool.query<{ open: number }>(
        `select count(*)::int as open from media_deletion_outbox
         where tenant_id = $1 and done_at is null`,
        [tenantId],
      );
      expect(outboxAfter.rows[0]!.open).toBe(0);
    });

    it("holds processTenantRedaction open while an upload intent is live and reconciles + deletes it on lease expiry", async () => {
      const { id: tenantId } = await w.tenant("r3-intent-lease.myshopify.com");
      const storage = createInMemoryMediaStorage();
      const storageKey = `${tenantId}/in-flight-crash.jpg`;

      // Reserve pre-upload intent and store bytes, then simulate crash before attach/discard.
      const reserved = await reserveMediaUploadIntent(
        { pool: w.pool, clock: w.clock },
        tenantId,
        storageKey,
      );
      expect(reserved).not.toBeNull();
      await storage.putMediaBlob({
        tenantId,
        storageKey,
        mimeType: "image/jpeg",
        bytes: minimalJpeg(14),
      });

      await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
        tenantId,
        w.clock.now(),
      ]);
      expect(await w.core.requestTenantRedaction(tenantId)).toBe(true);

      const coreWithDelete = createReviewCore({
        pool: w.pool,
        clock: w.clock,
        keyring,
        deleteMediaBlob: storage.deleteMediaBlob,
      });

      // While intent is unexpired, shop/redact must NOT mark redacted_at.
      const first = await coreWithDelete.processTenantRedaction(tenantId);
      expect(first.completed).toBe(false);
      expect(first.remainingMediaDeletes).toBe(1);
      const stillOpen = await w.pool.query<{ redactedAt: Date | null }>(
        `select redacted_at as "redactedAt" from tenant where id = $1`,
        [tenantId],
      );
      expect(stillOpen.rows[0]!.redactedAt).toBeNull();

      // Advance clock past the upload intent lease; reconciliation queues + deletes the orphan!
      w.clock.advance(MEDIA_UPLOAD_INTENT_LEASE_MS + 1000);
      const second = await coreWithDelete.processTenantRedaction(tenantId);
      expect(second.completed).toBe(true);
      expect(second.remainingMediaDeletes).toBe(0);
      expect(await storage.getMediaBlob(storageKey)).toBeNull();

      const intentCount = await w.pool.query<{ n: number }>(
        "select count(*)::int as n from media_upload_intent where tenant_id = $1",
        [tenantId],
      );
      expect(intentCount.rows[0]!.n).toBe(0);
    });

    it("refuses picture upload before storing any bytes when tenant is already inactive", async () => {
      const { id: tenantId } = await w.tenant("r3-inactive-preflight.myshopify.com");
      const stored: string[] = [];
      const csv = [
        "title,body,rating,review_date,reviewer_name,reviewer_email,product_id,picture_urls,curated",
        'Great,Loved it,5,2026-12-01 10:00:00 UTC,Ada,ada@example.com,p1,"https://pictures.example.com/2.jpg",ok',
      ].join("\n");

      await createImportService({
        pool: w.pool,
        clock: w.clock,
        keyring,
        core: w.core,
        resolveProductId: ({ productId }) => productId,
      }).importJudgemeCsv(tenantId, csv);

      await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
        tenantId,
        w.clock.now(),
      ]);

      const pictures = createImportPictures({
        pool: w.pool,
        clock: w.clock,
        keyring,
        resolveProductId: ({ productId }) => productId,
        media: createRemoteMediaImporter({
          putMediaBlob: async (input) => {
            stored.push(input.storageKey);
          },
          resolveHostIps: async () => ["93.184.216.34"],
          fetchImpl: async () => new Response(minimalJpeg(16)),
        }),
        deleteMediaBlob: async () => {},
      });

      await expect(
        pictures.copyPictures(tenantId, { source: "judgeme_csv", payload: csv, from: 0 }),
      ).rejects.toMatchObject({
        code: "illegal_transition",
        detail: { reason: "tenant_inactive" },
      });
      expect(stored).toEqual([]);
    });

    it("W1B-P2-06: import-pictures refuses to attach a review_media row after its expired upload intent was reconciled into deletion", async () => {
      const { id: tenantId } = await w.tenant("w1b-p2-06-import.myshopify.com");
      const storage = createInMemoryMediaStorage();
      const coreWithDelete = createReviewCore({
        pool: w.pool,
        clock: w.clock,
        keyring,
        deleteMediaBlob: storage.deleteMediaBlob,
      });
      const csv = [
        "title,body,rating,review_date,reviewer_name,reviewer_email,product_id,picture_urls,curated",
        'Great,Loved it,5,2026-12-01 10:00:00 UTC,Ada,ada@example.com,p1,"https://pictures.example.com/9.jpg",ok',
      ].join("\n");

      await createImportService({
        pool: w.pool,
        clock: w.clock,
        keyring,
        core: coreWithDelete,
        resolveProductId: ({ productId }) => productId,
      }).importJudgemeCsv(tenantId, csv);

      let uploadedKey = "";
      const pictures = createImportPictures({
        pool: w.pool,
        clock: w.clock,
        keyring,
        resolveProductId: ({ productId }) => productId,
        media: createRemoteMediaImporter({
          putMediaBlob: async (input) => {
            uploadedKey = input.storageKey;
            await storage.putMediaBlob(input);
            // Simulate a slow upload whose intent expires and gets reconciled + deleted BEFORE attach!
            w.clock.advance(MEDIA_UPLOAD_INTENT_LEASE_MS + 1000);
            expect(await coreWithDelete.drainPendingMediaDeletions(tenantId)).toBe(1);
          },
          resolveHostIps: async () => ["93.184.216.34"],
          fetchImpl: async () => new Response(minimalJpeg(18)),
        }),
        deleteMediaBlob: storage.deleteMediaBlob,
      });

      const report = await pictures.copyPictures(tenantId, {
        source: "judgeme_csv",
        payload: csv,
        from: 0,
      });
      expect(report).toEqual({ next: null, added: 0, refused: 0, failed: 1 });
      expect(await storage.getMediaBlob(uploadedKey)).toBeNull();

      const { rows } = await w.pool.query<{ n: number }>(
        "select count(*)::int as n from review_media where tenant_id = $1",
        [tenantId],
      );
      expect(rows[0]!.n).toBe(0);
    });

    it("W1B-P2-06: collection uploadMediaByToken aborts attachment after its expired upload intent was reconciled into deletion", async () => {
      const { id: tenantId } = await w.tenant("w1b-p2-06-collection.myshopify.com");
      const storage = createInMemoryMediaStorage();
      const coreWithDelete = createReviewCore({
        pool: w.pool,
        clock: w.clock,
        keyring,
        deleteMediaBlob: storage.deleteMediaBlob,
      });
      const requests = createRequestService({
        pool: w.pool,
        clock: w.clock,
        keyring,
        core: coreWithDelete,
        mailProvider: new CaptureMailProvider(),
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: BASE_URL,
      });
      await requests.recordOrderCreated(tenantId, {
        orderId: "ord-p2-06",
        customerId: "cust-p2-06",
        email: "p2-06@example.com",
        displayName: "Pat",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-1", productId: "prod-1", title: "Mug", imageUrl: null }],
      });
      let uploadedKey = "";
      const collection = createCollectionService({
        pool: w.pool,
        clock: w.clock,
        keyring,
        core: coreWithDelete,
        putMediaBlob: async (input) => {
          uploadedKey = input.storageKey;
          await storage.putMediaBlob(input);
          // Intent expires and worker reconciles + deletes the blob before commit runs!
          w.clock.advance(MEDIA_UPLOAD_INTENT_LEASE_MS + 1000);
          expect(await coreWithDelete.drainPendingMediaDeletions(tenantId)).toBe(1);
        },
        deleteMediaBlob: storage.deleteMediaBlob,
      });
      const link = mintCollectionLinkToken(
        keyring,
        {
          tenantId,
          requestId: randomUUID(),
          orderId: "ord-p2-06",
          boundIdentity: { customerId: "cust-p2-06", emailHmac: null },
        },
        Math.floor(w.clock.now().getTime() / 1000),
      );
      const { reviewId } = await collection.submitByToken(link, {
        productId: "prod-1",
        rating: 5,
        body: "Great product!",
      });

      await expect(
        collection.uploadMediaByToken(link, reviewId, minimalJpeg(16)),
      ).rejects.toMatchObject({
        code: "illegal_transition",
        detail: { reason: "upload_intent_expired" },
      });
      expect(await storage.getMediaBlob(uploadedKey)).toBeNull();

      const { rows } = await w.pool.query<{ n: number }>(
        "select count(*)::int as n from review_media where tenant_id = $1",
        [tenantId],
      );
      expect(rows[0]!.n).toBe(0);
    });
  });

  describe("R5: migration 0041 normalizes tab/CR/LF-prefixed legacy review.language values cleanly", () => {
    it("normalizes all whitespace variants and validates review_language_iso639_1 with zero invalid rows", async () => {
      const dbName = `r5_lang_${randomBytes(6).toString("hex")}`;
      const admin = new pg.Client({ connectionString: adminUrl });
      await admin.connect();
      await admin.query(`create database ${dbName}`);
      await admin.end();

      const url = new URL(adminUrl);
      url.pathname = `/${dbName}`;
      const tempPool = new pg.Pool({ connectionString: url.toString(), max: 2 });
      let dropping = false;
      tempPool.on("error", (err: Error & { code?: string }) => {
        if (dropping && err.code === "57P01") return;
        throw err;
      });

      try {
        // Apply migrations 0001..0040 to simulate a pre-0041 database.
        const files = readdirSync(MIGRATIONS_DIR)
          .filter((file) => file.endsWith(".sql") && file !== "schema.sql")
          .toSorted();
        const pre0041 = files.filter((file) => file < "0041_");
        expect(pre0041.at(-1)).toMatch(/^0040_/);

        const client = await tempPool.connect();
        try {
          await client.query(
            "create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())",
          );
          for (const file of pre0041) {
            const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
            await client.query("begin");
            await client.query(sql);
            await client.query("insert into schema_migrations (name) values ($1)", [file]);
            await client.query("commit");
          }
        } finally {
          client.release();
        }

        // Seed a tenant and legacy reviews with tab/CRLF/space-padded & invalid language strings.
        const { rows: tRows } = await tempPool.query<{ id: string }>(
          `insert into tenant (host, shop_key, public_key, created_at)
           values ('shopify', 'r5-legacy.myshopify.com', 'pk_r5_legacy_123456', now())
           returning id`,
        );
        const tenantId = tRows[0]!.id;

        const cases: readonly { label: string; raw: string | null; expected: string | null }[] = [
          { label: "leading-tab", raw: "\ten-US", expected: "en" },
          { label: "crlf-and-tab", raw: "\r\nFR_ca\t", expected: "fr" },
          { label: "spaces", raw: "  pt-BR  ", expected: "pt" },
          { label: "tab-invalid", raw: "\t\nnot-a-lang", expected: null },
          { label: "clean", raw: "es", expected: "es" },
          { label: "null", raw: null, expected: null },
        ];

        const seededIds: { label: string; id: string; expected: string | null }[] = [];
        await withTransaction(tempPool, async (db) => {
          // The pre-0041 policies read the legacy setting.
          await db.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
          for (const entry of cases) {
            const { rows } = await db.query<{ id: string }>(
              `insert into review (
                 tenant_id, subject_kind, product_id, language, source, collection_method,
                 app_verification_status, verification_method, incentive, affiliation, state,
                 current_revision, submitted_at, created_at, updated_at)
               values (
                 $1, 'product', 'prod-1', $2, 'onsite', 'unsolicited',
                 'unverified', 'none', '{}'::jsonb, 'none', 'pending',
                 1, now(), now(), now())
               returning id`,
              [tenantId, entry.raw],
            );
            seededIds.push({ label: entry.label, id: rows[0]!.id, expected: entry.expected });
          }
        });

        // Check every pending migration against the pre-0041 installation.
        const { applied } = await migrate(tempPool);
        expect(applied[0]).toBe("0041_w2a_review_translations.sql");
        expect(applied).toEqual(files.slice(pre0041.length));
        expect(applied).toContain("0055_restrict_historical_answers.sql");
        expect(applied).toContain("0056_import_reply_restrictions.sql");

        // Verify normalized values AND that updating every seeded row passes the CHECK constraint.
        await withTenantTransaction(tempPool, tenantId, async (db) => {
          for (const entry of seededIds) {
            const { rows } = await db.query<{ language: string | null }>(
              "select language from review where tenant_id = $1 and id = $2",
              [tenantId, entry.id],
            );
            expect(rows[0]?.language, entry.label).toBe(entry.expected);
            await db.query(
              "update review set updated_at = now() where tenant_id = $1 and id = $2",
              [tenantId, entry.id],
            );
          }
        });

        // Full table constraint validation must pass with zero invalid rows!
        await tempPool.query(
          "alter table public.review validate constraint review_language_iso639_1",
        );
      } finally {
        dropping = true;
        await tempPool.end();
        const cleanup = new pg.Client({ connectionString: adminUrl });
        await cleanup.connect();
        await cleanup.query(`drop database if exists ${dbName} with (force)`);
        await cleanup.end();
      }
    }, 120_000);
  });

  describe("0045 tables: two-tenant reviews_app forced RLS and CRUD privileges", () => {
    it("enforces grants and strict tenant isolation on customer_redaction_job and media_upload_intent", async () => {
      for (const table of ["customer_redaction_job", "media_upload_intent"] as const) {
        for (const priv of ["select", "insert", "update", "delete"] as const) {
          const { rows } = await w.pool.query<{ ok: boolean }>(
            "select has_table_privilege('reviews_app', $1, $2) as ok",
            [`public.${table}`, priv],
          );
          expect(rows[0]?.ok, `${table} ${priv}`).toBe(true);
        }
        const { rows: trunc } = await w.pool.query<{ ok: boolean }>(
          "select has_table_privilege('reviews_app', $1, 'truncate') as ok",
          [`public.${table}`],
        );
        expect(trunc[0]?.ok, `${table} truncate`).toBe(false);

        const { rows: rls } = await w.pool.query<{ rls: boolean; forced: boolean }>(
          `select relrowsecurity as rls, relforcerowsecurity as forced
           from pg_class where relname = $1 and relnamespace = 'public'::regnamespace`,
          [table],
        );
        expect(rls[0], table).toEqual({ rls: true, forced: true });
      }

      const tenantA = await w.tenant("rls-a.myshopify.com");
      const tenantB = await w.tenant("rls-b.myshopify.com");
      const jobIdA = randomUUID();
      const keyA = `${tenantA.id}/isolated.jpg`;

      await withTenantTransaction(appPool, tenantA.id, async (db) => {
        await db.query(
          `insert into customer_redaction_job (id, tenant_id, customer_id, created_at, updated_at)
           values ($1, $2, 'cust-a', now(), now())`,
          [jobIdA, tenantA.id],
        );
        await db.query(
          `insert into media_upload_intent (tenant_id, storage_key, lifecycle_generation, created_at, expires_at)
           values ($1, $2, 1, now(), now() + interval '5 minutes')`,
          [tenantA.id, keyA],
        );
      });

      // Tenant B via reviews_app cannot see, update, or delete Tenant A's rows.
      await withTenantTransaction(appPool, tenantB.id, async (db) => {
        const jobs = await db.query("select id from customer_redaction_job");
        expect(jobs.rows).toEqual([]);
        const delJob = await db.query("delete from customer_redaction_job where id = $1", [jobIdA]);
        expect(delJob.rowCount).toBe(0);

        const intents = await db.query("select storage_key from media_upload_intent");
        expect(intents.rows).toEqual([]);
        const delIntent = await db.query("delete from media_upload_intent where storage_key = $1", [
          keyA,
        ]);
        expect(delIntent.rowCount).toBe(0);
      });

      // Tenant A still sees its own rows cleanly.
      await withTenantTransaction(appPool, tenantA.id, async (db) => {
        const jobs = await db.query<{ id: string }>("select id from customer_redaction_job");
        expect(jobs.rows.map((r) => r.id)).toContain(jobIdA);
        const intents = await db.query<{ key: string }>(
          `select storage_key as key from media_upload_intent where storage_key = $1`,
          [keyA],
        );
        expect(intents.rows).toEqual([{ key: keyA }]);
      });
    });
  });
});
