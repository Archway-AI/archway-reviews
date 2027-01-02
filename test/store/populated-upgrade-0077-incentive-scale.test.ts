// Populated upgrade rehearsal for 0077: a database at 0076 holds incentive programs and pending
// coupon reservations that Studio saved in hundredths whatever the currency. After 0077 a USD
// program still issues the same coupon, while JPY and KWD amounts, which read 100 or 10 times too
// large or small in minor units, stay marked legacy_hundredths and issue nothing until the merchant
// saves the program again. Every currency Intl gives other than 2 decimals is caught.
import { randomSecret } from "@archwayai/host-kit/testing";
import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { AdminIncentiveProgramInput } from "../../apps/admin/src/client.ts";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { currencyMinorUnitDigits } from "../../src/domain/incentive-disclosure.ts";
import { renderStructuredIncentiveDisclosure } from "../../src/domain/incentive-disclosure.ts";
import { signAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import {
  createIncentiveService,
  createShopifyDiscountCouponProvider,
} from "../../src/service/incentives.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool, TestPool } from "../support/db.ts";
import { lead } from "../support/world.ts";

const MIGRATIONS_DIR = new URL("../../migrations/", import.meta.url);
const UPGRADE = "0077_incentive_minor_unit_scale.sql";
const clock = { now: () => new Date() };
const DAY = 86_400_000;
const adminSecret = randomSecret();
const runtimeEnv = {
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: "https://reviews.example.org",
  KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: randomSecret(),
  SENDER_HMAC_SECRET: randomSecret(),
  ADMIN_HMAC_SECRET: adminSecret,
  SHOPIFY_CLIENT_ID: "shopify-app-upg77",
  SHOPIFY_CLIENT_SECRET: randomSecret(),
};

/** A lead's signed admin request, as Studio's server sends it. */
function adminRequest(method: string, path: string, tenantId: string, body?: string) {
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = signAdminS2SRequest({
    secret: adminSecret,
    timestamp,
    method,
    pathnameAndQuery: path,
    rawBody: body ?? "",
    tenantId,
    actorId: lead.id,
    actorKind: "person",
    role: "lead",
  });
  return new Request(`${runtimeEnv.APP_BASE_URL}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-archway-timestamp": String(timestamp),
      "x-archway-tenant": tenantId,
      "x-archway-actor": lead.id,
      "x-archway-actor-kind": "person",
      "x-archway-role": "lead",
      "x-archway-admin-signature": signature,
    },
    ...(body === undefined ? {} : { body }),
  });
}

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

/** The scale a tenant's own app session reads. */
function scaleSeenBy(app: pg.Pool, tenantId: string) {
  return withTenantTransaction(
    app,
    tenantId,
    async (db) => (await db.query("select amount_unit_scale as scale from incentive_program")).rows,
  );
}

interface Store {
  readonly tenantId: string;
  readonly reviewId: string;
  readonly currencyCode: string;
}

describe("populated 0076 database upgrading through 0077 (incentive amount units)", () => {
  const adminUrl = inject("pgAdminUrl");
  const name = `upg77_${randomBytes(6).toString("hex")}`;
  let pool: pg.Pool;
  let app: pg.Pool | undefined;
  const usd: Store = { tenantId: randomUUID(), reviewId: randomUUID(), currencyCode: "USD" };
  const jpy: Store = { tenantId: randomUUID(), reviewId: randomUUID(), currencyCode: "JPY" };
  const kwd: Store = { tenantId: randomUUID(), reviewId: randomUUID(), currencyCode: "KWD" };
  const percent = { tenantId: randomUUID(), reviewId: randomUUID() };
  // ¥10.50 off over ¥20.50, saved in hundredths: no whole number of yen reads the same.
  const jpyFraction = { tenantId: randomUUID() };
  // One store per currency the runtime knows, each with a 1.00 amount off saved in hundredths.
  const sweep = Intl.supportedValuesOf("currency").map((currencyCode) => ({
    tenantId: randomUUID(),
    currencyCode,
  }));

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
       values ($1, $2, 'product', 'gid://shopify/Product/77', 'en', 'onsite', 'unsolicited',
               'unverified', 'none', 'published', 1, 1, 4, now(), now(), now(), now())`,
      [reviewId, tenantId],
    );
    await pool.query(
      `insert into review_revision (tenant_id, review_id, n, title, body, rating, body_hash, submitted_at)
       values ($1, $2, 1, 'Good', 'Does what it says.', 4, $3, now())`,
      [tenantId, reviewId, randomBytes(32).toString("hex")],
    );
  }

  /** The program and pending reservation a 0076-era store holds, amounts in hundredths. */
  async function seedProgramAndReservation(
    store: { readonly tenantId: string; readonly reviewId: string },
    reward: {
      readonly rewardType: "fixed_amount_off" | "percentage_off";
      readonly rewardValue: number;
      readonly currencyCode: string | null;
      readonly minOrderCents: number | null;
    },
  ) {
    await seedTenant(store.tenantId);
    await seedPublishedReview(store.tenantId, store.reviewId);
    await pool.query(
      `insert into incentive_program
         (tenant_id, enabled, reward_type, reward_value, currency_code, min_order_cents,
          code_prefix, expires_in_days, require_media, disclosure_text, updated_at)
       values ($1, true, $2, $3, $4, $5, 'THANKS', 30, false, $6, now())`,
      [
        store.tenantId,
        reward.rewardType,
        reward.rewardValue,
        reward.currencyCode,
        reward.minOrderCents,
        renderStructuredIncentiveDisclosure({ ...reward, presetId: "standard" }),
      ],
    );
    await pool.query(
      `insert into incentive_issuance
         (tenant_id, review_id, reward_type, reward_value, currency_code, coupon_code, provider,
          state, issued_at, expires_at)
       values ($1, $2, $3, $4, $5, $6, 'shopify', 'pending', $7, $8)`,
      [
        store.tenantId,
        store.reviewId,
        reward.rewardType,
        reward.rewardValue,
        reward.currencyCode,
        `THANKS-${randomBytes(4).toString("hex").toUpperCase()}`,
        new Date(Date.now() - 3_600_000),
        new Date(Date.now() + 30 * DAY),
      ],
    );
  }

  /** An incentive service on the app role whose Shopify shop uses `currencyCode`. */
  function shopify(currencyCode: string) {
    const discounts: Record<string, unknown>[] = [];
    let requests = 0;
    const provider = createShopifyDiscountCouponProvider({
      shopDomain: "rehearsal.myshopify.com",
      accessToken: "fixture",
      clock,
      fetchImpl: async (_, init) => {
        requests++;
        const body = JSON.parse(String(init?.body)) as {
          query: string;
          variables: { input?: Record<string, unknown> };
        };
        if (body.query.includes("ShopCurrency")) {
          return Response.json({ data: { shop: { currencyCode } } });
        }
        discounts.push(body.variables.input!);
        return Response.json({
          data: {
            discountCodeBasicCreate: {
              codeDiscountNode: { id: `gid://shopify/DiscountCodeNode/${requests}` },
              userErrors: [],
            },
          },
        });
      },
    });
    return {
      discounts,
      requests: () => requests,
      service: createIncentiveService({ pool: app!, clock, couponProvider: provider }),
    };
  }

  const scales = async (tenantId: string) =>
    (
      await pool.query<{ program: string; reservations: string[] }>(
        `select p.amount_unit_scale as program,
                array(select i.amount_unit_scale from incentive_issuance i
                      where i.tenant_id = p.tenant_id order by i.issued_at) as reservations
         from incentive_program p where p.tenant_id = $1`,
        [tenantId],
      )
    ).rows[0];

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${name}`);
    await admin.end();
    const url = new URL(adminUrl);
    url.pathname = `/${name}`;
    pool = new TestPool({ connectionString: url.toString(), max: 4 });

    // Stage 1: the production database at 0076.
    const historical = await applyMigrations(pool, (file) => file < UPGRADE);
    expect(historical.at(-1)).toBe("0076_oss_r6_lifecycle_hardening.sql");

    // Stage 2: rows 0076-era Studio saved. $5.00 is 500, ¥100.00 is 10000, KWD 100.00 is 10000.
    await seedProgramAndReservation(usd, {
      rewardType: "fixed_amount_off",
      rewardValue: 500,
      currencyCode: "USD",
      minOrderCents: 2500,
    });
    await seedProgramAndReservation(jpy, {
      rewardType: "fixed_amount_off",
      rewardValue: 10_000,
      currencyCode: "JPY",
      minOrderCents: 100_000,
    });
    await seedProgramAndReservation(kwd, {
      rewardType: "fixed_amount_off",
      rewardValue: 10_000,
      currencyCode: "KWD",
      minOrderCents: null,
    });
    await seedProgramAndReservation(percent, {
      rewardType: "percentage_off",
      rewardValue: 10,
      currencyCode: null,
      minOrderCents: 5000,
    });
    await seedTenant(jpyFraction.tenantId);
    await pool.query(
      `insert into incentive_program
         (tenant_id, enabled, reward_type, reward_value, currency_code, min_order_cents,
          code_prefix, expires_in_days, require_media, disclosure_text, updated_at)
       values ($1, true, 'fixed_amount_off', 1050, 'JPY', 2050, 'THANKS', 30, false,
               'Reviewer received a thank-you coupon after submitting an honest review (equal reward for all ratings).', now())`,
      [jpyFraction.tenantId],
    );
    for (const { tenantId, currencyCode } of sweep) {
      await seedTenant(tenantId);
      await pool.query(
        `insert into incentive_program
           (tenant_id, enabled, reward_type, reward_value, currency_code, code_prefix,
            expires_in_days, require_media, disclosure_text, updated_at)
         values ($1, false, 'fixed_amount_off', 100, $2, 'THANKS', 30, false,
                 'Reviewer received a thank-you coupon after submitting an honest review (equal reward for all ratings).', now())`,
        [tenantId, currencyCode],
      );
    }

    // Stage 3: the upgrade and the grant script a deploy runs after migrating.
    expect(await applyMigrations(pool, (file) => file === UPGRADE)).toEqual([UPGRADE]);
    // The migrations after it, so today's code finds the schema it reads.
    await applyMigrations(pool, (file) => file > UPGRADE);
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

  it("marks hundredths legacy exactly where they read differently in minor units", async () => {
    expect(await scales(usd.tenantId)).toEqual({
      program: "iso4217_minor",
      reservations: ["iso4217_minor"],
    });
    expect(await scales(percent.tenantId)).toEqual({
      program: "iso4217_minor",
      reservations: ["iso4217_minor"],
    });
    for (const store of [jpy, kwd]) {
      expect(await scales(store.tenantId), store.currencyCode).toEqual({
        program: "legacy_hundredths",
        reservations: ["legacy_hundredths"],
      });
    }
  });

  it("leaves no currency with other than 2 decimals marked as minor units", async () => {
    const { rows } = await pool.query<{ currency: string; scale: string }>(
      `select currency_code as currency, amount_unit_scale as scale
       from incentive_program where tenant_id = any($1::uuid[])`,
      [sweep.map((store) => store.tenantId)],
    );
    expect(rows).toHaveLength(sweep.length);
    const wrong = rows.filter(
      ({ currency, scale }) =>
        (currencyMinorUnitDigits(currency) !== 2) !== (scale === "legacy_hundredths"),
    );
    expect(wrong).toEqual([]);
    expect(rows.filter((row) => row.scale === "legacy_hundredths").length).toBeGreaterThan(30);
  });

  it("saves every new program and reservation in minor units", async () => {
    const { rows } = await pool.query<{ table: string; fallback: string }>(
      `select table_name as table, column_default as fallback from information_schema.columns
       where table_schema = 'public' and column_name = 'amount_unit_scale' order by 1`,
    );
    expect(rows).toEqual([
      { table: "incentive_issuance", fallback: "'iso4217_minor'::text" },
      { table: "incentive_program", fallback: "'iso4217_minor'::text" },
    ]);
  });

  // 0078 guesses no minimum for a reservation made before it, so the USD one, whose amounts read
  // the same in minor units, still waits for a person before any coupon is made.
  it("creates no coupon from the pre-0078 USD reservation, whose minimum was never recorded", async () => {
    const shop = shopify("USD");
    await expect(shop.service.issueForReview(usd.tenantId, usd.reviewId)).rejects.toMatchObject({
      code: "command_conflict",
      detail: { reason: "reservation_terms_incomplete" },
    });
    expect(shop.requests()).toBe(0);
  });

  it("issues a new USD reservation from the upgraded program as $5.00 off with its $25.00 minimum", async () => {
    const reviewId = randomUUID();
    await seedPublishedReview(usd.tenantId, reviewId);
    const shop = shopify("USD");
    const result = await shop.service.issueForReview(usd.tenantId, reviewId);
    expect(result).toMatchObject({ issued: true, alreadyIssued: false });
    expect(shop.discounts).toHaveLength(1);
    expect(shop.discounts[0]).toMatchObject({
      customerGets: { value: { discountAmount: { amount: "5.00" } } },
      minimumRequirement: { subtotal: { greaterThanOrEqualToSubtotal: "25.00" } },
    });
  });

  it.each([
    ["JPY", jpy],
    ["KWD", kwd],
  ] as const)(
    "refuses the %s reservation before any Shopify call and leaves it pending",
    async (currencyCode, store) => {
      const shop = shopify(currencyCode);
      await expect(
        shop.service.issueForReview(store.tenantId, store.reviewId),
      ).rejects.toMatchObject({
        code: "command_conflict",
        detail: { reason: "legacy_currency_amount_reconciliation_required", currencyCode },
      });
      expect(shop.requests()).toBe(0);
      const { rows } = await pool.query(
        `select state, external_discount_id, unresolved_creates::int as unresolved
         from incentive_issuance where tenant_id = $1 and review_id = $2`,
        [store.tenantId, store.reviewId],
      );
      expect(rows).toEqual([{ state: "pending", external_discount_id: null, unresolved: 0 }]);
    },
  );

  it("refuses a new KWD reservation from the legacy program, reserving nothing", async () => {
    const reviewId = randomUUID();
    await seedPublishedReview(kwd.tenantId, reviewId);
    const shop = shopify("KWD");
    await expect(shop.service.issueForReview(kwd.tenantId, reviewId)).rejects.toMatchObject({
      detail: { reason: "legacy_currency_amount_reconciliation_required" },
    });
    expect(shop.requests()).toBe(0);
    const { rows } = await pool.query(
      "select 1 from incentive_issuance where tenant_id = $1 and review_id = $2",
      [kwd.tenantId, reviewId],
    );
    expect(rows).toEqual([]);
  });

  it("issues exact yen once the merchant saves the JPY program again in minor units", async () => {
    const shop = shopify("JPY");
    const saved = await shop.service.upsertProgram(
      jpy.tenantId,
      {
        enabled: true,
        rewardType: "fixed_amount_off",
        rewardValue: 100,
        currencyCode: "JPY",
        minOrderCents: 1000,
        codePrefix: "THANKS",
        expiresInDays: 30,
        requireMedia: false,
        disclosurePresetId: "standard",
      },
      lead,
    );
    expect(saved).toMatchObject({
      rewardValue: 100,
      amountUnitScale: "iso4217_minor",
      disclosureText: expect.stringContaining("¥100 off"),
    });
    expect((await scales(jpy.tenantId))?.program).toBe("iso4217_minor");

    const reviewId = randomUUID();
    await seedPublishedReview(jpy.tenantId, reviewId);
    expect(await shop.service.issueForReview(jpy.tenantId, reviewId)).toMatchObject({
      issued: true,
      issuance: { rewardValue: 100, currencyCode: "JPY", amountUnitScale: "iso4217_minor" },
    });
    expect(shop.discounts).toEqual([
      expect.objectContaining({
        customerGets: expect.objectContaining({
          value: { discountAmount: { amount: "100", appliesOnEachItem: false } },
        }),
        minimumRequirement: { subtotal: { greaterThanOrEqualToSubtotal: "1000" } },
      }),
    ]);
    // The reservation made from the old amounts still waits: it holds ¥10,000 in minor units.
    await expect(shop.service.issueForReview(jpy.tenantId, jpy.reviewId)).rejects.toMatchObject({
      detail: { reason: "legacy_currency_amount_reconciliation_required" },
    });
    expect(shop.discounts).toHaveLength(1);
  });

  it("lets Studio turn off a fractional JPY program over HTTP, keeping its hundredths (R39 P2-02)", async () => {
    const deps = composeReviewsApp(app!, parseRuntimeConfig(runtimeEnv), clock, {
      confirmOrderOwnership: async () => true,
    });
    const handler = createReviewsAppHandler(deps);
    const path = "/v1/admin/incentives/program";
    const read = await handler(adminRequest("GET", path, jpyFraction.tenantId));
    expect(read.status).toBe(200);
    const program = (await read.json()) as AdminIncentiveProgramInput & {
      readonly amountUnitScale: string;
    };
    expect(program).toMatchObject({
      enabled: true,
      rewardValue: 1050,
      minOrderCents: 2050,
      amountUnitScale: "legacy_hundredths",
    });
    const stored: AdminIncentiveProgramInput = {
      enabled: program.enabled,
      rewardType: program.rewardType,
      rewardValue: program.rewardValue,
      currencyCode: program.currencyCode,
      minOrderCents: program.minOrderCents,
      codePrefix: program.codePrefix,
      expiresInDays: program.expiresInDays,
      requireMedia: program.requireMedia,
      disclosureText: program.disclosureText,
    };
    // What Studio sends to turn it off: the stored amounts, switched off. ¥10.50 has no yen
    // reading, and apps/admin/test/w2c-loyalty-incentive.test.tsx proves Studio sends this payload.
    const payload = { ...stored, enabled: false };
    const body = JSON.stringify(payload);

    const res = await handler(adminRequest("PUT", path, jpyFraction.tenantId, body));
    expect(res.status, await res.clone().text()).toBe(200);
    const row = async () =>
      (
        await pool.query(
          `select enabled, amount_unit_scale, reward_value, min_order_cents
           from incentive_program where tenant_id = $1`,
          [jpyFraction.tenantId],
        )
      ).rows[0];
    expect(await row()).toEqual({
      enabled: false,
      amount_unit_scale: "legacy_hundredths",
      reward_value: 1050,
      min_order_cents: 2050,
    });

    // A new amount is entered in yen, so it is saved in minor units even while off.
    const confirmed = JSON.stringify({ ...payload, rewardValue: 11, minOrderCents: 21 });
    const resaved = await handler(adminRequest("PUT", path, jpyFraction.tenantId, confirmed));
    expect(resaved.status, await resaved.clone().text()).toBe(200);
    expect(await row()).toEqual({
      enabled: false,
      amount_unit_scale: "iso4217_minor",
      reward_value: 11,
      min_order_cents: 21,
    });
  });

  it("lets reviews_app read the scale only inside its tenant", async () => {
    expect(await scaleSeenBy(app!, kwd.tenantId)).toEqual([{ scale: "legacy_hundredths" }]);
    expect(await scaleSeenBy(app!, usd.tenantId)).toEqual([{ scale: "iso4217_minor" }]);
  });
});
