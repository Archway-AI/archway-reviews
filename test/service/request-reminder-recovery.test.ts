import { CaptureMailProvider } from "@archwayai/sender-port";
import { afterEach, beforeEach, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import {
  DEFAULT_REQUEST_POLICY,
  REVIEWS_PROFILE_SCHEMA_VERSION,
} from "../../src/domain/reviews-profile.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createQueryCounter } from "../support/query-counter.ts";
import { createWorld, DAY, lead, type World } from "../support/world.ts";

const hosts = ["shopify", "commerce"] as const;
let w: World;
let app: Awaited<ReturnType<typeof reviewsAppPool>>;
let counter: ReturnType<typeof createQueryCounter>;
let mail: CaptureMailProvider;
let requests: ReturnType<typeof createRequestService>;

beforeEach(async () => {
  w = await createWorld();
  app = await reviewsAppPool(w.pool, 1);
  counter = createQueryCounter(app);
  mail = new CaptureMailProvider();
  requests = service("k1");
});

function service(currentKeyId: string) {
  return createRequestService({
    pool: counter.pool,
    clock: w.clock,
    core: w.core,
    keyring: derivedKeyring(
      { k1: new Uint8Array(32).fill(7), k2: new Uint8Array(32).fill(8) },
      currentKeyId,
    ),
    mailProvider: mail,
    appBaseUrl: "https://localhost",
    senderHmacSecret: "S".repeat(32),
  });
}

afterEach(async () => {
  await app.end();
  await w.close();
});

async function configure(id: string, reminders = 2, reminderDelayDays = 3) {
  const profile = {
    schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
    requestPolicy: {
      ...DEFAULT_REQUEST_POLICY,
      enabled: true,
      delayDays: 0,
      reminders,
      reminderDelayDays,
      senderName: "Test Store",
      senderDomain: "mail.example.org",
      postalAddress: "1 Example Street",
    },
  };
  await w.core.applyProfile(id, profile, await w.core.planProfile(id, profile), lead);
}

async function schedule(id: string, orderId: string, email = orderId + "@example.org") {
  await requests.recordOrderCreated(id, {
    orderId,
    customerId: orderId,
    email,
    hasMarketingConsent: true,
    isTestOrder: false,
    items: [{ lineItemId: "item", productId: "one", title: "Mug", imageUrl: null }],
  });
  await requests.handleFulfillmentDelivered(id, orderId);
}

// The provider receipt and request transaction survived. The worker lost
// its lease before checkpointing the result that starts the next workflow.
async function interrupt(
  id: string,
  orderId: string,
  step: "first" | "reminder",
  receipt: Record<string, unknown>,
  withChild = true,
) {
  const now = w.clock.now();
  const parent = await w.pool.query<{ id: string }>(
    `update request set state='sent',sent_at=$4,provider_message_id=$5
     where tenant_id=$1 and order_id=$2 and step=$3 and state='scheduled' returning id`,
    [id, orderId, step, now, orderId + "-" + step],
  );
  expect(parent.rowCount).toBe(1);
  const checkpoint = await w.pool.query(
    `with expired as (
       update workflow_runs set status='running', lease_owner='lost', lease_expires_at=$3
       where workspace_id=$1 and idempotency_key=$2 returning run_id
     )
     insert into workflow_steps (run_id,step_id,side_effect,status,output_json,completed_at)
     select run_id,step_id,effect,status,output,completed from expired cross join (values
       ('evaluate_eligibility',false,'completed','{"action":"send","itemCount":1}'::jsonb,$3::timestamptz),
       ('dispatch_mail',true,'completed',$4::jsonb,$3::timestamptz),
       ('record_send_result',false,'started',null,null)
     ) as steps(step_id,effect,status,output,completed)`,
    [
      id,
      `req:${parent.rows[0]!.id}:${step}`,
      now,
      { ok: true, providerMessageId: orderId + "-" + step, ...receipt },
    ],
  );
  expect(checkpoint.rowCount).toBe(3);
  if (!withChild) return;
  const next = step === "first" ? "reminder" : "reminder_2";
  const due = new Date(now.getTime() + 3 * DAY);
  const child = await w.pool.query<{ id: string }>(
    `insert into request (tenant_id,order_id,line_item_ids,policy_version,step,state,scheduled_at,email_hmac,email_key_id)
     select tenant_id,order_id,line_item_ids,policy_version,$2,'scheduled',$3,email_hmac,email_key_id
     from request where id=$1 returning id`,
    [parent.rows[0]!.id, next, due],
  );
  return {
    idempotency_key: `req:${child.rows[0]!.id}:${next}`,
    input_json: { tenantId: id, orderId, step: next, requestId: child.rows[0]!.id },
    wake_at: due,
  };
}

async function reminderJobs(id: string) {
  return (
    await w.pool.query(
      `select idempotency_key, input_json, wake_at from workflow_runs
     where workspace_id=$1 and workflow_name='reviews.send_request'
       and input_json->>'step' <> 'first' and status <> 'completed'`,
      [id],
    )
  ).rows;
}

it.each(hosts)(
  "recovers both %s reminder checkpoints at the stored times without resending",
  async (host) => {
    const { id } = await w.core.createTenant({ host, shopKey: "recover.example.org" });
    await configure(id);
    await schedule(id, "buyer");
    const first = await interrupt(id, "buyer", "first", { plannedNextStep: "reminder" });
    w.clock.advance(DAY);
    await configure(id, 2, 9);
    requests = service("k2");
    await schedule(id, "buyer");
    const keys = await w.pool.query(
      `select o.email_key_id as current, r.email_key_id as sent from review_request_order o
     join request r using(tenant_id,order_id) where o.tenant_id=$1 and r.step='first'`,
      [id],
    );
    expect(keys.rows).toEqual([{ current: "k2", sent: "k1" }]);
    counter.reset();
    const cpu = process.cpuUsage();
    const start = performance.now();
    expect(await requests.processDueJobs("resume")).toBe(1);
    const elapsedMs = performance.now() - start;
    const usage = process.cpuUsage(cpu);
    if (process.env.REVIEWS_SEQUENCE_BENCH === "1") {
      console.info(
        JSON.stringify({
          host,
          step: "recover",
          elapsedMs,
          cpuUs: usage.user + usage.system,
          statements: counter.sqlCount(),
          includingTransactions: counter.statements.length,
          peakRssKiB: process.resourceUsage().maxRSS,
        }),
      );
    }
    expect(await reminderJobs(id)).toEqual([first]);
    // A second interruption after runner.start reuses the same child key.
    const retry = await w.pool.query(
      `update workflow_runs set status='running',lease_expires_at=$2 where workspace_id=$1
       and input_json->>'step'='first' and status='completed'`,
      [id, w.clock.now()],
    );
    expect(retry.rowCount).toBe(1);
    expect(await requests.processDueJobs("resume-start")).toBe(1);
    expect(await reminderJobs(id)).toEqual([first]);
    expect(mail.sent).toHaveLength(0);
    w.clock.advance(2 * DAY);
    await configure(id);
    const second = await interrupt(id, "buyer", "reminder", { plannedNextStep: "reminder_2" });
    expect(await requests.processDueJobs("resume-again")).toBe(1);
    expect(await reminderJobs(id)).toEqual([second]);
    w.clock.advance(3 * DAY - 1);
    expect(await requests.processDueJobs("early")).toBe(0);
    expect(mail.sent).toHaveLength(0);
    w.clock.advance(1);
    expect(await requests.processDueJobs("due")).toBe(1);
    expect(await requests.processDueJobs("retry")).toBe(0);
    expect(mail.sent).toHaveLength(1);
    const rows = await w.pool.query(
      "select step,state from request where tenant_id=$1 order by step",
      [id],
    );
    expect(rows.rows).toEqual(
      ["first", "reminder", "reminder_2"].map((step) => ({ step, state: "sent" })),
    );
  },
);

it.each(hosts)(
  "requires the original %s dispatch permission even for a completed result checkpoint",
  async (host) => {
    const { id } = await w.core.createTenant({ host, shopKey: "legacy-checkpoint.example.org" });
    await configure(id);
    for (const receipt of ["legacy", "stale", "allowed"]) {
      await schedule(id, receipt);
      const child = await interrupt(
        id,
        receipt,
        "first",
        receipt === "legacy"
          ? {}
          : {
              plannedNextStep: receipt === "stale" ? "reminder_2" : "reminder",
            },
      );
      if (!child) throw new Error("Missing child fixture");
      const saved = await w.pool.query(
        `update workflow_steps s set status='completed', output_json=$3, completed_at=$4
         from workflow_runs r where s.run_id=r.run_id and r.workspace_id=$1
           and r.input_json->>'orderId'=$2 and s.step_id='record_send_result'`,
        [
          id,
          receipt,
          {
            reminderRequestId: child.input_json.requestId,
            reminderStep: child.input_json.step,
            reminderAtIso: child.wake_at.toISOString(),
          },
          w.clock.now(),
        ],
      );
      expect(saved.rowCount).toBe(1);
    }
    // A completed schedule can recover its worker during a pause. The due
    // worker must still honor the live cap, even on a later retry.
    await configure(id, 0);
    expect(await requests.processDueJobs("resume-checkpoints")).toBe(3);
    expect((await reminderJobs(id)).map((r) => r.input_json.orderId)).toEqual(["allowed"]);
    expect(mail.sent).toHaveLength(0);
    w.clock.advance(3 * DAY);
    expect(await requests.processDueJobs("due")).toBe(1);
    expect(mail.sent).toHaveLength(0);
    await configure(id);
    w.clock.advance(DAY);
    expect(await requests.processDueJobs("after-pause")).toBe(0);
    expect(mail.sent).toHaveLength(0);
  },
);

it.each(hosts)(
  "refuses stale or unmatched %s continuations without creating or changing requests",
  async (host) => {
    const { id } = await w.core.createTenant({ host, shopKey: "decline.example.org" });
    await configure(id);
    const plan = { plannedNextStep: "reminder" };
    const cases = {
      legacy: {},
      unplanned: { plannedNextStep: null },
      stale: { plannedNextStep: "reminder_2" },
      provider: { ...plan, providerMessageId: "unrelated" },
      missing: plan,
      cancelled: plan,
      suppressed: plan,
      replaced: plan,
      changed: plan,
      wrongkey: plan,
      orderhash: plan,
      wrongitems: plan,
      withdrawn: plan,
      undated: plan,
      foreign: plan,
      wrongorder: plan,
      wrongstep: plan,
    };
    for (const [name, receipt] of Object.entries(cases)) {
      await schedule(id, name);
      await interrupt(id, name, "first", receipt, name !== "missing");
    }
    await schedule(id, "replaced", "replacement@example.org");
    await w.pool.query(
      "update review_request_order set cancelled_at=$2 where tenant_id=$1 and order_id='cancelled'",
      [id, w.clock.now()],
    );
    await w.pool.query(
      "update review_request_order set email_hmac=repeat('a',64) where tenant_id=$1 and order_id='orderhash'",
      [id],
    );
    await w.pool.query(
      "insert into suppression (tenant_id,customer_id,reason,at) values ($1,'suppressed','unsubscribe',$2)",
      [id, w.clock.now()],
    );
    await w.pool.query(
      `update request set
       email_hmac=case when order_id='changed' then repeat('a',64) else email_hmac end,
       email_key_id=case when order_id='wrongkey' then 'k2' else email_key_id end,
       line_item_ids=case when order_id='wrongitems' then array['other'] else line_item_ids end,
       scheduled_at=case when order_id='undated' then null else scheduled_at end,
       state=case when order_id='withdrawn' then 'not_requested' else state end,
       exit_reason=case when order_id='withdrawn' then 'paused' else exit_reason end
     where tenant_id=$1 and step='reminder'`,
      [id],
    );
    const other = await w.core.createTenant({ host, shopKey: "other.example.org" });
    await w.pool.query(
      `update workflow_runs set input_json=input_json || case input_json->>'orderId'
       when 'foreign' then jsonb_build_object('tenantId',$2::text)
       when 'wrongorder' then '{"orderId":"legacy"}'::jsonb
       when 'wrongstep' then '{"step":"reminder"}'::jsonb
       else '{}'::jsonb end where workspace_id=$1`,
      [id, other.id],
    );
    const snapshot = async () =>
      (await w.pool.query("select * from request where tenant_id=$1 order by id", [id])).rows;
    const before = await snapshot();
    expect(await requests.processDueJobs("recover")).toBe(Object.keys(cases).length);
    const results = await w.pool.query(
      "select status from workflow_runs where workspace_id=$1 and workflow_name='reviews.send_request'",
      [id],
    );
    expect(results.rows).toEqual(Object.keys(cases).map(() => ({ status: "completed" })));
    expect(await snapshot()).toEqual(before);
    expect(await reminderJobs(other.id)).toEqual([]);
    expect(mail.sent).toHaveLength(0);
  },
);

it.each(hosts)("respects a newly reduced %s cap on checkpoint recovery", async (host) => {
  const { id } = await w.core.createTenant({ host, shopKey: "cap.example.org" });
  await configure(id);
  await schedule(id, "buyer");
  await interrupt(id, "buyer", "first", { plannedNextStep: "reminder" });
  await configure(id, 0);
  expect(await requests.processDueJobs("resume")).toBe(1);
  expect(await reminderJobs(id)).toEqual([]);
  await configure(id);
  w.clock.advance(3 * DAY);
  expect(await requests.processDueJobs("after-resume")).toBe(0);
  expect(mail.sent).toHaveLength(0);
});
