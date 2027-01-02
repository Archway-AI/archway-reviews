// Migration 0071 under reviews_app: replay nonces through their helpers only, the on-site
// verification tenant lookup, and tenant isolation on the three new tenant tables.
import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, reviewInput, type World } from "../support/world.ts";

const T0 = new Date("2026-06-01T00:00:00Z");
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);

describe("migration 0071 under reviews_app", () => {
  let w: World;
  let app: pg.Pool;

  beforeAll(async () => {
    w = await createWorld();
    app = await reviewsAppPool(w.pool);
  });
  afterAll(async () => {
    await app?.end();
    await w?.close();
  });

  const claim = async (scope: string, hash: Buffer, expiresAt: Date, now: Date) =>
    (
      await app.query<{ ok: boolean }>(
        "select public.claim_api_replay_nonce($1, $2, $3, $4) as ok",
        [scope, hash, expiresAt, now],
      )
    ).rows[0]!.ok;

  it("accepts a nonce once until it expires, then accepts it again", async () => {
    const scope = `scope-${randomUUID()}`;
    const hash = randomBytes(32);
    expect(await claim(scope, hash, at(60), at(0))).toBe(true);
    expect(await claim(scope, hash, at(120), at(30))).toBe(false);
    expect(await claim(`${scope}-other`, hash, at(60), at(30))).toBe(true);
    expect(await claim(scope, hash, at(180), at(60))).toBe(true);
    expect(await claim(scope, hash, at(240), at(90))).toBe(false);
  });

  it("prunes at most the limit of expired nonces and keeps live ones", async () => {
    const scope = `prune-${randomUUID()}`;
    // Pruning is global: stay before every expiry the other tests leave behind (at(60) onward).
    for (let i = 0; i < 3; i++)
      expect(await claim(scope, randomBytes(32), at(10), at(0))).toBe(true);
    const live = randomBytes(32);
    expect(await claim(scope, live, at(1000), at(0))).toBe(true);
    const prune = async (limit: number) =>
      (
        await app.query<{ n: number }>("select public.prune_api_replay_nonces($1, $2) as n", [
          at(30),
          limit,
        ])
      ).rows[0]!.n;
    expect(await prune(2)).toBe(2);
    expect(await prune(5000)).toBe(1);
    expect(await prune(5000)).toBe(0);
    expect(await claim(scope, live, at(2000), at(30))).toBe(false);
  });

  it("shows the app no nonce row and refuses a direct nonce write", async () => {
    expect(await claim(`direct-${randomUUID()}`, randomBytes(32), at(60), at(0))).toBe(true);
    expect((await app.query("select 1 from public.api_replay_nonce")).rows).toEqual([]);
    await expect(
      app.query(
        "insert into public.api_replay_nonce (scope, nonce_hash, expires_at) values ('x', '\\x00', now())",
      ),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("resolves an on-site verification token to its tenant until the tenant is uninstalled", async () => {
    const tenant = await w.tenant();
    const { reviewId } = await w.core.submitReview(tenant.id, reviewInput());
    const tokenHash = randomBytes(32);
    await withTenantTransaction(app, tenant.id, (db) =>
      db.query(
        `insert into review_onsite_verification
           (id, tenant_id, review_id, token_hash, email_hmac, expires_at)
         values ($1, $2, $3, $4, $5, $6)`,
        [randomUUID(), tenant.id, reviewId, tokenHash, randomBytes(32), at(3600)],
      ),
    );
    const lookup = async (hash: Buffer) =>
      (
        await app.query<{ tenant: string | null }>(
          "select public.lookup_onsite_verification_tenant($1) as tenant",
          [hash],
        )
      ).rows[0]!.tenant;

    expect(await lookup(tokenHash)).toBe(tenant.id);
    expect(await lookup(randomBytes(32))).toBeNull();
    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [tenant.id, T0]);
    expect(await lookup(tokenHash)).toBeNull();
  });

  it("isolates GDPR exports, verifications and SMS credentials by tenant", async () => {
    const a = await w.tenant();
    const b = await w.tenant();
    const { reviewId } = await w.core.submitReview(a.id, reviewInput());
    await withTenantTransaction(app, a.id, async (db) => {
      await db.query(
        `insert into customer_data_request_export (id, tenant_id, payload_json, expires_at)
         values ($1, $2, '{}', $3)`,
        [randomUUID(), a.id, at(3600)],
      );
      await db.query(
        `insert into review_onsite_verification
           (id, tenant_id, review_id, token_hash, email_hmac, expires_at)
         values ($1, $2, $3, $4, $5, $6)`,
        [randomUUID(), a.id, reviewId, randomBytes(32), randomBytes(32), at(3600)],
      );
      await db.query(
        "insert into tenant_sms_credential (tenant_id, provider) values ($1, 'twilio')",
        [a.id],
      );
    });

    const tables = [
      "customer_data_request_export",
      "review_onsite_verification",
      "tenant_sms_credential",
    ];
    for (const table of tables) {
      const count = async (tenantId: string) =>
        withTenantTransaction(app, tenantId, async (db) =>
          Number((await db.query(`select count(*) as n from ${table}`)).rows[0].n),
        );
      expect(await count(a.id), table).toBe(1);
      expect(await count(b.id), table).toBe(0);
    }

    await expect(
      withTenantTransaction(app, b.id, (db) =>
        db.query("insert into tenant_sms_credential (tenant_id, provider) values ($1, 'twilio')", [
          a.id,
        ]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    // A verification row cannot point at another tenant's review.
    await expect(
      withTenantTransaction(app, b.id, (db) =>
        db.query(
          `insert into review_onsite_verification
             (id, tenant_id, review_id, token_hash, email_hmac, expires_at)
           values ($1, $2, $3, $4, $5, $6)`,
          [randomUUID(), b.id, reviewId, randomBytes(32), randomBytes(32), at(3600)],
        ),
      ),
    ).rejects.toMatchObject({ code: "23503" });
  });
});
