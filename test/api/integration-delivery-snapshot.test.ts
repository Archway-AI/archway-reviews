import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createAdminIntegrationsHandler } from "../../src/api/ecosystem-integrations.ts";
import type { Actor } from "../../src/domain/actor.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import {
  createIntegrationDeliveryService,
  type IntegrationDeliveryService,
} from "../../src/service/integration-delivery.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createQueryCounter } from "../support/query-counter.ts";
import { agent, createWorld, lead, moderator, type World } from "../support/world.ts";

let world: World;
let pool: Awaited<ReturnType<typeof reviewsAppPool>>;
let counter: ReturnType<typeof createQueryCounter>;
let integrations: IntegrationDeliveryService;
const transport = vi.fn(async () => ({ status: 202 }));
const lookup = vi.fn(async () => []);
const url = "https://localhost/v1/admin/integrations/deliveries/export";

beforeAll(async () => {
  world = await createWorld();
  pool = await reviewsAppPool(world.pool);
  counter = createQueryCounter(pool);
  integrations = createIntegrationDeliveryService({
    pool: counter.pool,
    clock: world.clock,
    keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
    senderHmacSecret: "snapshot-tests-only",
    resolveHostIps: lookup,
    transportImpl: transport,
  });
});

afterAll(async () => {
  await pool.end();
  await world.close();
  expect(lookup).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
});

function download(tenantId: string, query = "", actor: Actor | null = lead, method = "GET") {
  const handle = createAdminIntegrationsHandler({
    integrations,
    authenticate: async () => actor && { tenantId, actor },
  });
  return handle(new Request(url + query, { method }));
}

it("rejects untrusted selections and non-leads before accessing the store", async () => {
  const { id } = await world.tenant();
  counter.reset();
  expect((await download(id, "", null)).status).toBe(401);
  for (const actor of [moderator, agent]) {
    expect((await download(id, "", actor)).status).toBe(403);
    await expect(integrations.exportDeliveries(id, null, actor)).rejects.toMatchObject({
      code: "actor_not_allowed",
    });
  }
  for (const query of [
    "?kind",
    "?kind=",
    "?kind=unknown",
    "?kind=klaviyo&kind=klaviyo",
    "?kind=klaviyo&%6bind=zendesk",
    "?kind=klaviyo&limit=25",
    "?tenantId=other",
    "?offset=1",
  ]) {
    expect((await download(id, query)).status, query).toBe(400);
  }
  expect((await download(id, "", lead, "POST")).status).toBe(404);
  await expect(integrations.exportDeliveries(id, "", lead)).rejects.toMatchObject({
    code: "invalid_command",
  });
  expect(counter.statements).toEqual([]);
});

// A past delivery with private fields deliberately populated. Both hosts use the same event ID.
async function seedTicket(tenantId: string, code: number, leased = false) {
  await world.pool.query(
    `with connector as (
       insert into integration_connector (tenant_id, kind, created_at, updated_at)
       values ($1, 'zendesk', $2, $2) returning id
     )
     insert into integration_delivery
       (tenant_id, connector_id, connector_kind, action, event_id, payload_json, review_id,
        status, attempts, last_status_code, last_error, created_at, next_attempt_at,
        lease_until, lifecycle_generation)
     select $1, id, 'zendesk', 'helpdesk.ticket', 'private-event',
       '{"body":"private ticket","email":"buyer@example.org"}', gen_random_uuid(),
       'pending', 1, $3, 'private provider message', $2, $2::timestamptz + interval '2 minutes',
       case when $4 then $2::timestamptz + interval '2 minutes' end, 1
     from connector`,
    [tenantId, world.clock.now(), code, leased],
  );
}

function ticket(lastStatusCode: number, leased = false) {
  return {
    connectorKind: "zendesk",
    action: "helpdesk.ticket",
    status: "pending",
    attempts: 1,
    lastStatusCode,
    createdAt: world.clock.now().toISOString(),
    deliveredAt: null,
    retryAt: leased ? null : new Date(world.clock.now().getTime() + 120_000).toISOString(),
  };
}

it("exports only the signed-in shop's allowed fields, with no lease or private details", async () => {
  const stores = [];
  for (const host of ["shopify", "commerce"] as const) {
    const { id } = await world.core.createTenant({ host, shopKey: `snapshot-${host}.example` });
    const code = host === "shopify" ? 429 : 503;
    const leased = host === "commerce";
    await seedTicket(id, code, leased);
    stores.push({ id, expected: ticket(code, leased) });
  }
  for (const { id, expected } of stores) {
    counter.reset();
    const response = await download(id);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      schemaVersion: 1,
      kind: null,
      limit: 200,
      truncated: false,
      deliveries: [expected],
    });
    expect(counter.statements).toEqual([
      expect.stringContaining("read only"),
      expect.stringContaining("set_config"),
      expect.stringContaining("integration_delivery"),
      "commit",
    ]);
    expect(await (await download(id, "?kind=loyalty")).json()).toEqual({
      schemaVersion: 1,
      kind: "loyalty",
      limit: 200,
      truncated: false,
      deliveries: [],
    });
    await world.pool.query(
      `insert into host_install (tenant_id, host, shop_domain, install_state, installed_at, updated_at)
       select id, host, shop_key, 'uninstalled', created_at, created_at from tenant where id = $1`,
      [id],
    );
    expect((await download(id)).status).toBe(404);
  }
});

it("filters before the cap and breaks ties by descending delivery ID without exporting IDs", async () => {
  const { id } = await world.tenant();
  await seedTicket(id, 429);
  // All but the lowest ID share a timestamp. The older ticket falls outside the unfiltered page.
  await world.pool.query(
    `with connector as (
       insert into integration_connector (tenant_id, kind, created_at, updated_at)
       values ($1, 'klaviyo', $2, $2) returning id
     )
     insert into integration_delivery
       (id, tenant_id, connector_id, connector_kind, action, event_id, status, attempts,
        created_at, next_attempt_at, lifecycle_generation)
     select ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       $1, id, 'klaviyo', 'klaviyo.event', 'event-' || n, 'pending', 1,
       $2::timestamptz + case when n = 1 then interval '2 seconds' else interval '1 second' end,
       $2::timestamptz + interval '1 minute' + n * interval '1 second', 1
     from connector cross join generate_series(1, 200) n`,
    [id, world.clock.now()],
  );
  const order = [1, ...Array.from({ length: 199 }, (_, i) => 200 - i)];
  const deliveries = order.map((n) => ({
    connectorKind: "klaviyo",
    action: "klaviyo.event",
    status: "pending",
    attempts: 1,
    lastStatusCode: null,
    createdAt: new Date(world.clock.now().getTime() + (n === 1 ? 2000 : 1000)).toISOString(),
    deliveredAt: null,
    retryAt: new Date(world.clock.now().getTime() + 60_000 + n * 1000).toISOString(),
  }));
  for (const kind of [null, "klaviyo", "zendesk"]) {
    const response = await download(id, kind ? "?kind=" + kind : "");
    expect(await response.json()).toEqual({
      schemaVersion: 1,
      kind,
      limit: 200,
      truncated: kind === null,
      deliveries: kind === "zendesk" ? [ticket(429)] : deliveries,
    });
  }
});

it("withholds malformed connector data and refuses an inactive shop", async () => {
  const { id } = await world.tenant();
  await seedTicket(id, 429);
  await world.pool.query(
    "update integration_delivery set connector_kind = 'private text' where tenant_id = $1",
    [id],
  );
  const malformed = await download(id);
  expect(malformed.status).toBe(500);
  expect(await malformed.json()).toEqual({ error: "internal_error" });
  await world.pool.query("update tenant set redact_requested_at = $2 where id = $1", [
    id,
    world.clock.now(),
  ]);
  expect((await download(id)).status).toBe(404);
});

it("refuses an inconsistent timeline instead of inventing a delivery or retry date", async () => {
  const { id } = await world.tenant();
  await seedTicket(id, 429);
  for (const [status, created, delivered, retry] of [
    ["delivered", "2026-01-01", null, "2026-01-02"],
    ["pending", "2026-01-01", "2026-01-01", "2026-01-02"],
    ["pending", "2026-01-01", null, "2025-12-31"],
    ["pending", "2026-01-01", null, "infinity"],
    ["delivered", "2026-01-01", "infinity", "2026-01-02"],
    ["pending", "-infinity", null, "2026-01-02"],
  ]) {
    await world.pool.query(
      `update integration_delivery set status=$2,created_at=$3,delivered_at=$4,next_attempt_at=$5 where tenant_id=$1`,
      [id, status, created, delivered, retry],
    );
    const response = await download(id);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "internal_error" });
  }
});
