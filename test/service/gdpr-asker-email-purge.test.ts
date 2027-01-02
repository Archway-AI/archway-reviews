import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { createWorld, DAY, type World } from "../support/world.ts";

let w: World;
beforeAll(async () => {
  w = await createWorld();
});
afterAll(async () => {
  await w.close();
});

/** Inserts `count` questions whose sealed asker address expires at `expiresAt`. */
async function sealedQuestions(tenantId: string, count: number, expiresAt: Date) {
  await w.pool.query(
    `insert into product_question
       (tenant_id, product_id, body, state, submitted_at,
        asker_email_ciphertext, asker_email_key_id, asker_email_expires_at)
     select $1, 'prod-1', 'Does it fit?', 'published', $3, '\\x00'::bytea, 'k1', $4
     from generate_series(1, $2)`,
    [tenantId, count, w.clock.now(), expiresAt],
  );
}

async function stillSealed(tenantId: string): Promise<number> {
  const { rows } = await w.pool.query<{ n: number }>(
    `select count(*)::int as n from product_question
     where tenant_id = $1 and asker_email_ciphertext is not null`,
    [tenantId],
  );
  return rows[0]!.n;
}

describe("asker email purge", () => {
  it("clears at most 500 expired addresses per call and leaves live ones", async () => {
    const tenant = await w.tenant();
    const other = await w.tenant();
    const qa = createQaAndAiService({
      pool: w.pool,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      clock: w.clock,
    });
    const past = new Date(w.clock.now().getTime() - DAY);
    await sealedQuestions(tenant.id, 501, past);
    await sealedQuestions(tenant.id, 2, new Date(w.clock.now().getTime() + DAY));
    await sealedQuestions(other.id, 1, past);

    expect(await qa.purgeExpiredAskerEmails(tenant.id)).toBe(500);
    expect(await stillSealed(tenant.id)).toBe(3);
    expect(await qa.purgeExpiredAskerEmails(tenant.id)).toBe(1);
    expect(await qa.purgeExpiredAskerEmails(tenant.id)).toBe(0);
    expect(await stillSealed(tenant.id)).toBe(2);
    expect(await stillSealed(other.id)).toBe(1);
  });
});
