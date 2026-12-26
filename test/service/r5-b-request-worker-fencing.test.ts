// R5 blockers 2 and 3: the SMS and email request workers lock the tenant row first and decide an
// ended shop's fate before they decrypt a buyer's phone or address. A request that already left
// the scheduled states is never stamped as sent.
import { randomUUID } from "node:crypto";
import { CaptureMailProvider } from "@archwayai/sender-port";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring, type Keyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { CaptureSmsProvider } from "../../src/service/sms-providers.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { claimRequestSend } from "../../src/store/requests.ts";
import { createWorld, DAY, lead, type World } from "../support/world.ts";

const SENDER_SECRET = "r5b-request-worker-fencing-32b!!";

/**
 * A keyring that counts how often the key that opens buyer emails and phones is asked for.
 * `onOrderPii` runs once, on the first such request after it is set.
 */
function countingKeyring() {
  const inner = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
  const spy = { orderPii: 0, onOrderPii: undefined as (() => void) | undefined };
  const keyring: Keyring = {
    ...inner,
    tenantKey(tenantId, keyId, purpose, options) {
      if (purpose === "order_pii") {
        spy.orderPii++;
        const hook = spy.onOrderPii;
        spy.onOrderPii = undefined;
        hook?.();
      }
      return inner.tenantKey(tenantId, keyId, purpose, options);
    },
  };
  return { keyring, spy };
}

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

/** "asked to redact" is shop/redact before any uninstall: `uninstalled_at` is still null. */
const ENDINGS = {
  uninstalled: "update tenant set uninstalled_at = now() where id = $1",
  "asked to redact": "update tenant set redact_requested_at = now() where id = $1",
  redacted:
    "update tenant set uninstalled_at = now(), redact_requested_at = now(), redacted_at = now() where id = $1",
} as const;
type Ending = keyof typeof ENDINGS;
const endings = Object.keys(ENDINGS) as Ending[];

let w: World;
beforeAll(async () => {
  w = await createWorld();
  // 15:00 in New York, so delivered + 7 days is outside SMS quiet hours.
  w.clock.set("2027-01-04T20:00:00.000Z");
});
afterAll(() => w.close());

function requestPolicy(sms: boolean) {
  return {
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
      senderName: "Test Store",
      senderDomain: "mail.test-store.example.com",
      postalAddress: "100 Main St, Austin, TX 78701",
      senderAdapter: "capture",
      ...(sms
        ? {
            sms: {
              enabled: true,
              provider: "capture",
              senderNumber: "+15550001111",
              quietHoursStart: "21:00",
              quietHoursEnd: "09:00",
              timeZone: "America/New_York",
              messageTemplate: "{{storeName}}: how was your order? Share your review: {{link}}",
            },
          }
        : {}),
    },
  } as const;
}

/** An active shop with one order whose request is scheduled and due in 7 days. */
async function shop(channel: "email" | "sms") {
  const { id } = await w.tenant();
  const proposal = requestPolicy(channel === "sms");
  await w.core.applyProfile(id, proposal, await w.core.planProfile(id, proposal), lead);
  const { keyring, spy } = countingKeyring();
  const mail = new CaptureMailProvider();
  const sms = new CaptureSmsProvider();
  const requests = createRequestService({
    pool: w.pool,
    clock: w.clock,
    keyring,
    core: w.core,
    mailProvider: mail,
    smsProvider: sms,
    senderHmacSecret: SENDER_SECRET,
    appBaseUrl: "https://reviews.example.com",
  });
  const n = randomUUID();
  const orderId = `ord-${n}`;
  await requests.recordOrderCreated(id, {
    orderId,
    customerId: `cust-${n}`,
    email: channel === "email" ? `buyer-${n}@example.com` : null,
    hasMarketingConsent: true,
    phone: channel === "sms" ? "+1 (555) 010-0001" : null,
    hasSmsConsent: channel === "sms",
    isTestOrder: false,
    items: [{ lineItemId: `li-${n}`, productId: `prod-${n}`, title: "Mug", imageUrl: null }],
  });
  await requests.handleFulfillmentDelivered(id, orderId);
  spy.orderPii = 0;
  return {
    id,
    orderId,
    requests,
    spy,
    end: (ending: Ending) => w.pool.query(ENDINGS[ending], [id]),
    emailsSent: () => mail.sent.length,
    textsSent: () => sms.sent.filter((s) => s.tenantId === id).length,
    output: async (key: string) =>
      (
        await w.pool.query<{ output: unknown }>(
          `select output_json as output from workflow_runs
           where workspace_id = $1 and idempotency_key = $2`,
          [id, key],
        )
      ).rows[0]?.output,
    firstRequest: async () =>
      (
        await w.pool.query<{ id: string; sentAt: Date | null; state: string }>(
          `select id, sent_at as "sentAt", state::text from request
           where tenant_id = $1 and order_id = $2 and step = 'first'`,
          [id, orderId],
        )
      ).rows[0],
  };
}

describe("an SMS request for a shop that has ended", () => {
  it.each(endings)(
    "exits uninstalled and never decrypts the phone of a %s shop",
    async (ending) => {
      const t = await shop("sms");
      await t.end(ending);
      w.clock.advance(7 * DAY);

      await t.requests.processDueJobs("r5b");

      expect(await t.output(`sms:${t.orderId}:first`)).toEqual({
        action: "exit",
        reason: "uninstalled",
      });
      expect(t.spy.orderPii).toBe(0);
      expect(t.textsSent()).toBe(0);
    },
  );
});

describe("an email request: evaluate_eligibility", () => {
  it.each(endings)(
    "pauses a %s shop's request without decrypting the address or stamping sent_at",
    async (ending) => {
      const t = await shop("email");
      await t.end(ending);
      w.clock.advance(7 * DAY);

      await t.requests.processDueJobs("r5b");

      const req = await t.firstRequest();
      expect(await t.output(`req:${req!.id}:first`)).toEqual({ action: "exit", reason: "paused" });
      expect(t.spy.orderPii).toBe(0);
      expect(req?.sentAt ?? null).toBeNull();
      expect(t.emailsSent()).toBe(0);
    },
  );

  it("waits on the tenant row before it reads, decrypts or claims anything", async () => {
    const t = await shop("email");
    const req = await t.firstRequest();
    w.clock.advance(7 * DAY);
    const holder = await w.pool.connect();
    let decryptsWhileQueued = -1;
    try {
      await holder.query("begin");
      await holder.query("select 1 from tenant where id = $1 for update", [t.id]);
      const running = t.requests.processDueJobs("r5b");
      await waitForLockWaiter(w.pool);
      decryptsWhileQueued = t.spy.orderPii;
      await holder.query("select 1 from request where tenant_id = $1 for update nowait", [t.id]);
      await holder.query(
        "select 1 from review_request_order where tenant_id = $1 for update nowait",
        [t.id],
      );
      await holder.query(ENDINGS.uninstalled, [t.id]);
      await holder.query("commit");
      await running;
    } finally {
      await holder.query("rollback").catch(() => {});
      holder.release();
    }

    expect(decryptsWhileQueued).toBe(0);
    expect(t.spy.orderPii).toBe(0);
    expect(await t.output(`req:${req!.id}:first`)).toEqual({ action: "exit", reason: "paused" });
    expect((await t.firstRequest())?.sentAt ?? null).toBeNull();
    expect(t.emailsSent()).toBe(0);
  });

  it("still sends for an active shop", async () => {
    const t = await shop("email");
    w.clock.advance(7 * DAY);
    await t.requests.processDueJobs("r5b");
    expect(t.emailsSent()).toBe(1);
    expect((await t.firstRequest())?.state).toBe("sent");
  });
});

describe("an email request: dispatch_mail", () => {
  it("a shop asked to redact while eligibility is decided gets no address decrypted in dispatch", async () => {
    const t = await shop("email");
    const req = await t.firstRequest();
    w.clock.advance(7 * DAY);
    let ending: Promise<unknown> | undefined;
    let decryptsAfterEnding = 0;
    // The eligibility step decrypts the address once while the shop is active. Shop/redact starts
    // right then and commits as soon as that step lets go of the tenant row.
    t.spy.onOrderPii = () => {
      ending = w.pool.query(ENDINGS["asked to redact"], [t.id]);
      t.spy.orderPii = 0;
    };

    await t.requests.processDueJobs("r5b");
    await ending;
    decryptsAfterEnding = t.spy.orderPii;

    expect(ending).toBeDefined();
    expect(decryptsAfterEnding).toBe(0);
    expect(await t.output(`req:${req!.id}:first`)).toEqual({ action: "exit", reason: "paused" });
    expect(t.emailsSent()).toBe(0);
  });
});

describe("claimRequestSend", () => {
  it.each(["not_requested", "sent"] as const)(
    "never stamps sent_at onto a request that is %s",
    async (state) => {
      const t = await shop("email");
      const req = await t.firstRequest();
      await w.pool.query(
        `update request set state = $3, exit_reason = $4, sent_at = null
         where tenant_id = $1 and id = $2`,
        [t.id, req!.id, state, state === "not_requested" ? "paused" : null],
      );

      await withTenantTransaction(w.pool, t.id, (db) =>
        claimRequestSend(db, t.id, req!.id, w.clock.now()),
      );

      expect((await t.firstRequest())?.sentAt ?? null).toBeNull();
    },
  );

  it("stamps a scheduled request", async () => {
    const t = await shop("email");
    const req = await t.firstRequest();
    expect(req?.state).toBe("scheduled");
    await withTenantTransaction(w.pool, t.id, (db) =>
      claimRequestSend(db, t.id, req!.id, w.clock.now()),
    );
    expect((await t.firstRequest())?.sentAt).toEqual(w.clock.now());
  });
});
