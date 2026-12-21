import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRetailSyndicationHandler } from "../../src/api/retail-syndication.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { validateSyndicationTargetInput } from "../../src/domain/retail-syndication-delivery.ts";
import { createRetailSyndicationDeliveryService } from "../../src/service/retail-syndication-delivery.ts";
import { createSyndicationFeedService } from "../../src/service/syndication-feed.ts";
import { createWorld, lead, MINUTE, type World } from "../support/world.ts";

let w: World;
beforeAll(async () => {
  w = await createWorld();
});
afterAll(async () => {
  await w.close();
});

const base = {
  partner: "walmart",
  channel: "retail_syndication",
  transport: "https_push",
  authHeaderName: "x-api-key",
};
const URL_WITH_QUERY = "https://walmart.example.com/reviews?account=42&region=us";

function service() {
  return createRetailSyndicationDeliveryService({
    pool: w.pool,
    keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
    clock: w.clock,
    syndicationFeed: createSyndicationFeedService({ pool: w.pool, clock: w.clock }),
    resolveHostIps: async () => ["93.184.216.34"],
    transportImpl: async () => ({ status: 200 }),
  });
}

describe("editing a delivery target without a new endpoint URL", () => {
  it("accepts an omitted endpointUrl in validation and still rejects a bad one", () => {
    const parsed = validateSyndicationTargetInput(base);
    expect(parsed.ok && parsed.value.endpointUrl).toBe(null);
    expect(validateSyndicationTargetInput({ ...base, endpointUrl: "" })).toEqual({
      ok: false,
      error: "invalid_endpoint_url",
    });
  });

  it("keeps the stored URL (query included), credential and disabled state", async () => {
    const { id: tenantId } = await w.tenant("keep-endpoint.myshopify.com");
    const svc = service();
    await svc.upsertTarget(tenantId, {
      ...base,
      endpointUrl: URL_WITH_QUERY,
      credential: "partner-secret-123",
      enabled: false,
    });

    const edited = await svc.upsertTarget(tenantId, {
      ...base,
      partnerAccountId: "acct-9",
      enabled: false,
    });
    expect(edited).toMatchObject({
      partnerAccountId: "acct-9",
      enabled: false,
      hasCredential: true,
    });

    const { rows } = await w.pool.query(
      `select endpoint_url, enabled, partner_account_id from retail_syndication_target
       where tenant_id = $1`,
      [tenantId],
    );
    expect(rows).toEqual([
      { endpoint_url: URL_WITH_QUERY, enabled: false, partner_account_id: "acct-9" },
    ]);
  });

  it("refuses to create a new target without an endpoint URL", async () => {
    const { id: tenantId } = await w.tenant("new-no-endpoint.myshopify.com");
    await expect(service().upsertTarget(tenantId, base)).rejects.toMatchObject({
      code: "invalid_content",
      detail: { reason: "invalid_endpoint_url" },
    });
  });
});

async function seeded() {
  const { id: tenantId } = await w.tenant();
  const svc = service();
  const loaded = await svc.upsertTarget(tenantId, { ...base, endpointUrl: URL_WITH_QUERY });
  w.clock.advance(MINUTE);
  return { tenantId, svc, loaded };
}

describe("saving a delivery edit opened before a concurrent change", () => {
  it("answers 409 stale_revision and keeps the target disabled", async () => {
    const { tenantId, svc, loaded } = await seeded();
    await svc.disableTarget(tenantId, loaded.id, { expectedUpdatedAt: loaded.updatedAt });
    const handler = createRetailSyndicationHandler({
      retailSyndicationDelivery: svc,
      authenticate: async () => ({ tenantId, actor: lead }),
    });
    const res = await handler(
      new Request("https://reviews.example.org/v1/admin/syndication/targets", {
        method: "PUT",
        body: JSON.stringify({
          ...base,
          enabled: true,
          expectedUpdatedAt: loaded.updatedAt.toISOString(),
        }),
      }),
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "stale_revision" });
    expect((await svc.listTargets(tenantId))[0]?.enabled).toBe(false);
  });

  it("saves when the stored target is unchanged", async () => {
    const { tenantId, svc, loaded } = await seeded();
    const saved = await svc.upsertTarget(tenantId, {
      ...base,
      partnerAccountId: "acct-2",
      expectedUpdatedAt: loaded.updatedAt.toISOString(),
    });
    expect(saved).toMatchObject({ id: loaded.id, partnerAccountId: "acct-2", enabled: true });
  });

  it("refuses an expectedUpdatedAt for a target that does not exist", async () => {
    const { id: tenantId } = await w.tenant();
    await expect(
      service().upsertTarget(tenantId, {
        ...base,
        endpointUrl: URL_WITH_QUERY,
        expectedUpdatedAt: new Date(0).toISOString(),
      }),
    ).rejects.toMatchObject({ code: "stale_revision" });
  });

  it("rejects a malformed expectedUpdatedAt", () => {
    expect(validateSyndicationTargetInput({ ...base, expectedUpdatedAt: "soon" })).toEqual({
      ok: false,
      error: "invalid_expected_updated_at",
    });
  });
});
