import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { afterAll, assert, beforeAll, describe, expect, it, vi } from "vitest";
import { isRecord } from "../../src/domain/policy.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp, createNodeReviewsServer } from "../../src/runtime/server.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { createWorld, lead, type World } from "../support/world.ts";

const secret = () => randomBytes(32).toString("base64");
const optOutSecret = secret();
const env = {
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: "https://reviews.example.org",
  KEYRING_JSON: JSON.stringify({ primary: secret() }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: secret(),
  SENDER_HMAC_SECRET: secret(),
  DEFAULT_SENDER_DOMAIN: "reviews.example.org",
};

function signature(body: string, timestamp: number): string {
  const digest = createHmac("sha256", optOutSecret).update(`${timestamp}.${body}`).digest("hex");
  return `t=${timestamp},v1=${digest}`;
}

async function postOptOut(port: number, body: string, signatureHeader?: string) {
  const response = await fetch(`http://127.0.0.1:${port}/v1/webhooks/mail/opt-out`, {
    method: "POST",
    body,
    headers: {
      "Content-Type": "application/json",
      ...(signatureHeader !== undefined ? { "X-Archway-Signature-V2": signatureHeader } : {}),
    },
  });
  return { status: response.status, body: await response.json() };
}

describe("signed email opt-out webhook", () => {
  const workspaceId = randomUUID();
  let world: World;
  let tenantId: string;
  let deps: ReturnType<typeof composeReviewsApp>;
  let http: ReturnType<typeof createNodeReviewsServer>;
  let port: number;
  let now: number;

  beforeAll(async () => {
    world = await createWorld();
    tenantId = (await world.tenant()).id;
    const config = parseRuntimeConfig({
      ...env,
      EMAIL_OPT_OUT_WEBHOOK_SECRET: optOutSecret,
      EMAIL_OPT_OUT_WORKSPACE_BINDINGS_JSON: JSON.stringify({ [workspaceId]: tenantId }),
    });
    deps = composeReviewsApp(world.pool, config, world.clock);
    http = createNodeReviewsServer({ ...deps, port: 0, host: "127.0.0.1" });
    ({ port } = await http.start());
    now = Math.floor(world.clock.now().getTime() / 1000);
  });

  afterAll(async () => {
    await http?.close();
    await world?.close();
  });

  function event(customerId = randomUUID()) {
    return {
      schema: "archway.email.opt_out.v1",
      eventId: randomUUID(),
      workspaceId,
      customerId,
    };
  }

  function recordOrder(customerId: string) {
    return deps.requests.recordOrderCreated(tenantId, {
      orderId: randomUUID(),
      customerId,
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [],
    });
  }

  function customerState({
    customerId,
    eventId,
  }: Pick<ReturnType<typeof event>, "customerId" | "eventId">) {
    return withTenantTransaction(world.pool, tenantId, async (db) => {
      const { rows } = await db.query(
        `select
           (select has_marketing_consent from review_request_order
            where tenant_id=$1 and customer_id=$2) as consent,
           (select count(*)::int from email_opt_out_inbox
            where tenant_id=$1 and event_id=$3) as receipts,
           (select count(*)::int from suppression
            where tenant_id=$1 and customer_id=$2 and reason='host_consent') as suppressions`,
        [tenantId, customerId, eventId],
      );
      return rows[0];
    });
  }

  it("applies a withdrawal and distinguishes a duplicate from a conflicting event", async () => {
    const payload = { ...event(), workspaceId: workspaceId.toUpperCase() };
    await recordOrder(payload.customerId);
    expect(await customerState(payload)).toEqual({ consent: true, receipts: 0, suppressions: 0 });
    const rawBody = `\uFEFF\n${JSON.stringify(payload, null, 2)}\n`;
    const signed = signature(rawBody, now - 300);
    const [timestamp, valid] = signed.split(",");
    expect(await postOptOut(port, rawBody, `${timestamp},v1=${"0".repeat(64)},${valid}`)).toEqual({
      status: 200,
      body: { ok: true, status: "applied" },
    });
    expect(await postOptOut(port, rawBody, signature(rawBody, now + 300))).toEqual({
      status: 200,
      body: { ok: true, status: "duplicate" },
    });
    const conflict = JSON.stringify({ ...payload, customerId: randomUUID() });
    expect(await postOptOut(port, conflict, signature(conflict, now))).toEqual({
      status: 409,
      body: { error: "command_conflict" },
    });
    expect(await customerState(payload)).toEqual({ consent: false, receipts: 1, suppressions: 1 });
  });

  it("rejects missing, invalid, and stale signatures before parsing JSON", async () => {
    const badJson = "{";
    for (const header of [
      undefined,
      signature("{}", now),
      signature(badJson, now - 301),
      signature(badJson, now + 301),
      `${signature(badJson, now)},v1=invalid`,
      `${signature(badJson, now)},v1=${"0".repeat(64)},v1=${"0".repeat(64)}`,
      `t=${now},v1=${"0".repeat(64)}`,
    ]) {
      expect(await postOptOut(port, badJson, header)).toEqual({
        status: 401,
        body: { error: "invalid_signature" },
      });
    }
  });

  it("requires the exact event shape and a mapped workspace", async () => {
    const unknownWorkspace = { ...event(), workspaceId: randomUUID() };
    const unknown = JSON.stringify(unknownWorkspace);
    expect(await postOptOut(port, unknown, signature(unknown, now))).toEqual({
      status: 401,
      body: { error: "unknown_workspace" },
    });
    for (const rawBody of [
      "{",
      JSON.stringify({ ...event(), extra: true }),
      JSON.stringify({ ...unknownWorkspace, extra: true }),
      JSON.stringify({ ...event(), workspaceId: "invalid" }),
      JSON.stringify({ ...event(), customerId: "invalid" }),
      JSON.stringify({ ...event(), eventId: "invalid" }),
      JSON.stringify({ ...event(), schema: "archway.email.opt_out.v2" }),
    ]) {
      expect(await postOptOut(port, rawBody, signature(rawBody, now))).toEqual({
        status: 400,
        body: { error: "invalid_reference" },
      });
    }
  });

  it("creates no suppression or receipt until the customer has an installed order", async () => {
    const payload = event();
    const rawBody = JSON.stringify(payload);
    const signed = signature(rawBody, now);
    expect(await postOptOut(port, rawBody, signed)).toEqual({
      status: 404,
      body: { error: "not_found" },
    });
    expect(await customerState(payload)).toEqual({ consent: null, receipts: 0, suppressions: 0 });

    await recordOrder(payload.customerId);
    expect(await postOptOut(port, rawBody, signed)).toEqual({
      status: 200,
      body: { ok: true, status: "applied" },
    });
    expect(await customerState(payload)).toEqual({ consent: false, receipts: 1, suppressions: 1 });
  });

  it("applies an opt-out using the workspace UUID sent in a Campaigns invitation", async () => {
    const unmappedTenant = await world.tenant();
    const payload = event();
    expect(workspaceId).not.toBe(tenantId);
    const config = parseRuntimeConfig({
      ...env,
      MAIL_PROVIDER: "campaigns",
      CAMPAIGNS_BASE_URL: "https://campaigns.example.org",
      CAMPAIGNS_ADMIN_KEY: secret(),
      EMAIL_OPT_OUT_WEBHOOK_SECRET: optOutSecret,
      EMAIL_OPT_OUT_WORKSPACE_BINDINGS_JSON: JSON.stringify({ [workspaceId]: tenantId }),
    });
    const campaignsFetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () =>
        Response.json({ ok: true, status: "sent", provider_message_id: "invitation-1" }),
      );
    const app = composeReviewsApp(world.pool, config, world.clock);
    const server = createNodeReviewsServer({ ...app, port: 0, host: "127.0.0.1" });

    async function queueInvitation(id: string, customerId: string, email: string) {
      const { profile } = await app.core.exportProfile(id);
      const liveProfile = {
        ...profile,
        requestPolicy: {
          ...profile.requestPolicy,
          enabled: true,
          delayDays: 0,
          reminders: 0,
          senderAdapter: "campaigns" as const,
          senderName: "Example Store",
          senderDomain: "reviews.example.org",
          postalAddress: "123 Example St, Austin, TX 78701",
        },
      };
      await app.core.applyProfile(
        id,
        liveProfile,
        await app.core.planProfile(id, liveProfile),
        lead,
      );
      const orderId = randomUUID();
      await app.requests.recordOrderCreated(id, {
        orderId,
        customerId,
        email,
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "item-1", productId: "product-1", title: "Book", imageUrl: null }],
      });
      await app.requests.handleFulfillmentDelivered(id, orderId);
    }

    try {
      await queueInvitation(tenantId, payload.customerId, "mapped@example.org");
      expect(await app.requests.processDueJobs("campaigns-mapped", 10)).toBe(1);
      expect(campaignsFetch).toHaveBeenCalledTimes(1);
      const [call] = campaignsFetch.mock.calls;
      assert.isDefined(call);
      const outbound = await new Request(...call).json();
      assert(isRecord(outbound));
      expect(outbound).toMatchObject({
        workspace_id: workspaceId,
        tenant_key: tenantId,
        stream: "reviews_request",
        to_email: "mapped@example.org",
      });

      campaignsFetch.mockClear();
      await queueInvitation(unmappedTenant.id, randomUUID(), "unmapped@example.org");
      expect(await app.requests.processDueJobs("campaigns-unmapped", 10)).toBe(1);
      expect(campaignsFetch).not.toHaveBeenCalled();
      expect((await app.requests.healthCard(unmappedTenant.id)).byState.sent).toBeUndefined();

      campaignsFetch.mockRestore();
      expect(await customerState(payload)).toEqual({ consent: true, receipts: 0, suppressions: 0 });
      const rawBody = JSON.stringify({ ...payload, workspaceId: outbound.workspace_id });
      const listener = await server.start();
      expect(await postOptOut(listener.port, rawBody, signature(rawBody, now))).toEqual({
        status: 200,
        body: { ok: true, status: "applied" },
      });
      expect(await customerState(payload)).toEqual({
        consent: false,
        receipts: 1,
        suppressions: 1,
      });
    } finally {
      campaignsFetch.mockRestore();
      await server.close();
    }
  });

  it("returns not_found when the webhook is unconfigured", async () => {
    const withoutOptOut = createNodeReviewsServer({
      ...composeReviewsApp(world.pool, parseRuntimeConfig(env), world.clock),
      port: 0,
      host: "127.0.0.1",
    });
    try {
      const rawBody = JSON.stringify(event());
      expect(
        await postOptOut((await withoutOptOut.start()).port, rawBody, signature(rawBody, now)),
      ).toEqual({ status: 404, body: { error: "not_found" } });
    } finally {
      await withoutOptOut.close();
    }
  });
});
