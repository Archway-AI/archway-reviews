import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdminIntegrationsHandler } from "../../src/api/ecosystem-integrations.ts";
import type { Actor } from "../../src/domain/actor.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createIntegrationDeliveryService } from "../../src/service/integration-delivery.ts";
import { agent, createWorld, lead, moderator, type World } from "../support/world.ts";

const KLAVIYO_KEY = "klaviyo-api-test-key-0002";
const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const json = (text: string) => JSON.parse(text) as Record<string, any>;

describe("admin integrations API", () => {
  let w: World;
  let tenantId: string;
  let handler: (request: Request) => Promise<Response>;

  beforeAll(async () => {
    w = await createWorld();
    tenantId = (await w.tenant()).id;
    const integrations = createIntegrationDeliveryService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      senderHmacSecret: "w2c-api-test-sender-hmac",
      resolveHostIps: async () => ["93.184.216.34"],
      transportImpl: async () => ({ status: 200 }),
    });
    const actors: Record<string, Actor> = { lead, moderator, agent };
    handler = createAdminIntegrationsHandler({
      integrations,
      authenticate: async (req) => {
        const actor = actors[req.headers.get("authorization")?.replace("Bearer ", "") ?? ""];
        return actor ? { tenantId, actor } : null;
      },
    });
  });
  afterAll(() => w.close());

  async function call(method: string, path: string, auth: string | null = "lead", body?: unknown) {
    const response = await handler(
      new Request(`https://api.example${path}`, {
        method,
        headers: {
          ...(auth ? { authorization: `Bearer ${auth}` } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
    return { status: response.status, text: await response.text() };
  }

  const klaviyoBody = {
    enabled: true,
    settings: { syncProfileAttributes: true },
    credential: KLAVIYO_KEY,
  };

  it("requires a signed-in person and a lead for writes", async () => {
    expect((await call("GET", "/v1/admin/integrations", null)).status).toBe(401);
    expect((await call("GET", "/v1/admin/integrations", "agent")).status).toBe(403);
    expect((await call("GET", "/v1/admin/integrations", "moderator")).status).toBe(200);
    expect(
      (await call("PUT", "/v1/admin/integrations/klaviyo", "moderator", klaviyoBody)).status,
    ).toBe(403);
    expect((await call("POST", "/v1/admin/integrations/klaviyo/test", "moderator")).status).toBe(
      403,
    );
    expect((await call("DELETE", "/v1/admin/integrations/klaviyo", "moderator")).status).toBe(403);
  });

  it("saves, lists, tests and deletes a connector without ever echoing the credential", async () => {
    const saved = await call("PUT", "/v1/admin/integrations/klaviyo", "lead", klaviyoBody);
    expect(saved.status).toBe(200);
    expect(saved.text).not.toContain(KLAVIYO_KEY);
    const connector = json(saved.text).connector;
    expect(Object.keys(connector).toSorted()).toEqual([
      "credentialSecretRef",
      "credentialSet",
      "enabled",
      "id",
      "kind",
      "settings",
      "updatedAt",
    ]);
    expect(connector).toMatchObject({ kind: "klaviyo", credentialSet: true });
    expect(new Date(connector.updatedAt).toISOString()).toBe(connector.updatedAt);

    const listed = await call("GET", "/v1/admin/integrations/", "moderator");
    expect(listed.text).not.toContain(KLAVIYO_KEY);
    expect(json(listed.text)).toEqual({ connectors: [connector] });

    const tested = await call("POST", "/v1/admin/integrations/klaviyo/test");
    expect(json(tested.text)).toEqual({ ok: true, statusCode: 200, error: null, shadow: false });

    expect(json((await call("DELETE", "/v1/admin/integrations/klaviyo")).text)).toEqual({
      deleted: true,
      kind: "klaviyo",
    });
    expect((await call("DELETE", "/v1/admin/integrations/klaviyo")).status).toBe(404);
  });

  it("refuses a bad body with the offending field", async () => {
    const bad = await call("PUT", "/v1/admin/integrations/zendesk", "lead", {
      enabled: true,
      settings: { triggerOn: "all_published", subdomain: "acme", apiUserEmail: "nope" },
    });
    expect(bad.status).toBe(400);
    expect(json(bad.text)).toEqual({
      error: "invalid_command",
      detail: { field: "settings.apiUserEmail" },
    });
  });

  it("saves an enabled loyalty connector only when it can send an award (R42-P1-02)", async () => {
    const put = (body: unknown) => call("PUT", "/v1/admin/integrations/loyalty", "lead", body);
    const smile = { provider: "smile", endpointUrl: null };
    const refusals = [
      [{ settings: smile, credential: "fixture" }, "settings.endpointUrl", "endpoint_missing"],
      [{ settings: smile }, "credential", "credential_missing"],
      [
        { settings: smile, credential: 'archway-native:v1:{"token":"t"}' },
        "credential",
        "native_credential_invalid",
      ],
      [
        { settings: smile, credential: "archway-native:v1:not json" },
        "credential",
        "credential_invalid",
      ],
    ] as const;
    for (const [body, field, reason] of refusals) {
      const refused = await put({ enabled: true, ...body });
      expect(refused.status).toBe(400);
      expect(json(refused.text)).toEqual({ error: "invalid_command", detail: { field, reason } });
    }
    const listed = async () =>
      json((await call("GET", "/v1/admin/integrations")).text).connectors.filter(
        (c: { kind: string }) => c.kind === "loyalty",
      );
    expect(await listed()).toEqual([]);

    // A draft may still be saved off, with nothing to send with.
    expect((await put({ enabled: false, settings: smile })).status).toBe(200);
    const native = await put({
      enabled: true,
      settings: smile,
      credential: 'archway-native:v1:{"apiKey":"sk_live"}',
    });
    expect(native.status).toBe(200);
    const saved = json(native.text).connector;
    // A kept native credential cannot sign the webhook another provider needs.
    const kept = await put({
      enabled: true,
      settings: { provider: "yotpo_loyalty", endpointUrl: "https://loyalty.example/points" },
    });
    expect(json(kept.text)).toEqual({
      error: "invalid_command",
      detail: { field: "credential", reason: "native_credential_invalid" },
    });
    expect(await listed()).toEqual([saved]);
    const webhook = await put({
      enabled: true,
      settings: { provider: "smile", endpointUrl: "https://loyalty.example/points" },
      credential: "whsec_test_secret",
    });
    expect(webhook.status).toBe(200);
    expect((await call("DELETE", "/v1/admin/integrations/loyalty")).status).toBe(200);
  });

  it("returns 404 for an unknown kind or route", async () => {
    expect(
      (await call("PUT", "/v1/admin/integrations/mailchimp", "lead", klaviyoBody)).status,
    ).toBe(404);
    expect((await call("POST", "/v1/admin/integrations/mailchimp/test")).status).toBe(404);
    expect((await call("GET", "/v1/admin/integrations/klaviyo")).status).toBe(404);
    expect((await call("PUT", "/v1/admin/integrations/deliveries", "lead", {})).status).toBe(404);
  });

  it("lists deliveries and Flow action runs with bounded limits", async () => {
    expect(
      json((await call("GET", "/v1/admin/integrations/deliveries?kind=zendesk")).text),
    ).toEqual({ deliveries: [] });
    expect((await call("GET", "/v1/admin/integrations/deliveries?kind=nope")).status).toBe(400);
    expect((await call("GET", "/v1/admin/integrations/deliveries?limit=500")).status).toBe(400);
    await w.pool.query(
      `insert into shopify_flow_action_run (tenant_id, action_run_id, handle, status, created_at)
       values ($1, 'run-1', 'send-review-request', 'completed', $2)`,
      [tenantId, w.clock.now()],
    );
    const runs = json((await call("GET", "/v1/admin/integrations/flow-action-runs?limit=5")).text);
    expect(runs).toEqual({
      runs: [
        {
          actionRunId: "run-1",
          handle: "send-review-request",
          status: "completed",
          result: {},
          createdAt: w.clock.now().toISOString(),
        },
      ],
    });
  });
});
