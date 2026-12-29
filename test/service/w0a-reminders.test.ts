import { createHmac, randomUUID } from "node:crypto";
import { CaptureMailProvider, type SuppressionReason } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCollectionHandler } from "../../src/api/collection.ts";
import { createWebhooksHandler, signSesFeedback } from "../../src/api/webhooks.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { createCollectionService } from "../../src/service/collection.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createWorld, DAY, lead, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const RESEND_SECRET = `whsec_${Buffer.from("resend-webhook-secret-for-tests!").toString("base64")}`;
const SES_SECRET = "ses-webhook-secret-for-tests-32-bytes!";

class HtmlCapture extends CaptureMailProvider {
  readonly htmls: string[] = [];
  override async sendRaw(payload: Parameters<CaptureMailProvider["sendRaw"]>[0]) {
    this.htmls.push(payload.html);
    return super.sendRaw(payload);
  }
}

function signResend(body: string, nowSec: number, id = `msg_${randomUUID()}`) {
  const key = Buffer.from(RESEND_SECRET.slice("whsec_".length), "base64");
  const signature = createHmac("sha256", key).update(`${id}.${nowSec}.${body}`).digest("base64");
  return {
    "webhook-id": id,
    "webhook-timestamp": String(nowSec),
    "webhook-signature": `v1,${signature}`,
    "content-type": "application/json",
  };
}

describe("W0-A review-request reminders: 0..2 reminders, no engagement gate, engagement webhooks", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function setup(
    reminders: 0 | 1 | 2,
    requestKeys = keyring,
    host: "shopify" | "commerce" = "shopify",
    email = `buyer-${randomUUID()}@example.com`,
  ) {
    const shopKey = `${randomUUID()}.example.com`;
    const { id: tenantId, publicKey } = await w.core.createTenant({ host, shopKey });
    const proposal = {
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      requestPolicy: {
        enabled: true,
        delayBasis: "delivered",
        delayDays: 7,
        fallbackDays: 14,
        reminders,
        reminderDelayDays: 3,
        dedupWindowDays: 7,
        consentMode: "subscribed_only",
        excludedProductIds: [],
        senderName: "Test Store",
        senderDomain: "mail.test-store.example.com",
        postalAddress: "100 Main St, Austin, TX 78701",
        senderAdapter: "capture",
      },
    };
    await w.core.applyProfile(
      tenantId,
      proposal,
      await w.core.planProfile(tenantId, proposal),
      lead,
    );
    const capture = new HtmlCapture();
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring: requestKeys,
      core: w.core,
      mailProvider: capture,
      senderHmacSecret: "sender-hmac-secret-32bytes-test!",
      appBaseUrl: "https://reviews.example.com",
    });
    const orderId = `ord-${randomUUID()}`;
    await requests.recordOrderCreated(tenantId, {
      orderId,
      customerId: null,
      email,
      displayName: "Buyer",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [{ lineItemId: "li-1", productId: "prod-1", title: "Mug", imageUrl: null }],
    });
    await requests.handleFulfillmentDelivered(tenantId, orderId);
    const sentTo = () =>
      capture.sent.filter((m) => m.workspaceId === tenantId && m.toEmail === email);
    const steps = async () =>
      (
        await w.pool.query<{ step: string; state: string; exit_reason: string | null }>(
          "select step::text, state::text, exit_reason::text from request where tenant_id = $1 and order_id = $2 order by step",
          [tenantId, orderId],
        )
      ).rows;
    async function checkpoint(step: string) {
      const saved = await w.pool.query(
        `insert into workflow_steps (run_id, step_id, status, output_json, completed_at)
         select run_id, 'evaluate_eligibility', 'completed', '{"action":"send","itemCount":1}', $3
         from workflow_runs where workspace_id = $1 and input_json->>'step' = $2`,
        [tenantId, step, w.clock.now()],
      );
      expect(saved.rowCount).toBe(1);
    }
    /** Moves to the first send, then through each reminder slot, then far past them. */
    async function runAll() {
      w.clock.advance(7 * DAY);
      await requests.processDueJobs("w");
      for (let i = 0; i < 4; i++) {
        w.clock.advance(3 * DAY);
        await requests.processDueJobs("w");
      }
      w.clock.advance(30 * DAY);
      await requests.processDueJobs("w");
    }
    return {
      tenantId,
      publicKey,
      shopKey,
      orderId,
      email,
      capture,
      requests,
      sentTo,
      steps,
      runAll,
      proposal,
      checkpoint,
    };
  }

  it.each([0, 1, 2] as const)(
    "reminders: %i sends exactly 1 + %i emails to a buyer who never opens or clicks",
    async (reminders) => {
      const t = await setup(reminders);
      await t.runAll();
      expect(t.sentTo()).toHaveLength(1 + reminders);
      expect(t.sentTo().map((m) => m.subject)).toEqual(
        [
          "How was your order from Test Store?",
          "A quick reminder from Test Store",
          "Last reminder: how was your order from Test Store?",
        ].slice(0, 1 + reminders),
      );
      expect(await t.steps()).toEqual(
        [
          { step: "first", state: "sent", exit_reason: null },
          { step: "reminder", state: "sent", exit_reason: null },
          { step: "reminder_2", state: "sent", exit_reason: null },
        ].slice(0, 1 + reminders),
      );
    },
  );

  it.each([
    { cap: 0, resume: false },
    { cap: 1, resume: false },
    { cap: 0, resume: true },
  ])("honors a lower cap after queueing a reminder %j", async ({ cap, resume }) => {
    const t = await setup(2);
    w.clock.advance(7 * DAY);
    await t.requests.processDueJobs("first");
    if (cap === 1) {
      w.clock.advance(3 * DAY);
      await t.requests.processDueJobs("first-reminder");
    }
    expect(t.sentTo()).toHaveLength(1 + cap);
    const queued = cap === 0 ? "reminder" : "reminder_2";
    expect((await t.steps()).at(-1)).toMatchObject({ step: queued, state: "scheduled" });
    if (resume) await t.checkpoint(queued);
    const update = {
      ...t.proposal,
      requestPolicy: { ...t.proposal.requestPolicy, reminders: cap },
    };
    await w.core.applyProfile(
      t.tenantId,
      update,
      await w.core.planProfile(t.tenantId, update),
      lead,
    );
    w.clock.advance(3 * DAY);
    await t.requests.processDueJobs("after-change");
    expect(t.sentTo()).toHaveLength(1 + cap);
    expect((await t.steps()).at(-1)).toEqual({
      step: queued,
      state: "not_requested",
      exit_reason: "paused",
    });
  });

  it("rechecks product exclusions after resuming an eligible email", async () => {
    const t = await setup(1);
    w.clock.advance(7 * DAY);
    await t.checkpoint("first");
    const update = {
      ...t.proposal,
      requestPolicy: { ...t.proposal.requestPolicy, excludedProductIds: ["prod-1"] },
    };
    await w.core.applyProfile(
      t.tenantId,
      update,
      await w.core.planProfile(t.tenantId, update),
      lead,
    );
    await t.requests.processDueJobs("resume");
    expect(t.sentTo()).toHaveLength(0);
    expect(await t.steps()).toEqual([
      { step: "first", state: "not_requested", exit_reason: "product_excluded" },
    ]);
  });

  it.each(["first", "reminder", "reminder_2"] as const)(
    "withholds a checkpointed %s after the buyer reviews the item onsite",
    async (step) => {
      const t = await setup(2);
      const previous = ["first", "reminder", "reminder_2"].indexOf(step);
      w.clock.advance(7 * DAY);
      for (let i = 0; i < previous; i++) {
        await t.requests.processDueJobs("earlier");
        w.clock.advance(3 * DAY);
      }
      expect(t.sentTo()).toHaveLength(previous);
      await t.checkpoint(step);
      const collection = createCollectionService({
        pool: w.pool,
        clock: w.clock,
        keyring,
        core: w.core,
      });
      await collection.submitOnsite(t.publicKey, {
        productId: "prod-1",
        email: t.email,
        rating: 1,
        body: "The handle chipped.",
      });
      // No signed link was used. The first request has no submitted marker.
      expect((await t.steps())[0]?.state).toBe(previous ? "sent" : "scheduled");
      await t.requests.processDueJobs("resume");
      w.clock.advance(30 * DAY);
      await t.requests.processDueJobs("retry");
      expect(t.sentTo()).toHaveLength(previous);
      expect((await t.steps()).at(-1)).toEqual({
        step,
        state: "not_requested",
        exit_reason: "already_reviewed",
      });
    },
  );

  it("keeps the resumed invitation scoped to the buyer, shop and included products", async () => {
    const t = await setup(0);
    w.clock.advance(7 * DAY);
    await t.checkpoint("first");
    const collection = createCollectionService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
    });
    const erased = await collection.submitOnsite(t.publicKey, {
      productId: "prod-1",
      email: t.email,
      rating: 5,
      body: "I liked the color.",
    });
    await w.core.eraseReview(t.tenantId, erased.reviewId);
    for (const [publicKey, email, productId] of [
      [t.publicKey, "other@example.com", "prod-1"],
      [t.publicKey, t.email, "other"],
      [(await w.tenant()).publicKey, t.email, "prod-1"],
    ] as const) {
      await collection.submitOnsite(publicKey, {
        productId,
        email,
        rating: 5,
        body: "Nice finish.",
      });
    }
    await t.requests.processDueJobs("resume");
    expect(t.sentTo()).toHaveLength(1);
  });

  it("checks a guest's current address across key rotation when dispatch resumes", async () => {
    const t = await setup(
      0,
      derivedKeyring(
        {
          k1: new Uint8Array(32).fill(7),
          k2: new Uint8Array(32).fill(8),
        },
        "k2",
      ),
    );
    const collection = createCollectionService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
    });
    await collection.submitOnsite(t.publicKey, {
      productId: "prod-1",
      email: t.email,
      rating: 5,
      body: "I like it.",
    });
    w.clock.advance(7 * DAY);
    await t.checkpoint("first");
    await t.requests.processDueJobs("resume");
    expect(t.sentTo()).toHaveLength(0);
    expect(await t.steps()).toEqual([
      { step: "first", state: "not_requested", exit_reason: "already_reviewed" },
    ]);
  });

  it("sends reminder #2 three days after reminder #1, not before", async () => {
    const t = await setup(2);
    w.clock.advance(7 * DAY);
    await t.requests.processDueJobs("w");
    w.clock.advance(3 * DAY);
    await t.requests.processDueJobs("w");
    expect(t.sentTo()).toHaveLength(2);
    w.clock.advance(3 * DAY - 60_000);
    await t.requests.processDueJobs("w");
    expect(t.sentTo()).toHaveLength(2);
    w.clock.advance(60_000);
    await t.requests.processDueJobs("w");
    expect(t.sentTo()).toHaveLength(3);
  });

  it.each([false, true])(
    "stops after a signed review, including on replay (%s)",
    async (resume) => {
      const t = await setup(2);
      w.clock.advance(7 * DAY);
      await t.requests.processDueJobs("w");
      w.clock.advance(3 * DAY);
      await t.requests.processDueJobs("w");
      expect(t.sentTo()).toHaveLength(2);

      if (resume) await t.checkpoint("reminder_2");
      // The order CTA follows any product-specific links.
      const token = [...t.capture.htmls.at(-1)!.matchAll(/\/v1\/collect\/([^"?]+)[?"]/g)].at(
        -1,
      )?.[1];
      expect(token).toBeTruthy();
      const collection = createCollectionService({
        pool: w.pool,
        clock: w.clock,
        keyring,
        core: w.core,
      });
      await collection.submitByToken(token!, { productId: "prod-1", rating: 2, body: "Chipped." });

      w.clock.advance(30 * DAY);
      await t.requests.processDueJobs("w");
      expect(t.sentTo()).toHaveLength(2);
      expect(await t.steps()).toEqual([
        { step: "first", state: "submitted", exit_reason: null },
        { step: "reminder", state: "sent", exit_reason: null },
        { step: "reminder_2", state: "not_requested", exit_reason: "already_reviewed" },
      ]);
    },
  );

  async function suppressions(tenantId: string) {
    const { rows } = await w.pool.query(
      "select reason, source, suppressed_at, xmin::text as version from mail_suppression_v2 where tenant_id=$1",
      [tenantId],
    );
    return rows;
  }

  it.each(["shopify", "commerce"] as const)(
    "one-click retries on %s preserve the first opt-out and stop a resumed reminder only in that shop",
    async (host) => {
      const t = await setup(1, keyring, host);
      const other = await setup(1, keyring, host === "shopify" ? "commerce" : "shopify", t.email);
      const handler = createCollectionHandler({
        requests: t.requests,
        collection: createCollectionService({
          pool: w.pool,
          clock: w.clock,
          keyring,
          core: w.core,
        }),
      });
      w.clock.advance(7 * DAY);
      await t.requests.processDueJobs("first");
      expect(t.sentTo()).toHaveLength(1);
      await t.checkpoint("reminder");
      const mail = t.sentTo()[0]!;
      const link = mail.headers["List-Unsubscribe"]!.slice(1, -1);
      expect(mail.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
      expect((await handler(new Request(link))).status).toBe(200);
      expect(await suppressions(t.tenantId)).toEqual([]);

      async function unsubscribe() {
        const result = await handler(
          new Request(link, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: mail.headers["List-Unsubscribe-Post"]!,
          }),
        );
        expect(result.status).toBe(200);
        expect(await result.json()).toEqual({ unsubscribed: true });
      }

      await unsubscribe();
      const original = await suppressions(t.tenantId);
      expect(original).toMatchObject([
        { reason: "unsubscribe", source: "rfc8058_one_click", suppressed_at: w.clock.now() },
      ]);
      w.clock.advance(DAY);
      await Promise.all([unsubscribe(), unsubscribe()]);
      if (process.env.REVIEWS_UNSUBSCRIBE_BENCH === "1") {
        const elapsedMs = [];
        const cpu = process.cpuUsage();
        for (let i = 0; i < 100; i++) {
          const start = performance.now();
          await unsubscribe();
          elapsedMs.push(performance.now() - start);
        }
        const usage = process.cpuUsage(cpu);
        const sorted = elapsedMs.toSorted((a, b) => a - b);
        console.info(
          JSON.stringify({
            operation: "unsubscribe-replay",
            host,
            p50Ms: sorted[49],
            p95Ms: sorted[94],
            p99Ms: sorted[98],
            nodeCpuMs: (usage.user + usage.system) / 1000,
            nodePeakRssKiB: process.resourceUsage().maxRSS,
            elapsedMs,
          }),
        );
      }
      w.clock.advance(2 * DAY);
      await t.requests.processDueJobs("reminders");
      await t.requests.processDueJobs("retry");
      expect(t.sentTo()).toHaveLength(1);
      expect((await t.steps()).at(-1)).toEqual({
        step: "reminder",
        state: "not_requested",
        exit_reason: "suppressed",
      });
      expect(
        t.capture.sent.filter((m) => m.workspaceId === other.tenantId).map((m) => m.toEmail),
      ).toEqual([t.email, t.email]);
      expect(await suppressions(other.tenantId)).toEqual([]);
      expect(await suppressions(t.tenantId)).toEqual(original);
    },
  );

  it.each(["import", "complaint"] as const)(
    "one-click preserves earlier %s evidence and still permits stronger suppression",
    async (existing) => {
      const t = await setup(0);
      w.clock.advance(7 * DAY);
      await t.requests.processDueJobs("first");
      const mail = t.sentTo()[0]!;
      const token = new URL(mail.headers["List-Unsubscribe"]!.slice(1, -1)).searchParams.get(
        "token",
      )!;
      const feedback = {
        workspaceId: t.tenantId,
        email: t.email,
        provider: "capture",
        providerMessageId: mail.providerMessageId,
      } as const;
      if (existing === "import") {
        const input = {
          vendor: "okendo",
          host: "shopify",
          shopKey: t.shopKey,
          rows: [
            {
              channel: "email",
              address: t.email,
              optOut: true,
              optedOutAt: w.clock.now().toISOString(),
            },
          ],
        };
        const { planHash } = await t.requests.importOptOuts(t.tenantId, lead, {
          ...input,
          mode: "preview",
        });
        await t.requests.importOptOuts(t.tenantId, lead, { ...input, mode: "apply", planHash });
      } else {
        await t.requests.sender.handleFeedback({ ...feedback, kind: "complaint" });
      }
      const before = await suppressions(t.tenantId);
      expect(before).toMatchObject([
        existing === "import" ? { source: "import:okendo" } : { reason: "spam_complaint" },
      ]);
      w.clock.advance(DAY);
      expect((await t.requests.handleOneClickUnsubscribe(token)).ok).toBe(true);
      expect(await suppressions(t.tenantId)).toEqual(before);
      await t.requests.sender.handleFeedback({ ...feedback, kind: "hard_bounce" });
      expect(await suppressions(t.tenantId)).toMatchObject([{ reason: "hard_bounce" }]);
    },
  );

  it.each(["manual_suppressed", "soft_bounce_threshold"] as const)(
    "records an explicit one-click opt-out over %s, even if the earlier hold repeats",
    async (reason) => {
      const t = await setup(0);
      w.clock.advance(7 * DAY);
      await t.requests.processDueJobs("first");
      const link = t.sentTo()[0]!.headers["List-Unsubscribe"]!.slice(1, -1);
      const token = new URL(link).searchParams.get("token")!;
      const hold = () =>
        t.requests.sender.recordSuppression({
          workspaceId: t.tenantId,
          email: t.email,
          reason,
          source: "previous-hold",
        });
      await hold();
      w.clock.advance(DAY);
      expect((await t.requests.handleOneClickUnsubscribe(token)).ok).toBe(true);
      const original = await suppressions(t.tenantId);
      expect(original).toMatchObject([
        { reason: "unsubscribe", source: "rfc8058_one_click", suppressed_at: w.clock.now() },
      ]);
      await hold();
      expect(await suppressions(t.tenantId)).toEqual(original);
    },
  );

  it("retains the stronger suppression across all pairs of sender reasons", async () => {
    const t = await setup(0);
    const rank = {
      manual_suppressed: 0,
      soft_bounce_threshold: 0,
      unsubscribe: 1,
      spam_complaint: 2,
      invalid_email: 3,
      hard_bounce: 3,
      erased_tombstone: 4,
    } satisfies Record<SuppressionReason, number>;
    const reasons = Object.keys(rank) as SuppressionReason[];
    for (const first of reasons) {
      for (const next of reasons) {
        const recipient = { workspaceId: t.tenantId, email: `${first}-${next}@example.com` };
        const sender = t.requests.sender;
        await sender.recordSuppression({ ...recipient, reason: first, source: "first" });
        await sender.recordSuppression({ ...recipient, reason: next, source: "next" });
        const decision = await sender.checkMailability({
          ...recipient,
          stream: "reviews_request",
          hasMarketingConsent: true,
        });
        expect(decision, `${first} followed by ${next}`).toEqual({
          mailable: false,
          reason: rank[next] >= rank[first] ? next : first,
        });
      }
    }
  });

  it("stops the reminders once the buyer unsubscribes with one click", async () => {
    const t = await setup(2);
    w.clock.advance(7 * DAY);
    await t.requests.processDueJobs("w");
    w.clock.advance(3 * DAY);
    await t.requests.processDueJobs("w");
    const header = t.sentTo().at(-1)!.headers["List-Unsubscribe"]!;
    const unsubscribeToken = new URL(header.slice(1, -1)).searchParams.get("token")!;
    expect((await t.requests.handleOneClickUnsubscribe(unsubscribeToken)).ok).toBe(true);

    w.clock.advance(30 * DAY);
    await t.requests.processDueJobs("w");
    expect(t.sentTo()).toHaveLength(2);
    expect((await t.steps()).at(-1)).toEqual({
      step: "reminder_2",
      state: "not_requested",
      exit_reason: "suppressed",
    });
  });

  it("stops the reminders once the first email hard-bounces", async () => {
    const t = await setup(2);
    w.clock.advance(7 * DAY);
    await t.requests.processDueJobs("w");
    const first = t.sentTo()[0]!;
    await t.requests.sender.handleFeedback({
      workspaceId: t.tenantId,
      email: t.email,
      kind: "hard_bounce",
      provider: "capture",
      providerMessageId: first.providerMessageId,
    });

    w.clock.advance(30 * DAY);
    await t.requests.processDueJobs("w");
    expect(t.sentTo()).toHaveLength(1);
    expect((await t.steps()).at(-1)).toEqual({
      step: "reminder",
      state: "not_requested",
      exit_reason: "suppressed",
    });
  });

  describe("Resend and SES engagement webhooks", () => {
    async function sentRequest() {
      const t = await setup(1);
      w.clock.advance(7 * DAY);
      await t.requests.processDueJobs("w");
      const { rows } = await w.pool.query<{ provider_message_id: string }>(
        "select provider_message_id from request where tenant_id = $1 and order_id = $2 and step = 'first'",
        [t.tenantId, t.orderId],
      );
      const handler = createWebhooksHandler({
        requests: t.requests,
        resendSecrets: [RESEND_SECRET],
        sesWebhookSecret: SES_SECRET,
        resolveMailWorkspaceId: async () => t.tenantId,
        clock: w.clock,
      });
      const engagement = async () =>
        (
          await w.pool.query<{
            delivered_at: Date | null;
            opened_at: Date | null;
            clicked_at: Date | null;
          }>(
            "select delivered_at, opened_at, clicked_at from request where tenant_id = $1 and order_id = $2 and step = 'first'",
            [t.tenantId, t.orderId],
          )
        ).rows[0]!;
      return { ...t, messageId: rows[0]!.provider_message_id, handler, engagement };
    }

    const nowSec = () => Math.floor(w.clock.now().getTime() / 1000);

    function resendRequest(type: string, emailId: string, signed = true) {
      const body = JSON.stringify({
        type,
        created_at: w.clock.now().toISOString(),
        data: { email_id: emailId, to: ["someone@example.com"] },
      });
      return new Request("https://reviews.example.com/v1/webhooks/mail/resend", {
        method: "POST",
        headers: signed ? signResend(body, nowSec()) : { "content-type": "application/json" },
        body,
      });
    }

    function sesRequest(eventType: string, messageId: string) {
      const body = JSON.stringify({
        eventType,
        mail: { messageId, destination: ["someone@example.com"] },
        [eventType.toLowerCase()]: { timestamp: w.clock.now().toISOString() },
      });
      const ts = nowSec();
      return new Request("https://reviews.example.com/v1/webhooks/mail/ses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-archway-ses-signature": signSesFeedback(SES_SECRET, body, ts),
          "x-archway-ses-timestamp": String(ts),
        },
        body,
      });
    }

    it("records Resend email.delivered, email.opened and email.clicked once each", async () => {
      const t = await sentRequest();
      const delivered = await t.handler(resendRequest("email.delivered", t.messageId));
      expect(delivered.status).toBe(200);
      const opened = await t.handler(resendRequest("email.opened", t.messageId));
      expect(opened.status).toBe(200);
      expect(await opened.json()).toEqual({ ok: true, kind: "opened", recorded: true });
      const openedAt = (await t.engagement()).opened_at;
      expect(openedAt).not.toBeNull();

      w.clock.advance(60_000);
      await t.handler(resendRequest("email.opened", t.messageId));
      const clicked = await t.handler(resendRequest("email.clicked", t.messageId));
      expect(await clicked.json()).toEqual({ ok: true, kind: "clicked", recorded: true });

      const after = await t.engagement();
      expect(after.delivered_at).not.toBeNull();
      expect(after.opened_at).toEqual(openedAt);
      expect(after.clicked_at).not.toBeNull();
    });

    it("refuses an unsigned Resend open and ignores a message id it never sent", async () => {
      const t = await sentRequest();
      const unsigned = await t.handler(resendRequest("email.opened", t.messageId, false));
      expect(unsigned.status).toBe(401);
      const unknown = await t.handler(resendRequest("email.opened", "re_not_ours"));
      expect(await unknown.json()).toEqual({ ok: true, kind: "opened", recorded: false });
      expect((await t.engagement()).opened_at).toBeNull();
    });

    it("never records another tenant's message id", async () => {
      const t = await sentRequest();
      const other = await w.tenant();
      const handler = createWebhooksHandler({
        requests: t.requests,
        resendSecrets: [RESEND_SECRET],
        resolveMailWorkspaceId: async () => other.id,
        clock: w.clock,
      });
      const res = await handler(resendRequest("email.opened", t.messageId));
      expect(await res.json()).toEqual({ ok: true, kind: "opened", recorded: false });
      expect((await t.engagement()).opened_at).toBeNull();
    });

    it("records SES Open and Click events", async () => {
      const t = await sentRequest();
      const open = await t.handler(sesRequest("Open", t.messageId));
      expect(await open.json()).toEqual({ ok: true, kind: "opened", recorded: true });
      const click = await t.handler(sesRequest("Click", t.messageId));
      expect(await click.json()).toEqual({ ok: true, kind: "clicked", recorded: true });
      const after = await t.engagement();
      expect(after.opened_at).not.toBeNull();
      expect(after.clicked_at).not.toBeNull();
    });
  });
});
