import { randomSecret } from "@archwayai/host-kit/testing";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsAdminClient, type ReviewsAdminClient } from "../../apps/admin/src/client.ts";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import {
  DEFAULT_EMAIL_TEMPLATE,
  renderVettedSolicitationTemplate,
} from "../../src/domain/email-template.ts";
import { renderStructuredIncentiveDisclosure } from "../../src/domain/incentive-disclosure.ts";
import { MAX_EVIDENCE_DISPLAY_CHARS } from "../../src/domain/reasons.ts";
import { signAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createMemoryCouponProvider } from "../../src/service/incentives.ts";
import { createMemoryBillingProvider } from "../../src/service/webhooks-and-billing.ts";
import { saveDataRequestExport } from "../../src/store/data-request-exports.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { DAY, createWorld, lead, reviewInput, type World } from "../support/world.ts";

const APP = "https://reviews.example.org";
const PUBLIC_IP = "93.184.216.34";
const adminSecret = randomSecret();
const config = parseRuntimeConfig({
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: APP,
  KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: randomSecret(),
  SENDER_HMAC_SECRET: randomSecret(),
  ADMIN_HMAC_SECRET: adminSecret,
});
const JUDGEME_CSV = [
  "id,product_id,product_handle,rating,title,body,reviewer_name,review_date,status",
  "ct-1,101,mug,5,Great,Keeps tea warm all day,Ana,2026-11-01T10:00:00Z,published",
].join("\n");
const NOT_EXERCISED = [
  "getModerationMediaPreviewUrl",
  "fetchModerationMediaPreview",
  "syncShopApp",
];

/** Each call goes through the real router, so every body is what `jsonResponse` serialized. */
describe("R7 P2-04 Studio admin client against real backend responses over PostgreSQL", () => {
  let w: World;
  let deps: ReturnType<typeof composeReviewsApp>;
  let app: (request: Request) => Promise<Response>;
  let tenantId: string;
  let otherTenantId: string;
  let client: ReviewsAdminClient;
  let other: ReviewsAdminClient;
  let lastBody = "";
  const called = new Set<string>();
  const ids = { published: "", rejected: "", pending: "", decidable: "", media: "", question: "" };

  function clientFor(tenant: string): ReviewsAdminClient {
    const live = createReviewsAdminClient({
      baseUrl: APP,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? "GET";
        const rawBody = typeof init?.body === "string" ? init.body : "";
        const timestamp = Math.floor(w.clock.now().getTime() / 1000);
        const signature = signAdminS2SRequest({
          secret: adminSecret,
          timestamp,
          method,
          pathnameAndQuery: `${url.pathname}${url.search}`,
          rawBody,
          tenantId: tenant,
          actorId: lead.id,
          actorKind: "person",
          role: "lead",
        });
        const res = await app(
          new Request(input, {
            ...init,
            headers: {
              "content-type": "application/json",
              "x-archway-timestamp": String(timestamp),
              "x-archway-tenant": tenant,
              "x-archway-actor": lead.id,
              "x-archway-actor-kind": "person",
              "x-archway-role": "lead",
              "x-archway-admin-signature": signature,
            },
          }),
        );
        lastBody = await res.clone().text();
        return res;
      },
    });
    return new Proxy(live, {
      get(target, key, receiver) {
        called.add(String(key));
        return Reflect.get(target, key, receiver);
      },
    });
  }

  /** The client resolves with exactly the JSON the backend sent: nothing dropped or reshaped. */
  async function same<T>(pending: Promise<T>, key?: string): Promise<T> {
    const result = await pending;
    const sent = JSON.parse(lastBody) as Record<string, unknown>;
    expect(JSON.parse(JSON.stringify(result))).toEqual(key === undefined ? sent : sent[key]);
    return result;
  }

  async function submit(productId: string, body: string): Promise<string> {
    const { reviewId } = await deps.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId },
        content: { title: "Mug", body, rating: 4 },
        author: { customerId: `c-${randomUUID()}`, displayName: "Sam", email: "sam@example.com" },
        order: { orderId: `o-${randomUUID()}`, lineItemId: "li-1" },
      }),
    );
    return reviewId;
  }

  const decide = (reviewId: string, command: Record<string, unknown>) =>
    deps.core.decide(tenantId, reviewId, { revision: 1, ...command }, lead, randomUUID());

  beforeAll(async () => {
    w = await createWorld();
    deps = composeReviewsApp(w.pool, config, w.clock, {
      couponProvider: createMemoryCouponProvider(),
      billingProvider: createMemoryBillingProvider(),
      resolveShopSession: async () => ({
        graphqlEndpoint: "https://contract.myshopify.com/admin/api/{version}/graphql.json",
        accessToken: "shpat_contract_fixture",
      }),
      outboundWebhookResolveHostIps: async () => [PUBLIC_IP],
      outboundWebhookTransport: async () => ({ status: 200 }),
      retailSyndicationResolveHostIps: async () => [PUBLIC_IP],
      retailSyndicationTransport: async () => ({ status: 200 }),
      integrationResolveHostIps: async () => [PUBLIC_IP],
      integrationTransport: async () => ({ status: 200 }),
      aiSummarizeProvider: async () => ({
        summaryText: "Buyers say the mug keeps drinks warm and feels sturdy in hand.",
        positiveThemes: ["warmth"],
        criticalThemes: ["lid"],
        modelId: "contract-model",
      }),
      aiDraftProvider: async () => "Thank you for sharing how the mug works for you.",
      aiTranslateProvider: async (input) => ({
        sourceLang: "en",
        title: input.title === null ? null : `DE ${input.title}`,
        body: `DE ${input.body}`,
        modelId: "contract-model",
      }),
    });
    app = createReviewsAppHandler({
      ...deps,
      orderBackfill: {
        run: async () => ({
          ordersScanned: 0,
          ordersStored: 0,
          requestsScheduled: 0,
          nextCursor: null,
          windowTruncated: false,
          truncatedOrders: 0,
        }),
      },
    });
    const shop = `contract-${randomUUID()}.myshopify.com`;
    const tenant = await deps.core.createTenant({ host: "shopify", shopKey: shop });
    const target = await deps.core.createTenant({
      host: "shopify",
      shopKey: `contract-${randomUUID()}.myshopify.com`,
    });
    tenantId = tenant.id;
    otherTenantId = target.id;
    for (const id of [tenantId, otherTenantId]) {
      await deps.billing.recordSubscriptionUpdate(id, { planTier: "scale", status: "active" });
    }
    await withTenantTransaction(w.pool, tenantId, (db) =>
      db.query(
        `insert into host_install (tenant_id, host, shop_domain, installed_at, updated_at)
         values ($1, 'shopify', $2, now(), now())`,
        [tenantId, shop],
      ),
    );
    client = clientFor(tenantId);
    other = clientFor(otherTenantId);

    await client.createOutboundWebhook({
      url: "https://hooks.merchant.example/reviews",
      topics: ["review.published"],
    });
    const published: string[] = [];
    for (const body of ["Keeps tea warm.", "Sturdy handle.", "Nice glaze, a bit heavy."]) {
      const reviewId = await submit("mug", body);
      await decide(reviewId, { action: "publish" });
      published.push(reviewId);
    }
    ids.published = published[0]!;
    ids.rejected = await submit("mug", "Same wording as other reviews today.");
    await decide(ids.rejected, {
      action: "reject",
      reason: "fake",
      evidence: { kind: "note", text: "Near-identical text to other submissions." },
    });
    ids.pending = await submit("mug", "Email me at sam@example.com about the lid.");
    ids.decidable = await submit("cup", "Fine cup for the price.");
    ids.media = (
      await withTenantTransaction(w.pool, tenantId, (db) =>
        db.query<{ id: string }>(
          `insert into review_media (tenant_id, review_id, kind, storage_key, status, width, height)
           values ($1, $2, 'image', $3, 'pending', 640, 480) returning id`,
          [tenantId, ids.pending, `${tenantId}/${ids.pending}/photo.jpg`],
        ),
      )
    ).rows[0]!.id;
    w.clock.advance(3 * DAY);
    await deps.core.sweepModerationAlerts(tenantId);
    ids.question = (
      await deps.qaAndAi.submitQuestion(tenantId, {
        productId: "mug",
        body: "Is it dishwasher safe?",
      })
    ).id;
  }, 120_000);

  afterAll(async () => {
    await w?.close();
  });

  it("decodes the moderation queue, item, media decision and alerts", async () => {
    const queue = await same(client.getModerationQueue());
    const pending = queue.find((item) => item.review.id === ids.pending);
    expect(pending?.review.pending.flags.length).toBeGreaterThan(0);
    expect(pending?.review.media).toEqual([
      { id: ids.media, kind: "image", status: "pending", width: 640, height: 480 },
    ]);
    expect(pending?.escalation).toEqual({ version: 0, escalated: false });
    const escalation = await same(
      client.setPendingEscalation(ids.pending, { revision: 1, version: 0, escalated: true }),
    );
    expect(escalation).toEqual({ version: 1, escalated: true });
    expect(await same(client.getModerationItem(ids.pending))).toEqual({ ...pending, escalation });
    await same(client.moderateReviewMedia(ids.pending, ids.media, "reject"));
    const before = await same(client.getModerationAlerts({ activeOnly: false }), "alerts");
    expect(before.some((alert) => alert.reviewId === ids.decidable && alert.active)).toBe(true);
    const decision = await same(
      client.decideReview(ids.decidable, {
        decision: { action: "publish", revision: 1 },
        commandId: randomUUID(),
      }),
    );
    expect(decision).toMatchObject({ action: "publish", stateAfter: "published" });
    const after = await same(client.getModerationAlerts({ activeOnly: false }), "alerts");
    expect(after.filter((alert) => alert.reviewId === ids.decidable).map((a) => a.active)).toEqual(
      before.filter((alert) => alert.reviewId === ids.decidable).map(() => false),
    );
  });

  it("R10 P2-01 decodes a committed decision whose span quote is over 4,000 chars", async () => {
    const body = "The mug is fine but arrived late. ".repeat(150);
    const reviewId = await submit("cup", body);
    const quote = body.slice(0, MAX_EVIDENCE_DISPLAY_CHARS + 1);
    const decision = await same(
      client.decideReview(reviewId, {
        decision: {
          action: "reject",
          revision: 1,
          reason: "unrelated",
          evidence: { kind: "span", quote },
        },
        commandId: randomUUID(),
      }),
    );
    expect(decision.evidence).toEqual({
      kind: "span",
      quote: quote.slice(0, MAX_EVIDENCE_DISPLAY_CHARS),
      truncated: true,
    });
    const stored = await deps.core.decidedReview(tenantId, reviewId);
    expect(stored.decision.evidence).toEqual(decision.evidence);
  });

  it("round-trips saved views, fit evidence, store preview and aggregate ratings", async () => {
    const library = await same(client.getReplyTemplates());
    expect(library.canManage).toBe(true);
    const saved = await same(
      client.setReplyTemplates({
        version: library.version,
        templates: [{ name: "Follow up", body: "We will check with support.", channel: "private" }],
      }),
    );
    expect(await same(client.getReplyTemplates())).toEqual(saved);
    const initial = await same(client.getReviewViews());
    await same(client.setReviewViews({ version: initial.version, views: [] }));
    await same(client.getFitEvidence("mug"));
    const preview = await same(client.previewImport({ format: "judgeme", payload: JUDGEME_CSV }));
    expect(preview.rows).toHaveLength(1);
    const options = { state: "published", productId: "mug", media: "without" } as const;
    expect(await same(client.exportReviewRatings(options))).toEqual([
      { scope: "product", id: "mug", stars: [0, 0, 0, 3, 0] },
    ]);
    expect(await same(other.exportReviewRatings(options))).toEqual([]);
    const index = await same(client.exportReviewRows(options));
    expect(index).toHaveLength(3);
    expect(index.map((row) => row.id)).toEqual(
      (await same(client.listDecidedReviews(options))).items.map((row) => row.id),
    );
    expect(await same(other.exportReviewRows(options))).toEqual([]);
    const header =
      "review_id,product_id,product_title,state,rating,verified_buyer,author_display_name," +
      "title,body,submitted_at,published_at,reply_body,reply_posted_at,helpful_yes,helpful_no," +
      "media_urls\r\n";
    const csv = await client.exportReviewsCsv(options);
    expect(csv.startsWith(header)).toBe(true);
    expect(csv.endsWith("\r\n")).toBe(true);
    expect(
      csv
        .slice(header.length)
        .split("\r\n")
        .slice(0, -1)
        .map((line) => line.split(",")[0]),
    ).toEqual(index.map((row) => row.id));
    expect(csv).not.toContain("sam@example.com");
    expect(await other.exportReviewsCsv(options)).toBe(header);
  });

  it("W2-A sends a one-off review request through the default requester", async () => {
    const input = { to: "buyer@example.com", productId: "mug", orderId: "1001" };
    const sent = await same(client.sendManualReviewRequest(input));
    expect(sent.requestId).not.toBe("");
    expect(await same(client.sendManualReviewRequest(input))).toEqual({
      requestId: sent.requestId,
      status: "duplicate",
      queued: false,
    });
  });

  it("round-trips a team note without adding a public response", async () => {
    const preview = await same(
      client.bulkReviewFollowUp(
        { state: "published", productId: "mug" },
        { action: "escalate", exclude: [ids.published] },
      ),
    );
    expect(preview).toMatchObject({ matched: 3, changes: 2, excluded: 1, applied: false });
    const item = await same(client.getReviewFollowUp(ids.published));
    const changed = await same(
      client.saveReviewFollowUp(ids.published, {
        version: item.version,
        assignment: "claim",
        tags: ["fit"],
        note: "Ask product team",
        escalated: true,
      }),
    );
    expect(changed).toMatchObject({ mine: true, tags: ["fit"], escalated: true, version: 1 });
    expect(
      (
        await same(
          client.listDecidedReviews({ tag: "fit", assignment: "mine", escalation: "open" }),
        )
      ).total,
    ).toBe(1);
    expect(lastBody).not.toContain("Ask product team");
    expect(await same(client.exportReviewRatings({ assignment: "mine", tag: "fit" }))).toEqual([
      { scope: "product", id: "mug", stars: [0, 0, 0, 1, 0] },
    ]);
    expect(await same(other.exportReviewRatings({ escalation: "open" }))).toEqual([]);
    expect(await same(client.exportReviewRows({ assignment: "mine", tag: "fit" }))).toMatchObject([
      { id: ids.published },
    ]);
    expect(lastBody).not.toContain("Ask product team");
  });

  it("decodes decided list summaries and DecisionRecord details, replies and timelines", async () => {
    const page = await same(client.listDecidedReviews({ limit: 100 }));
    expect(page.items.map((item) => item.decision.kind)).toContain("reject");
    for (const reviewId of [ids.published, ids.rejected]) {
      const detail = await same(client.getDecidedReview(reviewId));
      expect(detail.decision.action).toBe(reviewId === ids.rejected ? "reject" : "publish");
      const timeline = await same(client.getReviewTimeline(reviewId));
      expect(timeline.entries.map((entry) => entry.kind)).toEqual(["revision", "decision"]);
    }
    await same(
      client.postReply(ids.published, {
        body: "Thanks for the kind words about the mug.",
        shownOnSite: true,
        emailed: false,
      }),
    );
    const replies = await same(client.listReviewReplies(ids.published, { limit: 50 }));
    const products = await same(client.listProducts(), "items");
    expect(products.map((product) => product.productId)).toContain("mug");
    expect(replies.total).toBe(1);
    await same(
      client.setReviewAffiliation(ids.published, {
        affiliation: "employee",
        reason: "Staff purchase",
        commandId: randomUUID(),
      }),
    );
    await same(
      client.setReviewAttributes(ids.published, [
        { attributeKey: "fit", attributeLabel: "Fit", valueText: "True to size", numericScale: 4 },
      ]),
    );
  });

  it("decodes setup, integrity, request health and billing", async () => {
    await same(client.getSetupStatus());
    await same(client.getIntegrityReport());
    await same(client.getRequestHealth());
    await same(client.getAnalytics("30d"));
    await same(client.getAnalytics("all"));
    await same(client.getBillingSubscription());
  });

  it("decodes Q&A, AI summaries and reply drafts", async () => {
    const questions = await same(client.listQaQueue({ state: "all" }));
    expect(questions.map((question) => question.id)).toContain(ids.question);
    await same(client.moderateQuestion(ids.question, "published"));
    await same(client.answerQuestion(ids.question, { body: "Yes, on the top rack." }));
    await same(client.generateAiSummary("mug"));
    await same(client.draftAiReply(ids.published));
    const first = await same(client.translateReview(ids.published, "de"));
    expect(first).toMatchObject({ status: "translated", cached: false });
    expect(await same(client.translateReview(ids.published, "de"))).toMatchObject({
      status: "translated",
      cached: true,
    });
  });

  it("preserves a pending email on the list and detail, then shows an accepted queue receipt", async () => {
    const reviewId = await submit("cup", "Delivery arrived.");
    await client.bulkDecide({
      action: "publish",
      commandId: randomUUID(),
      items: [{ reviewId, expectedRevision: 1 }],
    });
    const replyId = randomUUID();
    await withTenantTransaction(w.pool, tenantId, async (db) => {
      await db.query(
        `insert into reply (id,tenant_id,review_id,shown_on_site,emailed,body,author_id,posted_at)
        values ($1,$2,$3,false,true,'Thank you.',$4,$5)`,
        [replyId, tenantId, reviewId, lead.id, w.clock.now()],
      );
      await db.query(
        `insert into reply_command(tenant_id,review_id,command_id,reply_id,email_status) values($1,$2,$3,$4,'unconfirmed')`,
        [tenantId, reviewId, randomUUID(), replyId],
      );
    });
    const list = await same(client.listDecidedReviews({ limit: 100 }));
    expect(list.items.find((item) => item.id === reviewId)?.unconfirmedEmail).toBe(true);
    expect(await same(client.getDecidedReview(reviewId))).toMatchObject({ unconfirmedEmail: true });
    const history = () => same(client.listReviewReplies(reviewId, { limit: 20 }));
    expect((await history()).items).toMatchObject([{ id: replyId, emailStatus: "unconfirmed" }]);
    await expect(client.showReply(reviewId, replyId)).rejects.toMatchObject({
      status: 409,
      code: "command_conflict",
      detail: { reason: "reply_email_unconfirmed" },
    });
    await withTenantTransaction(w.pool, tenantId, (db) =>
      db.query(
        "update reply_command set email_status='queued' where tenant_id=$1 and reply_id=$2",
        [tenantId, replyId],
      ),
    );
    expect((await history()).items).toMatchObject([{ id: replyId, emailStatus: "queued" }]);
    expect(await same(client.getDecidedReview(reviewId))).not.toHaveProperty("unconfirmedEmail");
    expect(await same(client.showReply(reviewId, replyId))).toMatchObject({ shownOnSite: true });
  });

  it("W0d decodes bulk decide, reply edits and Q&A answer updates", async () => {
    const reviewId = await submit("cup", "Solid cup for a fair price.");
    const bulk = await same(
      client.bulkDecide({
        action: "publish",
        commandId: randomUUID(),
        items: [{ reviewId, expectedRevision: 1 }],
      }),
    );
    expect(bulk).toMatchObject({ succeeded: [{ reviewId }], failed: [] });
    const reply = {
      commandId: randomUUID(),
      body: "Thanks for the review.",
      shownOnSite: true,
      emailed: false,
    };
    const posted = await client.postReply(reviewId, reply);
    await expect(client.postReply(reviewId, reply)).rejects.toMatchObject({
      status: 409,
      code: "command_conflict",
    });
    await expect(client.postReply(reviewId, { ...reply, commandId: "bad" })).rejects.toMatchObject({
      status: 400,
    });
    const edited = await same(
      client.editReply(reviewId, posted.id, { body: "Thanks so much for the review." }),
    );
    expect(edited).toMatchObject({ id: posted.id, body: "Thanks so much for the review." });
    expect(edited.editedAt).toBeInstanceOf(Date);

    const mailed = await withTenantTransaction(w.pool, tenantId, (db) =>
      db.query<{ id: string }>(
        `insert into reply (tenant_id, review_id, shown_on_site, emailed, body, author_id, posted_at)
         values ($1, $2, false, true, 'Sent by email.', $3, $4) returning id`,
        [tenantId, reviewId, lead.id, w.clock.now()],
      ),
    );
    expect(await same(client.showReply(reviewId, mailed.rows[0]!.id))).toMatchObject({
      shownOnSite: true,
      emailed: true,
    });

    const { id: questionId } = await deps.qaAndAi.submitQuestion(tenantId, {
      productId: "cup",
      body: "Can it go in the microwave?",
    });
    await client.moderateQuestion(questionId, "published");
    const answer = await client.answerQuestion(questionId, { body: "Yes, it can." });
    const listed = await same(client.listQaQueue({ state: "published", productId: "cup" }));
    expect(listed.find((question) => question.id === questionId)).toMatchObject({
      answerCount: 1,
      answers: [{ id: answer.id, questionId, authorKind: "merchant", state: "published" }],
    });
    const hidden = await same(client.updateQaAnswer(answer.id, { state: "hidden" }));
    expect(hidden).toMatchObject({ id: answer.id, state: "hidden" });
  });

  it("decodes incentives and outbound webhooks", async () => {
    await same(
      client.updateIncentiveProgram({
        enabled: true,
        rewardType: "percentage_off",
        rewardValue: 10,
        currencyCode: null,
        minOrderCents: null,
        codePrefix: "THANKS",
        expiresInDays: 30,
        requireMedia: false,
        disclosureText: renderStructuredIncentiveDisclosure({
          rewardType: "percentage_off",
          rewardValue: 10,
          requireMedia: false,
          presetId: "standard",
        }),
      }),
    );
    await same(client.getIncentiveProgram());
    await same(client.issueIncentive(ids.published));
    await same(client.listIncentiveIssuances(), "issuances");
    const campaign = await same(
      client.createSamplingCampaign({ name: "Contract seeding", productIds: ["mug"] }),
    );
    await same(client.listSamplingCampaigns(), "campaigns");
    await same(client.transitionSamplingCampaign(campaign.id, "activate"));
    await same(
      client.enrollSamplingRecipients(campaign.id, [
        { email: "first@example.com", productId: "mug" },
        { email: "second@example.com", productId: "mug" },
      ]),
    );
    const roster = await same(client.listSamplingRecipients(campaign.id), "recipients");
    expect(roster).toHaveLength(2);
    await same(client.markSamplingShipped(campaign.id, { recipientIds: [roster[0]!.id] }));
    await client.optOutSamplingRecipient(campaign.id, roster[1]!.id);
    await same(client.getSamplingCampaign(campaign.id));
    await same(client.getSyndicationAnalytics());
    const [endpoint] = await same(client.listOutboundWebhooks(), "endpoints");
    const deliveries = await same(client.listWebhookDeliveries(), "deliveries");
    expect(deliveries.length).toBeGreaterThan(0);
    await same(client.deleteOutboundWebhook(endpoint!.id));
  });

  it("W2-C decodes integration connectors, the delivery log and Flow action runs", async () => {
    const saved = await same(
      client.saveIntegration("klaviyo", {
        enabled: true,
        settings: { syncProfileAttributes: true },
        credential: "pk_contract_fixture",
      }),
      "connector",
    );
    expect(saved).toMatchObject({ kind: "klaviyo", enabled: true, credentialSet: true });
    expect(lastBody).not.toContain("pk_contract_fixture");
    const connectors = await same(client.listIntegrations(), "connectors");
    expect(connectors.map((connector) => connector.kind)).toEqual(["klaviyo"]);
    const tested = await same(client.testIntegration("klaviyo"));
    expect(tested).toMatchObject({ ok: true, statusCode: 200, shadow: false });
    await same(client.listIntegrationDeliveries({ kind: "klaviyo", limit: 10 }), "deliveries");
    await same(client.listFlowActionRuns({ limit: 10 }), "runs");
    const flowDeliveryId = randomUUID();
    await withTenantTransaction(w.pool, tenantId, (db) =>
      db.query(
        `insert into shopify_flow_delivery
           (id, tenant_id, event_id, handle, payload_json, status, attempts, next_attempt_at, last_error, created_at)
         values ($1, $2, $3, 'review-published', $4::jsonb, 'failed', 2, $5, 'timeout', $5)`,
        [
          flowDeliveryId,
          tenantId,
          `contract-flow-${flowDeliveryId}`,
          JSON.stringify({ "Review ID": ids.published }),
          w.clock.now(),
        ],
      ),
    );
    const flowDeliveries = await same(client.listFlowDeliveries({ limit: 10 }), "deliveries");
    expect(flowDeliveries.find((d) => d.id === flowDeliveryId)).toMatchObject({
      id: flowDeliveryId,
      trigger: "review-published",
      reviewId: ids.published,
    });
    const replayedFlow = await same(client.replayFlowDelivery(flowDeliveryId));
    expect(replayedFlow).toMatchObject({ ok: true, id: flowDeliveryId, status: "pending" });
    await same(client.deleteIntegration("klaviyo"));
  });

  it("decodes product groups and cross-store shares on both tenants", async () => {
    await same(
      client.upsertProductGroup({
        groupKey: "mugs",
        scope: "sku_family",
        title: "Mugs",
        members: [{ productId: "mug", role: "primary" }],
      }),
    );
    await same(
      client.addProductGroupMember("mugs", { members: [{ productId: "cup", role: "member" }] }),
    );
    await same(client.removeProductGroupMember("mugs", "cup"));
    await same(client.listProductGroups(), "groups");
    const share = await same(
      client.createProductGroupShare("mugs", {
        targetTenantId: otherTenantId,
        targetProductId: "their-mug",
      }),
    );
    await same(other.listIncomingShares(), "shares");
    await same(other.acceptIncomingShare(share.id));
    await same(other.revokeIncomingShare(share.id));
    await same(client.revokeProductGroupShare("mugs", share.id));
    expect(await same(client.deleteGroup("mugs"))).toEqual({ deleted: true, productIds: ["mug"] });
    const left = await same(client.listProductGroups(), "groups");
    expect(left.map((group) => group.groupKey)).not.toContain("mugs");
    await expect(client.deleteGroup("mugs")).rejects.toMatchObject({ status: 404 });
  });

  it("decodes feeds, retail syndication and Shop app ingest", async () => {
    await same(client.rotateFeedToken("google_v2_4"));
    await same(client.listFeedStatus(), "channels");
    const target = await same(
      client.upsertSyndicationTarget({
        partner: "walmart",
        channel: "retail_syndication",
        transport: "https_push",
        endpointUrl: "https://walmart.example.com/reviews",
      }),
      "target",
    );
    await same(client.listSyndicationTargets(), "targets");
    await same(client.enqueueSyndicationDelivery({ targetId: target.id, batchKey: "batch-1" }));
    await same(client.dispatchSyndicationDeliveries({ limit: 5 }));
    const deliveries = await same(client.listSyndicationDeliveries(), "deliveries");
    expect(deliveries).toHaveLength(1);
    await same(client.getGsrEligibility());
    await same(
      client.disableSyndicationTarget(target.id, target.updatedAt.toISOString()),
      "target",
    );
    await same(client.ingestShopApp({ reviews: [] }));
    expect(await same(client.getShopIntake())).toEqual({ batches: [] });
  });

  it("decodes the request email preview and test send", async () => {
    // This store offers a reward, so only a vetted draft is shown as written (R43).
    const draft = renderVettedSolicitationTemplate("en", "quick_check_in").email;
    const preview = await same(
      client.previewRequestEmail({ emailTemplate: { ...DEFAULT_EMAIL_TEMPLATE, ...draft } }),
    );
    expect(preview.html).toContain(draft.ctaLabel);
    const sent = await same(
      client.sendTestRequestEmail({ to: "staff@example.com", step: "reminder" }),
    );
    expect(sent.subject.startsWith("[Test] ")).toBe(true);
  });

  it("decodes the store and product QR codes", async () => {
    const store = await same(client.getStoreQrCode());
    expect(store.filename).toBe("archway-reviews-qr-store.svg");
    expect(store.targetUrl).toMatch(/\/qr\/store\?utm_source=qr&utm_medium=packaging$/);
    const product = await same(client.getProductQrCode("mug"));
    expect(product.filename).toBe("archway-reviews-qr-mug.svg");
    expect(product.svg.startsWith("<svg ")).toBe(true);
  });

  it("decodes config v1, the MCP manifest, the profile, experiments and imports", async () => {
    await same(client.getConfigSchema());
    await same(client.getMcpManifest());
    const exported = await same(client.exportConfigV1());
    await same(client.validateConfigV1(exported.config));
    await same(client.diffConfigV1(exported.config));
    await same(client.applyConfigV1({ config: exported.config }));
    const profile = await same(client.exportProfile());
    const plan = await same(client.planProfile(profile.profile));
    await same(
      client.applyProfile({
        profile: profile.profile,
        expectedVersion: plan.baseVersion,
        planHash: plan.planHash,
      }),
    );
    await same(client.listExperiments(), "experiments");
    const attribution = await same(client.getAttributionSummary({ days: 30 }));
    expect(attribution).toMatchObject({ days: 30, influencedOrders: 0, attributionWindowDays: 7 });
    await same(client.getExperimentLift("exp-contract"));
    await same(client.refreshExperimentRollups());
    await same(client.runImport({ format: "judgeme", payload: JUDGEME_CSV }));
    await same(client.copyImportPictures({ format: "judgeme", payload: JUDGEME_CSV, from: 0 }));
    expect(await same(client.listImports(), "imports")).toMatchObject([
      { source: "import_judgeme", status: "completed" },
    ]);
    await same(
      client.createBillingSubscription({
        planTier: "growth",
        billingInterval: "monthly",
        returnUrl: "https://merchant.example/return",
      }),
    );
  });

  it("decodes custom question create, list, update and delete", async () => {
    const fit = await same(
      client.createCustomQuestion({
        attributeKey: "fit",
        kind: "scale_1_5",
        label: "Fit",
        helpText: "How did it fit?",
        lowLabel: "Runs Small",
        midLabel: "True to Size",
        highLabel: "Runs Large",
      }),
    );
    const skin = await same(
      client.createCustomQuestion({
        attributeKey: "skin-type",
        kind: "profile_attribute",
        label: "Skin type",
        options: ["Oily", "Dry", "Combination"],
        displayOnReviewCard: true,
        scope: "products",
        productIds: ["serum"],
        sortOrder: 1,
      }),
    );
    expect((await same(client.listCustomQuestions(), "questions")).map((q) => q.id)).toEqual([
      fit.id,
      skin.id,
    ]);
    const disabled = await same(client.updateCustomQuestion(fit.id, { enabled: false }));
    expect(disabled.enabled).toBe(false);
    await same(client.deleteCustomQuestion(skin.id));
    expect((await other.listCustomQuestions()).length).toBe(0);
  });

  it("binds the Studio draft and reply to the decision the merchant inspected", async () => {
    const reviewId = await submit("cup", "This comment is about delivery.");
    await decide(reviewId, { action: "publish" });
    const readSource = async () => {
      const page = await client.listDecidedReviews({ limit: 100 });
      const row = page.items.find((item) => item.id === reviewId)!;
      return { revision: row.revisionN, decisionId: row.decision.id };
    };
    const expectedSource = await readSource();
    const draft = await same(client.draftAiReply(reviewId, expectedSource));
    const input = {
      expectedSource,
      body: draft.draftBody,
      shownOnSite: true,
      emailed: false,
      commandId: randomUUID(),
    };
    const accepted = await same(client.postReply(reviewId, input));
    await expect(client.postReply(reviewId, input)).rejects.toMatchObject({
      status: 409,
      code: "command_conflict",
    });
    const secondWindow = clientFor(tenantId);
    await secondWindow.decideReview(reviewId, {
      decision: {
        action: "unpublish",
        revision: 1,
        reason: "unrelated",
        evidence: { kind: "span", quote: "delivery" },
      },
      commandId: randomUUID(),
    });
    const fresh = await readSource();
    expect(fresh.revision).toBe(expectedSource.revision);
    expect(fresh.decisionId).not.toBe(expectedSource.decisionId);
    const stale = { status: 409, code: "stale_revision" };
    await expect(client.draftAiReply(reviewId, expectedSource)).rejects.toMatchObject(stale);
    await expect(
      client.postReply(reviewId, { ...input, commandId: randomUUID() }),
    ).rejects.toMatchObject(stale);
    const replies = await client.listReviewReplies(reviewId, { limit: 10 });
    expect(replies.total).toBe(1);
    expect(replies.items.map((reply) => reply.id)).toEqual([accepted.id]);
  });

  it("matches the privacy export, order backfill and SMS credential routes", async () => {
    const saved = await saveDataRequestExport(w.pool, {
      tenantId,
      shopifyDataRequestId: "dr-contract-1",
      payload: { shop: "contract", reviews: [] },
      reviewCount: 0,
      questionCount: 0,
      samplingCount: 0,
      createdAt: w.clock.now(),
      expiresAt: new Date(w.clock.now().getTime() + 30 * DAY),
    });
    const list = await client.listDataRequestExports({ limit: 10 });
    expect(list.exports.some((row) => row.id === saved.id)).toBe(true);
    const raw = await client.getDataRequestExport(saved.id);
    expect(JSON.parse(raw)).toEqual({ shop: "contract", reviews: [] });
    const backfill = await same(
      client.runOrderBackfill({ mode: "evidence_only", lookbackDays: 30 }),
    );
    expect(backfill.ordersScanned).toBe(0);
    const sms = await same(
      client.saveSmsCredentials({
        provider: "twilio",
        accountSid: `AC${"a".repeat(32)}`,
        authToken: "b".repeat(32),
        senderNumbers: ["+14155550199"],
      }),
    );
    expect(sms).toMatchObject({ provider: "twilio" });
  });

  it("decodes cutover activation, overlap remoderation and reconnect refusal", async () => {
    const cutover = await same(
      client.activateCutover({
        confirmIncumbentDisabled: true,
        enableMetafieldSync: true,
        enableRequests: false,
      }),
    );
    expect(cutover).toMatchObject({
      ok: true,
      metafieldSyncEnabled: true,
      requestsEnabled: false,
    });
    const first = [
      "id,product_id,product_handle,rating,title,body,reviewer_name,review_date,status",
      "rm-1,101,mug,5,Nice,First text,Ana,2026-11-01T10:00:00Z,published",
      "rm-2,101,mug,4,Good,Second text,Ben,2026-11-02T10:00:00Z,published",
    ].join("\n");
    const second = [
      "id,product_id,product_handle,rating,title,body,reviewer_name,review_date,status",
      "rm-1,101,mug,5,Nice,Updated first text,Ana,2026-11-01T10:00:00Z,published",
      "rm-2,101,mug,4,Good,Updated second text,Ben,2026-11-02T10:00:00Z,published",
    ].join("\n");
    await client.runImport({ format: "judgeme", payload: first });
    const overlap = await client.runImport({ format: "judgeme", payload: second });
    expect(overlap.counts.remoderationOpened).toBe(2);
    const page = await same(client.listRemoderation({ limit: 10, offset: 0 }));
    expect(page.totalOpen).toBe(2);
    expect(page.items).toHaveLength(2);
    const [firstItem, secondItem] = page.items;
    const single = await same(client.resolveRemoderation(firstItem!.id, "keep_existing"));
    expect(single).toMatchObject({
      ok: true,
      id: firstItem!.id,
      resolution: "keep_existing",
    });
    const bulk = await same(client.bulkResolveRemoderation([secondItem!.id], "accept_incoming"));
    expect(bulk).toMatchObject({ ok: true, resolved: 1 });
    await expect(client.reconnectHost()).rejects.toMatchObject({ status: 404 });
  });

  it("exercised every JSON endpoint of the client", () => {
    const every = Object.keys(createReviewsAdminClient({ baseUrl: APP }));
    expect(every.filter((name) => !called.has(name)).toSorted()).toEqual(NOT_EXERCISED.toSorted());
  });
});
