import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring, encryptTenantText } from "../../src/domain/keyring.ts";
import {
  createIntegrationDeliveryService,
  type IntegrationDeliveryService,
  type IntegrationEventInput,
} from "../../src/service/integration-delivery.ts";
import type { PinnedHttpsRequest } from "../../src/service/pinned-https.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const PUBLIC_IP = "93.184.216.34";
const PUBLIC_IPV6 = "2606:2800:220:1:248:1893:25c8:1946";
const ASKER = "asker@example.com";
const SAMPLER = "sampler@example.com";
const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(9) }, "k1");

const bodyOf = (req: PinnedHttpsRequest) => JSON.parse(req.body) as Record<string, any>;

describe("W2-B helpdesk delivery", () => {
  let w: World;
  let svc: IntegrationDeliveryService;
  const sent: PinnedHttpsRequest[] = [];
  const dns = new Map<string, readonly string[]>();

  beforeAll(async () => {
    w = await createWorld();
    svc = createIntegrationDeliveryService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      senderHmacSecret: "w2b-test-sender-hmac",
      resolveHostIps: async (host) => dns.get(host) ?? [PUBLIC_IP],
      transportImpl: async (req) => {
        sent.push(req);
        return { status: 201 };
      },
    });
  });
  afterAll(() => w.close());

  const requestTo = (host: string) => sent.find((req) => req.url.hostname === host)!;

  async function connectHelpdesks(tenantId: string, triggerOn: string, klaviyo = false) {
    const connectors = {
      zendesk: {
        settings: { triggerOn, subdomain: "acme", apiUserEmail: "agent@acme.test" },
        credential: "zendesk-token-0001",
      },
      gorgias: {
        settings: { triggerOn, account: "acme", apiUserEmail: "agent@acme.test" },
        credential: "gorgias-key-0001",
      },
      archway_helpdesk: {
        settings: { triggerOn, endpointUrl: "https://help.example.com/tickets" },
        credential: "archway-helpdesk-secret-0001",
      },
      ...(klaviyo
        ? {
            klaviyo: {
              settings: { syncProfileAttributes: false },
              credential: "klaviyo-key-0001",
            },
          }
        : {}),
    };
    for (const [kind, config] of Object.entries(connectors)) {
      await svc.saveConnector(tenantId, kind, { enabled: true, ...config }, lead);
    }
  }

  async function sealedEmails(tenantId: string) {
    const { rows } = await w.pool.query<{
      kind: string;
      status: string;
      lastError: string | null;
      sealed: string | null;
    }>(
      `select connector_kind as kind, status, last_error as "lastError",
         subject_email_enc as sealed
       from integration_delivery where tenant_id = $1 order by connector_kind`,
      [tenantId],
    );
    return rows;
  }

  const nameProduct = (tenantId: string, productId: string, name: string) =>
    w.pool.query(
      `insert into product_name (tenant_id, product_id, name, named_at) values ($1, $2, $3, $4)`,
      [tenantId, productId, name, w.clock.now()],
    );

  async function ask(tenantId: string, email: string | null = ASKER) {
    const qa = createQaAndAiService({ pool: w.pool, keyring, clock: w.clock });
    const { id } = await qa.submitQuestion(tenantId, {
      productId: "prod-1",
      body: "Is it dishwasher safe?",
      authorDisplayName: "Ari",
      ...(email ? { email } : {}),
    });
    const event: IntegrationEventInput = {
      kind: "question.submitted",
      questionId: id,
      productId: "prod-1",
      email,
    };
    return { qa, questionId: id, event };
  }

  async function samplingReview(tenantId: string) {
    const { rows: campaign } = await w.pool.query<{ id: string }>(
      `insert into sampling_campaign
         (id, tenant_id, name, product_ids, disclosure_text, status, created_at, updated_at)
       values (gen_random_uuid(), $1, 'Spring', '{prod-1}', 'Received a free sample.',
         'active', $2, $2)
       returning id`,
      [tenantId, w.clock.now()],
    );
    const { rows: recipient } = await w.pool.query<{ id: string }>(
      "select gen_random_uuid()::text as id",
    );
    const recipientId = recipient[0]!.id;
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        author: { displayName: "Sky" },
        order: { orderId: `sampling:${recipientId}` },
        source: "sampling",
      }),
    );
    const sealed = encryptTenantText(keyring, tenantId, "sampling_pii", SAMPLER);
    await w.pool.query(
      `insert into sampling_recipient
         (id, tenant_id, campaign_id, product_id, email_enc, email_enc_key_id, email_hmac,
          email_hmac_key_id, status, enrolled_at, shipped_at, submitted_at, review_id,
          updated_at)
       values ($1, $2, $3, 'prod-1', $4, $5, 'sampler-hmac', 'k1', 'submitted', $6, $6, $6,
         $7, $6)`,
      [
        recipientId,
        tenantId,
        campaign[0]!.id,
        sealed.ciphertext,
        sealed.keyId,
        w.clock.now(),
        reviewId,
      ],
    );
    return reviewId;
  }

  async function publish(tenantId: string, reviewId: string) {
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${reviewId}`);
    await svc.enqueueForEvent(tenantId, {
      kind: "review.published",
      reviewId,
      decisionId: `decision-${reviewId}`,
      productId: "prod-1",
      verifiedBuyer: false,
      incentiveDisclosed: false,
      hasMedia: false,
    });
  }

  it("opens Zendesk, Gorgias and Archway tickets that carry the asker's address", async () => {
    const tenantId = (await w.tenant()).id;
    await connectHelpdesks(tenantId, "new_question");
    await nameProduct(tenantId, "prod-1", "Travel Mug");
    const { questionId, event } = await ask(tenantId);
    expect(await svc.enqueueForEvent(tenantId, event)).toEqual({ enqueued: 3 });
    const queued = await sealedEmails(tenantId);
    expect(queued).toHaveLength(3);
    for (const row of queued) {
      expect(row.sealed).not.toBeNull();
      expect(row.sealed).not.toContain(ASKER);
    }

    sent.length = 0;
    expect(await svc.dispatchDue(tenantId)).toMatchObject({ claimed: 3, delivered: 3 });
    const zendesk = bodyOf(requestTo("acme.zendesk.com")).ticket;
    expect(zendesk.requester).toEqual({ email: ASKER });
    expect(zendesk.comment.body).toContain("Product: Travel Mug");
    const gorgias = bodyOf(requestTo("acme.gorgias.com"));
    expect(gorgias.customer).toEqual({ email: ASKER });
    expect(gorgias.messages[0].body_text).toContain("Product: Travel Mug");
    const archway = bodyOf(requestTo("help.example.com"));
    expect(archway).toMatchObject({
      type: "product_question",
      ticket: { questionId, productId: "prod-1", productTitle: "Travel Mug" },
      requester: { email: ASKER },
    });
    expect(await sealedEmails(tenantId)).toEqual(
      queued.map((row) => expect.objectContaining({ kind: row.kind, sealed: null })),
    );
  });

  it("wipes the sealed address of queued helpdesk rows on erasure", async () => {
    const tenantId = (await w.tenant()).id;
    await connectHelpdesks(tenantId, "new_question");
    const { qa, event } = await ask(tenantId);
    await svc.enqueueForEvent(tenantId, event);
    expect((await sealedEmails(tenantId)).every((row) => row.sealed !== null)).toBe(true);

    expect(await qa.eraseQaForEmail(tenantId, ASKER)).toBe(1);
    expect(await sealedEmails(tenantId)).toEqual([
      { kind: "archway_helpdesk", status: "skipped", lastError: "erased", sealed: null },
      { kind: "gorgias", status: "skipped", lastError: "erased", sealed: null },
      { kind: "zendesk", status: "skipped", lastError: "erased", sealed: null },
    ]);
    sent.length = 0;
    expect(await svc.dispatchDue(tenantId)).toMatchObject({ claimed: 0 });
    expect(sent).toHaveLength(0);
  });

  it("opens a ticket without a requester or title when neither is known", async () => {
    const tenantId = (await w.tenant()).id;
    await connectHelpdesks(tenantId, "new_question");
    const { event } = await ask(tenantId, null);
    await svc.enqueueForEvent(tenantId, event);
    sent.length = 0;
    expect(await svc.dispatchDue(tenantId)).toMatchObject({ delivered: 3 });
    const zendesk = bodyOf(requestTo("acme.zendesk.com")).ticket;
    expect(zendesk.requester).toBeUndefined();
    expect(zendesk.comment.body).not.toContain("Product:");
    expect(bodyOf(requestTo("help.example.com")).ticket).not.toHaveProperty("productTitle");
  });

  it("passes every validated address to the pinned transport, the first one pinned", async () => {
    const tenantId = (await w.tenant()).id;
    await connectHelpdesks(tenantId, "new_question");
    dns.set("acme.zendesk.com", [PUBLIC_IPV6, PUBLIC_IP]);
    try {
      await svc.enqueueForEvent(tenantId, (await ask(tenantId)).event);
      sent.length = 0;
      await svc.dispatchDue(tenantId);
      const zendesk = requestTo("acme.zendesk.com");
      expect(zendesk.pinnedIp).toBe(PUBLIC_IPV6);
      expect(zendesk.pinnedIps).toEqual([PUBLIC_IPV6, PUBLIC_IP]);
    } finally {
      dns.delete("acme.zendesk.com");
    }
  });

  describe("reviews without an order row", () => {
    it("sends a sampling review's Klaviyo event and ticket to the sampled buyer", async () => {
      const tenantId = (await w.tenant()).id;
      await connectHelpdesks(tenantId, "all_published", true);
      await nameProduct(tenantId, "prod-1", "Travel Mug");
      const reviewId = await samplingReview(tenantId);
      await publish(tenantId, reviewId);
      sent.length = 0;
      expect(await svc.dispatchDue(tenantId)).toMatchObject({ claimed: 4, delivered: 4 });
      const klaviyo = bodyOf(requestTo("a.klaviyo.com"));
      expect(klaviyo.data.attributes.profile.data.attributes.email).toBe(SAMPLER);
      const zendesk = bodyOf(requestTo("acme.zendesk.com")).ticket;
      expect(zendesk.requester).toEqual({ email: SAMPLER });
      expect(zendesk.comment.body).toContain("Product: Travel Mug");
      expect(bodyOf(requestTo("acme.gorgias.com")).customer).toEqual({ email: SAMPLER });
    });

    it("keeps skipping an onsite review, which stores only an email HMAC", async () => {
      const tenantId = (await w.tenant()).id;
      await connectHelpdesks(tenantId, "all_published", true);
      const { order: _order, ...onsite } = reviewInput({ source: "onsite" });
      const { reviewId } = await w.core.submitReview(tenantId, onsite);
      await publish(tenantId, reviewId);
      sent.length = 0;
      expect(await svc.dispatchDue(tenantId)).toMatchObject({ delivered: 3, skipped: 1 });
      expect(sent.some((req) => req.url.hostname === "a.klaviyo.com")).toBe(false);
      expect(bodyOf(requestTo("acme.zendesk.com")).ticket.requester).toBeUndefined();
      expect(sent.map((req) => req.body).join("\n")).not.toContain("sam@example.com");
      expect((await sealedEmails(tenantId)).find((row) => row.kind === "klaviyo")).toMatchObject({
        status: "skipped",
        lastError: "no_profile_email",
      });
    });
  });
});
