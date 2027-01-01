import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { saveDataRequestExport } from "../../src/store/data-request-exports.ts";
import { createWorld, reviewInput, type World } from "../support/world.ts";

const TABLES = [
  "customer_data_request_export",
  "review_onsite_verification",
  "tenant_sms_credential",
] as const;

describe("shop/redact and the migration 0071 tenant tables", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(async () => {
    await w.close();
  });

  async function seed(tenantId: string) {
    const { reviewId } = await w.core.submitReview(tenantId, reviewInput());
    await saveDataRequestExport(w.pool, {
      tenantId,
      shopifyDataRequestId: "dr-1",
      payload: { customerId: "cust-1", reviews: [{ body: "Keeps my tea warm for an hour." }] },
      reviewCount: 1,
      questionCount: 0,
      samplingCount: 0,
      createdAt: w.clock.now(),
      expiresAt: new Date(w.clock.now().getTime() + 30 * 24 * 60 * 60 * 1000),
    });
    await w.pool.query(
      `insert into review_onsite_verification
         (id, tenant_id, review_id, token_hash, email_hmac, expires_at)
       values ($1, $2, $3, $4, $5, $6)`,
      [
        randomUUID(),
        tenantId,
        reviewId,
        randomBytes(32),
        randomBytes(32),
        new Date(w.clock.now().getTime() + 60 * 60 * 1000),
      ],
    );
    const syntheticAccountSid = `AC${"0123456789abcdef".repeat(2)}`;
    await w.pool.query(
      `insert into tenant_sms_credential
         (tenant_id, provider, account_sid, auth_token_ciphertext, auth_token_key_id, sender_numbers)
       values ($1, 'twilio', $2, $3, 'k1', '{+15005550006}')`,
      [tenantId, syntheticAccountSid, randomBytes(48)],
    );
  }

  async function counts(tenantId: string) {
    const out: Record<string, number> = {};
    for (const table of TABLES) {
      const { rows } = await w.pool.query<{ n: number }>(
        `select count(*)::int as n from ${table} where tenant_id = $1`,
        [tenantId],
      );
      out[table] = rows[0]?.n ?? -1;
    }
    return out;
  }

  it("deletes the shop's GDPR exports, on-site verifications and SMS credential, and no other shop's", async () => {
    const redacted = (await w.tenant()).id;
    const kept = (await w.tenant()).id;
    await seed(redacted);
    await seed(kept);
    const seeded = Object.fromEntries(TABLES.map((table) => [table, 1]));
    expect(await counts(redacted)).toEqual(seeded);

    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
      redacted,
      w.clock.now(),
    ]);
    expect(await w.core.requestTenantRedaction(redacted)).toBe(true);
    expect(await w.core.processTenantRedaction(redacted)).toMatchObject({ completed: true });

    expect(await counts(redacted)).toEqual(Object.fromEntries(TABLES.map((table) => [table, 0])));
    expect(await counts(kept)).toEqual(seeded);
  });
});
