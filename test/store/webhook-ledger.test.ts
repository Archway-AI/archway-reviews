import { readFileSync } from "node:fs";
import {
  SHOPIFY_DEPLOYMENT,
  parseTenantKey,
  tenantKeyToString,
  type GrantRef,
  type SignedBody,
  type TenantKey,
} from "@archwayai/host-kit";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  WebhookLedgerError,
  createPostgresDeliveryLog,
  createPostgresReplayLedger,
} from "../../src/store/webhook-ledger.ts";
import { createTestDb, type TestDb } from "../support/db.ts";
import { DAY, MINUTE, TestClock } from "../support/world.ts";

const LEASE = 5 * MINUTE;

function shopTenant(shopId: string): TenantKey {
  const parsed = parseTenantKey({
    kind: "shop",
    host: "shopify",
    deployment: SHOPIFY_DEPLOYMENT,
    shopId,
  });
  if (!parsed.ok) throw new Error("bad tenant key");
  return parsed.value;
}

function deliveryKey(tenant: TenantKey, webhookId: string, topic = "orders/paid") {
  return [tenantKeyToString(tenant), webhookId, topic, "f".repeat(64)]
    .map(encodeURIComponent)
    .join("|");
}

function redactBody(n: number): SignedBody {
  return { topic: "customers/redact", sha256: n.toString(16).padStart(64, "0") };
}

const sha = (n: number) => n.toString(16).padStart(64, "a");

const grantOf = (tenant: TenantKey, app = "reviews"): GrantRef => ({ tenant, app });

describe("Postgres webhook ledgers", () => {
  let db: TestDb;
  let restricted: pg.Pool;
  let shop = 1000;
  const nextTenant = () => shopTenant(String((shop += 1)));

  async function rowsByTenantKey(table: "host_webhook_delivery" | "host_webhook_replay") {
    const { rows } = await db.pool.query<{ tenantKey: string; n: number }>(
      `select tenant_key as "tenantKey", count(*)::int as n from public.${table}
       group by tenant_key order by tenant_key`,
    );
    return Object.fromEntries(rows.map((row) => [row.tenantKey, row.n]));
  }

  beforeAll(async () => {
    db = await createTestDb();
    await db.pool.query(`
      do $$
      begin
        if not exists (select 1 from pg_roles where rolname = 'reviews_app') then
          create role reviews_app nologin nosuperuser nocreatedb nocreaterole nobypassrls;
        end if;
      exception when duplicate_object or unique_violation then null;
      end $$;`);
    await db.pool.query(
      readFileSync(new URL("../../scripts/grant-app-role.sql", import.meta.url), "utf8"),
    );
    restricted = new pg.Pool({
      connectionString: db.pool.options.connectionString,
      options: "-c role=reviews_app",
      max: 2,
    });
  });

  afterAll(async () => {
    await restricted.end();
    await db.drop();
  });

  describe("DeliveryLog", () => {
    it("claims a new delivery once, reports in_flight while the claim is held and processed once it is complete", async () => {
      const clock = new TestClock();
      const log = createPostgresDeliveryLog({ pool: db.pool, clock, leaseMs: LEASE });
      const key = deliveryKey(nextTenant(), "wh-claim");

      expect(await log.claim(key)).toBe("claimed");
      expect(await log.claim(key)).toBe("in_flight");
      await log.complete(key);
      expect(await log.claim(key)).toBe("processed");
      clock.advance(LEASE * 10);
      expect(await log.claim(key)).toBe("processed");
      await log.release(key);
      expect(await log.claim(key)).toBe("processed");
    });

    it("lets a retry claim after release, and retakes a claim once its lease has run out", async () => {
      const clock = new TestClock();
      const log = createPostgresDeliveryLog({ pool: db.pool, clock, leaseMs: LEASE });
      const key = deliveryKey(nextTenant(), "wh-release");

      expect(await log.claim(key)).toBe("claimed");
      await log.release(key);
      expect(await log.claim(key)).toBe("claimed");

      clock.advance(LEASE - 1);
      expect(await log.claim(key)).toBe("in_flight");
      clock.advance(1);
      expect(await log.claim(key)).toBe("claimed");
      clock.advance(LEASE - 1);
      expect(await log.claim(key)).toBe("in_flight");
    });

    it("gives the delivery to exactly one of several concurrent claims", async () => {
      const log = createPostgresDeliveryLog({ pool: db.pool, clock: new TestClock() });
      const key = deliveryKey(nextTenant(), "wh-race");
      const results = await Promise.all([log.claim(key), log.claim(key), log.claim(key)]);
      expect(results.toSorted()).toEqual(["claimed", "in_flight", "in_flight"]);
    });

    it("refuses a malformed delivery key and writes nothing", async () => {
      const log = createPostgresDeliveryLog({ pool: db.pool, clock: new TestClock() });
      const before = await rowsByTenantKey("host_webhook_delivery");
      for (const key of [
        "no-separator",
        "|wh-1|orders/paid|digest",
        "%E0%A4%A|wh-1|orders/paid|digest",
        `${"s".repeat(513)}|wh-1|orders/paid|digest`,
        `${encodeURIComponent("shop:shopify|x")}|wh-1|orders/paid|digest`,
      ]) {
        for (const call of [log.claim, log.complete, log.release]) {
          const error = await call(key).then(
            () => undefined,
            (reason: unknown) => reason,
          );
          expect(error, key).toBeInstanceOf(WebhookLedgerError);
          expect(error, key).toMatchObject({ code: "invalid_delivery_key" });
        }
      }
      expect(await rowsByTenantKey("host_webhook_delivery")).toEqual(before);
    });

    it("prunes rows past retention for the claiming tenant key only, and never the delivery being claimed", async () => {
      const clock = new TestClock();
      const log = createPostgresDeliveryLog({
        pool: db.pool,
        clock,
        leaseMs: LEASE,
        retentionMs: 10 * DAY,
      });
      const a = nextTenant();
      const b = nextTenant();
      const oldDone = deliveryKey(a, "wh-old-done");
      const oldAbandoned = deliveryKey(a, "wh-old-abandoned");
      const recent = deliveryKey(a, "wh-recent");
      const otherKey = deliveryKey(b, "wh-other");

      await log.claim(oldDone);
      await log.complete(oldDone);
      await log.claim(oldAbandoned);
      await log.claim(otherKey);
      await log.complete(otherKey);
      clock.advance(5 * DAY);
      await log.claim(recent);
      await log.complete(recent);
      clock.advance(6 * DAY);

      expect(await log.claim(oldDone)).toBe("processed");
      expect(await rowsByTenantKey("host_webhook_delivery")).toMatchObject({
        [tenantKeyToString(a)]: 2,
        [tenantKeyToString(b)]: 1,
      });
      expect(await log.claim(oldAbandoned)).toBe("claimed");
      expect(await log.claim(recent)).toBe("processed");
      expect(await log.claim(otherKey)).toBe("processed");
    });
  });

  describe("ReplayLedger", () => {
    it("claims a body once, reports in_flight while the claim is held and seen once it is settled done", async () => {
      const clock = new TestClock();
      const ledger = createPostgresReplayLedger({ pool: db.pool, clock, leaseMs: LEASE });
      const grant = grantOf(nextTenant());
      const body = redactBody(1);

      expect(await ledger.claimBody(grant, body)).toBe("claimed");
      expect(await ledger.claimBody(grant, body)).toBe("in_flight");
      await ledger.settleBody(grant, body, true);
      expect(await ledger.claimBody(grant, body)).toBe("seen");
      clock.advance(LEASE * 10);
      expect(await ledger.claimBody(grant, body)).toBe("seen");
      await ledger.settleBody(grant, body, false);
      expect(await ledger.claimBody(grant, body)).toBe("seen");
    });

    it("lets a retry claim after settle(false), and retakes a claim once its lease has run out", async () => {
      const clock = new TestClock();
      const ledger = createPostgresReplayLedger({ pool: db.pool, clock, leaseMs: LEASE });
      const grant = grantOf(nextTenant());
      const body = redactBody(2);

      expect(await ledger.claimBody(grant, body)).toBe("claimed");
      await ledger.settleBody(grant, body, false);
      expect(await ledger.claimBody(grant, body)).toBe("claimed");

      clock.advance(LEASE - 1);
      expect(await ledger.claimBody(grant, body)).toBe("in_flight");
      clock.advance(1);
      expect(await ledger.claimBody(grant, body)).toBe("claimed");
      clock.advance(LEASE - 1);
      expect(await ledger.claimBody(grant, body)).toBe("in_flight");
    });

    it("keeps one claim per grant, topic and body", async () => {
      const ledger = createPostgresReplayLedger({ pool: db.pool, clock: new TestClock() });
      const tenant = nextTenant();
      const body = redactBody(3);
      await ledger.claimBody(grantOf(tenant), body);
      await ledger.settleBody(grantOf(tenant), body, true);

      expect(await ledger.claimBody(grantOf(tenant), body)).toBe("seen");
      expect(await ledger.claimBody(grantOf(tenant, "loyalty"), body)).toBe("claimed");
      expect(
        await ledger.claimBody(grantOf(tenant), { ...body, topic: "customers/data_request" }),
      ).toBe("claimed");
      expect(await ledger.claimBody(grantOf(nextTenant()), body)).toBe("claimed");
    });

    it("firstSeen returns the first time on every repeat", async () => {
      const clock = new TestClock();
      const ledger = createPostgresReplayLedger({ pool: db.pool, clock });
      const grant = grantOf(nextTenant());
      const first = new Date("2026-12-01T09:00:00.000Z");

      expect(await ledger.firstSeen(grant, sha(1), first)).toEqual(first);
      clock.advance(DAY);
      expect(await ledger.firstSeen(grant, sha(1), new Date("2026-12-02T09:00:00.000Z"))).toEqual(
        first,
      );
      expect(await ledger.firstSeen(grant, sha(1), new Date("2026-11-01T09:00:00.000Z"))).toEqual(
        first,
      );
      const other = new Date("2026-12-02T10:00:00.000Z");
      expect(await ledger.firstSeen(grantOf(grant.tenant, "loyalty"), sha(1), other)).toEqual(
        other,
      );
      expect(await ledger.firstSeen(grant, sha(2), other)).toEqual(other);
    });

    it("keeps a body acted on and a first-seen time past the retention window, and prunes only abandoned claims of the claiming tenant key", async () => {
      const clock = new TestClock();
      const ledger = createPostgresReplayLedger({
        pool: db.pool,
        clock,
        leaseMs: LEASE,
        retentionMs: 10 * DAY,
      });
      const a = nextTenant();
      const b = nextTenant();
      const first = clock.now();

      await ledger.claimBody(grantOf(a), redactBody(10));
      await ledger.settleBody(grantOf(a), redactBody(10), true);
      await ledger.claimBody(grantOf(a), redactBody(11));
      expect(await ledger.firstSeen(grantOf(a), sha(12), first)).toEqual(first);
      await ledger.claimBody(grantOf(b), redactBody(13));
      clock.advance(11 * DAY);

      expect(await ledger.claimBody(grantOf(a), redactBody(14))).toBe("claimed");
      expect(await rowsByTenantKey("host_webhook_replay")).toMatchObject({
        [tenantKeyToString(a)]: 3,
        [tenantKeyToString(b)]: 1,
      });
      expect(await ledger.claimBody(grantOf(a), redactBody(10))).toBe("seen");
      expect(await ledger.firstSeen(grantOf(a), sha(12), clock.now())).toEqual(first);
      expect(await ledger.claimBody(grantOf(a), redactBody(11))).toBe("claimed");
    });
  });

  it("never shows one tenant key's rows to another", async () => {
    const clock = new TestClock();
    const log = createPostgresDeliveryLog({ pool: restricted, clock, leaseMs: LEASE });
    const ledger = createPostgresReplayLedger({ pool: restricted, clock, leaseMs: LEASE });
    const a = nextTenant();
    const b = nextTenant();

    expect(await log.claim(deliveryKey(a, "wh-shared"))).toBe("claimed");
    await log.complete(deliveryKey(a, "wh-shared"));
    expect(await log.claim(deliveryKey(b, "wh-shared"))).toBe("claimed");
    await ledger.claimBody(grantOf(a), redactBody(20));
    await ledger.settleBody(grantOf(a), redactBody(20), true);
    expect(await ledger.claimBody(grantOf(b), redactBody(20))).toBe("claimed");
    await ledger.firstSeen(grantOf(b), sha(21), clock.now());

    const client = await restricted.connect();
    try {
      await client.query("begin");
      await client.query("select set_config('app.webhook_tenant_key', $1, true)", [
        tenantKeyToString(a),
      ]);
      const seen = await client.query<{ tenantKey: string }>(
        `select tenant_key as "tenantKey" from public.host_webhook_delivery
         union all select tenant_key from public.host_webhook_replay`,
      );
      expect(seen.rows).toEqual([
        { tenantKey: tenantKeyToString(a) },
        { tenantKey: tenantKeyToString(a) },
      ]);
      const touched = await client.query(
        `with d as (update public.host_webhook_delivery set state = 'processed'
                    where tenant_key = $1 returning 1),
              r as (delete from public.host_webhook_replay where tenant_key = $1 returning 1)
         select (select count(*) from d)::int as d, (select count(*) from r)::int as r`,
        [tenantKeyToString(b)],
      );
      expect(touched.rows).toEqual([{ d: 0, r: 0 }]);
      await client.query("savepoint s");
      await expect(
        client.query(
          `insert into public.host_webhook_delivery
             (tenant_key, delivery_hash, state, claimed_at, seen_at)
           values ($1, $2, 'processed', now(), now())`,
          [tenantKeyToString(b), sha(22)],
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await client.query("rollback to savepoint s");
      await client.query("rollback");
    } finally {
      client.release();
    }
    expect(await log.claim(deliveryKey(b, "wh-shared"))).toBe("in_flight");
  });

  describe("as reviews_app", () => {
    it("shows zero rows and refuses every insert while app.webhook_tenant_key is unset", async () => {
      const tenant = nextTenant();
      const clock = new TestClock();
      await createPostgresDeliveryLog({ pool: db.pool, clock }).claim(deliveryKey(tenant, "wh-u"));
      await createPostgresReplayLedger({ pool: db.pool, clock }).firstSeen(
        grantOf(tenant),
        sha(30),
        clock.now(),
      );
      const owner = await db.pool.query<{ d: number; r: number }>(
        `select (select count(*) from public.host_webhook_delivery)::int as d,
                (select count(*) from public.host_webhook_replay)::int as r`,
      );
      expect(owner.rows[0]?.d).toBeGreaterThan(0);
      expect(owner.rows[0]?.r).toBeGreaterThan(0);

      for (const unset of [undefined, ""]) {
        const client = new pg.Client({
          connectionString: db.pool.options.connectionString,
          options: "-c role=reviews_app",
        });
        await client.connect();
        try {
          const { rows } = await client.query("select current_user::text as role");
          expect(rows).toEqual([{ role: "reviews_app" }]);
          await client.query("begin");
          if (unset !== undefined) {
            await client.query("select set_config('app.webhook_tenant_key', $1, true)", [unset]);
          }
          const counts = await client.query(
            `select (select count(*) from public.host_webhook_delivery)::int as d,
                    (select count(*) from public.host_webhook_replay)::int as r`,
          );
          expect(counts.rows).toEqual([{ d: 0, r: 0 }]);
          for (const statement of [
            `insert into public.host_webhook_delivery
               (tenant_key, delivery_hash, state, claimed_at, seen_at)
             values ('${tenantKeyToString(tenant)}', '${sha(31)}', 'claimed', now(), now())`,
            `insert into public.host_webhook_replay
               (tenant_key, app, topic, body_sha256, state, claimed_at, seen_at)
             values ('${tenantKeyToString(tenant)}', 'reviews', 'customers/redact', '${sha(31)}',
                     'claimed', now(), now())`,
          ]) {
            await client.query("savepoint s");
            await expect(client.query(statement), statement).rejects.toMatchObject({
              code: "42501",
            });
            await client.query("rollback to savepoint s");
          }
          await client.query("rollback");
        } finally {
          await client.end();
        }
      }
    });

    it("runs both adapters end to end, pruning included", async () => {
      const clock = new TestClock();
      const deps = { pool: restricted, clock, leaseMs: LEASE, retentionMs: 10 * DAY };
      const log = createPostgresDeliveryLog(deps);
      const ledger = createPostgresReplayLedger(deps);
      const tenant = nextTenant();
      const grant = grantOf(tenant);
      const key = deliveryKey(tenant, "wh-app");
      const first = clock.now();

      expect(await log.claim(key)).toBe("claimed");
      expect(await log.claim(key)).toBe("in_flight");
      await log.release(key);
      expect(await log.claim(key)).toBe("claimed");
      await log.complete(key);
      expect(await log.claim(key)).toBe("processed");
      expect(await log.claim(deliveryKey(tenant, "wh-app-abandoned"))).toBe("claimed");

      expect(await ledger.claimBody(grant, redactBody(40))).toBe("claimed");
      await ledger.settleBody(grant, redactBody(40), false);
      expect(await ledger.claimBody(grant, redactBody(40))).toBe("claimed");
      await ledger.settleBody(grant, redactBody(40), true);
      expect(await ledger.claimBody(grant, redactBody(40))).toBe("seen");
      expect(await ledger.claimBody(grant, redactBody(41))).toBe("claimed");
      expect(await ledger.firstSeen(grant, sha(42), first)).toEqual(first);

      clock.advance(11 * DAY);
      expect(await log.claim(deliveryKey(tenant, "wh-app-later"))).toBe("claimed");
      expect(await ledger.claimBody(grant, redactBody(43))).toBe("claimed");
      expect(await rowsByTenantKey("host_webhook_delivery")).toMatchObject({
        [tenantKeyToString(tenant)]: 1,
      });
      expect(await rowsByTenantKey("host_webhook_replay")).toMatchObject({
        [tenantKeyToString(tenant)]: 3,
      });
      expect(await ledger.claimBody(grant, redactBody(40))).toBe("seen");
      expect(await ledger.firstSeen(grant, sha(42), clock.now())).toEqual(first);
    });
  });
});
