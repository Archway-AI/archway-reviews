import { createHmac, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createWebhooksHandler, signSesFeedback } from "../../src/api/webhooks.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, lead, type World } from "../support/world.ts";

const signingKey = "test-feedback-signing-key-at-least-32-bytes";
const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const email = "buyer@example.com";

describe("authenticated bounce attribution", () => {
  let w: World;
  let app: pg.Pool;
  beforeAll(async () => {
    w = await createWorld();
    app = await reviewsAppPool(w.pool, 1);
  });
  afterAll(async () => {
    await app.end();
    await w.close();
  });

  async function setup(
    provider: "resend" | "ses_tenant",
    adapter?: "campaigns" | "klaviyo_event",
    scheduledAs?: "campaigns" | "resend",
  ) {
    const messageId = randomUUID();
    const events: string[] = [];
    const requests = createRequestService({
      pool: app,
      core: w.core,
      clock: w.clock,
      keyring,
      expectedSenderAdapter: adapter ?? provider,
      mailProvider: {
        provider,
        async sendRaw() {
          return { providerMessageId: messageId };
        },
      },
      senderHmacSecret: "test-hmac-secret-at-least-32-bytes",
      appBaseUrl: "https://reviews.example.com",
      onMessagingEvent: async (event) => {
        events.push(event.event_name);
      },
    });
    async function shop(host: "shopify" | "commerce") {
      const { id } = await w.core.createTenant({ host, shopKey: randomUUID() + ".example.com" });
      const proposal = {
        schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
        requestPolicy: {
          enabled: true,
          delayDays: 0,
          reminders: 0,
          senderName: "Test Store",
          postalAddress: "1 Sample Road",
          senderAdapter: adapter ?? provider,
        },
      };
      const initial = scheduledAs
        ? { ...proposal, requestPolicy: { ...proposal.requestPolicy, senderAdapter: scheduledAs } }
        : proposal;
      await w.core.applyProfile(id, initial, await w.core.planProfile(id, initial), lead);
      await requests.recordOrderCreated(id, {
        orderId: "order",
        customerId: "buyer",
        email,
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "line", productId: "product", title: "Cup", imageUrl: null }],
      });
      await requests.handleFulfillmentDelivered(id, "order");
      if (scheduledAs)
        await w.core.applyProfile(id, proposal, await w.core.planProfile(id, proposal), lead);
      return id;
    }
    const first = await shop("shopify");
    const second = await shop("commerce");
    const handlerFor = (feedbackOnly: boolean) =>
      createWebhooksHandler({
        requests: feedbackOnly ? { sender: requests.sender } : requests,
        clock: w.clock,
        resendSecrets: ["whsec_" + Buffer.from(signingKey).toString("base64")],
        sesWebhookSecret: signingKey,
        resolveMailWorkspaceId: async (_, raw) =>
          JSON.parse(new TextDecoder().decode(raw)).workspaceId,
      });
    const handler = handlerFor(false);
    const feedback = handlerFor(true);
    function report(
      tenantId: string,
      opts: {
        provider?: "ses_tenant" | "resend";
        id?: string;
        recipients?: string[];
        unsigned?: boolean;
        soft?: boolean;
        feedbackOnly?: boolean;
      } = {},
    ) {
      const target = opts.provider ?? provider;
      const id = opts.id ?? messageId;
      const recipients = opts.recipients ?? [email];
      const ts = Math.floor(w.clock.now().getTime() / 1000);
      const bounceType = opts.soft ? "Transient" : "Permanent";
      const ses = target === "ses_tenant";
      const body = JSON.stringify(
        ses
          ? {
              workspaceId: tenantId,
              eventType: "Bounce",
              mail: { messageId: id, destination: recipients },
              bounce: {
                bounceType,
                bouncedRecipients: recipients.map((emailAddress) => ({ emailAddress })),
              },
            }
          : {
              workspaceId: tenantId,
              type: "email.bounced",
              data: { email_id: id, to: recipients, bounce: { type: bounceType } },
            },
      );
      const headers = new Headers({ "content-type": "application/json" });
      if (!opts.unsigned) {
        if (ses) {
          headers.set("x-archway-ses-timestamp", String(ts));
          headers.set("x-archway-ses-signature", signSesFeedback(signingKey, body, ts));
        } else {
          const delivery = randomUUID();
          const signature = createHmac("sha256", signingKey)
            .update(`${delivery}.${ts}.${body}`)
            .digest("base64");
          headers.set("webhook-id", delivery);
          headers.set("webhook-timestamp", String(ts));
          headers.set("webhook-signature", "v1," + signature);
        }
      }
      const receive = opts.feedbackOnly ? feedback : handler;
      return receive(
        new Request("https://reviews.example.com/v1/webhooks/mail/" + (ses ? "ses" : "resend"), {
          method: "POST",
          headers,
          body,
        }),
      );
    }
    const state = async (tenant: string) =>
      (
        await w.pool.query(
          `select state,sent_at,submitted_at,bounced_at from request where tenant_id=$1 and order_id='order'`,
          [tenant],
        )
      ).rows[0];
    return { first, second, requests, report, state, events };
  }

  it.each(["resend", "ses_tenant"] as const)(
    "joins %s bounces to exactly one send, preserving suppression and submission",
    async (provider) => {
      const { first, second, requests, report, state, events } = await setup(provider);
      // The provider can race the request's delivery bookkeeping.
      expect((await report(first, { soft: true })).status).toBe(200);
      expect((await state(first)).bounced_at).toBeNull();
      await requests.processDueJobs("bounce-test");
      expect((await state(first)).state).toBe("sent");
      expect((await state(second)).state).toBe("sent");
      expect((await report(first, { unsigned: true })).status).toBe(401);
      expect((await state(first)).bounced_at).toBeNull();
      await w.pool.query(
        "update request set state='submitted', submitted_at=$2 where tenant_id=$1",
        [first, w.clock.now()],
      );
      const before = await state(first);
      w.clock.advance(1000);
      const stamp = w.clock.now();
      const accepted = await report(first, { soft: true });
      expect(await accepted.json()).toEqual({ ok: true, kind: "soft_bounce" });
      expect(await state(first)).toEqual({ ...before, bounced_at: stamp });
      expect((await state(second)).bounced_at).toBeNull();
      const suppressions = async () =>
        (await w.pool.query("select reason from mail_suppression_v2 where tenant_id=$1", [first]))
          .rows;
      expect(await suppressions()).toEqual([]);
      w.clock.advance(60000);
      const duplicates = await Promise.all([report(first), report(first)]);
      expect(duplicates.map((res) => res.status)).toEqual([200, 200]);
      expect(await suppressions()).toEqual([{ reason: "hard_bounce" }]);
      expect(await state(first)).toEqual({ ...before, bounced_at: stamp });
      expect((await state(second)).bounced_at).toBeNull();
      expect(events.filter((e) => e === "message_bounced")).toHaveLength(2);
      if (process.env.REVIEWS_BOUNCE_BENCH === "1") {
        // Alternate the old sender-only handler and the full handler on the same
        // previously accepted event, with a separate untimed call-count sample.
        const runs = [true, false].map((feedbackOnly) => ({
          feedbackOnly,
          calls: 0,
          elapsedMs: [] as number[],
          nodeCpuMs: 0,
        }));
        for (const run of runs) {
          const counter = vi.spyOn(pg.Client.prototype, "query");
          try {
            expect((await report(first, { feedbackOnly: run.feedbackOnly })).status).toBe(200);
            run.calls = counter.mock.calls.length;
            expect(run.calls).toBeGreaterThan(0);
            expect(run.calls).toBeLessThanOrEqual(12);
          } finally {
            counter.mockRestore();
          }
        }
        for (let i = 0; i < 100; i++) {
          for (const run of i % 2 === 0 ? runs : runs.toReversed()) {
            const cpu = process.cpuUsage();
            const start = performance.now();
            const response = await report(first, { feedbackOnly: run.feedbackOnly });
            run.elapsedMs.push(performance.now() - start);
            const { user, system } = process.cpuUsage(cpu);
            run.nodeCpuMs += (user + system) / 1000;
            expect(response.status).toBe(200);
          }
        }
        for (const run of runs) {
          const sorted = run.elapsedMs.toSorted((a, b) => a - b);
          console.info(
            JSON.stringify({
              provider,
              ...run,
              samples: sorted.length,
              p50Ms: sorted[49],
              p95Ms: sorted[94],
              p99Ms: sorted[98],
              checksPerSecond: (sorted.length * 1000) / sorted.reduce((sum, ms) => sum + ms, 0),
              nodePeakRssKiB: process.resourceUsage().maxRSS,
            }),
          );
        }
        expect(events.filter((e) => e === "message_bounced")).toHaveLength(2);
        expect(await state(first)).toEqual({ ...before, bounced_at: stamp });
      }
      expect((await report(second)).status).toBe(200);
      expect((await state(second)).bounced_at).toEqual(w.clock.now());
    },
  );

  it.each(["campaigns", "klaviyo_event"] as const)(
    "does not treat the %s adapter as Resend",
    async (adapter) => {
      const { first, requests, report, state } = await setup("resend", adapter);
      await requests.processDueJobs("bounce-adapter");
      expect((await state(first)).state).toBe("sent");
      expect((await report(first)).status).toBe(200);
      expect((await state(first)).bounced_at).toBeNull();
    },
  );

  it.each(["campaigns", "resend"] as const)(
    "uses the dispatch adapter after scheduling under %s",
    async (scheduledAs) => {
      const direct = scheduledAs === "campaigns";
      const { first, requests, report, state } = await setup(
        "resend",
        direct ? undefined : "campaigns",
        scheduledAs,
      );
      await requests.processDueJobs("bounce-policy-change");
      expect((await state(first)).state).toBe("sent");
      expect((await report(first)).status).toBe(200);
      expect((await state(first)).bounced_at).toEqual(direct ? w.clock.now() : null);
    },
  );

  it("requires direct adapter evidence when a legacy receipt only identifies the Resend transport", async () => {
    const { first, requests, report, state } = await setup("resend");
    await requests.processDueJobs("bounce-legacy");
    expect((await state(first)).state).toBe("sent");
    await w.pool.query(
      `update mail_send_idempotency set record=jsonb_set(record,'{result,invitationAdapter}','null')
       where tenant_id=$1`,
      [first],
    );
    expect((await report(first)).status).toBe(200);
    expect((await state(first)).bounced_at).toBeNull();
  });

  it("does not guess from another transport, recipient, duplicate message or erased send", async () => {
    const { first, second, requests, report, state } = await setup("resend");
    await requests.processDueJobs("bounce-unmatched");
    for (const opts of [
      { id: "different" },
      { provider: "ses_tenant" as const },
      { recipients: ["other@example.com"] },
      { recipients: [email, "other@example.com"] },
    ]) {
      expect((await report(first, opts)).status).toBe(200);
      expect((await state(first)).bounced_at).toBeNull();
    }
    await w.pool.query(
      `insert into request(tenant_id,order_id,provider_message_id,state,step,sent_at,email_hmac)
     select tenant_id,'other-order',provider_message_id,state,step,sent_at,email_hmac from request where tenant_id=$1`,
      [first],
    );
    expect((await report(first)).status).toBe(200);
    expect(
      (await w.pool.query("select bounced_at from request where tenant_id=$1", [first])).rows,
    ).toEqual([{ bounced_at: null }, { bounced_at: null }]);
    await w.pool.query(
      `insert into request(tenant_id,order_id,provider_message_id,state,step,sent_at,email_hmac,policy_version)
       select tenant_id,'no-record','missing-send',state,step,sent_at,email_hmac,policy_version
       from request where tenant_id=$1 and order_id='order'`,
      [first],
    );
    expect((await report(first, { id: "missing-send" })).status).toBe(200);
    expect(
      (
        await w.pool.query("select 1 from request where tenant_id=$1 and bounced_at is not null", [
          first,
        ])
      ).rowCount,
    ).toBe(0);
    await requests.handleCustomerRedact(second, "buyer", email);
    expect((await report(second)).status).toBe(200);
    expect((await state(second)).bounced_at).toBeNull();
  });
});
