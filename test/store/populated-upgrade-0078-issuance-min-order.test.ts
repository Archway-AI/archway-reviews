// Populated upgrade rehearsal for 0078 and 0079: a pending coupon reservation records the minimum
// order it was reserved with. Before 0078 a retry read the minimum from the program, so a program
// changed between attempts made a coupon with the old reward and the new minimum. A program whose
// reward still matches may have changed only its minimum, so 0078 guesses nothing: every pending
// reservation made before it, and every row written without the new columns, has no known minimum
// and creates nothing. Every reservation the app makes keeps its own minimum. 0078 adds its check
// NOT VALID and 0079 validates it in its own transaction.
import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { renderStructuredIncentiveDisclosure } from "../../src/domain/incentive-disclosure.ts";
import { formatMinorUnitAmount } from "../../src/domain/incentive-program.ts";
import { createIncentiveService, type CouponProvider } from "../../src/service/incentives.ts";
import { reviewsAppPool, TestPool } from "../support/db.ts";
import { lead } from "../support/world.ts";

const MIGRATIONS_DIR = new URL("../../migrations/", import.meta.url);
const UPGRADE = "0078_incentive_issuance_min_order.sql";
const VALIDATE = "0079_validate_incentive_issuance_min_order.sql";
const clock = { now: () => new Date() };
const DAY = 86_400_000;

type CouponInput = Parameters<CouponProvider["createSingleUseCoupon"]>[0];

/** Applies the migration files `include` selects, in name order, each in its own transaction. */
async function applyMigrations(pool: pg.Pool, include: (file: string) => boolean) {
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query(
      "create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())",
    );
    for (const file of readdirSync(MIGRATIONS_DIR)
      .filter((name) => name.endsWith(".sql") && name !== "schema.sql" && include(name))
      .toSorted()) {
      await client.query("begin");
      try {
        await client.query(readFileSync(new URL(file, MIGRATIONS_DIR), "utf8"));
        await client.query("insert into schema_migrations (name) values ($1)", [file]);
        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        throw new Error(`${file} failed`, { cause: error });
      }
      applied.push(file);
    }
  } finally {
    client.release();
  }
  return applied;
}

/** A Shopify-named provider that records every coupon it is asked for and can fail once. */
function recordingProvider() {
  const calls: CouponInput[] = [];
  let failures = 0;
  return {
    calls,
    failNext() {
      failures++;
    },
    provider: {
      name: "shopify",
      async createSingleUseCoupon(input: CouponInput) {
        calls.push(input);
        if (failures > 0) {
          failures--;
          throw new Error("provider timed out");
        }
        return { externalDiscountId: `gid://shopify/DiscountCodeNode/${calls.length}` };
      },
    } satisfies CouponProvider,
  };
}

const usdProgram = (rewardValue: number, minOrderCents: number | null) => ({
  enabled: true,
  rewardType: "fixed_amount_off",
  rewardValue,
  currencyCode: "USD",
  minOrderCents,
  codePrefix: "THANKS",
  expiresInDays: 30,
  requireMedia: false,
  disclosurePresetId: "standard",
});

describe("populated 0077 database upgrading through 0078 and 0079 (reservation minimum order)", () => {
  const adminUrl = inject("pgAdminUrl");
  const name = `upg78_${randomBytes(6).toString("hex")}`;
  let pool: pg.Pool;
  let app: pg.Pool | undefined;
  let validatedAfter0078: boolean | undefined;
  let validatedAfter0079: boolean | undefined;
  // A: reservation made at $100 with a $200 minimum; the program still says exactly that.
  const unchanged = { tenantId: randomUUID(), reviewId: randomUUID(), couponCode: "" };
  // B: reservation made at $100 with a $200 minimum; only the minimum has since dropped to none.
  const minimumDropped = { tenantId: randomUUID(), reviewId: randomUUID(), couponCode: "" };

  async function seedTenant(tenantId: string) {
    await pool.query(
      `insert into tenant (id, host, shop_key, public_key, created_at)
       values ($1, 'shopify', $2, $3, now())`,
      [tenantId, `s-${tenantId}.myshopify.com`, `pk_${tenantId.replaceAll("-", "")}`],
    );
  }

  async function seedPublishedReview(tenantId: string, reviewId: string) {
    await pool.query(
      `insert into review
         (id, tenant_id, subject_kind, product_id, language, source, collection_method,
          app_verification_status, verification_method, state, current_revision,
          published_revision, published_rating, submitted_at, published_at, created_at, updated_at)
       values ($1, $2, 'product', 'gid://shopify/Product/78', 'en', 'onsite', 'unsolicited',
               'unverified', 'none', 'published', 1, 1, 4, now(), now(), now(), now())`,
      [reviewId, tenantId],
    );
    await pool.query(
      `insert into review_revision (tenant_id, review_id, n, title, body, rating, body_hash, submitted_at)
       values ($1, $2, 1, 'Good', 'Does what it says.', 4, $3, now())`,
      [tenantId, reviewId, randomBytes(32).toString("hex")],
    );
  }

  async function seedProgram(
    tenantId: string,
    program: {
      readonly rewardType: "fixed_amount_off" | "percentage_off";
      readonly rewardValue: number;
      readonly minOrderCents: number | null;
    },
  ) {
    const currencyCode = program.rewardType === "fixed_amount_off" ? "USD" : null;
    await pool.query(
      `insert into incentive_program
         (tenant_id, enabled, reward_type, reward_value, currency_code, min_order_cents,
          code_prefix, expires_in_days, require_media, disclosure_text, updated_at,
          amount_unit_scale)
       values ($1, true, $2, $3, $4, $5, 'THANKS', 30, false, $6, now(), 'iso4217_minor')`,
      [
        tenantId,
        program.rewardType,
        program.rewardValue,
        currencyCode,
        program.minOrderCents,
        renderStructuredIncentiveDisclosure({
          rewardType: program.rewardType,
          rewardValue: program.rewardValue,
          currencyCode,
          presetId: "standard",
        }),
      ],
    );
  }

  /**
   * A pending reservation written without the 0078 columns, as 0077-era code wrote it and as any
   * legacy or partial insert still would.
   */
  async function insertLegacyReservation(
    store: { tenantId: string; reviewId: string; couponCode: string },
    rewardValue = 10_000,
  ) {
    store.couponCode = `THANKS-${randomBytes(4).toString("hex").toUpperCase()}`;
    await pool.query(
      `insert into incentive_issuance
         (tenant_id, review_id, reward_type, reward_value, currency_code, coupon_code, provider,
          state, issued_at, expires_at, amount_unit_scale)
       values ($1, $2, 'fixed_amount_off', $3, 'USD', $4, 'shopify', 'pending', $5, $6,
               'iso4217_minor')`,
      [
        store.tenantId,
        store.reviewId,
        rewardValue,
        store.couponCode,
        new Date(Date.now() - 3_600_000),
        new Date(Date.now() + 30 * DAY),
      ],
    );
  }

  /** A 0077-era program and a pending $100 reservation, all in minor units. */
  async function seed0077(
    store: { tenantId: string; reviewId: string; couponCode: string },
    minOrderCents: number | null,
  ) {
    await seedTenant(store.tenantId);
    await seedPublishedReview(store.tenantId, store.reviewId);
    await seedProgram(store.tenantId, {
      rewardType: "fixed_amount_off",
      rewardValue: 10_000,
      minOrderCents,
    });
    await insertLegacyReservation(store);
  }

  const reservation = async (tenantId: string, reviewId: string) =>
    (
      await pool.query<{
        state: string;
        coupon: string;
        minimum: number | null;
        snapshotted: boolean;
      }>(
        `select state, coupon_code as coupon, min_order_cents as minimum,
                min_order_snapshotted as snapshotted
         from incentive_issuance where tenant_id = $1 and review_id = $2`,
        [tenantId, reviewId],
      )
    ).rows[0];

  const checkValidated = async () =>
    (
      await pool.query<{ validated: boolean }>(
        `select convalidated as validated from pg_constraint
         where conrelid = 'public.incentive_issuance'::regclass
           and conname = 'incentive_issuance_min_order_cents_check'`,
      )
    ).rows[0]?.validated;

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${name}`);
    await admin.end();
    const url = new URL(adminUrl);
    url.pathname = `/${name}`;
    pool = new TestPool({ connectionString: url.toString(), max: 4 });

    // Stage 1: the production database at 0077.
    const historical = await applyMigrations(pool, (file) => file < UPGRADE);
    expect(historical.at(-1)).toBe("0077_incentive_minor_unit_scale.sql");

    // Stage 2: pending reservations 0077-era code wrote, with no minimum of their own.
    await seed0077(unchanged, 20_000);
    await seed0077(minimumDropped, null);

    // Stage 3: 0078 alone, then 0079, each in its own transaction, then the grant script a deploy
    // runs after migrating.
    expect(await applyMigrations(pool, (file) => file === UPGRADE)).toEqual([UPGRADE]);
    validatedAfter0078 = await checkValidated();
    expect(await applyMigrations(pool, (file) => file === VALIDATE)).toEqual([VALIDATE]);
    validatedAfter0079 = await checkValidated();
    app = await reviewsAppPool(pool);
  }, 300_000);

  afterAll(async () => {
    await app?.end();
    await pool?.end();
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`drop database if exists ${name} with (force)`);
    await admin.end();
  });

  it("adds the minimum order check NOT VALID in 0078 and validates it in 0079", () => {
    expect(validatedAfter0078).toBe(false);
    expect(validatedAfter0079).toBe(true);
  });

  it("guesses no minimum for any pending reservation made before 0078", async () => {
    for (const store of [unchanged, minimumDropped]) {
      expect(await reservation(store.tenantId, store.reviewId)).toEqual({
        state: "pending",
        coupon: store.couponCode,
        minimum: null,
        snapshotted: false,
      });
    }
  });

  it("keeps false as the permanent default, so a row written without the columns records nothing", async () => {
    const { rows } = await pool.query(
      `select column_name as column, column_default as fallback, is_nullable as nullable
       from information_schema.columns
       where table_schema = 'public' and table_name = 'incentive_issuance'
         and column_name in ('min_order_cents', 'min_order_snapshotted')
       order by 1`,
    );
    expect(rows).toEqual([
      { column: "min_order_cents", fallback: null, nullable: "YES" },
      { column: "min_order_snapshotted", fallback: "false", nullable: "NO" },
    ]);
  });

  it.each([
    ["the program is unchanged", unchanged],
    ["only the minimum dropped from $200 to none", minimumDropped],
  ])("creates no coupon from a pre-0078 reservation when %s", async (_label, store) => {
    const shop = recordingProvider();
    const service = createIncentiveService({ pool: app!, clock, couponProvider: shop.provider });
    await expect(service.issueForReview(store.tenantId, store.reviewId)).rejects.toMatchObject({
      code: "command_conflict",
      detail: { reason: "reservation_terms_incomplete" },
    });
    expect(shop.calls).toEqual([]);
    expect(await reservation(store.tenantId, store.reviewId)).toMatchObject({
      state: "pending",
      snapshotted: false,
    });
  });

  it("creates no coupon from a legacy-style insert written after 0079", async () => {
    const store = { tenantId: randomUUID(), reviewId: randomUUID(), couponCode: "" };
    await seed0077(store, 20_000);
    expect(await reservation(store.tenantId, store.reviewId)).toMatchObject({
      minimum: null,
      snapshotted: false,
    });
    const shop = recordingProvider();
    const service = createIncentiveService({ pool: app!, clock, couponProvider: shop.provider });
    await expect(service.issueForReview(store.tenantId, store.reviewId)).rejects.toMatchObject({
      code: "command_conflict",
      detail: { reason: "reservation_terms_incomplete" },
    });
    expect(shop.calls).toEqual([]);
  });

  it.each([
    ["100% off", { rewardType: "percentage_off", rewardValue: 100, currencyCode: null }],
    [
      "USD 1,000.01 off",
      { rewardType: "fixed_amount_off", rewardValue: 100_001, currencyCode: "USD" },
    ],
  ] as const)(
    "quarantines a pending reservation of %s saved under an older cap",
    async (_label, reward) => {
      const tenantId = randomUUID();
      const reviewId = randomUUID();
      await seedTenant(tenantId);
      await seedPublishedReview(tenantId, reviewId);
      await seedProgram(tenantId, { ...reward, minOrderCents: null });
      await pool.query(
        `insert into incentive_issuance
           (tenant_id, review_id, reward_type, reward_value, currency_code, coupon_code, provider,
            state, issued_at, expires_at, amount_unit_scale, min_order_cents, min_order_snapshotted)
         values ($1, $2, $3, $4, $5, 'THANKS-OVERCAP', 'shopify', 'pending', $6, $7,
                 'iso4217_minor', null, true)`,
        [
          tenantId,
          reviewId,
          reward.rewardType,
          reward.rewardValue,
          reward.currencyCode,
          new Date(Date.now() - 3_600_000),
          new Date(Date.now() + 30 * DAY),
        ],
      );
      const shop = recordingProvider();
      const service = createIncentiveService({ pool: app!, clock, couponProvider: shop.provider });
      await expect(service.issueForReview(tenantId, reviewId)).rejects.toMatchObject({
        code: "command_conflict",
        detail: { reason: "legacy_reward_cap_reconciliation_required" },
      });
      expect(shop.calls).toEqual([]);
      expect(await reservation(tenantId, reviewId)).toMatchObject({ state: "pending" });
    },
  );

  it("retries a failed $100 coupon with its own $200 minimum after the program drops to $5 with none", async () => {
    const tenantId = randomUUID();
    const reviewId = randomUUID();
    await seedTenant(tenantId);
    await seedPublishedReview(tenantId, reviewId);
    const shop = recordingProvider();
    const service = createIncentiveService({ pool: app!, clock, couponProvider: shop.provider });
    await service.upsertProgram(tenantId, usdProgram(10_000, 20_000), lead);

    shop.failNext();
    await expect(service.issueForReview(tenantId, reviewId)).rejects.toThrow("provider timed out");
    const first = shop.calls[0]!;
    expect(first).toMatchObject({ rewardValue: 10_000, minOrderCents: 20_000 });
    expect(await reservation(tenantId, reviewId)).toEqual({
      state: "pending",
      coupon: first.code,
      minimum: 20_000,
      snapshotted: true,
    });

    await service.upsertProgram(tenantId, usdProgram(500, null), lead);
    expect(await service.issueForReview(tenantId, reviewId)).toMatchObject({
      issued: true,
      issuance: { couponCode: first.code, rewardValue: 10_000 },
    });
    expect(shop.calls).toHaveLength(2);
    const retry = shop.calls[1]!;
    expect(retry).toMatchObject({
      code: first.code,
      rewardValue: 10_000,
      currencyCode: "USD",
      minOrderCents: 20_000,
    });
    expect(formatMinorUnitAmount(retry.rewardValue, retry.currencyCode)).toBe("100.00");
    expect(formatMinorUnitAmount(retry.minOrderCents!, retry.currencyCode)).toBe("200.00");
  });
});
