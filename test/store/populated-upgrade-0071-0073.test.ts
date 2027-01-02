// Populated upgrade rehearsal: a store database at migration 0070 with live and erased reviews,
// request orders, video media, Q&A, product names and a re-moderation item upgrades through 0071,
// 0072, 0073, 0074, 0075 and 0076 with no error, adds no NOT VALID constraint, keeps every existing
// row, and serves the new features to the least-privilege reviews_app role under tenant scope. Rows
// written between 0074 and 0075 show what 0075 repairs, and rows written between 0075 and 0076 show
// what 0076 repairs.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { withTenantTransaction } from "../../src/store/db.ts";
import { migrate } from "../../src/store/migrate.ts";
import { reviewsAppPool, TestPool } from "../support/db.ts";

const MIGRATIONS_DIR = new URL("../../migrations/", import.meta.url);
const UPGRADE = [
  "0071_oss_ha_nonces_gdpr_video_qa.sql",
  "0072_oss_sms_source_and_bundle_mp4.sql",
  "0073_oss_r2_hardening.sql",
  "0074_oss_r4_gates.sql",
  "0075_oss_r5_hardening.sql",
  "0076_oss_r6_lifecycle_hardening.sql",
  "0077_incentive_minor_unit_scale.sql",
  "0078_incentive_issuance_min_order.sql",
  "0079_validate_incentive_issuance_min_order.sql",
  "0080_validate_incentive_minor_unit_scale.sql",
] as const;
const T0 = new Date("2026-05-01T12:00:00Z");

function insertPendingOrderEvent(db: pg.PoolClient, tenant: string, eventKey: string) {
  return db.query(
    `insert into pending_host_order_event (tenant_id, order_id, topic, event_key, payload_json, received_at)
     values ($1, 'order-2002', 'orders/fulfilled', $2, '{"id":2002}', $3)`,
    [tenant, eventKey, T0],
  );
}
const PRODUCT = "gid://shopify/Product/7001";

// Each seeded table, with the columns 0071..0076 add to it. A snapshot reads every row with those
// columns as JSON null, so it reads the same before they exist and after they are added empty.
const SEEDED_TABLES: Readonly<Record<string, readonly string[]>> = {
  tenant: [],
  host_install: ["storefront_config_digest", "token_exchange_error"],
  review: [],
  review_revision: [],
  review_request_order: [],
  review_media: ["mp4_url"],
  review_media_video_asset: ["mp4_next_attempt_at"],
  product_question: ["asker_email_ciphertext", "asker_email_key_id", "asker_email_expires_at"],
  product_answer: [],
  product_name: ["product_url"],
  import_batch: ["reconciliation_report"],
  remoderation_item: [
    "incoming_rating",
    "incoming_title",
    "incoming_body",
    "incoming_reply_body",
    "incoming_reply_public",
    "incoming_reply_posted_at",
    "resolution",
    "resolved_by",
    "expected_review_revision",
    "incoming_reply_permission",
    "target_reply_id",
    "target_reply_edited_at",
    "incoming_incentive_disclosed",
    "incoming_incentive_kind",
    "incoming_affiliation",
    "superseded_at",
    "superseded_by",
  ],
};
// Columns 0074 adds with a value for existing rows. A snapshot leaves them out; their own tests
// check the values.
const FILLED_BY_UPGRADE: Readonly<Record<string, readonly string[]>> = {
  host_install: ["authorized_at", "lead_user_ids"],
  remoderation_item: ["conflict_kind"],
};

/** Every seeded row outside `exceptTenant`, which holds the rows written after 0074. */
async function snapshot(pool: pg.Pool, exceptTenant: string): Promise<Record<string, unknown[]>> {
  const result: Record<string, unknown[]> = {};
  for (const [table, added] of Object.entries(SEEDED_TABLES)) {
    const { rows } = await pool.query<{ row: unknown }>(
      `select (to_jsonb(t) - $1::text[] - $2::text[])
                || coalesce((select jsonb_object_agg(k, to_jsonb(t) -> k) from unnest($1::text[]) k),
                            '{}') as row
       from public.${table} t
       where coalesce(to_jsonb(t) ->> 'tenant_id', to_jsonb(t) ->> 'id') <> $3
       order by 1`,
      [added, FILLED_BY_UPGRADE[table] ?? [], exceptTenant],
    );
    result[table] = rows.map(({ row }) => row);
  }
  return result;
}

// The SHA-256 of each file applyMigrations ran, as it read the file.
const appliedSha256 = new Map<string, string>();

/**
 * Applies the migration files `include` selects, in name order, each in its own transaction and
 * recorded in `schema_migrations`, as `migrate` does. Returns the applied names.
 */
async function applyMigrations(
  pool: pg.Pool,
  include: (file: string) => boolean,
): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query(
      "create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())",
    );
    for (const file of readdirSync(MIGRATIONS_DIR)
      .filter((name) => name.endsWith(".sql") && name !== "schema.sql" && include(name))
      .toSorted()) {
      const sql = readFileSync(new URL(file, MIGRATIONS_DIR), "utf8");
      appliedSha256.set(file, createHash("sha256").update(sql, "utf8").digest("hex"));
      await client.query("begin");
      try {
        await client.query(sql);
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

async function notValidConstraints(pool: pg.Pool): Promise<string[]> {
  const { rows } = await pool.query<{ name: string }>(
    `select c.conrelid::regclass::text || '.' || c.conname as name
     from pg_constraint c join pg_namespace n on n.oid = c.connamespace
     where n.nspname = 'public' and not c.convalidated
     order by 1`,
  );
  return rows.map((row) => row.name);
}

describe("populated 0070 database upgrading through 0071, 0072, 0073, 0074, 0075 and 0076", () => {
  const adminUrl = inject("pgAdminUrl");
  const name = `upg_${randomBytes(6).toString("hex")}`;
  let pool: pg.Pool;
  let app: pg.Pool | undefined;
  let before: Record<string, unknown[]>;
  let notValidAt0070: string[];
  const tenantId = randomUUID();
  // A second store whose install was never authorized: it holds no granted scopes.
  const pendingTenantId = randomUUID();
  const publishedId = randomUUID();
  const erasedId = randomUUID();
  const videoId = randomUUID();
  const imageId = randomUUID();
  const questionId = randomUUID();
  const batchId = randomUUID();
  const remoderationId = randomUUID();
  // A store written by 0074-era code: erased reviews that kept re-moderation items with their
  // incoming text, and a live review with two open items.
  const lateTenantId = randomUUID();
  const scrubbedId = randomUUID();
  const erasedUnscrubbedId = randomUUID();
  const liveId = randomUUID();
  const olderOpenId = randomUUID();
  const newerOpenId = randomUUID();
  const liveResolvedId = randomUUID();
  const SECRET = "leftover-pii";

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${name}`);
    await admin.end();
    const url = new URL(adminUrl);
    url.pathname = `/${name}`;
    pool = new TestPool({ connectionString: url.toString(), max: 4 });

    // Stage 1: the production database as it stands at 0070, with its app role granted.
    const historical = await applyMigrations(pool, (file) => file < UPGRADE[0]);
    expect(historical.at(-1)).toBe("0070_retire_legacy_guc_reader.sql");
    await (await reviewsAppPool(pool)).end();

    // Stage 2: one store's populated rows, written the way 0070-era code left them.
    await pool.query(
      `insert into tenant (id, host, shop_key, public_key, created_at)
       values ($1, 'shopify', 'upgrade-0073.myshopify.com', 'pk_upgrade_0073', $2)`,
      [tenantId, T0],
    );
    await pool.query(
      `insert into host_install
         (tenant_id, host, shop_domain, install_state, scopes, installed_at, updated_at)
       values ($1, 'shopify', 'upgrade-0073.myshopify.com', 'installed',
               '{read_orders,write_products}', $2, $2)`,
      [tenantId, T0],
    );
    await pool.query(
      `insert into tenant (id, host, shop_key, public_key, created_at)
       values ($1, 'shopify', 'pending-0074.myshopify.com', 'pk_pending_0074', $2)`,
      [pendingTenantId, T0],
    );
    await pool.query(
      `insert into host_install
         (tenant_id, host, shop_domain, install_state, scopes, installed_at, updated_at)
       values ($1, 'shopify', 'pending-0074.myshopify.com', 'installed', '{}', $2, $2)`,
      [pendingTenantId, T0],
    );
    await pool.query(
      `insert into review_request_order
         (tenant_id, order_id, customer_id, email_hmac, email_key_id, author_display_name,
          has_marketing_consent, fulfilled_at, delivered_at, items, created_at, updated_at)
       values ($1, 'order-1001', 'customer-42', $2, 'k1', 'Rae P.', true, $3, $3,
               $4::jsonb, $3, $3)`,
      [
        tenantId,
        randomBytes(32).toString("hex"),
        T0,
        JSON.stringify([{ productId: PRODUCT, lineItemId: "line-1", title: "Trail Pack" }]),
      ],
    );
    await pool.query(
      `insert into review
         (id, tenant_id, subject_kind, product_id, author_customer_id, author_display_name,
          author_email_hmac, author_email_key_id, order_id, line_item_id, language, source,
          collection_method, app_verification_status, verification_method, verified_at, state,
          current_revision, published_revision, published_rating, submitted_at, published_at,
          created_at, updated_at)
       values ($1, $2, 'product', $3, 'customer-42', 'Rae P.', $4, 'k1', 'order-1001', 'line-1',
               'en', 'request_email', 'post_fulfillment', 'verified_buyer', 'order_match', $5,
               'published', 1, 1, 5, $5, $5, $5, $5)`,
      [publishedId, tenantId, PRODUCT, randomBytes(32).toString("hex"), T0],
    );
    await pool.query(
      `insert into review_revision (tenant_id, review_id, n, title, body, rating, body_hash, submitted_at)
       values ($1, $2, 1, 'Carries everything', 'Sturdy straps and dry inside after rain.', 5, $3, $4)`,
      [tenantId, publishedId, randomBytes(32).toString("hex"), T0],
    );
    // An erased review is a scrubbed tombstone whose revision keeps no content.
    await pool.query(
      `insert into review
         (id, tenant_id, subject_kind, product_id, language, source, collection_method,
          app_verification_status, verification_method, state, current_revision, submitted_at,
          erased_at, scrubbed_at, created_at, updated_at)
       values ($1, $2, 'product', $3, 'en', 'onsite', 'unsolicited', 'unverified', 'none',
               'erased', 1, $4, $4, $4, $4, $4)`,
      [erasedId, tenantId, PRODUCT, T0],
    );
    await pool.query(
      `insert into review_revision (tenant_id, review_id, n, submitted_at, erased_at)
       values ($1, $2, 1, $3, $3)`,
      [tenantId, erasedId, T0],
    );
    await pool.query(
      `insert into review_media (id, tenant_id, review_id, kind, storage_key, status, width, height)
       values ($1, $3, $4, 'video', 'media/upgrade/video.mov', 'published', 1080, 1920),
              ($2, $3, $4, 'image', 'media/upgrade/photo.jpg', 'published', 1200, 900)`,
      [videoId, imageId, tenantId, publishedId],
    );
    await pool.query(
      `insert into review_media_video_asset
         (media_id, tenant_id, review_id, provider, external_asset_id, status, playback_url,
          poster_url, duration_ms, created_at, updated_at)
       values ($1, $2, $3, 'mux', 'asset-upgrade-1', 'ready',
               'https://stream.example.test/asset-upgrade-1.m3u8',
               'https://image.example.test/asset-upgrade-1.jpg', 12000, $4, $4)`,
      [videoId, tenantId, publishedId, T0],
    );
    await pool.query(
      `insert into product_question
         (id, tenant_id, product_id, author_display_name, author_email_hmac, author_email_key_id,
          body, state, submitted_at, published_at)
       values ($1, $2, $3, 'Sam', $4, 'k1', 'Does it fit a 15 inch laptop?', 'published', $5, $5)`,
      [questionId, tenantId, PRODUCT, randomBytes(32).toString("hex"), T0],
    );
    await pool.query(
      `insert into product_answer
         (tenant_id, question_id, author_kind, author_id, author_display_name, body, state, created_at)
       values ($1, $2, 'merchant', 'staff-1', 'Trail Co', 'Yes, up to 16 inches.', 'published', $3)`,
      [tenantId, questionId, T0],
    );
    await pool.query(
      `insert into product_name (tenant_id, product_id, name, named_at) values ($1, $2, 'Trail Pack', $3)`,
      [tenantId, PRODUCT, T0],
    );
    await pool.query(
      `insert into import_batch (id, tenant_id, source, file_hash, status, created_at, finished_at)
       values ($1, $2, 'judgeme_csv', 'hash-upgrade-0074', 'completed', $3, $3)`,
      [batchId, tenantId, T0],
    );
    await pool.query(
      `insert into remoderation_item
         (id, tenant_id, review_id, import_batch_id, source_status_before, source_status_after,
          created_at)
       values ($1, $2, $3, $4, 'published', 'hidden', $5)`,
      [remoderationId, tenantId, publishedId, batchId, T0],
    );
    before = await snapshot(pool, lateTenantId);
    notValidAt0070 = await notValidConstraints(pool);

    // Stage 3: the upgrade through 0074, rows 0074-era code wrote, then 0075, rows 0075-era code
    // wrote, then 0076 and the grant script a deploy runs after migrating.
    const upgraded = await applyMigrations(
      pool,
      (file) => (UPGRADE as readonly string[]).includes(file) && file < "0075",
    );
    await seed0074Leftovers(pool);
    upgraded.push(...(await applyMigrations(pool, (file) => file.startsWith("0075_"))));
    await seed0075FlowDeliveries(pool);
    upgraded.push(...(await applyMigrations(pool, (file) => file.startsWith("0076_"))));
    upgraded.push(...(await applyMigrations(pool, (file) => file.startsWith("0077_"))));
    upgraded.push(...(await applyMigrations(pool, (file) => file.startsWith("0078_"))));
    upgraded.push(...(await applyMigrations(pool, (file) => file.startsWith("0079_"))));
    upgraded.push(...(await applyMigrations(pool, (file) => file.startsWith("0080_"))));
    expect(upgraded).toEqual(UPGRADE);
    app = await reviewsAppPool(pool);
  }, 300_000);

  async function seed0074Leftovers(db: pg.Pool) {
    await db.query(
      `insert into tenant (id, host, shop_key, public_key, created_at)
       values ($1, 'shopify', 'late-0075.myshopify.com', 'pk_late_0075', $2)`,
      [lateTenantId, T0],
    );
    await db.query(
      `insert into review
         (id, tenant_id, subject_kind, product_id, language, source, collection_method,
          app_verification_status, verification_method, state, current_revision, submitted_at,
          erased_at, scrubbed_at, created_at, updated_at)
       values ($1, $3, 'product', $4, 'en', 'onsite', 'unsolicited', 'unverified', 'none',
               'erased', 1, $5, $5, $5, $5, $5),
              ($2, $3, 'product', $4, 'en', 'onsite', 'unsolicited', 'unverified', 'none',
               'erased', 1, $5, $5, null, $5, $5)`,
      [scrubbedId, erasedUnscrubbedId, lateTenantId, PRODUCT, T0],
    );
    await db.query(
      `insert into review
         (id, tenant_id, subject_kind, product_id, language, source, collection_method,
          app_verification_status, verification_method, state, current_revision,
          published_revision, published_rating, submitted_at, published_at, created_at, updated_at)
       values ($1, $2, 'product', $3, 'en', 'onsite', 'unsolicited', 'unverified', 'none',
               'published', 1, 1, 4, $4, $4, $4, $4)`,
      [liveId, lateTenantId, PRODUCT, T0],
    );
    await db.query(
      `insert into review_revision (tenant_id, review_id, n, title, body, rating, body_hash, submitted_at)
       values ($1, $2, 1, 'Fine', 'Does the job.', 4, $3, $4)`,
      [lateTenantId, liveId, randomBytes(32).toString("hex"), T0],
    );
    const lateBatchId = randomUUID();
    await db.query(
      `insert into import_batch (id, tenant_id, source, file_hash, status, created_at, finished_at)
       values ($1, $2, 'judgeme_csv', 'hash-late-0075', 'completed', $3, $3)`,
      [lateBatchId, lateTenantId, T0],
    );
    const item = (id: string, reviewId: string, minutes: number, resolved: boolean) =>
      db.query(
        `insert into remoderation_item
           (id, tenant_id, review_id, import_batch_id, source_status_before, source_status_after,
            created_at, resolved_at, conflict_kind, incoming_rating, incoming_title, incoming_body,
            incoming_reply_body, incoming_reply_public, incoming_reply_posted_at)
         values ($1, $2, $3, $4, 'published', 'published', $5, $6, 'multiple', 2,
                 $7 || ' title', $7 || ' body', $7 || ' reply', true, $5)`,
        [
          id,
          lateTenantId,
          reviewId,
          lateBatchId,
          new Date(T0.getTime() + minutes * 60_000),
          resolved ? T0 : null,
          SECRET,
        ],
      );
    await item(randomUUID(), scrubbedId, 1, false);
    await item(randomUUID(), scrubbedId, 2, true);
    await item(randomUUID(), erasedUnscrubbedId, 3, false);
    await item(liveResolvedId, liveId, 1, true);
    await item(olderOpenId, liveId, 2, false);
    await item(newerOpenId, liveId, 3, false);
  }

  // Flow deliveries 0075-era code queued with no links: two on erased reviews, one on the live
  // review, one checkout conversion naming an order, and one with a malformed review id.
  async function seed0075FlowDeliveries(db: pg.Pool) {
    const deliveries: Array<[string, string, Record<string, unknown>]> = [
      ["evt-erased-scrubbed", "review-published", { "Review ID": scrubbedId, customer_id: 4201 }],
      [
        "evt-erased-unscrubbed",
        "review-submitted",
        { "Review ID": erasedUnscrubbedId, customer_id: 4202 },
      ],
      [
        "evt-live",
        "review-published",
        { "Review ID": liveId, customer_id: 4242, product_id: 7001 },
      ],
      ["evt-order", "checkout-experiment-converted", { order_id: 5005, "Experiment key": "cta" }],
      ["evt-malformed", "review-submitted", { "Review ID": "not-a-uuid", customer_id: "" }],
    ];
    for (const [eventId, handle, payload] of deliveries)
      await db.query(
        `insert into shopify_flow_delivery (tenant_id, event_id, handle, payload_json, created_at)
         values ($1, $2, $3, $4::jsonb, $5)`,
        [lateTenantId, eventId, handle, JSON.stringify(payload), T0],
      );
  }

  afterAll(async () => {
    await app?.end();
    await pool?.end();
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`drop database if exists ${name} with (force)`);
    await admin.end();
  });

  const scoped = <T>(fn: (db: pg.PoolClient) => Promise<T>) =>
    withTenantTransaction(app!, tenantId, fn);
  const late = <T>(fn: (db: pg.PoolClient) => Promise<T>) =>
    withTenantTransaction(app!, lateTenantId, fn);

  it("records every upgrade migration after 0070", async () => {
    const { rows } = await pool.query<{ name: string }>(
      "select name from schema_migrations order by name desc limit $1",
      [UPGRADE.length + 1],
    );
    expect(rows.map((row) => row.name).toReversed()).toEqual([
      "0070_retire_legacy_guc_reader.sql",
      ...UPGRADE,
    ]);
  });

  it("validates the 0071, 0072 and 0074 checks and leaves no NOT VALID constraint of its own", async () => {
    const checks = await pool.query(
      `select conname, convalidated from pg_constraint where conname = any($1) order by conname`,
      [
        [
          "product_answer_author_kind_check",
          "product_question_asker_email_key",
          "remoderation_item_conflict_kind_check",
          "remoderation_item_incoming_rating_check",
          "remoderation_item_resolution_check",
        ],
      ],
    );
    expect(checks.rows).toEqual([
      { conname: "product_answer_author_kind_check", convalidated: true },
      { conname: "product_question_asker_email_key", convalidated: true },
      { conname: "remoderation_item_conflict_kind_check", convalidated: true },
      { conname: "remoderation_item_incoming_rating_check", convalidated: true },
      { conname: "remoderation_item_resolution_check", convalidated: true },
    ]);
    // Frozen migrations 0029, 0041 and 0063 add these three NOT VALID and nothing validates them
    // yet. They are NOT VALID at 0070 already; the upgrade must not add to them.
    expect(notValidAt0070).toEqual([
      "incentive_issuance.incentive_issuance_unresolved_creates_nonnegative",
      "review.review_author_display_name_len",
      "review.review_language_iso639_1",
    ]);
    expect(await notValidConstraints(pool)).toEqual(notValidAt0070);
  });

  it("keeps every pre-existing row unchanged, with the added columns empty", async () => {
    for (const [table, rows] of Object.entries(before))
      expect(rows.length, table).toBeGreaterThan(0);
    expect(await snapshot(pool, lateTenantId)).toEqual(before);
  });

  it("runs the app as a role that is neither superuser nor RLS-bypassing", async () => {
    const { rows } = await app!.query(
      `select current_user as role, r.rolsuper, r.rolbypassrls
       from pg_roles r where r.rolname = current_user`,
    );
    expect(rows).toEqual([{ role: "reviews_app", rolsuper: false, rolbypassrls: false }]);
  });

  it("claims a replay nonce once through claim_api_replay_nonce", async () => {
    const hash = randomBytes(32);
    const claim = async () =>
      (
        await scoped((db) =>
          db.query<{ ok: boolean }>(
            "select public.claim_api_replay_nonce('upgrade', $1, $2, $3) as ok",
            [hash, new Date(T0.getTime() + 60_000), T0],
          ),
        )
      ).rows[0]!.ok;
    expect(await claim()).toBe(true);
    expect(await claim()).toBe(false);
  });

  it("stores a customer data request export naming its customer", async () => {
    const id = randomUUID();
    const emailHmac = randomBytes(32);
    const rows = await scoped(async (db) => {
      await db.query(
        `insert into customer_data_request_export
           (id, tenant_id, shopify_data_request_id, payload_json, review_count, question_count,
            customer_id, email_hmac, expires_at)
         values ($1, $2, 'dr-1', '{"reviews":[]}', 1, 1, 'customer-42', $3, $4)`,
        [id, tenantId, emailHmac, new Date(T0.getTime() + 86_400_000)],
      );
      return (
        await db.query(
          "select id, customer_id, email_hmac, review_count from customer_data_request_export",
        )
      ).rows;
    });
    expect(rows).toEqual([
      { id, customer_id: "customer-42", email_hmac: emailHmac, review_count: 1 },
    ]);
  });

  it("issues an on-site verification for the pre-existing published review", async () => {
    const tokenHash = randomBytes(32);
    const hmacs = [randomBytes(32).toString("hex"), randomBytes(32).toString("hex")];
    const rows = await scoped(async (db) => {
      await db.query(
        `insert into review_onsite_verification
           (id, tenant_id, review_id, token_hash, email_hmac, email_hmacs, expires_at)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [randomUUID(), tenantId, publishedId, tokenHash, randomBytes(32), hmacs, T0],
      );
      return (await db.query("select review_id, email_hmacs from review_onsite_verification")).rows;
    });
    expect(rows).toEqual([{ review_id: publishedId, email_hmacs: hmacs }]);
    const lookup = await app!.query<{ tenant: string }>(
      "select public.lookup_onsite_verification_tenant($1) as tenant",
      [tokenHash],
    );
    expect(lookup.rows).toEqual([{ tenant: tenantId }]);
  });

  it("stores the tenant's SMS credential", async () => {
    const rows = await scoped(async (db) => {
      await db.query(
        `insert into tenant_sms_credential
           (tenant_id, provider, account_sid, auth_token_ciphertext, auth_token_key_id, sender_numbers)
         values ($1, 'twilio', 'AC-upgrade', $2, 'k1', '{+15550100}')`,
        [tenantId, randomBytes(48)],
      );
      return (
        await db.query(
          "select provider, auth_token_key_id, sender_numbers from tenant_sms_credential",
        )
      ).rows;
    });
    expect(rows).toEqual([
      { provider: "twilio", auth_token_key_id: "k1", sender_numbers: ["+15550100"] },
    ]);
  });

  it("accepts a review collected through an SMS request link", async () => {
    const id = randomUUID();
    const rows = await scoped(async (db) => {
      await db.query(
        `insert into review
           (id, tenant_id, subject_kind, product_id, language, source, collection_method,
            app_verification_status, verification_method, state, current_revision, submitted_at,
            created_at, updated_at)
         values ($1, $2, 'product', $3, 'en', 'request_sms', 'post_fulfillment', 'unverified',
                 'signed_link', 'pending', 1, $4, $4, $4)`,
        [id, tenantId, PRODUCT, T0],
      );
      return (await db.query("select source from review where id = $1", [id])).rows;
    });
    expect(rows).toEqual([{ source: "request_sms" }]);
  });

  it("accepts a community answer beside the pre-existing merchant answer", async () => {
    const rows = await scoped(async (db) => {
      await db.query(
        `insert into product_answer
           (tenant_id, question_id, author_kind, author_display_name, body, state, created_at)
         values ($1, $2, 'community', 'Jo', 'Mine fits a 15 inch one.', 'published', $3)`,
        [tenantId, questionId, T0],
      );
      return (
        await db.query(
          "select author_kind from product_answer where question_id = $1 order by author_kind",
          [questionId],
        )
      ).rows;
    });
    expect(rows).toEqual([{ author_kind: "community" }, { author_kind: "merchant" }]);
  });

  it("returns the pre-existing video's MP4 URL from fetch_product_page_bundle once it is set", async () => {
    const mp4Url = "https://stream.example.test/asset-upgrade-1/high.mp4";
    const bundle = async () =>
      (
        await scoped((db) =>
          db.query<{ reviews: Array<{ id: string; media: Array<Record<string, unknown>> }> }>(
            "select reviews from public.fetch_product_page_bundle($1, $2, null, null, 10, null)",
            [tenantId, PRODUCT],
          ),
        )
      ).rows[0]!.reviews;

    const first = await bundle();
    expect(first.map((review) => review.id)).toEqual([publishedId]);
    const video = () => first[0]!.media.find((media) => media.id === videoId);
    expect(video()).toMatchObject({ kind: "video", playbackUrl: expect.any(String) });
    expect(video()).not.toHaveProperty("mp4Url");

    await scoped((db) =>
      db.query("update review_media set mp4_url = $2 where id = $1", [videoId, mp4Url]),
    );
    const [review] = await bundle();
    expect(review!.media.find((media) => media.id === videoId)).toMatchObject({
      kind: "video",
      mp4Url,
    });
    expect(review!.media.find((media) => media.id === imageId)).not.toHaveProperty("mp4Url");
  });

  it("records the storefront config digest on the pre-existing install", async () => {
    const rows = await scoped(async (db) => {
      const unset = (await db.query("select storefront_config_digest from host_install")).rows;
      await db.query("update host_install set storefront_config_digest = 'sha256:abc123'");
      return [
        ...unset,
        ...(await db.query("select storefront_config_digest from host_install")).rows,
      ];
    });
    expect(rows).toEqual([
      { storefront_config_digest: null },
      { storefront_config_digest: "sha256:abc123" },
    ]);
  });

  it("marks the pre-existing install with granted scopes authorized, and leaves the other unauthorized", async () => {
    const { rows } = await pool.query(
      `select shop_domain, authorized_at, token_exchange_error, lead_user_ids
       from host_install order by shop_domain`,
    );
    expect(rows).toEqual([
      {
        shop_domain: "pending-0074.myshopify.com",
        authorized_at: null,
        token_exchange_error: null,
        lead_user_ids: [],
      },
      {
        shop_domain: "upgrade-0073.myshopify.com",
        authorized_at: T0,
        token_exchange_error: null,
        lead_user_ids: [],
      },
    ]);
  });

  it("reads the pre-existing re-moderation item as a status conflict and refuses bad incoming values", async () => {
    const rows = await scoped(
      async (db) =>
        (await db.query("select id, conflict_kind, resolution from remoderation_item")).rows,
    );
    expect(rows).toEqual([{ id: remoderationId, conflict_kind: "status", resolution: null }]);
    for (const [column, value, constraint] of [
      ["incoming_rating", 6, "remoderation_item_incoming_rating_check"],
      ["conflict_kind", "title", "remoderation_item_conflict_kind_check"],
      ["resolution", "delete", "remoderation_item_resolution_check"],
    ] as const) {
      await expect(
        scoped((db) =>
          db.query(`update remoderation_item set ${column} = $2 where id = $1`, [
            remoderationId,
            value,
          ]),
        ),
      ).rejects.toMatchObject({ constraint });
    }
    const resolved = await scoped(async (db) => {
      await db.query(
        `update remoderation_item
            set conflict_kind = 'multiple', incoming_rating = 4, incoming_title = 'Still good',
                resolution = 'accept_incoming', resolved_by = 'staff-1', resolved_at = $2
          where id = $1`,
        [remoderationId, T0],
      );
      return (
        await db.query(
          "select conflict_kind, incoming_rating, resolution from remoderation_item where id = $1",
          [remoderationId],
        )
      ).rows;
    });
    expect(resolved).toEqual([
      { conflict_kind: "multiple", incoming_rating: 4, resolution: "accept_incoming" },
    ]);
  });

  it("keeps buffered order webhooks inside their tenant under FORCE row level security", async () => {
    const forced = await pool.query(
      `select relrowsecurity, relforcerowsecurity from pg_class
       where oid = 'public.pending_host_order_event'::regclass`,
    );
    expect(forced.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);

    await scoped((db) => insertPendingOrderEvent(db, tenantId, "evt-1"));
    // The same event delivered twice is one row.
    await expect(
      scoped((db) => insertPendingOrderEvent(db, tenantId, "evt-1")),
    ).rejects.toMatchObject({
      code: "23505",
    });
    // Writing another store's row is refused by the policy.
    await expect(
      scoped((db) => insertPendingOrderEvent(db, pendingTenantId, "evt-2")),
    ).rejects.toMatchObject({
      code: "42501",
    });

    const visible = (tenant: string) =>
      withTenantTransaction(
        app!,
        tenant,
        async (db) =>
          (await db.query("select order_id, topic, attempts from pending_host_order_event")).rows,
      );
    expect(await visible(tenantId)).toEqual([
      { order_id: "order-2002", topic: "orders/fulfilled", attempts: 0 },
    ]);
    expect(await visible(pendingTenantId)).toEqual([]);
    expect(
      (await app!.query("select count(*)::int as n from pending_host_order_event")).rows,
    ).toEqual([{ n: 0 }]);
  });

  const lateItems = async () =>
    (
      await pool.query(
        `select id, review_id, resolved_at is not null as resolved,
                superseded_at is not null as superseded, superseded_by, incoming_body
         from remoderation_item where tenant_id = $1 order by created_at, id`,
        [lateTenantId],
      )
    ).rows;

  it("deletes every re-moderation item left on an erased review and keeps the live review's items", async () => {
    expect(await lateItems()).toEqual([
      expect.objectContaining({ id: liveResolvedId, resolved: true, superseded: false }),
      expect.objectContaining({ id: olderOpenId, resolved: false, superseded: true }),
      expect.objectContaining({ id: newerOpenId, resolved: false, superseded: false }),
    ]);
    const leftovers = await pool.query(
      `select count(*)::int as n from remoderation_item
       where review_id = any($1) or (incoming_title like $2 and review_id <> $3)`,
      [[scrubbedId, erasedUnscrubbedId], `${SECRET}%`, liveId],
    );
    expect(leftovers.rows).toEqual([{ n: 0 }]);
  });

  it("supersedes all but the newest open item of a review and allows one active item", async () => {
    const items = await lateItems();
    expect(items.find((row) => row.id === olderOpenId)).toMatchObject({
      superseded_by: newerOpenId,
      incoming_body: `${SECRET} body`,
    });
    expect(items.find((row) => row.id === newerOpenId)).toMatchObject({ superseded_by: null });

    const open = (db: pg.PoolClient) =>
      db.query(
        `insert into remoderation_item
           (id, tenant_id, review_id, import_batch_id, source_status_before, source_status_after,
            created_at)
         select $1, tenant_id, review_id, import_batch_id, 'published', 'hidden', $2
         from remoderation_item where id = $3
         returning id`,
        [randomUUID(), T0, newerOpenId],
      );
    await expect(late(open)).rejects.toMatchObject({
      code: "23505",
      constraint: "remoderation_item_one_active_per_review",
    });
    // Superseding the active item makes room for its replacement.
    const replaced = await late(async (db) => {
      await db.query("update remoderation_item set superseded_at = $2 where id = $1", [
        newerOpenId,
        T0,
      ]);
      const id = (await open(db)).rows[0]!.id as string;
      await db.query("update remoderation_item set superseded_by = $2 where id = $1", [
        newerOpenId,
        id,
      ]);
      return id;
    });
    expect(await lateItems()).toContainEqual(
      expect.objectContaining({ id: replaced, resolved: false, superseded: false }),
    );
  });

  it("adds the reconciliation columns with their checks to re-moderation items", async () => {
    for (const [column, value, constraint] of [
      [
        "incoming_reply_permission",
        "everyone",
        "remoderation_item_incoming_reply_permission_check",
      ],
      ["incoming_affiliation", "owner", "remoderation_item_incoming_affiliation_check"],
    ] as const) {
      await expect(
        scoped((db) =>
          db.query(`update remoderation_item set ${column} = $2 where id = $1`, [
            remoderationId,
            value,
          ]),
        ),
      ).rejects.toMatchObject({ constraint });
    }
    const replyId = randomUUID();
    const stored = await scoped(async (db) => {
      await db.query(
        `update remoderation_item
            set expected_review_revision = 1, incoming_reply_permission = 'email_only',
                target_reply_id = $2, target_reply_edited_at = $3,
                incoming_incentive_disclosed = true, incoming_incentive_kind = 'discount',
                incoming_affiliation = 'employee'
          where id = $1`,
        [remoderationId, replyId, T0],
      );
      return (
        await db.query(
          `select expected_review_revision, incoming_reply_permission, target_reply_id,
                  target_reply_edited_at, incoming_incentive_disclosed, incoming_incentive_kind,
                  incoming_affiliation
           from remoderation_item where id = $1`,
          [remoderationId],
        )
      ).rows;
    });
    expect(stored).toEqual([
      {
        expected_review_revision: 1,
        incoming_reply_permission: "email_only",
        target_reply_id: replyId,
        target_reply_edited_at: T0,
        incoming_incentive_disclosed: true,
        incoming_incentive_kind: "discount",
        incoming_affiliation: "employee",
      },
    ]);
  });

  it("links queued Flow deliveries to their review, customer and order, and deletes those of erased reviews", async () => {
    const { rows } = await pool.query(
      `select event_id, review_id, shopify_customer_id, shopify_order_id, lease_token, leased_until
       from shopify_flow_delivery where tenant_id = $1 order by event_id`,
      [lateTenantId],
    );
    const unleased = { lease_token: null, leased_until: null };
    expect(rows).toEqual([
      {
        event_id: "evt-live",
        review_id: liveId,
        shopify_customer_id: "4242",
        shopify_order_id: null,
        ...unleased,
      },
      {
        event_id: "evt-malformed",
        review_id: null,
        shopify_customer_id: null,
        shopify_order_id: null,
        ...unleased,
      },
      {
        event_id: "evt-order",
        review_id: null,
        shopify_customer_id: null,
        shopify_order_id: "5005",
        ...unleased,
      },
    ]);
  });

  it("lets reviews_app lease a Flow delivery and keep an import's reconciliation report", async () => {
    const token = randomUUID();
    const leasedUntil = new Date(T0.getTime() + 60_000);
    const report = { matched: 3, changed: 1, conflicts: [{ reviewId: publishedId }], skipped: 0 };
    const stored = await late(async (db) => {
      await db.query(
        `update shopify_flow_delivery set lease_token = $2, leased_until = $3 where event_id = $1`,
        ["evt-live", token, leasedUntil],
      );
      return (
        await db.query(
          "select lease_token, leased_until from shopify_flow_delivery where event_id = 'evt-live'",
        )
      ).rows;
    });
    expect(stored).toEqual([{ lease_token: token, leased_until: leasedUntil }]);

    const reports = await scoped(async (db) => {
      await db.query("update import_batch set reconciliation_report = $2 where id = $1", [
        batchId,
        JSON.stringify(report),
      ]);
      return (await db.query("select id, reconciliation_report from import_batch")).rows;
    });
    expect(reports).toEqual([{ id: batchId, reconciliation_report: report }]);
  });

  it("adds 0075's and 0076's indexes", async () => {
    const { rows } = await pool.query<{ indexname: string; indexdef: string }>(
      `select indexname, indexdef from pg_indexes
       where schemaname = 'public' and indexname = any($1) order by indexname`,
      [
        [
          "remoderation_item_one_active_per_review",
          "remoderation_item_open_idx",
          "shopify_flow_delivery_customer_idx",
          "shopify_flow_delivery_due_idx",
          "shopify_flow_delivery_order_idx",
          "shopify_flow_delivery_recent_idx",
          "shopify_flow_delivery_review_idx",
          "widget_refresh_job_pending_idx",
        ],
      ],
    );
    expect(Object.fromEntries(rows.map((row) => [row.indexname, row.indexdef]))).toEqual({
      remoderation_item_one_active_per_review:
        "CREATE UNIQUE INDEX remoderation_item_one_active_per_review ON public.remoderation_item USING btree (tenant_id, review_id) WHERE ((resolved_at IS NULL) AND (superseded_at IS NULL))",
      remoderation_item_open_idx:
        "CREATE INDEX remoderation_item_open_idx ON public.remoderation_item USING btree (tenant_id, created_at DESC) WHERE (resolved_at IS NULL)",
      shopify_flow_delivery_customer_idx:
        "CREATE INDEX shopify_flow_delivery_customer_idx ON public.shopify_flow_delivery USING btree (tenant_id, shopify_customer_id) WHERE (shopify_customer_id IS NOT NULL)",
      shopify_flow_delivery_order_idx:
        "CREATE INDEX shopify_flow_delivery_order_idx ON public.shopify_flow_delivery USING btree (tenant_id, shopify_order_id) WHERE (shopify_order_id IS NOT NULL)",
      shopify_flow_delivery_due_idx:
        "CREATE INDEX shopify_flow_delivery_due_idx ON public.shopify_flow_delivery USING btree (tenant_id, next_attempt_at, id) WHERE (status = ANY (ARRAY['pending'::text, 'failed'::text]))",
      shopify_flow_delivery_recent_idx:
        "CREATE INDEX shopify_flow_delivery_recent_idx ON public.shopify_flow_delivery USING btree (tenant_id, created_at DESC, id DESC)",
      shopify_flow_delivery_review_idx:
        "CREATE INDEX shopify_flow_delivery_review_idx ON public.shopify_flow_delivery USING btree (tenant_id, review_id) WHERE (review_id IS NOT NULL)",
      widget_refresh_job_pending_idx:
        "CREATE INDEX widget_refresh_job_pending_idx ON public.widget_refresh_job USING btree (tenant_id, created_at) WHERE (status = 'pending'::text)",
    });
  });

  it.each([
    {
      table: "widget_refresh_job",
      columns: "tenant_id, profile_version, reason",
      values: "$1, 1, 'profile saved'",
      update: "status = 'completed', processed_count = 3, completed_at = now()",
      updated: "completed",
    },
    {
      table: "shopify_flow_delivery",
      columns: "tenant_id, event_id, handle, payload_json",
      values: "$1, 'evt-flow-1', 'review-published', '{}'::jsonb",
      update: "status = 'delivered', attempts = 1, delivered_at = now()",
      updated: "delivered",
    },
  ])(
    "lets reviews_app read and write $table only inside its tenant under FORCE row level security",
    async ({ table, columns, values, update, updated }) => {
      const forced = await pool.query(
        `select relrowsecurity, relforcerowsecurity from pg_class where oid = $1::regclass`,
        [`public.${table}`],
      );
      expect(forced.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);

      const insert = (db: pg.PoolClient, tenant: string) =>
        db.query(`insert into ${table} (${columns}) values (${values}) returning id`, [tenant]);
      const id = (await scoped((db) => insert(db, tenantId))).rows[0]!.id as string;
      await expect(scoped((db) => insert(db, pendingTenantId))).rejects.toMatchObject({
        code: "42501",
      });
      const visible = (tenant: string) =>
        withTenantTransaction(
          app!,
          tenant,
          async (db) => (await db.query(`select status from ${table}`)).rows,
        );
      expect(await visible(pendingTenantId)).toEqual([]);
      await scoped((db) => db.query(`update ${table} set ${update} where id = $1`, [id]));
      expect(await visible(tenantId)).toEqual([{ status: updated }]);
      await scoped((db) => db.query(`delete from ${table} where id = $1`, [id]));
      expect(await visible(tenantId)).toEqual([]);
      expect((await app!.query(`select count(*)::int as n from ${table}`)).rows).toEqual([
        { n: 0 },
      ]);
    },
  );

  it("passes migrate() checksum verification on the upgraded database", async () => {
    // The rehearsal applied every file the way the runner before checksums did: names only.
    expect((await migrate(pool)).applied).toEqual([]);
    const { rows } = await pool.query<{ name: string; sha256: string | null }>(
      "select name, sha256 from schema_migrations where name = any($1) order by name",
      [UPGRADE],
    );
    expect(rows).toEqual(
      UPGRADE.map((file) => ({
        name: file,
        sha256: appliedSha256.get(file),
      })),
    );
    const unhashed = await pool.query("select name from schema_migrations where sha256 is null");
    expect(unhashed.rows).toEqual([]);
    expect((await migrate(pool)).applied).toEqual([]);
  });
});
