import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRetailSyndicationHandler } from "../../src/api/retail-syndication.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import {
  lockTenantConfig,
  upsertRetailSyndicationTargetForConfig,
} from "../../src/store/config-v1.ts";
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
  endpointUrl: "https://walmart.example.com/reviews",
};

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

async function setup() {
  const { id: tenantId } = await w.tenant();
  const svc = service();
  const handler = createRetailSyndicationHandler({
    retailSyndicationDelivery: svc,
    authenticate: async () => ({ tenantId, actor: lead }),
  });
  const put = (body: unknown) =>
    handler(
      new Request("https://reviews.example.org/v1/admin/syndication/targets", {
        method: "PUT",
        body: JSON.stringify(body),
      }),
    );
  const disable = (id: string, body?: unknown) =>
    handler(
      new Request(`https://reviews.example.org/v1/admin/syndication/targets/${id}/disable`, {
        method: "POST",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  return { tenantId, svc, put, disable };
}

describe("createOnly on PUT /v1/admin/syndication/targets", () => {
  it("creates a target for a new partner", async () => {
    const { svc, tenantId, put } = await setup();
    const res = await put({ ...base, createOnly: true });
    expect(res.status).toBe(200);
    expect((await svc.listTargets(tenantId)).map((t) => t.partner)).toEqual(["walmart"]);
  });

  it("answers 409 for an existing partner and leaves a disabled target untouched", async () => {
    const { svc, tenantId, put } = await setup();
    const created = await svc.upsertTarget(tenantId, base);
    w.clock.advance(MINUTE);
    const disabled = await svc.disableTarget(tenantId, created.id, {
      expectedUpdatedAt: created.updatedAt,
    });
    w.clock.advance(MINUTE);
    const res = await put({ ...base, partnerAccountId: "other", enabled: true, createOnly: true });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "stale_revision" });
    const [stored] = await svc.listTargets(tenantId);
    expect(stored).toEqual(disabled);
    expect(stored?.enabled).toBe(false);
  });

  it("still edits an existing target without createOnly", async () => {
    const { svc, tenantId, put } = await setup();
    const created = await svc.upsertTarget(tenantId, base);
    w.clock.advance(MINUTE);
    const res = await put({
      ...base,
      partnerAccountId: "acct-3",
      expectedUpdatedAt: created.updatedAt.toISOString(),
    });
    expect(res.status).toBe(200);
  });

  it("rejects a non-boolean createOnly", async () => {
    const { put } = await setup();
    const res = await put({ ...base, createOnly: "yes" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_command" });
  });
});

describe("expectedUpdatedAt on PUT /v1/admin/syndication/targets", () => {
  it("answers 400 invalid_command for an explicit null and changes nothing", async () => {
    const { svc, tenantId, put } = await setup();
    const fresh = await put({ ...base, expectedUpdatedAt: null });
    expect(fresh.status).toBe(400);
    expect(await fresh.json()).toEqual({
      error: "invalid_command",
      detail: { field: "expectedUpdatedAt" },
    });
    expect(await svc.listTargets(tenantId)).toEqual([]);

    const created = await svc.upsertTarget(tenantId, base);
    w.clock.advance(MINUTE);
    const edit = await put({ ...base, partnerAccountId: "acct-null", expectedUpdatedAt: null });
    expect(edit.status).toBe(400);
    expect(await edit.json()).toEqual({
      error: "invalid_command",
      detail: { field: "expectedUpdatedAt" },
    });
    expect(await svc.listTargets(tenantId)).toEqual([created]);
  });

  it("still upserts without a version when expectedUpdatedAt is omitted", async () => {
    const { svc, tenantId, put } = await setup();
    expect((await put(base)).status).toBe(200);
    w.clock.advance(MINUTE);
    const res = await put({ ...base, partnerAccountId: "acct-free" });
    expect(res.status).toBe(200);
    expect((await svc.listTargets(tenantId))[0]?.partnerAccountId).toBe("acct-free");
  });
});

describe("expectedUpdatedAt on POST .../disable", () => {
  it("disables with a matching expectedUpdatedAt", async () => {
    const { svc, tenantId, disable } = await setup();
    const created = await svc.upsertTarget(tenantId, base);
    w.clock.advance(MINUTE);
    const res = await disable(created.id, { expectedUpdatedAt: created.updatedAt.toISOString() });
    expect(res.status).toBe(200);
    expect((await svc.listTargets(tenantId))[0]?.enabled).toBe(false);
  });

  it("answers 409 for a stale expectedUpdatedAt and keeps the target enabled", async () => {
    const { svc, tenantId, disable } = await setup();
    const created = await svc.upsertTarget(tenantId, base);
    w.clock.advance(MINUTE);
    const edited = await svc.upsertTarget(tenantId, {
      ...base,
      partnerAccountId: "acct-4",
      expectedUpdatedAt: created.updatedAt.toISOString(),
    });
    const res = await disable(created.id, { expectedUpdatedAt: created.updatedAt.toISOString() });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "stale_revision" });
    const [stored] = await svc.listTargets(tenantId);
    expect(stored?.enabled).toBe(true);
    expect(stored?.updatedAt).toEqual(edited.updatedAt);
  });

  it("answers 400 invalid_command for a missing expectedUpdatedAt and keeps the target enabled", async () => {
    const { svc, tenantId, disable } = await setup();
    const created = await svc.upsertTarget(tenantId, base);
    for (const body of [undefined, {}, { expectedUpdatedAt: null }]) {
      const res = await disable(created.id, body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: "invalid_command",
        detail: { field: "expectedUpdatedAt" },
      });
    }
    expect((await svc.listTargets(tenantId))[0]?.enabled).toBe(true);
  });

  it("rejects a malformed expectedUpdatedAt and answers 404 for an unknown target", async () => {
    const { svc, tenantId, disable } = await setup();
    const created = await svc.upsertTarget(tenantId, base);
    for (const expectedUpdatedAt of [5, "soon"]) {
      const res = await disable(created.id, { expectedUpdatedAt });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        error: "invalid_command",
        detail: { field: "expectedUpdatedAt" },
      });
    }
    expect(
      (
        await disable("00000000-0000-4000-8000-000000000000", {
          expectedUpdatedAt: "2026-01-01T00:00:00Z",
        })
      ).status,
    ).toBe(404);
  });
});

describe("strict expectedUpdatedAt", () => {
  it("rejects a rolled-over calendar date on disable and on upsert", async () => {
    const { svc, tenantId, put, disable } = await setup();
    w.clock.advance(MINUTE);
    const created = await svc.upsertTarget(tenantId, base);
    const rolled = "2026-02-30T13:15:17.123Z";
    await w.pool.query(
      "update retail_syndication_target set updated_at = '2026-03-02T13:15:17.123Z' where tenant_id = $1",
      [tenantId],
    );
    const res = await disable(created.id, { expectedUpdatedAt: rolled });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "invalid_command",
      detail: { field: "expectedUpdatedAt" },
    });
    const upsert = await put({ ...base, expectedUpdatedAt: rolled });
    expect(upsert.status).toBe(400);
    expect(await upsert.json()).toEqual({
      error: "invalid_command",
      detail: { field: "expectedUpdatedAt" },
    });
    expect((await svc.listTargets(tenantId))[0]?.enabled).toBe(true);
  });
});

describe("updated_at strictly advances under a fixed clock", () => {
  it("rejects a stale disable after an edit at the identical clock", async () => {
    const { svc, tenantId, disable } = await setup();
    const created = await svc.upsertTarget(tenantId, base);
    const edited = await svc.upsertTarget(tenantId, {
      ...base,
      partnerAccountId: "acct-5",
      expectedUpdatedAt: created.updatedAt.toISOString(),
    });
    expect(edited.updatedAt.getTime()).toBeGreaterThanOrEqual(created.updatedAt.getTime() + 1);
    const res = await disable(created.id, { expectedUpdatedAt: created.updatedAt.toISOString() });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "stale_revision" });
    const [stored] = await svc.listTargets(tenantId);
    expect(stored).toMatchObject({ enabled: true, updatedAt: edited.updatedAt });
  });

  it("advances updated_at when a disable lands on the identical clock", async () => {
    const { svc, tenantId } = await setup();
    const created = await svc.upsertTarget(tenantId, base);
    const disabled = await svc.disableTarget(tenantId, created.id, {
      expectedUpdatedAt: created.updatedAt,
    });
    expect(disabled.updatedAt.getTime()).toBeGreaterThanOrEqual(created.updatedAt.getTime() + 1);
    expect((await svc.listTargets(tenantId))[0]?.updatedAt).toEqual(disabled.updatedAt);
  });

  it("rejects a stale disable after Config Apply at the identical clock", async () => {
    const { svc, tenantId, disable } = await setup();
    const created = await svc.upsertTarget(tenantId, base);
    await withTenantTransaction(w.pool, tenantId, (db) =>
      upsertRetailSyndicationTargetForConfig(
        db,
        tenantId,
        {
          id: created.id,
          partner: "walmart",
          channel: "retail_syndication",
          transport: "https_push",
          endpointUrl: base.endpointUrl,
          partnerAccountId: "applied",
          authHeaderName: base.authHeaderName,
          credentialSecretRef: null,
          enabled: true,
          credentialAction: { kind: "keep" },
        },
        w.clock.now(),
      ),
    );
    const [applied] = await svc.listTargets(tenantId);
    expect(applied?.partnerAccountId).toBe("applied");
    expect(applied!.updatedAt.getTime()).toBeGreaterThanOrEqual(created.updatedAt.getTime() + 1);
    const res = await disable(created.id, { expectedUpdatedAt: created.updatedAt.toISOString() });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "stale_revision" });
    expect((await svc.listTargets(tenantId))[0]?.enabled).toBe(true);
  });
});

const PENDING = Symbol("pending");
const settle = <T>(promise: Promise<T>, ms = 400): Promise<T | typeof PENDING> =>
  Promise.race([promise, new Promise<typeof PENDING>((r) => setTimeout(() => r(PENDING), ms))]);

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

describe("disableTarget against a concurrent config Apply", () => {
  it("waits for the Apply transaction and rejects stale_revision when Apply changed the target", async () => {
    const { svc, tenantId } = await setup();
    const created = await svc.upsertTarget(tenantId, base);
    w.clock.advance(MINUTE);
    const locked = gate();
    const release = gate();
    const apply = withTenantTransaction(w.pool, tenantId, async (db) => {
      await lockTenantConfig(db, tenantId);
      locked.open();
      await release.opened;
      await db.query(
        `update retail_syndication_target set partner_account_id = 'applied', updated_at = $2
         where tenant_id = $1`,
        [tenantId, w.clock.now()],
      );
    });
    await locked.opened;
    const disabling = svc.disableTarget(tenantId, created.id, {
      expectedUpdatedAt: created.updatedAt,
    });
    const outcome = disabling.then(
      (view) => ({ view }),
      (error: unknown) => ({ error }),
    );
    try {
      expect(await settle(outcome)).toBe(PENDING);
    } finally {
      release.open();
      await apply;
    }
    expect(await outcome).toMatchObject({ error: { code: "stale_revision" } });
    expect((await svc.listTargets(tenantId))[0]).toMatchObject({
      enabled: true,
      partnerAccountId: "applied",
    });
  });

  it("makes Apply wait for an in-flight disable and then observe enabled=false", async () => {
    const { svc, tenantId } = await setup();
    const created = await svc.upsertTarget(tenantId, base);
    w.clock.advance(MINUTE);
    const held = gate();
    const release = gate();
    const blocker = withTenantTransaction(w.pool, tenantId, async (db) => {
      await db.query(
        "select 1 from retail_syndication_target where tenant_id = $1 and id = $2 for update",
        [tenantId, created.id],
      );
      held.open();
      await release.opened;
    });
    await held.opened;
    const disabling = svc.disableTarget(tenantId, created.id, {
      expectedUpdatedAt: created.updatedAt,
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const applying = withTenantTransaction(w.pool, tenantId, async (db) => {
      await lockTenantConfig(db, tenantId);
      const { rows } = await db.query<{ enabled: boolean }>(
        "select enabled from retail_syndication_target where tenant_id = $1 and id = $2",
        [tenantId, created.id],
      );
      return rows[0]?.enabled;
    });
    try {
      expect(await settle(applying)).toBe(PENDING);
    } finally {
      release.open();
      await blocker;
    }
    expect(await disabling).toMatchObject({ enabled: false });
    expect(await applying).toBe(false);
  });
});
