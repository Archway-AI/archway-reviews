import { CaptureMailProvider } from "@archwayai/sender-port";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_EMAIL_TEMPLATE } from "../../src/domain/email-template.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { previewRequest } from "../../src/domain/request-preview.ts";
import {
  DEFAULT_REQUEST_POLICY,
  REVIEWS_PROFILE_SCHEMA_VERSION,
  type RequestPolicyConfig,
} from "../../src/domain/reviews-profile.ts";
import { DEFAULT_SMS_SETTINGS, SMS_OPT_OUT_LINE } from "../../src/domain/sms-settings.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createReviewCore, type ReviewCore } from "../../src/service/review-core.ts";
import { CaptureSmsProvider } from "../../src/service/sms-providers.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createQueryCounter } from "../support/query-counter.ts";
import { createWorld, DAY, lead, type World } from "../support/world.ts";

const hosts = ["shopify", "commerce"] as const;
const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
let w: World;
let app: Awaited<ReturnType<typeof reviewsAppPool>>;
let counter: ReturnType<typeof createQueryCounter>;
let core: ReviewCore;
let mail: CaptureMailProvider;
let sms: CaptureSmsProvider;
let requests: ReturnType<typeof createRequestService>;

beforeEach(async () => {
  w = await createWorld();
  w.clock.set("2027-01-04T20:00:00.000Z");
  app = await reviewsAppPool(w.pool, 1);
  counter = createQueryCounter(app);
  const deps = { pool: counter.pool, clock: w.clock, keyring };
  core = createReviewCore(deps);
  mail = new CaptureMailProvider();
  sms = new CaptureSmsProvider();
  requests = createRequestService({
    ...deps,
    core,
    mailProvider: mail,
    smsProvider: sms,
    appBaseUrl: "https://localhost",
    senderHmacSecret: "S".repeat(32),
  });
});
afterEach(async () => {
  await app.end();
  await w.close();
});

function policy(copy: string, text = false): RequestPolicyConfig {
  return {
    ...DEFAULT_REQUEST_POLICY,
    enabled: true,
    delayDays: 1,
    reminders: 2,
    reminderDelayDays: 3,
    senderName: "Test Store",
    senderDomain: "mail.example.org",
    postalAddress: "1 Example Street",
    emailTemplate: {
      ...DEFAULT_EMAIL_TEMPLATE,
      subjectTemplate: copy + " order from {{storeName}}",
      reminderSubjectTemplate: copy + " reminder from {{storeName}}",
      introBody: copy + " feedback on {{productTitle}}",
    },
    sms: {
      ...DEFAULT_SMS_SETTINGS,
      enabled: text,
      senderNumber: "+15550001111",
      timeZone: "America/New_York",
      messageTemplate: copy + " feedback on your order at {{storeName}}: {{link}}",
    },
  };
}

async function configure(id: string, requestPolicy: RequestPolicyConfig) {
  const proposal = { schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION, requestPolicy };
  const plan = await core.planProfile(id, proposal);
  return core.applyProfile(id, proposal, plan, lead);
}

async function schedule(
  id: string,
  orderId = "order",
  email: string | null = "buyer@example.org",
  hasSmsConsent = true,
) {
  await requests.recordOrderCreated(id, {
    orderId,
    customerId: orderId,
    email,
    phone: "+15550100001",
    hasMarketingConsent: true,
    hasSmsConsent,
    isTestOrder: false,
    items: [{ lineItemId: "item", productId: "one", title: "Mug", imageUrl: null }],
  });
  await requests.handleFulfillmentDelivered(id, orderId);
}

async function steps(id: string) {
  const result = await w.pool.query(
    `select step,state,exit_reason,scheduled_at,policy_version from request where tenant_id=$1 order by step`,
    [id],
  );
  return result.rows;
}

function texts(id: string) {
  return sms.sent.filter((message) => message.tenantId === id);
}

async function dispatch(host: string, step: string) {
  counter.reset();
  const cpu = process.cpuUsage();
  const start = performance.now();
  const jobs = await requests.processDueJobs(step);
  const elapsedMs = performance.now() - start;
  const usage = process.cpuUsage(cpu);
  if (process.env.REVIEWS_SEQUENCE_BENCH === "1") {
    console.info(
      JSON.stringify({
        host,
        step,
        jobs,
        elapsedMs,
        cpuUs: usage.user + usage.system,
        statements: counter.sqlCount(),
        includingTransactions: counter.statements.length,
        peakRssKiB: process.resourceUsage().maxRSS,
      }),
    );
  }
}

it.each(hosts)(
  "uses the revised %s templates without reviving opt-outs or changing another tenant",
  async (host) => {
    const tenant = async (shopKey: string) => (await w.core.createTenant({ host, shopKey })).id;
    const active = await tenant("active.example.org");
    const stopped = await tenant("stopped.example.org");
    const control = await tenant("control.example.org");
    const delivered = vi.spyOn(mail, "sendRaw");
    const emails = (id: string) =>
      delivered.mock.calls.map(([payload]) => payload).filter((m) => m.workspaceId === id);
    for (const id of [active, stopped, control]) {
      await configure(id, policy("Original", true));
      await schedule(id);
      await requests.handleFulfillmentDelivered(id, "order");
    }
    const change = {
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      requestPolicy: policy("New", true),
    };
    const plan = await core.planProfile(active, change);
    await expect(core.applyProfile(control, change, plan, lead)).rejects.toMatchObject({
      code: "command_conflict",
    });
    const result = await core.applyProfile(active, change, plan, lead);
    expect(result.changed).toBe(true);
    expect(await core.applyProfile(active, change, plan, lead)).toEqual({
      version: result.version,
      changed: false,
    });
    const effective = (await core.exportProfile(active)).profile.requestPolicy;
    expect(
      previewRequest(effective, {
        trigger: "delivered",
        products: ["one"],
        cancelled: false,
        optedOut: false,
        subscribed: true,
        submittedAfterFirst: false,
      }),
    ).toEqual({ days: [1, 4, 7], products: ["one"], reason: null });
    w.clock.advance(DAY);
    await dispatch(host, "first");
    expect(emails(active)[0]?.subject).toBe("New order from Test Store");
    expect(emails(active)[0]?.html).toContain("New feedback on Mug");
    expect(texts(active)[0]?.body).toContain("New feedback on your order at Test Store");
    const link = mail.sent
      .find((m) => m.workspaceId === stopped)!
      .headers["List-Unsubscribe"]!.slice(1, -1);
    const token = new URL(link).searchParams.get("token")!;
    for (let retry = 0; retry < 2; retry++) {
      expect(await requests.handleOneClickUnsubscribe(token)).toMatchObject({
        ok: true,
        tenantId: stopped,
      });
      await schedule(stopped, "order", "buyer@example.org", false);
    }
    for (const id of [active, stopped]) await configure(id, policy("Later", true));
    w.clock.advance(3 * DAY);
    await dispatch(host, "reminder");
    expect(await requests.processDueJobs("replay")).toBe(0);
    expect(emails(active)[1]?.subject).toBe("Later reminder from Test Store");
    expect(emails(active)[1]?.html).toContain("Later feedback on Mug");
    expect(texts(active)[1]?.body).toContain("Later feedback on your order at Test Store");
    expect(texts(active)[1]?.body).toContain(SMS_OPT_OUT_LINE);
    await configure(active, policy("Final", true));
    w.clock.advance(3 * DAY);
    await dispatch(host, "second");
    const receipts = await w.pool.query(
      `select r.step, m.record->'result'->>'invitationNextStep' as sender, s.output_json->>'plannedNextStep' as workflow
       from request r
       join mail_send_idempotency m on m.tenant_id=r.tenant_id and m.scoped_key=r.tenant_id::text||':reviews:'||r.id::text||':'||r.step
       join workflow_runs w on w.workspace_id=r.tenant_id::text and w.idempotency_key='req:'||r.id::text||':'||r.step
       join workflow_steps s on s.run_id=w.run_id and s.step_id='dispatch_mail'
       where r.tenant_id=$1 order by r.step`,
      [active],
    );
    expect(receipts.rows).toEqual([
      { step: "first", sender: "reminder", workflow: "reminder" },
      { step: "reminder", sender: "reminder_2", workflow: "reminder_2" },
      { step: "reminder_2", sender: null, workflow: null },
    ]);
    w.clock.advance(30 * DAY);
    expect(await requests.processDueJobs("replay")).toBe(0);
    expect(emails(active).map((m) => m.subject)).toEqual([
      "New order from Test Store",
      "Later reminder from Test Store",
      "Final reminder from Test Store",
    ]);
    expect(emails(active)[2]?.html).toContain("Final feedback on Mug");
    expect(texts(active)).toHaveLength(2);
    expect(emails(stopped)).toHaveLength(1);
    expect(texts(stopped)).toHaveLength(1);
    expect((await steps(stopped)).at(-1)).toMatchObject({
      step: "reminder",
      state: "not_requested",
      exit_reason: "suppressed",
    });
    expect(emails(control).map((m) => m.subject)).toEqual([
      "Original order from Test Store",
      "Original reminder from Test Store",
      "Original reminder from Test Store",
    ]);
    expect(texts(control)).toHaveLength(2);
    for (const message of texts(control))
      expect(message.body).toContain("Original feedback on your order at Test Store");
  },
);

it.each(hosts)(
  "honors a longer wait and subsequent pause during %s email delivery",
  async (host) => {
    const { id } = await w.core.createTenant({ host, shopKey: "wait.example.org" });
    await configure(id, policy("Original"));
    await schedule(id);
    const send = mail.sendRaw.bind(mail);
    const provider = vi.spyOn(mail, "sendRaw").mockImplementationOnce(async (payload) => {
      const receipt = await send(payload);
      await configure(id, { ...policy("Updated"), reminderDelayDays: 6 });
      return receipt;
    });
    w.clock.advance(DAY);
    await requests.processDueJobs("first");
    expect(mail.sent.map((m) => m.subject)).toEqual(["Original order from Test Store"]);
    expect((await core.exportProfile(id)).profile.requestPolicy.reminderDelayDays).toBe(6);
    const current = await w.pool.query(
      "select version from request_policy where tenant_id=$1 order by version desc limit 1",
      [id],
    );
    expect(await steps(id)).toMatchObject([
      { step: "first", state: "sent" },
      {
        step: "reminder",
        state: "scheduled",
        policy_version: current.rows[0].version,
        scheduled_at: new Date(w.clock.now().getTime() + 6 * DAY),
      },
    ]);
    w.clock.advance(6 * DAY - 1);
    await requests.processDueJobs("too-early");
    expect(mail.sent).toHaveLength(1);
    provider.mockImplementationOnce(async (payload) => {
      const receipt = await send(payload);
      await configure(id, { ...policy("Updated"), enabled: false });
      return receipt;
    });
    w.clock.advance(1);
    await requests.processDueJobs("updated");
    expect(mail.sent.at(-1)?.subject).toBe("Updated reminder from Test Store");
    expect((await core.exportProfile(id)).profile.requestPolicy.enabled).toBe(false);
    await configure(id, policy("Restored"));
    w.clock.advance(7 * DAY);
    expect(await requests.processDueJobs("after-pause")).toBe(0);
    expect(await steps(id)).toMatchObject([
      { step: "first", state: "sent" },
      { step: "reminder", state: "sent" },
    ]);
  },
);

for (const receipt of [
  "legacy workflow",
  "wrong successor",
  "sender cache",
  "planned sender cache",
  "planned workflow",
] as const) {
  it.each(hosts)(
    `replays a ${receipt} receipt on %s without adding an unplanned email`,
    async (host) => {
      const { id } = await w.core.createTenant({ host, shopKey: "receipt.example.org" });
      const second = receipt === "wrong successor";
      const step = second ? "reminder" : "first";
      const expected = receipt === "planned workflow" || receipt === "planned sender cache";
      await configure(id, { ...policy("Original"), reminders: second || expected ? 1 : 0 });
      await schedule(id);
      w.clock.advance(DAY);
      if (second) {
        await requests.processDueJobs("first");
        expect(mail.sent).toHaveLength(1);
        w.clock.advance(3 * DAY);
      }
      const request = await w.pool.query("select id from request where tenant_id=$1 and step=$2", [
        id,
        step,
      ]);
      const rid = request.rows[0].id;
      const key = "req:" + rid + ":" + step;
      const checkpoint = async (name: string, output: object) => {
        const saved = await w.pool.query(
          `insert into workflow_steps(run_id,step_id,status,output_json,completed_at)
       select run_id,$3,'completed',$4::jsonb,$5 from workflow_runs where workspace_id=$1 and idempotency_key=$2`,
          [id, key, name, JSON.stringify(output), w.clock.now()],
        );
        expect(saved.rowCount).toBe(1);
      };
      await checkpoint("evaluate_eligibility", { action: "send", itemCount: 1 });
      if (receipt === "sender cache" || receipt === "planned sender cache") {
        const result = {
          ...(expected ? { invitationNextStep: "reminder" } : {}),
          ok: true,
          status: "sent",
          provider: "capture",
          providerMessageId: "original",
          deliveryId: "saved",
        };
        const record = {
          state: "completed",
          workspaceId: id,
          deliveryId: "saved",
          provider: "capture",
          occurredAtMs: w.clock.now().getTime(),
          countsForDeliverability: false,
          sentRecorded: true,
          eventPublished: true,
          result,
        };
        await w.pool.query(
          "insert into mail_send_idempotency(tenant_id,scoped_key,record) values ($1,$2,$3)",
          [id, id + ":reviews:" + rid + ":" + step, record],
        );
      } else {
        await checkpoint("dispatch_mail", {
          ok: true,
          providerMessageId: "original",
          ...(expected || second ? { plannedNextStep: "reminder" } : {}),
        });
      }
      await configure(id, { ...policy("Resumed"), reminders: 2 });
      const sent = mail.sent.length;
      await requests.processDueJobs("resume");
      expect(mail.sent).toHaveLength(sent);
      const rows = await steps(id);
      expect(rows.find((row) => row.step === step)).toMatchObject({ state: "sent" });
      expect(rows.filter((row) => row.state === "scheduled").map((row) => row.step)).toEqual(
        expected ? ["reminder"] : [],
      );
    },
  );
}

it.each(hosts)("does not revive reminders disabled during %s email delivery", async (host) => {
  const { id } = await w.core.createTenant({ host, shopKey: "cap.example.org" });
  const original = policy("Original");
  await configure(id, original);
  await schedule(id);
  const send = mail.sendRaw.bind(mail);
  vi.spyOn(mail, "sendRaw").mockImplementationOnce(async (payload) => {
    const receipt = await send(payload);
    await configure(id, { ...original, reminders: 0 });
    return receipt;
  });
  w.clock.advance(DAY);
  await requests.processDueJobs("first");
  expect((await core.exportProfile(id)).profile.requestPolicy.reminders).toBe(0);
  await configure(id, original);
  w.clock.advance(3 * DAY);
  await requests.processDueJobs("after-resume");
  expect(mail.sent).toHaveLength(1);
  expect(await steps(id)).toMatchObject([{ step: "first", state: "sent" }]);
});

it.each(hosts)(
  "does not infer %s reminder permission from a sent idempotency row",
  async (host) => {
    const { id } = await w.core.createTenant({ host, shopKey: "already-sent.example.org" });
    await configure(id, policy("Current", true));
    await schedule(id, "order", null);
    await w.pool.query(
      `insert into sms_send_idempotency(tenant_id,idempotency_key,phone_hmac,state,provider,provider_message_id)
   values ($1,'sms:order:first',$2,'sent','capture','receipt')`,
      [id, "b".repeat(64)],
    );
    w.clock.advance(DAY);
    await requests.processDueJobs("recover");
    const prior = await w.pool.query(
      "select output_json from workflow_runs where workspace_id=$1 and workflow_name='reviews.send_sms_request'",
      [id],
    );
    expect(prior.rows).toEqual([{ output_json: { action: "sent", providerMessageId: "receipt" } }]);
    w.clock.advance(3 * DAY);
    await requests.processDueJobs("remind");
    expect(sms.sent).toEqual([]);
  },
);
for (const recovery of ["dispatch only", "cached finish", "queued child"] as const) {
  it.each(hosts)(
    `replays a legacy %s SMS receipt without authorizing a new reminder (${recovery})`,
    async (host) => {
      const { id } = await w.core.createTenant({ host, shopKey: "replayed.example.org" });
      await configure(id, policy("Current", true));
      await schedule(id, "order", null);
      const restored = await w.pool.query(
        `insert into workflow_steps (run_id,step_id,status,output_json,completed_at)
    select run_id,'dispatch_0','completed','{"action":"sent","providerMessageId":"synthetic"}',$2
    from workflow_runs where workspace_id=$1 and workflow_name='reviews.send_sms_request'`,
        [id, w.clock.now()],
      );
      expect(restored.rowCount).toBe(1);
      const queued = recovery === "queued child";
      const due = new Date(w.clock.now().getTime() + 4 * DAY);
      await w.pool.query(
        `insert into sms_send_idempotency(tenant_id,idempotency_key,phone_hmac,state,provider,provider_message_id)
       values ($1,'sms:order:first',$2,'sent','capture','synthetic')`,
        [id, "b".repeat(64)],
      );
      if (recovery !== "dispatch only") {
        const finish = await w.pool.query(
          `insert into workflow_steps(run_id,step_id,status,output_json,completed_at)
         select run_id,'finish','completed',$2::jsonb,$3 from workflow_runs
         where workspace_id=$1 and idempotency_key='sms:order:first'`,
          [id, JSON.stringify(due.toISOString()), w.clock.now()],
        );
        expect(finish.rowCount).toBe(1);
      }
      if (queued) {
        await w.pool.query(
          `insert into workflow_runs(run_id,workspace_id,workflow_name,idempotency_key,status,input_json,wake_at)
         values (gen_random_uuid(),$1,'reviews.send_sms_request','sms:order:reminder','sleeping',$2,$3)`,
          [id, { tenantId: id, orderId: "order", step: "reminder" }, due],
        );
      }
      w.clock.advance(DAY);
      await requests.processDueJobs("resume");
      const result = await w.pool.query(
        `select recipient_phone_enc is null as cleared,
     (select count(*)::int from workflow_runs where workspace_id=$1 and workflow_name='reviews.send_sms_request') as jobs
     from review_request_order where tenant_id=$1::uuid`,
        [id],
      );
      expect(result.rows).toEqual([{ cleared: !queued, jobs: queued ? 2 : 1 }]);
      expect(sms.sent).toEqual([]);
      w.clock.advance(3 * DAY);
      await requests.processDueJobs("reminder");
      expect(sms.sent).toHaveLength(queued ? 1 : 0);
    },
  );
}
it.each(hosts)(
  "does not add an unplanned %s SMS reminder while acknowledging the initial send",
  async (host) => {
    const { id } = await w.core.createTenant({ host, shopKey: "first-only.example.org" });
    const original = { ...policy("Original", true), reminders: 0 };
    await configure(id, original);
    await schedule(id, "order", null);
    const send = sms.send.bind(sms);
    vi.spyOn(sms, "send").mockImplementationOnce(async (payload) => {
      const receipt = await send(payload);
      await configure(id, { ...original, reminders: 1 });
      return receipt;
    });
    w.clock.advance(DAY);
    await requests.processDueJobs("first");
    expect(sms.sent).toHaveLength(1);
    const phone = await w.pool.query(
      "select recipient_phone_enc is not null as present from review_request_order where tenant_id=$1",
      [id],
    );
    w.clock.advance(3 * DAY);
    await requests.processDueJobs("second");
    expect(sms.sent).toHaveLength(1);
    expect(phone.rows).toEqual([{ present: false }]);
  },
);
it.each(hosts)(
  "drops the phone and future reminder if %s SMS is paused before acknowledgement",
  async (host) => {
    const { id } = await w.core.createTenant({ host, shopKey: "sms.example.org" });
    const original = policy("Original", true);
    await configure(id, original);
    await schedule(id, "order", null);
    const send = sms.send.bind(sms);
    vi.spyOn(sms, "send").mockImplementationOnce(async (payload) => {
      const receipt = await send(payload);
      await configure(id, policy("Original", false));
      return receipt;
    });
    w.clock.advance(DAY);
    await requests.processDueJobs("first");
    expect(sms.sent).toHaveLength(1);
    expect((await core.exportProfile(id)).profile.requestPolicy.sms?.enabled).toBe(false);
    const retained = await w.pool.query(
      "select recipient_phone_enc is not null as present from review_request_order where tenant_id=$1",
      [id],
    );
    await configure(id, original);
    w.clock.advance(3 * DAY);
    await requests.processDueJobs("after-resume");
    expect(sms.sent).toHaveLength(1);
    expect(retained.rows).toEqual([{ present: false }]);
  },
);

if (process.env.REVIEWS_SEQUENCE_BENCH === "1") {
  it.each(hosts)(
    "measures idempotent sequence edit retries on %s",
    async (host) => {
      const { id } = await w.core.createTenant({ host, shopKey: "timing.example.org" });
      await configure(id, policy("Original", true));
      const change = {
        schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
        requestPolicy: { ...policy("Updated", true), reminderDelayDays: 6 },
      };
      const plan = await core.planProfile(id, change);
      const applied = await core.applyProfile(id, change, plan, lead);
      expect(applied.changed).toBe(true);
      const replay = () => core.applyProfile(id, change, plan, lead);
      const unchanged = { version: applied.version, changed: false };
      expect(await replay()).toEqual(unchanged);
      const times = [];
      counter.reset();
      const cpu = process.cpuUsage();
      for (let i = 0; i < 101; i++) {
        const start = performance.now();
        const result = await replay();
        times.push(performance.now() - start);
        expect(result).toEqual(unchanged);
      }
      const usage = process.cpuUsage(cpu);
      const sorted = times.toSorted((a, b) => a - b);
      console.info(
        JSON.stringify({
          host,
          step: "edit-retry",
          samples: times.length,
          p50Ms: sorted[50],
          p95Ms: sorted[95],
          p99Ms: sorted[99],
          statements: counter.sqlCount(),
          includingTransactions: counter.statements.length,
          cpuUs: usage.user + usage.system,
          peakRssKiB: process.resourceUsage().maxRSS,
        }),
      );
      expect((await core.exportProfile(id)).profile.requestPolicy).toEqual(change.requestPolicy);
      expect(mail.sent).toHaveLength(0);
      expect(sms.sent).toHaveLength(0);
    },
    120_000,
  );
}
