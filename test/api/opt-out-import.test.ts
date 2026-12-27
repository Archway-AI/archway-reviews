import { CaptureMailProvider, deriveWorkspaceEmailHmac } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import type { AdminAuthContext } from "../../src/api/admin-profile.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { isRecord } from "../../src/domain/policy.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { normalizePhoneE164, phoneHmac } from "../../src/domain/sms.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { CaptureSmsProvider } from "../../src/service/sms-providers.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { insertOptOuts } from "../../src/store/opt-out-import.ts";
import { lockInvitationAddress } from "../../src/store/requests.ts";
import { lockSmsPhone } from "../../src/store/sms.ts";
import { reviewsAppPool, TestPool } from "../support/db.ts";
import { createQueryCounter } from "../support/query-counter.ts";
import { agent, createWorld, DAY, lead, moderator, type World } from "../support/world.ts";

const secret = "S".repeat(32);
const date = "2026-12-10T12:35:01.123Z";
const email = { channel: "email", address: "Blocked@example.org", optOut: true, optedOutAt: date };
const sms = { channel: "sms", address: "+15550100001", optOut: true, optedOutAt: date };
const batch = {
  mode: "preview",
  vendor: "yotpo",
  host: "shopify",
  shopKey: "opt-out.example.org",
  rows: [email, sms],
};

describe("explicit historical opt-outs", () => {
  let w: World;
  let pool: Awaited<ReturnType<typeof reviewsAppPool>>;
  let requests: ReturnType<typeof createRequestService>;
  let deps: ReturnType<typeof composeReviewsApp>;
  let counter: ReturnType<typeof createQueryCounter>;
  const mailbox = new CaptureMailProvider();
  const phones = new CaptureSmsProvider();

  beforeAll(async () => {
    w = await createWorld();
    w.clock.set("2027-01-04T20:00:00.000Z");
    pool = await reviewsAppPool(w.pool);
    deps = composeReviewsApp(
      pool,
      parseRuntimeConfig({
        DATABASE_URL: "postgresql://localhost/reviews",
        APP_BASE_URL: "https://reviews.example.org",
        KEYRING_JSON: JSON.stringify({ k1: Buffer.alloc(32, 7).toString("base64") }),
        KEYRING_PRIMARY_KEY_ID: "k1",
        CHECKOUT_SIGNING_SECRET: "C".repeat(32),
        SENDER_HMAC_SECRET: secret,
      }),
      w.clock,
    );
    counter = createQueryCounter(pool);
    requests = requestService(counter.pool);
  });

  function requestService(connection: typeof pool) {
    return createRequestService({
      pool: connection,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      core: w.core,
      mailProvider: mailbox,
      smsProvider: phones,
      senderHmacSecret: secret,
      appBaseUrl: "https://reviews.example.org",
    });
  }

  afterAll(async () => {
    await pool.end();
    await w.close();
  });

  async function post(auth: AdminAuthContext | null, input: unknown, service = requests) {
    const handler = createReviewsAppHandler({
      ...deps,
      requests: service,
      authenticateAdmin: async () => auth,
    });
    const response = await handler(
      new Request("https://reviews.example.org/v1/admin/imports/opt-outs", {
        method: "POST",
        body: JSON.stringify(input),
        headers: { "content-type": "application/json" },
      }),
    );
    const data: unknown = await response.json();
    if (!isRecord(data)) throw new Error("Expected JSON object");
    expect(JSON.stringify(data)).not.toMatch(/@example\.org|5550100001/i);
    return { status: response.status, data };
  }

  it.each([
    ["yotpo", "shopify"],
    ["yotpo", "commerce"],
    ["judgeme", "shopify"],
    ["judgeme", "commerce"],
    ["okendo", "shopify"],
    ["okendo", "commerce"],
  ] as const)(
    "blocks scheduled email and SMS after importing %s opt-outs on %s while opted-in orders still deliver",
    async (vendor, host) => {
      const input = { ...batch, vendor, host, shopKey: vendor + "-" + host + ".example.org" };
      const { id } = await w.core.createTenant({ host, shopKey: input.shopKey });
      const auth = { tenantId: id, actor: lead };
      const profile = {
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
          senderName: "Store",
          senderDomain: "mail.shop.example",
          postalAddress: "1 Sample Road",
          senderAdapter: "capture",
          sms: {
            enabled: true,
            provider: "capture",
            senderNumber: "+15550001111",
            quietHoursStart: "21:00",
            quietHoursEnd: "09:00",
            timeZone: "America/New_York",
            messageTemplate: "{{storeName}}: share your honest review: {{link}}",
          },
        },
      };
      await w.core.applyProfile(id, profile, await w.core.planProfile(id, profile), lead);
      const control = host + "-control@example.org";
      for (const [orderId, address, phone] of [
        ["blocked", email.address.toLowerCase(), sms.address],
        ["control", control, "+15550100002"],
      ] as const) {
        await requests.recordOrderCreated(id, {
          orderId,
          customerId: null,
          email: address,
          phone,
          hasMarketingConsent: true,
          hasSmsConsent: true,
          isTestOrder: false,
          items: [{ lineItemId: orderId, productId: "mug", title: "Mug", imageUrl: null }],
        });
        await requests.handleFulfillmentDelivered(id, orderId);
      }
      const preview = await post(auth, input);
      expect(preview.status).toBe(200);
      expect(preview.data).toEqual({
        mode: "preview",
        planHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        wouldInsert: 2,
        inserted: 0,
        unchanged: 0,
      });
      const approved = { ...input, mode: "apply", planHash: preview.data.planHash };
      expect((await post(auth, approved)).data).toEqual({
        mode: "apply",
        planHash: preview.data.planHash,
        wouldInsert: 0,
        inserted: 2,
        unchanged: 0,
      });
      expect((await post(auth, approved)).data).toMatchObject({ inserted: 0, unchanged: 2 });
      const before = mailbox.sent.length;
      w.clock.advance(7 * DAY);
      await requests.processDueJobs("capture");
      await requests.processDueJobs("capture");
      expect(mailbox.sent.slice(before).map((m) => m.toEmail)).toEqual([control]);
      expect(phones.sent.filter((m) => m.tenantId === id).map((m) => m.to)).toEqual([
        "+15550100002",
      ]);
      const { rows } = await w.pool.query(
        `select output_json from workflow_runs where workspace_id=$1
         and input_json->>'orderId'='blocked'`,
        [id],
      );
      expect(rows).toEqual([
        { output_json: { action: "exit", reason: "suppressed" } },
        { output_json: { action: "exit", reason: "suppressed" } },
      ]);
    },
  );

  it("binds approval to the active tenant, shop, actor, lifecycle and exact opt-outs", async () => {
    const { id } = await w.tenant(batch.shopKey);
    const auth = { tenantId: id, actor: lead };
    expect((await post(null, batch)).status).toBe(401);
    for (const actor of [agent, moderator]) {
      expect((await post({ tenantId: id, actor }, batch)).status).toBe(403);
      await expect(requests.importOptOuts(id, actor, batch)).rejects.toMatchObject({
        code: "actor_not_allowed",
      });
    }
    const preview = await post(auth, batch);
    const apply = { ...batch, mode: "apply", planHash: preview.data.planHash };
    expect((await post({ tenantId: id, actor: moderator }, apply)).status).toBe(403);
    expect((await post({ tenantId: id, actor: { ...lead, id: "second" } }, apply)).status).toBe(
      409,
    );
    expect((await post(auth, { ...apply, host: "commerce" })).status).toBe(404);
    const other = { ...batch, shopKey: "second.example.org" };
    const otherAuth = { tenantId: (await w.tenant(other.shopKey)).id, actor: lead };
    expect((await post(otherAuth, apply)).status).toBe(404);
    expect((await post(otherAuth, { ...apply, shopKey: other.shopKey })).status).toBe(409);
    for (const changed of [
      { vendor: "okendo" },
      { rows: [email] },
      { rows: [sms, email] },
      { rows: [email, { ...sms, address: "+15550100002" }] },
      { rows: [{ ...email, optedOutAt: "2025-01-01T00:00:00Z" }, sms] },
    ])
      expect((await post(auth, { ...apply, ...changed })).status).toBe(409);
    await w.pool.query("update tenant set uninstalled_at=now() where id=$1", [id]);
    expect((await post(auth, apply)).status).toBe(409);
    await w.pool.query("update tenant set uninstalled_at=null where id=$1", [id]);
    expect((await post(auth, apply)).status).toBe(409);
    expect((await post(auth, batch)).data.wouldInsert).toBe(2);
    expect((await post(otherAuth, other)).data.wouldInsert).toBe(2);
    await w.pool.query("update tenant set redact_requested_at=now() where id=$1", [id]);
    expect((await post(auth, batch)).status).toBe(409);
  });

  it("rejects ambiguous or implicit consent, bad instants, duplicates and unbounded lists", async () => {
    const input = { ...batch, shopKey: "invalid.example.org" };
    const auth = { tenantId: (await w.tenant(input.shopKey)).id, actor: lead };
    for (const patch of [
      { mode: "apply" },
      { mode: "apply", planHash: "" },
      { planHash: "a".repeat(64) },
      { mode: "skip" },
      { tenantId: auth.tenantId },
      { vendor: "unknown" },
      { shopKey: null },
      { rows: [] },
      { rows: Array.from({ length: 101 }, (_, i) => ({ ...email, address: i + "@example.org" })) },
      { rows: [email, { ...email, address: email.address.toLowerCase() }] },
      ...[
        { optOut: false },
        { optOut: undefined },
        { optOut: "true" },
        { consent: true },
        { channel: "voice" },
        { address: "malformed" },
        { address: "a@example.org, b@example.org" },
        { optedOutAt: null },
        { optedOutAt: "2026-02-30T00:00:00Z" },
        { optedOutAt: "2026-12-01" },
        { optedOutAt: "2099-01-01T00:00:00Z" },
      ].map((change) => ({ rows: [sms, { ...email, ...change }] })),
      { rows: [{ ...sms, address: "5550100001" }] },
    ])
      expect(await post(auth, { ...input, ...patch })).toEqual({
        status: 400,
        data: { error: "invalid_command" },
      });
    expect((await post(auth, input)).data.wouldInsert).toBe(2);
  });

  it("preserves a concurrent erasure tombstone and STOP without rewriting time or source", async () => {
    const input = { ...batch, vendor: "judgeme", shopKey: "retained.example.org" };
    const { id } = await w.tenant(input.shopKey);
    const auth = { tenantId: id, actor: lead };
    const approved = { ...input, mode: "apply", planHash: (await post(auth, input)).data.planHash };
    const old = new Date("2025-01-01T00:00:00Z");
    const address = deriveWorkspaceEmailHmac(secret, id, email.address);
    const phone = phoneHmac(secret, id, normalizePhoneE164(sms.address)!);
    await w.pool.query(
      `insert into mail_suppression_v2 (tenant_id,email_hmac,reason,severity,source,suppressed_at)
        values ($1,$2,'erased_tombstone',3,'erasure',$3)`,
      [id, address, old],
    );
    await w.pool.query(
      `insert into sms_suppression (tenant_id,phone_hmac,reason,source,suppressed_at)
        values ($1,$2,'stop','inbound',$3)`,
      [id, phone, old],
    );
    expect((await post(auth, approved)).data).toMatchObject({ inserted: 0, unchanged: 2 });
    expect((await post(auth, input)).data).toMatchObject({ wouldInsert: 0, unchanged: 2 });
    expect(
      (await w.pool.query("select * from mail_suppression_v2 where tenant_id=$1", [id])).rows,
    ).toEqual([
      {
        tenant_id: id,
        email_hmac: address,
        reason: "erased_tombstone",
        severity: 3,
        source: "erasure",
        suppressed_at: old,
      },
    ]);
    expect(
      (await w.pool.query("select * from sms_suppression where tenant_id=$1", [id])).rows,
    ).toEqual([
      { tenant_id: id, phone_hmac: phone, reason: "stop", source: "inbound", suppressed_at: old },
    ]);
  });

  it("takes both dispatch locks before the new suppressions become visible", async () => {
    const { id } = await w.tenant();
    const address = deriveWorkspaceEmailHmac(secret, id, email.address);
    const phone = phoneHmac(secret, id, normalizePhoneE164(sms.address)!);
    await withTenantTransaction(pool, id, async (db) => {
      await insertOptOuts(
        db,
        id,
        [
          { channel: "email", hash: address, optedOutAt: date },
          { channel: "sms", hash: phone, optedOutAt: date },
        ],
        "okendo",
      );
      for (const [lock, hash] of [
        [lockInvitationAddress, address],
        [lockSmsPhone, phone],
      ] as const) {
        await expect(
          withTenantTransaction(pool, id, async (sender) => {
            await sender.query("set local lock_timeout='100ms'");
            await lock(sender, id, hash);
          }),
        ).rejects.toMatchObject({ code: "55P03" });
      }
    });
  });

  it("returns busy on a lock timeout and retries the full batch without partial writes", async () => {
    const input = { ...batch, shopKey: "busy.example.org" };
    const { id } = await w.tenant(input.shopKey);
    const auth = { tenantId: id, actor: lead };
    const apply = { ...input, mode: "apply", planHash: (await post(auth, input)).data.planHash };
    const impatient = new TestPool({ ...pool.options, max: 1, lock_timeout: 100 });
    try {
      await withTenantTransaction(pool, id, async (writer) => {
        await lockSmsPhone(writer, id, phoneHmac(secret, id, normalizePhoneE164(sms.address)!));
        expect(await post(auth, apply, requestService(impatient))).toEqual({
          status: 503,
          data: { error: "busy" },
        });
      });
      expect((await post(auth, input)).data.wouldInsert).toBe(2);
      expect((await post(auth, apply)).data.inserted).toBe(2);
    } finally {
      await impatient.end();
    }
  });

  it("keeps preview and apply round trips constant at the batch limit for each vendor", async () => {
    for (const vendor of ["yotpo", "judgeme", "okendo"]) {
      const shopKey = vendor + "-budget.example.org";
      const { id } = await w.tenant(shopKey);
      for (const n of [1, 100]) {
        const rows = Array.from({ length: n }, (_, i) =>
          i % 2
            ? { ...sms, address: "+1555010" + String(i).padStart(4, "0") }
            : { ...email, address: n + "-" + i + "@example.org" },
        );
        const input = { ...batch, vendor, shopKey, rows };
        counter.reset();
        const preview = await requests.importOptOuts(id, lead, input);
        expect(preview.wouldInsert).toBe(n);
        expect(counter.sqlCount()).toBe(4);
        counter.reset();
        const applied = await requests.importOptOuts(id, lead, {
          ...input,
          mode: "apply",
          planHash: preview.planHash,
        });
        expect(applied.inserted).toBe(n);
        expect(counter.sqlCount()).toBe(5);
      }
      const { rows } = await w.pool.query(
        `select email_hmac as hash,reason,source,suppressed_at from mail_suppression_v2 where tenant_id=$1
         union all select phone_hmac,reason,source,suppressed_at from sms_suppression where tenant_id=$1`,
        [id],
      );
      expect(rows).toHaveLength(101);
      expect(rows.filter((r) => r.reason === "unsubscribe")).toHaveLength(51);
      expect(rows.filter((r) => r.reason === "manual")).toHaveLength(50);
      for (const row of rows)
        expect(row).toMatchObject({
          hash: expect.stringMatching(/^[a-f0-9]{64}$/),
          source: "import:" + vendor,
          suppressed_at: new Date(date),
        });
    }
  });

  it("serializes simultaneous approvals in opposite order without duplicate writes", async () => {
    const input = { ...batch, shopKey: "retry.example.org" };
    const auth = { tenantId: (await w.tenant(input.shopKey)).id, actor: lead };
    const approvals = await Promise.all(
      [input, { ...input, rows: [sms, email] }].map(async (body) => ({
        ...body,
        mode: "apply",
        planHash: (await post(auth, body)).data.planHash,
      })),
    );
    const results = await Promise.all(approvals.map((body) => post(auth, body)));
    expect(results.map((r) => r.data.inserted).toSorted()).toEqual([0, 2]);
    expect(results.map((r) => r.data.unchanged).toSorted()).toEqual([0, 2]);
  });
});
