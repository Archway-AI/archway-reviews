// R5 blocker 1: once shop/redact begins, a late bounce or complaint webhook and late send
// bookkeeping bring back no mail_feedback_dedupe, mail_suppression_v2 or mail_send_idempotency
// row. Both sender stores lock the tenant row before their own rows, the order shop/redact uses.
// An uninstalled shop that is not being redacted still records bounce and complaint suppressions.
import { createHmac, randomUUID } from "node:crypto";
import {
  CaptureMailProvider,
  type CanonicalMessagingEvent,
  type FeedbackResult,
  type SendEmailResult,
} from "@archwayai/sender-port";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWebhooksHandler, signSesFeedback } from "../../src/api/webhooks.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createRequestService } from "../../src/service/requests.ts";
import {
  createPgFeedbackDedupeStore,
  createPgSendIdempotencyStore,
} from "../../src/service/sender-stores.ts";
import { createWorld, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const SENDER_SECRET = "r5a-mail-sender-fencing-secret!!";
const RESEND_SECRET = `whsec_${Buffer.from("resend-webhook-secret-for-tests!").toString("base64")}`;
const SES_SECRET = "ses-webhook-secret-for-tests-32-bytes!";
const TENANT_INACTIVE = { code: "illegal_transition", detail: { reason: "tenant_inactive" } };

const ENDINGS = {
  uninstalled: "update tenant set uninstalled_at = now() where id = $1",
  redacting: "update tenant set uninstalled_at = now(), redact_requested_at = now() where id = $1",
  redacted:
    "update tenant set uninstalled_at = now(), redact_requested_at = now(), redacted_at = now() where id = $1",
} as const;

async function waitForLockWaiter(pool: pg.Pool): Promise<void> {
  for (let attempt = 0; attempt < 250; attempt++) {
    const { rows } = await pool.query<{ n: number }>(
      `select count(*)::int as n from pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()`,
    );
    if (rows[0]!.n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("no backend ever waited on a lock");
}

function signResend(body: string, nowSec: number) {
  const id = `msg_${randomUUID()}`;
  const key = Buffer.from(RESEND_SECRET.slice("whsec_".length), "base64");
  const signature = createHmac("sha256", key).update(`${id}.${nowSec}.${body}`).digest("base64");
  return {
    "webhook-id": id,
    "webhook-timestamp": String(nowSec),
    "webhook-signature": `v1,${signature}`,
    "content-type": "application/json",
  };
}

let w: World;
beforeAll(async () => {
  w = await createWorld();
});
afterAll(() => w.close());

const nowSec = () => Math.floor(w.clock.now().getTime() / 1000);

async function count(table: string, tenantId: string): Promise<number> {
  const { rows } = await w.pool.query<{ n: number }>(
    `select count(*)::int as n from ${table} where tenant_id = $1`,
    [tenantId],
  );
  return rows[0]!.n;
}

const FEEDBACK = {
  "a Resend hard bounce": (email: string, messageId: string) => {
    const body = JSON.stringify({
      type: "email.bounced",
      created_at: w.clock.now().toISOString(),
      data: { email_id: messageId, to: [email], bounce: { type: "Permanent" } },
    });
    return new Request("https://reviews.example.com/v1/webhooks/mail/resend", {
      method: "POST",
      headers: signResend(body, nowSec()),
      body,
    });
  },
  "a Resend complaint": (email: string, messageId: string) => {
    const body = JSON.stringify({
      type: "email.complained",
      created_at: w.clock.now().toISOString(),
      data: { email_id: messageId, to: [email] },
    });
    return new Request("https://reviews.example.com/v1/webhooks/mail/resend", {
      method: "POST",
      headers: signResend(body, nowSec()),
      body,
    });
  },
  "an SES hard bounce": (email: string, messageId: string) =>
    sesRequest(email, messageId, "Bounce"),
  "an SES complaint": (email: string, messageId: string) =>
    sesRequest(email, messageId, "Complaint"),
} as const;
const feedbackKinds = Object.keys(FEEDBACK) as (keyof typeof FEEDBACK)[];

function sesRequest(email: string, messageId: string, eventType: "Bounce" | "Complaint") {
  const timestamp = w.clock.now().toISOString();
  const body = JSON.stringify({
    eventType,
    mail: { messageId, destination: [email] },
    ...(eventType === "Bounce"
      ? {
          bounce: {
            bounceType: "Permanent",
            bouncedRecipients: [{ emailAddress: email }],
            timestamp,
          },
        }
      : { complaint: { complainedRecipients: [{ emailAddress: email }], timestamp } }),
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

async function feedbackShop() {
  const { id } = await w.tenant();
  const events: CanonicalMessagingEvent[] = [];
  const requests = createRequestService({
    pool: w.pool,
    clock: w.clock,
    keyring,
    core: w.core,
    mailProvider: new CaptureMailProvider(),
    senderHmacSecret: SENDER_SECRET,
    appBaseUrl: "https://reviews.example.com",
    onMessagingEvent: (event) => {
      if (event.tenant_id === id) events.push(event);
    },
  });
  const handler = createWebhooksHandler({
    requests,
    resendSecrets: [RESEND_SECRET],
    sesWebhookSecret: SES_SECRET,
    resolveMailWorkspaceId: async () => id,
    clock: w.clock,
  });
  return { id, events, handler, email: `buyer-${randomUUID()}@example.com` };
}

describe("a bounce or complaint webhook that arrives once shop/redact has begun", () => {
  describe.each(["redacting", "redacted"] as const)("on a %s shop", (ending) => {
    it.each(feedbackKinds)(
      "%s answers 200 skipped and writes no dedupe row, suppression or event",
      async (kind) => {
        const t = await feedbackShop();
        await w.pool.query(ENDINGS[ending], [t.id]);

        const res = await t.handler(FEEDBACK[kind](t.email, `pm-${randomUUID()}`));

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true, skipped: "redacted" });
        expect(await count("mail_feedback_dedupe", t.id)).toBe(0);
        expect(await count("mail_suppression_v2", t.id)).toBe(0);
        expect(t.events).toEqual([]);
      },
    );
  });

  it.each(feedbackKinds)(
    "%s on an uninstalled shop that is not being redacted still records its suppression",
    async (kind) => {
      const t = await feedbackShop();
      await w.pool.query(ENDINGS.uninstalled, [t.id]);

      const res = await t.handler(FEEDBACK[kind](t.email, `pm-${randomUUID()}`));

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true });
      expect(await count("mail_suppression_v2", t.id)).toBe(1);
      expect(await count("mail_feedback_dedupe", t.id)).toBe(1);
      expect(t.events).toHaveLength(1);
    },
  );
});

/**
 * Holds the tenant row as shop/redact does and starts `run`. Once `run` waits, takes `table`'s
 * rows for this tenant without waiting, deletes them as shop/redact does, marks the shop
 * redacting and commits. Taking the rows only succeeds when `run` locked none of them before the
 * tenant row; without any wait on the tenant row, `waitForLockWaiter` throws.
 */
async function holdTenantThenRedact(
  tenantId: string,
  table: "mail_send_idempotency" | "mail_feedback_dedupe",
  run: () => Promise<unknown>,
): Promise<{ readonly value?: unknown; readonly error?: unknown }> {
  const holder = await w.pool.connect();
  let running: Promise<{ value?: unknown; error?: unknown }> | undefined;
  try {
    await holder.query("begin");
    await holder.query("select 1 from tenant where id = $1 for update", [tenantId]);
    running = run().then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    await waitForLockWaiter(w.pool);
    await holder.query(`select 1 from ${table} where tenant_id = $1 for update nowait`, [tenantId]);
    await holder.query(`delete from ${table} where tenant_id = $1`, [tenantId]);
    await holder.query(ENDINGS.redacting, [tenantId]);
    await holder.query("commit");
  } finally {
    await holder.query("rollback").catch(() => {});
    holder.release();
  }
  return running;
}

describe("send idempotency store on a shop that shop/redact reaches", () => {
  const RESULT: SendEmailResult = {
    ok: true,
    deliveryId: "d-r5a",
    provider: "capture",
    providerMessageId: "pm-r5a",
    status: "sent",
  };

  function started(tenantId: string) {
    const occurredAtMs = w.clock.now().getTime();
    return {
      workspaceId: tenantId,
      deliveryId: "d-r5a",
      provider: "capture" as const,
      occurredAtMs,
      countsForDeliverability: true,
      eventTemplate: {
        workspaceId: tenantId,
        deliveryId: "d-r5a",
        provider: "capture" as const,
        occurredAtMs,
      },
    };
  }

  /** A fresh shop, its store and a key the store has claimed (`dispatching`) or `completed`. */
  async function seeded(state: "none" | "dispatching" | "completed") {
    const { id } = await w.tenant();
    const store = createPgSendIdempotencyStore(w.pool, w.clock);
    const key = `${id}:reviews:r5a-${randomUUID()}`;
    if (state !== "none") {
      await store.runOnce(key, async (ctx) => {
        await ctx.markDispatchStarted(started(id));
        if (state === "completed") {
          await ctx.recordResult(RESULT, {
            workspaceId: id,
            countsForDeliverability: true,
            sentRecorded: false,
            eventPublished: false,
          });
        }
        return RESULT;
      });
    }
    return { id, store, key };
  }

  type Step = "markDispatchStarted" | "markDispatchUnknown" | "recordResult" | "markSentRecorded";
  const STEPS: readonly (readonly [
    Step | "markEventPublished",
    "none" | "dispatching" | "completed",
  ])[] = [
    ["markDispatchStarted", "none"],
    ["markDispatchUnknown", "dispatching"],
    ["recordResult", "dispatching"],
    ["markSentRecorded", "completed"],
    ["markEventPublished", "completed"],
  ];

  function runStep(
    t: Awaited<ReturnType<typeof seeded>>,
    step: Step | "markEventPublished",
  ): Promise<SendEmailResult> {
    return t.store.runOnce(t.key, async (ctx) => {
      if (step === "markDispatchStarted") await ctx.markDispatchStarted(started(t.id));
      else if (step === "recordResult") await ctx.recordResult(RESULT, { workspaceId: t.id });
      else await ctx[step]();
      return RESULT;
    });
  }

  it.each(STEPS)(
    "%s waits on the tenant row before its own row and writes nothing once shop/redact begins",
    async (step, state) => {
      const t = await seeded(state);
      const outcome = await holdTenantThenRedact(t.id, "mail_send_idempotency", () =>
        runStep(t, step),
      );
      if (step === "markDispatchStarted") {
        expect(outcome.error).toMatchObject(TENANT_INACTIVE);
      } else {
        expect(outcome.error).toBeUndefined();
      }
      expect(await count("mail_send_idempotency", t.id)).toBe(0);
    },
  );

  it.each(["redacting", "redacted"] as const)(
    "a new dispatch on a %s shop is refused with tenant_inactive and inserts no row",
    async (ending) => {
      const t = await seeded("none");
      await w.pool.query(ENDINGS[ending], [t.id]);
      await expect(runStep(t, "markDispatchStarted")).rejects.toMatchObject(TENANT_INACTIVE);
      expect(await count("mail_send_idempotency", t.id)).toBe(0);
    },
  );

  it.each(["redacting", "redacted"] as const)(
    "a late send result on a %s shop whose rows shop/redact erased brings none back",
    async (ending) => {
      const t = await seeded("dispatching");
      await w.pool.query(ENDINGS[ending], [t.id]);
      await w.pool.query("delete from mail_send_idempotency where tenant_id = $1", [t.id]);
      await expect(runStep(t, "recordResult")).resolves.toEqual(RESULT);
      expect(await count("mail_send_idempotency", t.id)).toBe(0);
    },
  );

  it("an uninstalled shop that is not being redacted still claims its dispatch", async () => {
    const t = await seeded("none");
    await w.pool.query(ENDINGS.uninstalled, [t.id]);
    await expect(runStep(t, "markDispatchStarted")).resolves.toEqual(RESULT);
    expect(await count("mail_send_idempotency", t.id)).toBe(1);
  });
});

describe("feedback dedupe store on a shop that shop/redact reaches", () => {
  const RESULT = {
    event: { event_id: "evt-r5a", event_name: "message_bounced" },
    deliverability: { status: "healthy" },
  } as unknown as FeedbackResult;

  async function shop() {
    const { id } = await w.tenant();
    const store = createPgFeedbackDedupeStore(w.pool, w.clock);
    const key = JSON.stringify([id, "resend", "transactional", "hard_bounce", randomUUID(), "h"]);
    return { id, store, key };
  }

  it.each(["redacting", "redacted"] as const)(
    "a claim on a %s shop is refused before the callback runs and inserts no row",
    async (ending) => {
      const t = await shop();
      await w.pool.query(ENDINGS[ending], [t.id]);
      let ran = false;
      await expect(
        t.store.runOnce(t.key, async () => {
          ran = true;
          return RESULT;
        }),
      ).rejects.toMatchObject(TENANT_INACTIVE);
      expect(ran).toBe(false);
      expect(await count("mail_feedback_dedupe", t.id)).toBe(0);
    },
  );

  it("a claim waits on the tenant row and inserts nothing once shop/redact begins", async () => {
    const t = await shop();
    let ran = false;
    const outcome = await holdTenantThenRedact(t.id, "mail_feedback_dedupe", () =>
      t.store.runOnce(t.key, async () => {
        ran = true;
        return RESULT;
      }),
    );
    expect(outcome.error).toMatchObject(TENANT_INACTIVE);
    expect(ran).toBe(false);
    expect(await count("mail_feedback_dedupe", t.id)).toBe(0);
  });

  it.each(["recordResult", "markEventPublished"] as const)(
    "%s waits on the tenant row before the dedupe row and brings no row back",
    async (step) => {
      const t = await shop();
      const outcome = await t.store.runOnce(t.key, async (ctx) => {
        if (step === "markEventPublished")
          await ctx.recordResult(RESULT, { eventPublished: false });
        const inner = await holdTenantThenRedact(t.id, "mail_feedback_dedupe", async () => {
          if (step === "recordResult") await ctx.recordResult(RESULT);
          else await ctx.markEventPublished();
        });
        expect(inner.error).toBeUndefined();
        return RESULT;
      });
      expect(outcome).toEqual(RESULT);
      expect(await count("mail_feedback_dedupe", t.id)).toBe(0);
    },
  );

  it("the cleanup after a failed callback waits on the tenant row and writes nothing", async () => {
    const t = await shop();
    const holder = await w.pool.connect();
    const boom = new Error("callback failed");
    try {
      const running = t.store
        .runOnce(t.key, async () => {
          await holder.query("begin");
          await holder.query("select 1 from tenant where id = $1 for update", [t.id]);
          throw boom;
        })
        .catch((error: unknown) => error);
      await waitForLockWaiter(w.pool);
      await holder.query(
        "select 1 from mail_feedback_dedupe where tenant_id = $1 for update nowait",
        [t.id],
      );
      await holder.query("delete from mail_feedback_dedupe where tenant_id = $1", [t.id]);
      await holder.query(ENDINGS.redacting, [t.id]);
      await holder.query("commit");
      expect(await running).toBe(boom);
    } finally {
      await holder.query("rollback").catch(() => {});
      holder.release();
    }
    expect(await count("mail_feedback_dedupe", t.id)).toBe(0);
  });
});
