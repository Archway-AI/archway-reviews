import { createHmac, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createWebhooksHandler } from "../../src/api/webhooks.ts";
import type { AiFetch } from "../../src/service/ai-providers.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { normalizePhoneE164, phoneHmac } from "../../src/domain/sms.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp, createNodeReviewsServer } from "../../src/runtime/server.ts";
import { applyTwilioSmsEvent, parseTwilioSmsEvent } from "../../src/service/sms-inbound.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { readTenantSmsCredential, upsertTenantSmsCredential } from "../../src/store/sms.ts";
import { createWorld, DAY, lead, type World } from "../support/world.ts";

const secret = () => randomBytes(32).toString("base64");
const AUTH_TOKEN = "0123456789abcdef0123456789abcdef";
const BASE = "https://reviews.example.org";
const env = {
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: BASE,
  KEYRING_JSON: JSON.stringify({ primary: secret() }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: secret(),
  SENDER_HMAC_SECRET: secret(),
  DEFAULT_SENDER_DOMAIN: "reviews.example.org",
};
const BOUND_TENANT = "11111111-1111-4111-8111-111111111111";
const SENDER = "+15550001111";
const twilioEnv = {
  ...env,
  SMS_PROVIDER: "twilio",
  TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`,
  TWILIO_AUTH_TOKEN: AUTH_TOKEN,
  TWILIO_SENDER_BINDINGS_JSON: JSON.stringify({ [BOUND_TENANT]: [SENDER] }),
};

/** Twilio's documented scheme, written out here so the route is checked against the spec. */
function sign(url: string, params: Record<string, string>, token = AUTH_TOKEN): string {
  const data = Object.keys(params)
    .toSorted()
    .reduce((acc, key) => acc + key + params[key], url);
  return createHmac("sha1", token).update(data).digest("base64");
}

describe("SMS runtime config", () => {
  it("parses each provider", () => {
    expect(parseRuntimeConfig(env).sms).toBeUndefined();
    expect(parseRuntimeConfig(twilioEnv).sms).toEqual({
      provider: "twilio",
      accountSid: twilioEnv.TWILIO_ACCOUNT_SID,
      authToken: AUTH_TOKEN,
      senderBindings: new Map([[BOUND_TENANT, new Set([SENDER])]]),
    });
    const upper = parseRuntimeConfig({
      ...twilioEnv,
      TWILIO_SENDER_BINDINGS_JSON: JSON.stringify({
        [BOUND_TENANT.toUpperCase()]: [SENDER, "+447700900123"],
        "22222222-2222-4222-8222-222222222222": ["+15550002222"],
      }),
    }).sms;
    expect(upper).toMatchObject({
      senderBindings: new Map([
        [BOUND_TENANT, new Set([SENDER, "+447700900123"])],
        ["22222222-2222-4222-8222-222222222222", new Set(["+15550002222"])],
      ]),
    });
    expect(parseRuntimeConfig({ ...env, SMS_PROVIDER: "capture" }).sms).toEqual({
      provider: "capture",
    });
    expect(parseRuntimeConfig({ ...env, SMS_PROVIDER: "shadow_sink" }).sms).toEqual({
      provider: "shadow_sink",
    });
    const campaigns = parseRuntimeConfig({
      ...env,
      MAIL_PROVIDER: "campaigns",
      SMS_PROVIDER: "campaigns",
      CAMPAIGNS_BASE_URL: "https://campaigns.example.org",
      CAMPAIGNS_ADMIN_KEY: secret(),
      EMAIL_OPT_OUT_WORKSPACE_BINDINGS_JSON: JSON.stringify({
        "11111111-1111-4111-8111-111111111111": "22222222-2222-4222-8222-222222222222",
      }),
    }).sms;
    expect(campaigns).toMatchObject({
      provider: "campaigns",
      baseUrl: "https://campaigns.example.org",
    });
  });

  it.each([
    [{ SMS_PROVIDER: "sinch" }, "SMS_PROVIDER"],
    [{ SMS_PROVIDER: "twilio" }, "TWILIO_ACCOUNT_SID"],
    [{ ...twilioEnv, TWILIO_AUTH_TOKEN: "REPLACE_WITH_TWILIO_AUTH_TOKEN" }, "TWILIO_AUTH_TOKEN"],
    [{ ...twilioEnv, TWILIO_AUTH_TOKEN: "short" }, "TWILIO_AUTH_TOKEN"],
    [{ ...twilioEnv, TWILIO_ACCOUNT_SID: "AC123" }, "TWILIO_ACCOUNT_SID"],
    [{ TWILIO_AUTH_TOKEN: AUTH_TOKEN }, "unexpected TWILIO_AUTH_TOKEN"],
    [{ SMS_PROVIDER: "campaigns" }, "MAIL_PROVIDER=campaigns"],
    [
      {
        SMS_PROVIDER: "capture",
        TWILIO_SENDER_BINDINGS_JSON: twilioEnv.TWILIO_SENDER_BINDINGS_JSON,
      },
      "unexpected TWILIO_SENDER_BINDINGS_JSON",
    ],
  ])("refuses %o", (extra, message) => {
    expect(() => parseRuntimeConfig({ ...env, ...extra })).toThrow(message);
  });

  it.each([
    undefined,
    "",
    "not json",
    "[]",
    "{}",
    JSON.stringify({ [BOUND_TENANT]: [] }),
    JSON.stringify({ [BOUND_TENANT]: SENDER }),
    JSON.stringify({ [BOUND_TENANT]: ["5550001111"] }),
    JSON.stringify({ [BOUND_TENANT]: [SENDER, SENDER] }),
    JSON.stringify({ [BOUND_TENANT]: [15550001111] }),
    JSON.stringify({ "not-a-uuid": [SENDER] }),
    JSON.stringify({
      "af2a31ad-ead1-4678-a80b-3e328f1c496a": [SENDER],
      "AF2A31AD-EAD1-4678-A80B-3E328F1C496A": ["+15550002222"],
    }),
    JSON.stringify({
      [BOUND_TENANT]: [SENDER],
      "22222222-2222-4222-8222-222222222222": [SENDER],
    }),
  ])("refuses TWILIO_SENDER_BINDINGS_JSON=%s", (value) => {
    expect(() => parseRuntimeConfig({ ...twilioEnv, TWILIO_SENDER_BINDINGS_JSON: value })).toThrow(
      "Invalid or missing TWILIO_SENDER_BINDINGS_JSON",
    );
  });
});

describe.each(["shopify", "commerce"] as const)("POST /v1/webhooks/sms/twilio on %s", (host) => {
  let world: World;
  let tenant: { id: string; publicKey: string };
  /** Shares the Twilio account but has no sender number bound to it. */
  let unbound: { id: string; publicKey: string };
  let app: ReturnType<typeof composeReviewsApp>;
  let http: ReturnType<typeof createNodeReviewsServer>;
  let port: number;
  const sent: URLSearchParams[] = [];
  let nextSid = 0;
  const twilioFetch: AiFetch = vi.fn(async (_url, init) => {
    sent.push(new URLSearchParams(init.body as string));
    nextSid += 1;
    return Response.json({ sid: `SM${String(nextSid).padStart(32, "0")}` }, { status: 201 });
  });

  beforeAll(async () => {
    world = await createWorld();
    // 19:30 UTC is open in UTC and in every US zone.
    world.clock.set("2026-12-01T19:30:00.000Z");
    tenant = await world.core.createTenant({ host, shopKey: "bound.example.org" });
    unbound = await world.core.createTenant({ host, shopKey: "unbound.example.org" });
    const bindings = { [tenant.id]: [SENDER], [BOUND_TENANT]: ["+15550002222"] };
    app = composeReviewsApp(
      world.pool,
      parseRuntimeConfig({ ...twilioEnv, TWILIO_SENDER_BINDINGS_JSON: JSON.stringify(bindings) }),
      world.clock,
      { twilioFetch },
    );
    const policy = {
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      requestPolicy: {
        enabled: true,
        delayDays: 1,
        reminders: 0,
        dedupWindowDays: 7,
        consentMode: "subscribed_only",
        senderName: "Example Store",
        senderDomain: "reviews.example.org",
        postalAddress: "123 Example St, Austin, TX 78701",
        senderAdapter: "capture",
        sms: {
          enabled: true,
          provider: "twilio",
          senderNumber: SENDER,
          timeZone: "UTC",
          messageTemplate: "{{storeName}}: share your honest review: {{link}}",
        },
      },
    };
    for (const { id } of [tenant, unbound]) {
      await app.core.applyProfile(id, policy, await app.core.planProfile(id, policy), lead);
    }
    http = createNodeReviewsServer({ ...app, port: 0, host: "127.0.0.1" });
    ({ port } = await http.start());
  });

  afterAll(async () => {
    await http?.close();
    await world?.close();
  });

  async function post(
    query: string,
    params: Record<string, string>,
    signature: string | undefined,
    target = port,
  ) {
    const response = await fetch(`http://127.0.0.1:${target}/v1/webhooks/sms/twilio${query}`, {
      method: "POST",
      body: new URLSearchParams(params).toString(),
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...(signature !== undefined ? { "x-twilio-signature": signature } : {}),
      },
    });
    return {
      status: response.status,
      type: response.headers.get("content-type"),
      body: await response.text(),
    };
  }

  function signedPost(params: Record<string, string>, publicKey = tenant.publicKey) {
    const query = `?t=${publicKey}`;
    return post(query, params, sign(`${BASE}/v1/webhooks/sms/twilio${query}`, params));
  }

  async function sendTo(orderId: string, phone: string, tenantId = tenant.id) {
    await app.requests.recordOrderCreated(tenantId, {
      orderId,
      phone,
      hasSmsConsent: true,
      hasMarketingConsent: false,
      isTestOrder: false,
      items: [
        { lineItemId: `li-${orderId}`, productId: `p-${orderId}`, title: "Mug", imageUrl: null },
      ],
    });
    await app.requests.handleFulfillmentDelivered(tenantId, orderId);
    world.clock.advance(DAY);
    await app.requests.processDueJobs("w", 20);
  }

  async function suppression(phone: string) {
    const hmac = phoneHmac(env.SENDER_HMAC_SECRET, tenant.id, normalizePhoneE164(phone)!);
    return withTenantTransaction(world.pool, tenant.id, async (db) => {
      const { rows } = await db.query(
        "select reason, source from sms_suppression where tenant_id = $1 and phone_hmac = $2",
        [tenant.id, hmac],
      );
      return rows[0];
    });
  }

  const stop = { MessageSid: "SM9", From: "+15550100007", To: "+15550001111", Body: "Stop please" };

  it("answers 403 without a valid signature and 404 for an unknown tenant", async () => {
    const query = `?t=${tenant.publicKey}`;
    expect((await post(query, stop, undefined)).status).toBe(403);
    expect((await post(query, stop, "AAAAAAAAAAAAAAAAAAAAAAAAAAA=")).status).toBe(403);
    expect((await post(query, stop, sign(`${BASE}/v1/webhooks/sms/twilio`, stop))).status).toBe(
      403,
    );
    expect(
      (
        await post(
          query,
          stop,
          sign(`http://127.0.0.1:${port}/v1/webhooks/sms/twilio${query}`, stop),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await post(
          query,
          stop,
          sign(`${BASE}/v1/webhooks/sms/twilio${query}`, stop, "f".repeat(32)),
        )
      ).status,
    ).toBe(403);
    expect((await signedPost(stop, "pk_unknown_tenant")).status).toBe(404);
    expect(await suppression(stop.From)).toBeUndefined();
  });

  it("answers 403 when no Twilio auth token is configured", async () => {
    const plain = createNodeReviewsServer({
      ...composeReviewsApp(world.pool, parseRuntimeConfig(env), world.clock),
      port: 0,
      host: "127.0.0.1",
    });
    try {
      const target = (await plain.start()).port;
      const query = `?t=${tenant.publicKey}`;
      const result = await post(
        query,
        stop,
        sign(`${BASE}/v1/webhooks/sms/twilio${query}`, stop),
        target,
      );
      expect(result.status).toBe(403);
    } finally {
      await plain.close();
    }
  });

  it("suppresses the sender of a STOP at once and blocks a later text", async () => {
    const result = await signedPost(stop);
    expect(result).toEqual({ status: 200, type: "text/xml; charset=utf-8", body: "<Response/>" });
    expect(await suppression(stop.From)).toEqual({ reason: "stop", source: "twilio_inbound" });

    const optOutType = { ...stop, From: "+15550100008", Body: "arrêt", OptOutType: "STOP" };
    expect((await signedPost(optOutType)).status).toBe(200);
    expect(await suppression(optOutType.From)).toEqual({
      reason: "stop",
      source: "twilio_inbound",
    });

    const chatter = { ...stop, From: "+15550100009", Body: "Loved the mug" };
    expect((await signedPost(chatter)).status).toBe(200);
    expect(await suppression(chatter.From)).toBeUndefined();

    sent.length = 0;
    await sendTo("o-stopped", "+1 555 010 0007");
    expect(sent).toHaveLength(0);
    await sendTo("o-allowed", chatter.From);
    expect(sent.map((form) => form.get("To"))).toEqual([chatter.From]);
  });

  it("records delivery status by message id, and suppresses on error 21610", async () => {
    sent.length = 0;
    await sendTo("o-status", "+15550100010");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.get("StatusCallback")).toBe(
      `${BASE}/v1/webhooks/sms/twilio?t=${tenant.publicKey}`,
    );
    const status = async () =>
      withTenantTransaction(world.pool, tenant.id, async (db) => {
        const { rows } = await db.query(
          `select provider_message_id as sid, delivery_status as status from sms_send_idempotency
           where tenant_id = $1 and idempotency_key = 'sms:o-status:first'`,
          [tenant.id],
        );
        return rows[0] as { sid: string; status: string | null };
      });
    const { sid } = await status();
    expect(sid).toMatch(/^SM\d{32}$/);

    const callback = {
      MessageSid: sid,
      MessageStatus: "delivered",
      To: "+15550100010",
      From: "+15550001111",
    };
    expect((await signedPost(callback)).status).toBe(200);
    expect(await status()).toEqual({ sid, status: "delivered" });
    expect(await suppression("+15550100010")).toBeUndefined();

    expect(
      (await signedPost({ ...callback, MessageStatus: "undelivered", ErrorCode: "21610" })).status,
    ).toBe(200);
    expect(await status()).toEqual({ sid, status: "undelivered" });
    expect(await suppression("+15550100010")).toEqual({
      reason: "carrier_opt_out",
      source: "twilio_status",
    });
  });

  async function suppressionCount(tenantId: string) {
    return withTenantTransaction(world.pool, tenantId, async (db) => {
      const { rows } = await db.query<{ n: number }>(
        "select count(*)::int as n from sms_suppression where tenant_id = $1",
        [tenantId],
      );
      return rows[0]!.n;
    });
  }

  async function sendRecord(idempotencyKey: string) {
    return withTenantTransaction(world.pool, tenant.id, async (db) => {
      const { rows } = await db.query<{ sid: string; status: string | null }>(
        `select provider_message_id as sid, delivery_status as status from sms_send_idempotency
         where tenant_id = $1 and idempotency_key = $2`,
        [tenant.id, idempotencyKey],
      );
      return rows[0]!;
    });
  }

  it("refuses a STOP to a number that is not bound to the ?t= tenant", async () => {
    const crossStop = { ...stop, From: "+15550100020" };
    // Twilio signed it, but the number belongs to `tenant`, not to `unbound`.
    expect(await signedPost(crossStop, unbound.publicKey)).toMatchObject({ status: 403 });
    expect(await suppressionCount(unbound.id)).toBe(0);
    // Another tenant's number posted to this tenant's URL, and a message with no number.
    expect((await signedPost({ ...crossStop, To: "+15550002222" })).status).toBe(403);
    const { To: _to, ...noTo } = crossStop;
    expect((await signedPost(noTo)).status).toBe(403);
    expect(await suppression(crossStop.From)).toBeUndefined();

    expect((await signedPost({ ...crossStop, To: "+1 (555) 000-1111" })).status).toBe(200);
    expect(await suppression(crossStop.From)).toEqual({ reason: "stop", source: "twilio_inbound" });
  });

  it("refuses a status callback from a number that is not bound to the tenant", async () => {
    sent.length = 0;
    await sendTo("o-wrong-from", "+15550100021");
    expect(sent).toHaveLength(1);
    const { sid } = await sendRecord("sms:o-wrong-from:first");
    const callback = {
      MessageSid: sid,
      MessageStatus: "undelivered",
      ErrorCode: "21610",
      To: "+15550100021",
      From: "+15550002222",
    };
    expect((await signedPost(callback)).status).toBe(403);
    expect(await sendRecord("sms:o-wrong-from:first")).toEqual({ sid, status: null });
    expect(await suppression("+15550100021")).toBeUndefined();
  });

  it.each([
    ["uninstalled", "uninstalled_at = $2"],
    ["asked to redact", "uninstalled_at = $2, redact_requested_at = $2"],
  ])("writes nothing for a tenant that is %s", async (label, set) => {
    const gone = await world.core.createTenant({
      host,
      shopKey: label.replaceAll(" ", "-") + ".example.org",
    });
    await withTenantTransaction(world.pool, gone.id, (db) =>
      db.query(
        `insert into sms_send_idempotency
           (tenant_id, idempotency_key, phone_hmac, state, provider, provider_message_id)
         values ($1, 'sms:o-gone:first', $2, 'sent', 'twilio', 'SMgone')`,
        [gone.id, "e".repeat(64)],
      ),
    );
    await world.pool.query(`update tenant set ${set} where id = $1`, [gone.id, world.clock.now()]);

    // The route already answers 404 here; the service refuses too, for an uninstall that commits
    // between the route's tenant lookup and the write.
    expect((await signedPost(stop, gone.publicKey)).status).toBe(404);
    const apply = (params: Record<string, string>) =>
      applyTwilioSmsEvent(world.pool, {
        tenantId: gone.id,
        senderHmacSecret: env.SENDER_HMAC_SECRET,
        event: parseTwilioSmsEvent(params),
        now: world.clock.now(),
      });
    expect(await apply(stop)).toBe(false);
    expect(
      await apply({
        MessageSid: "SMgone",
        MessageStatus: "undelivered",
        ErrorCode: "21610",
        From: SENDER,
      }),
    ).toBe(false);
    expect(await suppressionCount(gone.id)).toBe(0);
    const { rows } = await withTenantTransaction(world.pool, gone.id, (db) =>
      db.query("select delivery_status as status from sms_send_idempotency where tenant_id = $1", [
        gone.id,
      ]),
    );
    expect(rows).toEqual([{ status: null }]);
  });

  it("never sends from a number bound to another tenant of the shared Twilio account", async () => {
    sent.length = 0;
    await sendTo("o-unbound", "+15550100011", unbound.id);
    expect(sent).toHaveLength(0);
    const { rows } = await world.pool.query<{ output: unknown }>(
      `select output_json as output from workflow_runs
       where workspace_id = $1 and idempotency_key = 'sms:o-unbound:first'`,
      [unbound.id],
    );
    expect(rows).toEqual([{ output: { action: "exit", reason: "sender_not_bound" } }]);

    await sendTo("o-bound", "+15550100012");
    expect(sent.map((form) => form.get("From"))).toEqual([SENDER]);
  });

  it("fails closed when the handler is built without sender bindings", async () => {
    const handler = createWebhooksHandler({
      requests: app.requests,
      twilioSms: {
        pool: world.pool,
        appBaseUrl: BASE,
        senderHmacSecret: env.SENDER_HMAC_SECRET,
        authToken: AUTH_TOKEN,
      },
    });
    const query = `?t=${tenant.publicKey}`;
    const params = { ...stop, MessageSid: "SMnobind", From: "+15550100031" };
    const response = await handler(
      new Request(`${BASE}/v1/webhooks/sms/twilio${query}`, {
        method: "POST",
        body: new URLSearchParams(params).toString(),
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-twilio-signature": sign(`${BASE}/v1/webhooks/sms/twilio${query}`, params),
        },
      }),
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "sender_not_bound" });
    expect(await suppression("+15550100031")).toBeUndefined();
  });

  describe("a tenant with its own Twilio account", () => {
    const OWN_SID = `AC${"c".repeat(32)}`;
    const OWN_TOKEN = "c".repeat(32);
    const OWN_NUMBER = "+15550003333";
    /** Also on the shared account, bound to this tenant by a handler built below. */
    const SHARED_NUMBER = "+15550004444";
    let owner: { id: string; publicKey: string };

    beforeAll(async () => {
      owner = await world.core.createTenant({ host, shopKey: "own-account.example.org" });
      await withTenantTransaction(world.pool, owner.id, (db) =>
        upsertTenantSmsCredential(db, app.keyring, {
          tenantId: owner.id,
          provider: "twilio",
          accountSid: OWN_SID,
          authToken: OWN_TOKEN,
          senderNumbers: [OWN_NUMBER],
          at: world.clock.now(),
        }),
      );
    });

    const ownStop = {
      AccountSid: OWN_SID,
      MessageSid: "SMown",
      From: "+15550100041",
      To: OWN_NUMBER,
      Body: "STOP",
    };
    const signedFor = (params: Record<string, string>, token: string) => {
      const query = `?t=${owner.publicKey}`;
      return post(query, params, sign(`${BASE}/v1/webhooks/sms/twilio${query}`, params, token));
    };
    async function ownerSuppression(phone: string) {
      const hmac = phoneHmac(env.SENDER_HMAC_SECRET, owner.id, normalizePhoneE164(phone)!);
      return withTenantTransaction(world.pool, owner.id, async (db) => {
        const { rows } = await db.query(
          "select reason from sms_suppression where tenant_id = $1 and phone_hmac = $2",
          [owner.id, hmac],
        );
        return rows[0];
      });
    }

    it("accepts a STOP to its own number signed with its own token", async () => {
      expect((await signedFor(ownStop, OWN_TOKEN)).status).toBe(200);
      expect(await ownerSuppression(ownStop.From)).toEqual({ reason: "stop" });
      // Matched by the merchant number alone when AccountSid is missing.
      const { AccountSid: _sid, ...byNumber } = { ...ownStop, From: "+15550100042" };
      expect((await signedFor(byNumber, OWN_TOKEN)).status).toBe(200);
      expect(await ownerSuppression(byNumber.From)).toEqual({ reason: "stop" });
    });

    it("refuses its account's events signed with the shared or any other token", async () => {
      const params = { ...ownStop, From: "+15550100043" };
      for (const token of [AUTH_TOKEN, "d".repeat(32)]) {
        const result = await signedFor(params, token);
        expect(result.status).toBe(403);
        expect(JSON.parse(result.body)).toEqual({ error: "invalid_signature" });
      }
      expect(await ownerSuppression(params.From)).toBeUndefined();
    });

    it("refuses its account's event from a number the account does not list", async () => {
      const params = { ...ownStop, From: "+15550100044", To: "+15550005555" };
      const result = await signedFor(params, OWN_TOKEN);
      expect(result.status).toBe(403);
      expect(JSON.parse(result.body)).toEqual({ error: "sender_not_bound" });
      expect(await ownerSuppression(params.From)).toBeUndefined();
    });

    it("still verifies the shared account's events with the shared token", async () => {
      const handler = createWebhooksHandler({
        requests: app.requests,
        twilioSms: {
          pool: world.pool,
          appBaseUrl: BASE,
          senderHmacSecret: env.SENDER_HMAC_SECRET,
          authToken: AUTH_TOKEN,
          senderBindings: new Map([[owner.id, new Set([SHARED_NUMBER])]]),
          resolveTenantCredential: (tenantId) =>
            withTenantTransaction(world.pool, tenantId, (db) =>
              readTenantSmsCredential(db, app.keyring, tenantId),
            ),
        },
      });
      const query = `?t=${owner.publicKey}`;
      const send = (params: Record<string, string>, token: string) =>
        handler(
          new Request(`${BASE}/v1/webhooks/sms/twilio${query}`, {
            method: "POST",
            body: new URLSearchParams(params).toString(),
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              "x-twilio-signature": sign(`${BASE}/v1/webhooks/sms/twilio${query}`, params, token),
            },
          }),
        );
      const shared = {
        AccountSid: twilioEnv.TWILIO_ACCOUNT_SID,
        MessageSid: "SMshared",
        From: "+15550100045",
        To: SHARED_NUMBER,
        Body: "STOP",
      };
      expect((await send(shared, OWN_TOKEN)).status).toBe(403);
      expect((await send(shared, AUTH_TOKEN)).status).toBe(200);
      expect(await ownerSuppression(shared.From)).toEqual({ reason: "stop" });
    });
  });
});
