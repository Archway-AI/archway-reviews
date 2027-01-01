import { CaptureMailProvider, deriveWorkspaceEmailHmac } from "@archwayai/sender-port";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkRepoHygiene } from "../../scripts/check-boundaries.ts";
import { HELPDESK_FTC_REMINDER } from "../../src/domain/ecosystem-integrations.ts";
import { derivedKeyring, encryptTenantText } from "../../src/domain/keyring.ts";
import { verifyOutboundWebhookSignature } from "../../src/domain/outbound-webhooks.ts";
import {
  createIntegrationDeliveryService,
  type IntegrationDeliveryService,
  type IntegrationEventInput,
} from "../../src/service/integration-delivery.ts";
import type { DeliveryHandler } from "../../src/service/integration-handlers.ts";
import { klaviyoEventHandler } from "../../src/service/klaviyo-sync.ts";
import type { PinnedHttpsRequest } from "../../src/service/pinned-https.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createReviewsWorkerRunner } from "../../src/service/worker-runner.ts";
import { upsertRequestOrder } from "../../src/store/requests.ts";
import {
  MINUTE,
  agent,
  createWorld,
  lead,
  moderator,
  reviewInput,
  type World,
} from "../support/world.ts";

const PUBLIC_IP = "93.184.216.34";
const DNS_FAILURE = "dns-failure";
const SENDER_SECRET = "w2c-test-sender-hmac";
const KLAVIYO_KEY = "klaviyo-test-key-0001";
const ZENDESK_TOKEN = "zendesk-test-token-0001";
const GORGIAS_KEY = "gorgias-test-key-0001";
const HELPDESK_SECRET = "archway-helpdesk-test-secret-0001";
const CREDENTIALS = [KLAVIYO_KEY, ZENDESK_TOKEN, GORGIAS_KEY, HELPDESK_SECRET];
const BUYER = "sam@example.com";
const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

type Respond = (req: PinnedHttpsRequest) => Promise<{ status: number }>;

const bodyOf = (req: PinnedHttpsRequest) => JSON.parse(req.body) as Record<string, any>;

const publishedEvent = (
  reviewId: string,
): Extract<IntegrationEventInput, { kind: "review.published" }> => ({
  kind: "review.published",
  reviewId,
  decisionId: `decision-${reviewId}`,
  productId: "prod-1",
  verifiedBuyer: true,
  incentiveDisclosed: false,
  hasMedia: false,
});

function checkRequests(reviewId: string, requests: PinnedHttpsRequest[]) {
  expect(requests).toHaveLength(3);
  for (const request of requests) {
    expect(request.method ?? "POST").toBe("POST");
    expect(request.body).toContain(reviewId);
  }
  const requestFor = (host: string) => requests.find((req) => req.url.hostname === host)!;
  const event = requestFor("a.klaviyo.com");
  expect(event.body).not.toMatch(/rating|Secret title|tea warm/i);
  expect(bodyOf(event).data.attributes.properties.review_id).toBe(reviewId);
  expect(bodyOf(requestFor("acme.zendesk.com")).ticket.comment.public).toBe(false);
  expect(bodyOf(requestFor("acme.gorgias.com")).messages).toMatchObject([
    { channel: "internal-note", from_agent: true },
  ]);
}

describe("W2-C integration delivery engine", () => {
  let w: World;
  let svc: IntegrationDeliveryService;
  const sent: PinnedHttpsRequest[] = [];
  const dns = new Map<string, readonly string[]>();
  let respond: Respond = async () => ({ status: 202 });

  beforeAll(async () => {
    w = await createWorld();
    svc = createIntegrationDeliveryService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      senderHmacSecret: SENDER_SECRET,
      studioBaseUrl: "https://studio.example.com",
      resolveHostIps: async (host) => {
        const ips = dns.get(host);
        if (ips?.[0] === DNS_FAILURE) throw new Error("queryA ESERVFAIL");
        return ips ?? [PUBLIC_IP];
      },
      transportImpl: async (req) => {
        sent.push(req);
        return respond(req);
      },
    });
  });
  afterAll(() => w.close());

  function reset(next: Respond = async () => ({ status: 202 })) {
    sent.length = 0;
    respond = next;
  }

  let commerceShops = 0;
  async function buyerTenant(host: "shopify" | "commerce" = "shopify") {
    const tenant =
      host === "shopify"
        ? await w.tenant()
        : await w.core.createTenant({
            host,
            shopKey: `capture-commerce-${++commerceShops}.example.com`,
          });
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

  async function published(tenantId: string, rating = 4, body = "Keeps my tea warm for an hour.") {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({ content: { title: "Secret title", body, rating } }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${reviewId}`);
    return reviewId;
  }

  async function addAttribute(tenantId: string, reviewId: string, label: string, value: string) {
    await w.pool.query(
      `insert into review_attribute
         (tenant_id, review_id, attribute_key, attribute_label, value_text, created_at)
       values ($1, $2, $3, $4, $5, $6)`,
      [tenantId, reviewId, label.toLowerCase().replace(/\W+/g, "_"), label, value, w.clock.now()],
    );
  }

  const klaviyo = (tenantId: string, sync = true, credential: string | null = KLAVIYO_KEY) =>
    svc.saveConnector(
      tenantId,
      "klaviyo",
      { enabled: true, settings: { syncProfileAttributes: sync }, credential },
      lead,
    );

  async function rows(tenantId: string) {
    const { rows: found } = await w.pool.query<{
      action: string;
      kind: string;
      status: string;
      attempts: number;
      lastError: string | null;
      lastStatusCode: number | null;
      nextAttemptAt: Date;
      payload: Record<string, unknown>;
      sealedEmail: string | null;
    }>(
      `select action, connector_kind as kind, status, attempts, last_error as "lastError",
         last_status_code as "lastStatusCode", next_attempt_at as "nextAttemptAt",
         payload_json as payload, subject_email_enc as "sealedEmail"
       from integration_delivery where tenant_id = $1 order by action, connector_kind`,
      [tenantId],
    );
    return found;
  }

  describe("connector admin", () => {
    it("seals the credential, never returns it, and keeps, clears or replaces it on save", async () => {
      const tenantId = await w.tenant().then((t) => t.id);
      const saved = await klaviyo(tenantId);
      expect(saved).toMatchObject({
        kind: "klaviyo",
        enabled: true,
        settings: { syncProfileAttributes: true },
        credentialSet: true,
        credentialSecretRef: null,
      });
      expect(typeof saved.updatedAt).toBe("string");
      expect(JSON.stringify(saved)).not.toContain(KLAVIYO_KEY);
      const { rows: stored } = await w.pool.query<{ enc: string }>(
        "select credential_enc as enc from integration_connector where tenant_id = $1",
        [tenantId],
      );
      expect(stored[0]!.enc).not.toContain(KLAVIYO_KEY);

      const kept = await svc.saveConnector(
        tenantId,
        "klaviyo",
        { enabled: false, settings: { syncProfileAttributes: false } },
        lead,
      );
      expect(kept).toMatchObject({ enabled: false, credentialSet: true });
      const cleared = await klaviyo(tenantId, false, null);
      expect(cleared.credentialSet).toBe(false);
      expect(await svc.listConnectors(tenantId, moderator)).toEqual([cleared]);
    });

    it("refuses unknown body keys, a bad credential, a non-lead and a non-person", async () => {
      const tenantId = await w.tenant().then((t) => t.id);
      const body = { enabled: true, settings: { syncProfileAttributes: true } };
      await expect(
        svc.saveConnector(tenantId, "klaviyo", { ...body, extra: 1 }, lead),
      ).rejects.toMatchObject({ code: "invalid_command", detail: { field: "extra" } });
      await expect(
        svc.saveConnector(tenantId, "klaviyo", { ...body, credential: " padded " }, lead),
      ).rejects.toMatchObject({ code: "invalid_command", detail: { field: "credential" } });
      await expect(svc.saveConnector(tenantId, "klaviyo", body, moderator)).rejects.toMatchObject({
        code: "actor_not_allowed",
      });
      await expect(svc.saveConnector(tenantId, "nope", body, lead)).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(svc.listConnectors(tenantId, agent)).rejects.toMatchObject({
        code: "actor_not_allowed",
      });
      await expect(svc.deleteConnector(tenantId, "zendesk", lead)).rejects.toMatchObject({
        code: "not_found",
      });
    });

    it("tests a connection with one GET and reports a fixed error code", async () => {
      const tenantId = await w.tenant().then((t) => t.id);
      expect(await svc.testConnection(tenantId, "klaviyo", lead)).toEqual({
        ok: false,
        statusCode: null,
        error: "not_configured",
        shadow: false,
      });
      await klaviyo(tenantId);
      reset(async () => ({ status: 200 }));
      expect(await svc.testConnection(tenantId, "klaviyo", lead)).toEqual({
        ok: true,
        statusCode: 200,
        error: null,
        shadow: false,
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ method: "GET", body: "" });
      expect(sent[0]!.url.href).toBe("https://a.klaviyo.com/api/accounts/");
      reset(async () => ({ status: 401 }));
      expect(await svc.testConnection(tenantId, "klaviyo", lead)).toMatchObject({
        ok: false,
        statusCode: 401,
        error: "http_401",
      });
    });

    it("saves a Smile.io connector with no webhook address and sends no connection test", async () => {
      const tenantId = await w.tenant().then((t) => t.id);
      const saved = await svc.saveConnector(
        tenantId,
        "loyalty",
        {
          enabled: true,
          settings: { provider: "smile" },
          credential: 'archway-native:v1:{"apiKey":"smile-test-key"}',
        },
        lead,
      );
      expect(saved.settings).toEqual({ provider: "smile", endpointUrl: null });
      reset(async () => ({ status: 200 }));
      expect(await svc.testConnection(tenantId, "loyalty", lead)).toEqual({
        ok: false,
        statusCode: null,
        error: "endpoint_missing",
        shadow: false,
      });
      expect(sent).toHaveLength(0);
      await expect(
        svc.saveConnector(
          tenantId,
          "loyalty",
          { enabled: true, settings: { provider: "custom" } },
          lead,
        ),
      ).rejects.toMatchObject({
        code: "invalid_command",
        detail: { field: "settings.endpointUrl" },
      });
    });
  });

  describe("dispatch", () => {
    it("delivers the Klaviyo event and profile import without a rating, title or body", async () => {
      const tenantId = await buyerTenant();
      await klaviyo(tenantId);
      const reviewId = await published(tenantId, 1, "Leaked tea all over my desk.");
      await addAttribute(tenantId, reviewId, "Skin Type", "Dry");
      expect(await svc.enqueueForEvent(tenantId, publishedEvent(reviewId))).toEqual({
        enqueued: 2,
      });
      reset();
      expect(await svc.dispatchDue(tenantId)).toEqual({
        claimed: 2,
        delivered: 2,
        retried: 0,
        skipped: 0,
        deadLettered: 0,
      });
      const event = sent.find((req) => req.url.pathname === "/api/events/")!;
      const profile = sent.find((req) => req.url.pathname === "/api/profile-import/")!;
      expect(event.headers.authorization).toBe(`Klaviyo-API-Key ${KLAVIYO_KEY}`);
      const attributes = bodyOf(event).data.attributes;
      expect(attributes.profile.data.attributes.email).toBe(BUYER);
      expect(attributes.metric.data.attributes.name).toBe("Published Product Review");
      expect(attributes.properties).toEqual({
        "Skin Type": "Dry",
        review_id: reviewId,
        product_id: "prod-1",
        verified_buyer: true,
        incentive_disclosed: false,
        has_media: false,
        source: "Archway Reviews",
      });
      for (const req of sent) {
        expect(req.body).not.toMatch(/rating/i);
        expect(req.body).not.toContain("Secret title");
        expect(req.body).not.toContain("Leaked tea");
      }
      expect(bodyOf(profile).data.attributes).toEqual({
        email: BUYER,
        properties: { "Skin Type": "Dry" },
      });
      expect((await rows(tenantId)).map((row) => row.status)).toEqual(["delivered", "delivered"]);
    });

    it("skips a suppressed address and a review with no attributes", async () => {
      const tenantId = await buyerTenant();
      await klaviyo(tenantId);
      const reviewId = await published(tenantId);
      await svc.enqueueForEvent(tenantId, publishedEvent(reviewId));
      await w.pool.query(
        `insert into mail_suppression_v2
           (tenant_id, email_hmac, reason, severity, source, suppressed_at)
         values ($1, $2, 'unsubscribed', 1, 'test', $3)`,
        [tenantId, deriveWorkspaceEmailHmac(SENDER_SECRET, tenantId, BUYER), w.clock.now()],
      );
      reset();
      expect(await svc.dispatchDue(tenantId)).toMatchObject({ skipped: 2, delivered: 0 });
      expect(sent).toHaveLength(0);
      expect((await rows(tenantId)).map((row) => row.lastError)).toEqual([
        "suppressed",
        "suppressed",
      ]);
    });

    it("observes Retry-After for a connector and respects disconnection during the wait", async () => {
      const tenantId = await buyerTenant();
      await klaviyo(tenantId, false);
      await svc.enqueueForEvent(tenantId, publishedEvent(await published(tenantId)));
      const retryAt = w.clock.now().getTime() + 3 * MINUTE;
      reset(async () => ({ status: 503, retryAfter: { atMs: retryAt } }));
      expect(await svc.dispatchDue(tenantId)).toMatchObject({ claimed: 1, retried: 1 });
      w.clock.advance(3 * MINUTE - 1);
      expect(await svc.dispatchDue(tenantId)).toMatchObject({ claimed: 0 });
      await svc.saveConnector(
        tenantId,
        "klaviyo",
        { enabled: false, settings: { syncProfileAttributes: false } },
        lead,
      );
      w.clock.advance(1);
      expect(await svc.dispatchDue(tenantId)).toMatchObject({
        claimed: 1,
        skipped: 1,
        delivered: 0,
      });
      expect(sent).toHaveLength(1);
      expect(await rows(tenantId)).toMatchObject([
        { status: "skipped", lastError: "connector_disabled" },
      ]);
    });

    it("retries a 503 with backoff and dead-letters a 401 at once", async () => {
      const tenantId = await buyerTenant();
      await klaviyo(tenantId, false);
      const first = await published(tenantId);
      await svc.enqueueForEvent(tenantId, publishedEvent(first));
      reset(async () => ({ status: 503 }));
      const startedAt = w.clock.now();
      expect(await svc.dispatchDue(tenantId)).toMatchObject({ claimed: 1, retried: 1 });
      const [retried] = await rows(tenantId);
      expect(retried).toMatchObject({
        status: "pending",
        attempts: 1,
        lastStatusCode: 503,
        lastError: "http_503",
      });
      expect(retried!.nextAttemptAt.getTime()).toBe(startedAt.getTime() + MINUTE);
      expect(await svc.dispatchDue(tenantId)).toMatchObject({ claimed: 0 });

      w.clock.advance(MINUTE + 1);
      reset(async () => ({ status: 401 }));
      expect(await svc.dispatchDue(tenantId)).toMatchObject({ claimed: 1, deadLettered: 1 });
      expect((await rows(tenantId))[0]).toMatchObject({
        status: "dead_letter",
        attempts: 2,
        lastError: "http_401",
      });
    });

    it("skips a disabled connector and a missing credential", async () => {
      const tenantId = await buyerTenant();
      await klaviyo(tenantId, false);
      await svc.enqueueForEvent(tenantId, publishedEvent(await published(tenantId)));
      await svc.saveConnector(
        tenantId,
        "klaviyo",
        { enabled: false, settings: { syncProfileAttributes: false } },
        lead,
      );
      reset();
      expect(await svc.dispatchDue(tenantId)).toMatchObject({ skipped: 1 });
      expect((await rows(tenantId))[0]!.lastError).toBe("connector_disabled");

      const other = await buyerTenant();
      await klaviyo(other, false, null);
      await svc.enqueueForEvent(other, publishedEvent(await published(other)));
      expect(await svc.dispatchDue(other)).toMatchObject({ skipped: 1 });
      expect((await rows(other))[0]!.lastError).toBe("credential_missing");
      expect(sent).toHaveLength(0);
    });

    it("refuses a private DNS answer before the transport is called", async () => {
      const tenantId = await buyerTenant();
      await klaviyo(tenantId, false);
      await svc.enqueueForEvent(tenantId, publishedEvent(await published(tenantId)));
      dns.set("a.klaviyo.com", ["10.0.0.5"]);
      reset();
      try {
        expect(await svc.dispatchDue(tenantId)).toMatchObject({ deadLettered: 1 });
      } finally {
        dns.delete("a.klaviyo.com");
      }
      expect(sent).toHaveLength(0);
      expect((await rows(tenantId))[0]).toMatchObject({
        status: "dead_letter",
        lastError: "ssrf_rejected:private_ip",
      });
    });

    it("retries a DNS failure with backoff instead of dead-lettering it", async () => {
      const tenantId = await buyerTenant();
      await klaviyo(tenantId, false);
      await svc.enqueueForEvent(tenantId, publishedEvent(await published(tenantId)));
      dns.set("a.klaviyo.com", [DNS_FAILURE]);
      reset();
      try {
        expect(await svc.dispatchDue(tenantId)).toMatchObject({ claimed: 1, retried: 1 });
      } finally {
        dns.delete("a.klaviyo.com");
      }
      expect(sent).toHaveLength(0);
      expect((await rows(tenantId))[0]).toMatchObject({
        status: "pending",
        attempts: 1,
        lastError: "network_error",
      });
      w.clock.advance(MINUTE + 1);
      expect(await svc.dispatchDue(tenantId)).toMatchObject({ claimed: 1, delivered: 1 });
    });

    it("records in shadow mode and never calls the real transport", async () => {
      const lines: string[] = [];
      const shadow = createIntegrationDeliveryService({
        pool: w.pool,
        clock: w.clock,
        keyring,
        senderHmacSecret: SENDER_SECRET,
        shadowMode: true,
        shadowLog: (line) => lines.push(line),
        resolveHostIps: async () => ["10.0.0.5"],
        transportImpl: async () => {
          throw new Error("the real transport must not run in shadow mode");
        },
      });
      const tenantId = await buyerTenant();
      await klaviyo(tenantId, false);
      await shadow.enqueueForEvent(tenantId, publishedEvent(await published(tenantId)));
      expect(await shadow.dispatchDue(tenantId)).toMatchObject({ delivered: 1 });
      expect(await shadow.testConnection(tenantId, "klaviyo", lead)).toMatchObject({
        ok: true,
        shadow: true,
      });
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[0]!)).toMatchObject({
        action: "ecosystem_integration",
        intendedUrl: "https://a.klaviyo.com/api/events/",
        method: "POST",
      });
      expect(JSON.parse(lines[1]!)).toMatchObject({ method: "GET", bodyBytes: 0 });
      for (const line of lines) {
        expect(line).not.toContain(KLAVIYO_KEY);
        expect(line).not.toContain(BUYER);
      }
    });

    it("syncs a question with the sealed address and wipes it after delivery", async () => {
      const tenantId = await w.tenant().then((t) => t.id);
      await klaviyo(tenantId, false);
      await svc.saveConnector(
        tenantId,
        "zendesk",
        {
          enabled: true,
          settings: {
            triggerOn: "new_question",
            subdomain: "acme",
            apiUserEmail: "agent@acme.test",
          },
          credential: ZENDESK_TOKEN,
        },
        lead,
      );
      const { rows: inserted } = await w.pool.query<{ id: string }>(
        `insert into product_question (tenant_id, product_id, body, state, submitted_at)
         values ($1, 'prod-1', 'Is it dishwasher safe?', 'pending', $2) returning id`,
        [tenantId, w.clock.now()],
      );
      const questionId = inserted[0]!.id;
      await svc.enqueueForEvent(tenantId, {
        kind: "question.submitted",
        questionId,
        productId: "prod-1",
        email: "asker@example.com",
      });
      const queued = await rows(tenantId);
      expect(queued.map((row) => [row.action, row.sealedEmail !== null])).toEqual([
        ["helpdesk.ticket", true],
        ["klaviyo.event", true],
      ]);
      for (const row of queued) expect(row.sealedEmail).not.toContain("asker@example.com");

      reset();
      expect(await svc.dispatchDue(tenantId)).toMatchObject({ delivered: 2 });
      const event = sent.find((req) => req.url.hostname === "a.klaviyo.com")!;
      expect(bodyOf(event).data.attributes.profile.data.attributes.email).toBe("asker@example.com");
      expect(bodyOf(event).data.attributes.properties).toEqual({
        question_id: questionId,
        product_id: "prod-1",
        source: "Archway Reviews",
      });
      expect(event.body).not.toContain("dishwasher");
      const ticket = bodyOf(sent.find((req) => req.url.hostname === "acme.zendesk.com")!);
      expect(ticket.ticket.subject).toBe("New product question: product prod-1");
      expect(ticket.ticket.requester).toEqual({ email: "asker@example.com" });
      expect((await rows(tenantId)).every((row) => row.sealedEmail === null)).toBe(true);
    });
  });

  describe("connector lifecycle", () => {
    const connectors = {
      klaviyo: { settings: { syncProfileAttributes: false }, credential: KLAVIYO_KEY },
      gorgias: {
        settings: { triggerOn: "all_published", account: "acme", apiUserEmail: "agent@acme.test" },
        credential: GORGIAS_KEY,
      },
      zendesk: {
        settings: {
          triggerOn: "all_published",
          subdomain: "acme",
          apiUserEmail: "agent@acme.test",
        },
        credential: ZENDESK_TOKEN,
      },
    };

    async function connect(tenantId: string) {
      for (const [kind, config] of Object.entries(connectors)) {
        await svc.saveConnector(tenantId, kind, { enabled: true, ...config }, lead);
      }
    }

    it.each(["shopify", "commerce"] as const)(
      "retries %s captures once while a sibling shop disconnects and reconnects",
      async (host) => {
        const active = await buyerTenant(host);
        const sibling = await buyerTenant(host === "shopify" ? "commerce" : "shopify");
        const event = publishedEvent(await published(active, 1));
        const other = publishedEvent(await published(sibling, 5));
        reset(async () => ({ status: 429, retryAfter: { seconds: 120 } }));
        for (const [tenantId, input] of [
          [active, event],
          [sibling, other],
        ] as const) {
          await connect(tenantId);
          expect(await svc.enqueueForEvent(tenantId, input)).toEqual({ enqueued: 3 });
          expect(await svc.enqueueForEvent(tenantId, input)).toEqual({ enqueued: 0 });
          expect(await svc.dispatchDue(tenantId)).toMatchObject({ claimed: 3, retried: 3 });
          checkRequests(input.reviewId, sent.slice(-3));
        }
        expect(sent).toHaveLength(6);
        for (const kind of Object.keys(connectors)) {
          await svc.deleteConnector(sibling, kind, lead);
        }
        expect(await rows(sibling)).toEqual([]);
        await connect(sibling);
        w.clock.advance(2 * MINUTE - 1);
        expect(await svc.dispatchDue(active)).toMatchObject({ claimed: 0 });
        w.clock.advance(1);
        expect(await svc.dispatchDue(sibling)).toMatchObject({ claimed: 0 });
        expect(sent).toHaveLength(6);
        const first = sent.slice(0, 3);
        reset();
        expect(await svc.dispatchDue(active)).toMatchObject({ claimed: 3, delivered: 3 });
        expect(await svc.enqueueForEvent(active, event)).toEqual({ enqueued: 0 });
        expect(await svc.dispatchDue(active)).toMatchObject({ claimed: 0 });
        checkRequests(event.reviewId, sent);
        for (const request of sent) {
          expect(request.body).toBe(first.find((req) => req.url.href === request.url.href)?.body);
        }
        expect((await rows(active)).map((row) => [row.status, row.attempts])).toEqual([
          ["delivered", 2],
          ["delivered", 2],
          ["delivered", 2],
        ]);
      },
    );
  });

  describe("helpdesk routing", () => {
    async function helpdeskTenant() {
      const tenantId = await buyerTenant();
      await svc.saveConnector(
        tenantId,
        "zendesk",
        {
          enabled: true,
          settings: {
            triggerOn: "low_rating_published",
            subdomain: "acme",
            apiUserEmail: "agent@acme.test",
          },
          credential: ZENDESK_TOKEN,
        },
        lead,
      );
      await svc.saveConnector(
        tenantId,
        "gorgias",
        {
          enabled: true,
          settings: {
            triggerOn: "all_published",
            account: "acme",
            apiUserEmail: "agent@acme.test",
          },
          credential: GORGIAS_KEY,
        },
        lead,
      );
      await svc.saveConnector(
        tenantId,
        "archway_helpdesk",
        {
          enabled: true,
          settings: { triggerOn: "all_published", endpointUrl: "https://help.example.com/hook" },
          credential: HELPDESK_SECRET,
        },
        lead,
      );
      return tenantId;
    }

    it("opens Zendesk, Gorgias and Archway tickets for a published low rating", async () => {
      const tenantId = await helpdeskTenant();
      const reviewId = await published(tenantId, 1, `Arrived cracked. Write to ${BUYER} please.`);
      await svc.enqueueForEvent(tenantId, publishedEvent(reviewId));
      reset();
      expect(await svc.dispatchDue(tenantId)).toMatchObject({ claimed: 3, delivered: 3 });
      const studioUrl = `https://studio.example.com/reviews?tab=published&review=${reviewId}`;

      const zendesk = sent.find((req) => req.url.hostname === "acme.zendesk.com")!;
      expect(zendesk.url.pathname).toBe("/api/v2/tickets.json");
      expect(zendesk.headers.authorization).toBe(
        `Basic ${Buffer.from(`agent@acme.test/token:${ZENDESK_TOKEN}`).toString("base64")}`,
      );
      const zTicket = bodyOf(zendesk).ticket;
      expect(zTicket).toMatchObject({
        subject: "Review follow-up: product prod-1",
        comment: { public: false },
        tags: ["archway_reviews", "review_follow_up"],
        requester: { email: BUYER },
      });
      expect(zTicket.comment.body).toContain("Rating: 1/5");
      expect(zTicket.comment.body).toContain("Order ID: order-1");
      expect(zTicket.comment.body).toContain("Arrived cracked. Write to [redacted] please.");
      expect(zTicket.comment.body).toContain(studioUrl);
      expect(zTicket.comment.body).toContain(HELPDESK_FTC_REMINDER);

      const gorgias = sent.find((req) => req.url.hostname === "acme.gorgias.com")!;
      expect(gorgias.url.pathname).toBe("/api/tickets");
      expect(gorgias.headers.authorization).toBe(
        `Basic ${Buffer.from(`agent@acme.test:${GORGIAS_KEY}`).toString("base64")}`,
      );
      const gTicket = bodyOf(gorgias);
      expect(gTicket).toMatchObject({
        channel: "api",
        via: "api",
        subject: "Review follow-up: product prod-1",
        customer: { email: BUYER },
        tags: [{ name: "archway-reviews" }],
      });
      expect(gTicket.messages[0].body_text).toContain(HELPDESK_FTC_REMINDER);

      const archway = sent.find((req) => req.url.hostname === "help.example.com")!;
      expect(archway.headers).toMatchObject({
        "user-agent": "ArchwayReviews-Helpdesk/1",
        "x-archway-topic": "helpdesk.ticket",
        "x-archway-event-id": `ticket:review.published:${reviewId}`,
      });
      expect(
        verifyOutboundWebhookSignature({
          secret: HELPDESK_SECRET,
          timestampSec: Number(archway.headers["x-archway-timestamp"]),
          eventId: archway.headers["x-archway-event-id"]!,
          topic: "helpdesk.ticket",
          rawBody: archway.body,
          signature: archway.headers["x-archway-signature"]!,
          nowSec: Math.floor(w.clock.now().getTime() / 1000),
        }),
      ).toBe(true);
      expect(bodyOf(archway)).toMatchObject({
        type: "review_follow_up",
        ticket: {
          orderId: "order-1",
          productId: "prod-1",
          reviewId,
          studioUrl,
          ftcReminder: HELPDESK_FTC_REMINDER,
        },
        requester: { email: BUYER },
      });
    });

    it("skips a review unpublished or erased before the send", async () => {
      const tenantId = await helpdeskTenant();
      const unpublished = await published(tenantId, 5);
      const erased = await published(tenantId, 5);
      await svc.enqueueForEvent(tenantId, publishedEvent(unpublished));
      await svc.enqueueForEvent(tenantId, publishedEvent(erased));
      await w.decide(
        tenantId,
        unpublished,
        { action: "unpublish", reason: "confidential", evidence: { kind: "span", quote: "tea" } },
        lead,
        `u-${unpublished}`,
      );
      await w.core.eraseReview(tenantId, erased);
      reset();
      // The erase itself already stopped the erased review's two rows, so only the unpublished
      // review's two rows are left to claim.
      expect(await svc.dispatchDue(tenantId)).toMatchObject({ claimed: 2, skipped: 2 });
      expect(sent).toHaveLength(0);
      const { rows: reasons } = await w.pool.query<{ reviewId: string; lastError: string }>(
        `select review_id as "reviewId", last_error as "lastError" from integration_delivery
         where tenant_id = $1`,
        [tenantId],
      );
      for (const row of reasons) {
        expect(row.lastError).toBe(row.reviewId === erased ? "erased" : "not_published");
      }
    });
  });

  describe("FTC non-gating", () => {
    it("plans no helpdesk row for a submitted review", async () => {
      const tenantId = await buyerTenant();
      await svc.saveConnector(
        tenantId,
        "archway_helpdesk",
        {
          enabled: true,
          settings: { triggerOn: "all_published", endpointUrl: "https://help.example.com/hook" },
          credential: HELPDESK_SECRET,
        },
        lead,
      );
      const { reviewId } = await w.core.submitReview(tenantId, reviewInput());
      expect(
        await svc.enqueueForEvent(tenantId, {
          kind: "review.submitted",
          reviewId,
          productId: "prod-1",
          verifiedBuyer: false,
          incentiveDisclosed: false,
        }),
      ).toEqual({ enqueued: 0 });
    });

    it("publishes while a helpdesk send hangs, and a failing send leaves the review published", async () => {
      const tenantId = await buyerTenant();
      await svc.saveConnector(
        tenantId,
        "archway_helpdesk",
        {
          enabled: true,
          settings: { triggerOn: "all_published", endpointUrl: "https://help.example.com/hook" },
          credential: HELPDESK_SECRET,
        },
        lead,
      );
      const first = await published(tenantId, 2);
      await svc.enqueueForEvent(tenantId, publishedEvent(first));
      let release!: () => void;
      const hung = new Promise<{ status: number }>((resolve) => {
        release = () => resolve({ status: 503 });
      });
      reset(() => hung);
      const dispatching = svc.dispatchDue(tenantId);
      while (sent.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));

      const second = await published(tenantId, 1);
      release();
      expect(await dispatching).toMatchObject({ retried: 1 });

      reset(async () => {
        throw Object.assign(new Error("boom"), { name: "TimeoutError" });
      });
      await svc.enqueueForEvent(tenantId, publishedEvent(second));
      expect(await svc.dispatchDue(tenantId)).toMatchObject({ retried: 1 });
      const { rows: states } = await w.pool.query<{ state: string }>(
        "select state from review where tenant_id = $1 order by submitted_at",
        [tenantId],
      );
      expect(states.map((row) => row.state)).toEqual(["published", "published"]);
      expect((await rows(tenantId)).map((row) => row.lastError).toSorted()).toEqual([
        "http_503",
        "timeout",
      ]);
    });

    it("review-core imports no integration sender", () => {
      const repoRoot = resolve(join(import.meta.dirname, "..", ".."));
      const violations = checkRepoHygiene(repoRoot).filter(
        (v) => v.file === "src/service/review-core.ts",
      );
      expect(violations).toEqual([]);
    });
  });

  describe("erasure and redaction", () => {
    it("finalizeErasure stops pending rows and wipes their payload", async () => {
      const tenantId = await buyerTenant();
      await klaviyo(tenantId, false);
      const reviewId = await published(tenantId);
      await svc.enqueueForEvent(tenantId, publishedEvent(reviewId));
      await w.core.eraseReview(tenantId, reviewId);
      const open = await w.core.outbox(tenantId, { open: true });
      await w.core.markOutboxDone(
        tenantId,
        open.map((job) => job.id),
      );
      await w.core.finalizeErasure(tenantId, reviewId);
      expect(await rows(tenantId)).toEqual([
        expect.objectContaining({ status: "skipped", lastError: "erased", payload: {} }),
      ]);
    });

    it("shop/redact deletes every connector and delivery", async () => {
      const tenantId = await w.tenant().then((t) => t.id);
      await klaviyo(tenantId);
      await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
        tenantId,
        w.clock.now(),
      ]);
      expect(await w.core.requestTenantRedaction(tenantId)).toBe(true);
      await w.core.processTenantRedaction(tenantId);
      const { rows: left } = await w.pool.query(
        "select 1 from integration_connector where tenant_id = $1",
        [tenantId],
      );
      expect(left).toHaveLength(0);
    });
  });

  describe("lifecycle and erasure fencing", () => {
    async function question(tenantId: string) {
      const { rows: inserted } = await w.pool.query<{ id: string }>(
        `insert into product_question (tenant_id, product_id, body, state, submitted_at)
         values ($1, 'prod-1', 'Is it dishwasher safe?', 'pending', $2) returning id`,
        [tenantId, w.clock.now()],
      );
      return inserted[0]!.id;
    }
    const asked = (questionId: string): IntegrationEventInput => ({
      kind: "question.submitted",
      questionId,
      productId: "prod-1",
      email: "asker@example.com",
    });
    const setUninstalled = (tenantId: string, at: Date | null) =>
      w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [tenantId, at]);
    async function connectorCount(tenantId: string) {
      const { rowCount } = await w.pool.query(
        "select 1 from integration_connector where tenant_id = $1",
        [tenantId],
      );
      return rowCount;
    }

    /** The same engine, with the Klaviyo event handler wrapped so a test can act mid-dispatch. */
    const serviceWith = (handler: DeliveryHandler) =>
      createIntegrationDeliveryService({
        pool: w.pool,
        clock: w.clock,
        keyring,
        senderHmacSecret: SENDER_SECRET,
        resolveHostIps: async () => [PUBLIC_IP],
        transportImpl: async (req) => {
          sent.push(req);
          return respond(req);
        },
        handlers: { "klaviyo.event": handler },
      });

    /** Starts a dispatch whose send hangs until `release` is called. */
    async function hangingDispatch(tenantId: string) {
      let release: () => void = () => {};
      const hung = new Promise<{ status: number }>((resolve) => {
        release = () => resolve({ status: 202 });
      });
      reset(() => hung);
      const dispatching = svc.dispatchDue(tenantId);
      while (sent.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
      return { dispatching, release };
    }

    it("seals no address and queues nothing for a question erased before the plan", async () => {
      const tenantId = await w.tenant().then((t) => t.id);
      await klaviyo(tenantId, false);
      const questionId = await question(tenantId);
      await w.pool.query(
        "update product_question set state = 'erased', body = '[erased]' where id = $1",
        [questionId],
      );
      expect(await svc.enqueueForEvent(tenantId, asked(questionId))).toEqual({ enqueued: 0 });
      expect(await rows(tenantId)).toEqual([]);
    });

    it("queues nothing for a review erased before the plan", async () => {
      const tenantId = await buyerTenant();
      await klaviyo(tenantId, false);
      const reviewId = await published(tenantId);
      await w.core.eraseReview(tenantId, reviewId);
      expect(
        await svc.enqueueForEvent(tenantId, {
          kind: "review.submitted",
          reviewId,
          productId: "prod-1",
          verifiedBuyer: true,
          incentiveDisclosed: false,
        }),
      ).toEqual({ enqueued: 0 });
      expect(await rows(tenantId)).toEqual([]);
    });

    it("app/uninstalled stops queued rows and drops the sealed address", async () => {
      const tenantId = await w.tenant().then((t) => t.id);
      await klaviyo(tenantId, false);
      await svc.enqueueForEvent(tenantId, asked(await question(tenantId)));
      expect((await rows(tenantId))[0]).toMatchObject({ status: "pending" });
      expect((await rows(tenantId))[0]!.sealedEmail).not.toBeNull();
      const requests = createRequestService({
        pool: w.pool,
        clock: w.clock,
        keyring,
        core: w.core,
        mailProvider: new CaptureMailProvider(),
        senderHmacSecret: "sender-hmac-secret-32bytes-test!",
        appBaseUrl: "https://reviews.example.com",
      });
      await requests.handleAppUninstalled(tenantId);
      expect(await rows(tenantId)).toEqual([
        expect.objectContaining({
          status: "skipped",
          lastError: "tenant_uninstalled",
          sealedEmail: null,
        }),
      ]);
    });

    it("never sends a row queued before an uninstall after a reinstall", async () => {
      const tenantId = await buyerTenant();
      await klaviyo(tenantId, false);
      await svc.enqueueForEvent(tenantId, publishedEvent(await published(tenantId)));
      await setUninstalled(tenantId, w.clock.now());
      await setUninstalled(tenantId, null);
      reset();
      expect(await svc.dispatchDue(tenantId)).toMatchObject({ claimed: 0, delivered: 0 });
      expect(sent).toHaveLength(0);
      expect((await rows(tenantId))[0]).toMatchObject({
        status: "skipped",
        lastError: "tenant_lifecycle_changed",
      });
    });

    it("the last check before the send refuses an uninstall that lands after the claim", async () => {
      const tenantId = await buyerTenant();
      await klaviyo(tenantId, false);
      await svc.enqueueForEvent(tenantId, publishedEvent(await published(tenantId)));
      const racing = serviceWith(async (ctx) => {
        const prepared = await klaviyoEventHandler(ctx);
        await setUninstalled(tenantId, w.clock.now());
        return prepared;
      });
      reset();
      expect(await racing.dispatchDue(tenantId)).toMatchObject({ claimed: 1, delivered: 0 });
      expect(sent).toHaveLength(0);
      expect((await rows(tenantId))[0]).toMatchObject({
        status: "skipped",
        lastError: "tenant_lifecycle_changed",
      });
    });

    it("the last check before the send refuses an erasure that lands after the claim", async () => {
      const tenantId = await buyerTenant();
      await klaviyo(tenantId, false);
      const reviewId = await published(tenantId);
      await svc.enqueueForEvent(tenantId, publishedEvent(reviewId));
      const racing = serviceWith(async (ctx) => {
        const prepared = await klaviyoEventHandler(ctx);
        await w.core.eraseReview(tenantId, reviewId);
        return prepared;
      });
      reset();
      expect(await racing.dispatchDue(tenantId)).toMatchObject({ claimed: 1, delivered: 0 });
      expect(sent).toHaveLength(0);
      expect((await rows(tenantId))[0]).toMatchObject({
        status: "skipped",
        lastError: "erased",
        payload: {},
      });
    });

    it("the last check before the send refuses a question erasure that lands after the claim", async () => {
      const tenantId = await w.tenant().then((t) => t.id);
      await klaviyo(tenantId, false);
      const qa = createQaAndAiService({ pool: w.pool, keyring, clock: w.clock });
      const asker = "asker@example.com";
      const { id: questionId } = await qa.submitQuestion(tenantId, {
        productId: "prod-1",
        body: "Is it dishwasher safe?",
        authorDisplayName: "Ari",
        email: asker,
      });
      await svc.enqueueForEvent(tenantId, asked(questionId));
      expect((await rows(tenantId))[0]!.sealedEmail).not.toBeNull();
      const racing = serviceWith(async (ctx) => {
        const prepared = await klaviyoEventHandler(ctx);
        expect(await qa.eraseQaForEmail(tenantId, asker)).toBe(1);
        return prepared;
      });
      reset();
      expect(await racing.dispatchDue(tenantId)).toMatchObject({ claimed: 1, delivered: 0 });
      expect(sent).toHaveLength(0);
      expect(await rows(tenantId)).toEqual([
        expect.objectContaining({
          status: "skipped",
          lastError: "erased",
          payload: {},
          sealedEmail: null,
        }),
      ]);
    });

    it("the last check before the send refuses a connector deleted after the claim", async () => {
      const tenantId = await buyerTenant();
      await klaviyo(tenantId, false);
      await svc.enqueueForEvent(tenantId, publishedEvent(await published(tenantId)));
      const racing = serviceWith(async (ctx) => {
        const prepared = await klaviyoEventHandler(ctx);
        await svc.deleteConnector(tenantId, "klaviyo", lead);
        return prepared;
      });
      reset();
      expect(await racing.dispatchDue(tenantId)).toMatchObject({ claimed: 1, delivered: 0 });
      expect(sent).toHaveLength(0);
      expect(await connectorCount(tenantId)).toBe(0);
      expect(await rows(tenantId)).toEqual([]);
    });

    it("the last check before the send refuses a connector disabled after the claim", async () => {
      const tenantId = await buyerTenant();
      await klaviyo(tenantId, false);
      await svc.enqueueForEvent(tenantId, publishedEvent(await published(tenantId)));
      const racing = serviceWith(async (ctx) => {
        const prepared = await klaviyoEventHandler(ctx);
        await svc.saveConnector(
          tenantId,
          "klaviyo",
          { enabled: false, settings: { syncProfileAttributes: false } },
          lead,
        );
        return prepared;
      });
      reset();
      expect(await racing.dispatchDue(tenantId)).toMatchObject({ claimed: 1, delivered: 0 });
      expect(sent).toHaveLength(0);
      expect((await rows(tenantId))[0]).toMatchObject({ status: "pending", attempts: 0 });
    });

    it("finalizeErasure waits while a send about the review is in flight", async () => {
      const tenantId = await buyerTenant();
      await klaviyo(tenantId, false);
      const reviewId = await published(tenantId);
      await svc.enqueueForEvent(tenantId, publishedEvent(reviewId));
      const { dispatching, release } = await hangingDispatch(tenantId);

      await w.core.eraseReview(tenantId, reviewId);
      const open = await w.core.outbox(tenantId, { open: true });
      await w.core.markOutboxDone(
        tenantId,
        open.map((job) => job.id),
      );
      await expect(w.core.finalizeErasure(tenantId, reviewId)).rejects.toMatchObject({
        code: "erasure_jobs_pending",
      });

      release();
      await dispatching;
      await w.core.finalizeErasure(tenantId, reviewId);
      expect(await rows(tenantId)).toEqual([
        expect.objectContaining({ status: "skipped", lastError: "erased", payload: {} }),
      ]);
    });

    it("shop/redact keeps the connectors while a send is in flight, then deletes them", async () => {
      const tenantId = await w.tenant().then((t) => t.id);
      await klaviyo(tenantId, false);
      await svc.enqueueForEvent(tenantId, asked(await question(tenantId)));
      const { dispatching, release } = await hangingDispatch(tenantId);

      await setUninstalled(tenantId, w.clock.now());
      expect(await w.core.requestTenantRedaction(tenantId)).toBe(true);
      expect(await w.core.processTenantRedaction(tenantId)).toMatchObject({ completed: false });
      expect(await connectorCount(tenantId)).toBe(1);

      release();
      await dispatching;
      await w.core.processTenantRedaction(tenantId);
      expect(await connectorCount(tenantId)).toBe(0);
    });

    it("testConnection and deleteConnector refuse an uninstalled tenant", async () => {
      const tenantId = await w.tenant().then((t) => t.id);
      await klaviyo(tenantId);
      await setUninstalled(tenantId, w.clock.now());
      reset();
      await expect(svc.testConnection(tenantId, "klaviyo", lead)).rejects.toMatchObject({
        code: "illegal_transition",
      });
      expect(sent).toHaveLength(0);
      await expect(svc.deleteConnector(tenantId, "klaviyo", lead)).rejects.toMatchObject({
        code: "illegal_transition",
      });
      expect(await connectorCount(tenantId)).toBe(1);
    });
  });

  it("the worker dispatches integration deliveries for active tenants", async () => {
    const tenantId = await w.tenant().then((t) => t.id);
    const seen: string[] = [];
    const runner = createReviewsWorkerRunner({
      pool: w.pool,
      clock: w.clock,
      core: { sweepDeadlines: async () => [] },
      cro: { refreshDailyRollups: async () => ({ upsertedRows: 0 }) } as never,
      requests: null,
      integrationDeliveries: {
        dispatchDue: async (id) => {
          seen.push(id);
          return { claimed: 1, delivered: 1, retried: 0, skipped: 0, deadLettered: 0 };
        },
      },
      tickBudgetMs: 0,
    });
    const summary = await runner.runTick();
    expect(seen).toContain(tenantId);
    expect(summary.integrationDeliveriesClaimed).toBeGreaterThan(0);
  });

  it("never writes a plaintext credential to the delivery log", async () => {
    const { rows: log } = await w.pool.query<{ row: string }>(
      "select row_to_json(d)::text as row from integration_delivery d",
    );
    expect(log.length).toBeGreaterThan(0);
    for (const { row } of log) {
      for (const credential of CREDENTIALS) expect(row).not.toContain(credential);
    }
  });
});
