import type { MailProviderSendPayload } from "@archwayai/sender-port";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { INTEGRATION_CREDENTIAL_PURPOSE } from "../../src/domain/ecosystem-integrations.ts";
import { derivedKeyring, encryptTenantText } from "../../src/domain/keyring.ts";
import {
  acceptsArchwayContext,
  createPerTenantKlaviyoMailProvider,
} from "../../src/service/mail-providers.ts";
import type { PinnedHttpsRequest } from "../../src/service/pinned-https.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { upsertConnector } from "../../src/store/ecosystem-integrations.ts";
import { createWorld, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const DEPLOYMENT_KEY = "pk_deployment_wide_key";
const keyOf = (call: PinnedHttpsRequest | undefined) => call?.headers.authorization;

function payload(tenantId: string): MailProviderSendPayload {
  return {
    workspaceId: tenantId,
    tenantKey: tenantId,
    idempotencyKey: `${tenantId}:reviews:req-1:first`,
    fromName: "Tea Shop",
    fromEmail: "reviews@shop.example.com",
    toEmail: "buyer@example.com",
    subject: "How was your order?",
    text: "Thanks",
    html: "<p>Thanks</p>",
    headers: { "x-archway-event": "review_requested" },
  };
}

describe("W2-B per-tenant Klaviyo mail provider", () => {
  let w: World;
  const calls: PinnedHttpsRequest[] = [];

  function provider(fallbackApiKey?: string) {
    return createPerTenantKlaviyoMailProvider({
      pool: w.pool,
      keyring,
      ...(fallbackApiKey ? { fallbackApiKey } : {}),
      resolveHostIps: async () => ["93.184.216.34"],
      sleep: async () => {},
      transport: async (request) => {
        calls.push(request);
        return { status: 202 };
      },
    });
  }

  async function connect(tenantId: string, apiKey: string, enabled = true) {
    await withTenantTransaction(w.pool, tenantId, (db) =>
      upsertConnector(
        db,
        tenantId,
        {
          kind: "klaviyo",
          enabled,
          settings: { syncProfileAttributes: false },
          credential: {
            action: "replace",
            sealed: encryptTenantText(keyring, tenantId, INTEGRATION_CREDENTIAL_PURPOSE, apiKey),
            secretRef: null,
          },
        },
        w.clock.now(),
      ),
    );
  }

  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());
  beforeEach(() => {
    calls.length = 0;
  });

  it("sends each tenant's event with its own key, or the deployment key when it has none", async () => {
    const own = (await w.tenant()).id;
    const plain = (await w.tenant()).id;
    await connect(own, "pk_tenant_own_key");
    const klaviyo = provider(DEPLOYMENT_KEY);

    await klaviyo.sendRaw(payload(own));
    await klaviyo.sendRaw(payload(plain));
    await klaviyo.sendRaw(payload(own.toUpperCase()));

    expect(calls.map(keyOf)).toEqual([
      "Klaviyo-API-Key pk_tenant_own_key",
      `Klaviyo-API-Key ${DEPLOYMENT_KEY}`,
      "Klaviyo-API-Key pk_tenant_own_key",
    ]);
    expect(acceptsArchwayContext(klaviyo)).toBe(true);
  });

  it("uses a rotated or disabled key on the very next send", async () => {
    const tenant = (await w.tenant()).id;
    const klaviyo = provider(DEPLOYMENT_KEY);
    await connect(tenant, "pk_first_key");
    await klaviyo.sendRaw(payload(tenant));
    await connect(tenant, "pk_rotated_key");
    await klaviyo.sendRaw(payload(tenant));
    await connect(tenant, "pk_rotated_key", false);
    await klaviyo.sendRaw(payload(tenant));

    expect(calls.map(keyOf)).toEqual([
      "Klaviyo-API-Key pk_first_key",
      "Klaviyo-API-Key pk_rotated_key",
      `Klaviyo-API-Key ${DEPLOYMENT_KEY}`,
    ]);
  });

  it("refuses without calling Klaviyo when neither the tenant nor the deployment has a key", async () => {
    const tenant = (await w.tenant()).id;
    await expect(provider().sendRaw(payload(tenant))).rejects.toMatchObject({
      outcome: "refused",
      message: "No Klaviyo API key for this tenant",
    });
    await expect(provider(DEPLOYMENT_KEY).sendRaw(payload("not-a-tenant"))).rejects.toMatchObject({
      outcome: "refused",
    });
    expect(calls).toEqual([]);
  });

  it("refuses rather than falling back when the tenant's key cannot be decrypted", async () => {
    const tenant = (await w.tenant()).id;
    await connect(tenant, "pk_tenant_own_key");
    const otherKeyring = derivedKeyring({ k1: new Uint8Array(32).fill(9) }, "k1");
    const klaviyo = createPerTenantKlaviyoMailProvider({
      pool: w.pool,
      keyring: otherKeyring,
      fallbackApiKey: DEPLOYMENT_KEY,
      resolveHostIps: async () => ["93.184.216.34"],
      transport: async (request) => {
        calls.push(request);
        return { status: 202 };
      },
    });
    await expect(klaviyo.sendRaw(payload(tenant))).rejects.toMatchObject({ outcome: "refused" });
    expect(calls).toEqual([]);
  });
});
