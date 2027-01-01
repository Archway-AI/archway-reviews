import type pg from "pg";
import type { Actor } from "../../src/domain/actor.ts";
import type { Environment } from "./bootstrap.ts";
import type { Mode } from "./support.ts";

export const EXPERIMENT_ID = "exp_loadtest_checkout_social_proof";
export const CHECKOUT_SLOT = "before_express_checkout";
export const SEED_OPERATOR: Actor = { kind: "person", id: "loadtest-seed-operator", role: "lead" };
export const SHARED_GROUP_KEY = "pilot-cross-store-family";
export const SHARED_TARGET_PRODUCT = "partner-bundle-1";

type Plan = "scale" | "growth" | "starter";
type ProductKind = "hot" | "four_star" | "regular" | "empty";

interface ProductPlan {
  readonly productId: string;
  readonly kind: ProductKind;
  readonly reviews: number;
}

interface TenantShape {
  readonly hot: number;
  readonly hotReviews: number;
  readonly fourStar: number;
  readonly fourStarReviews: number;
  readonly regular: number;
  readonly regularReviews: number;
  readonly empty: number;
  readonly pending: number;
  readonly flaggedPending: number;
  readonly qaPairs: number;
  readonly orders: number;
}

interface DatasetShape {
  readonly tenants: number;
  readonly pilot: TenantShape;
  readonly other: TenantShape;
}

const SHAPES: Readonly<Record<Mode, DatasetShape>> = {
  full: {
    tenants: 20,
    pilot: {
      hot: 10,
      hotReviews: 40_000,
      fourStar: 20,
      fourStarReviews: 10_000,
      regular: 160,
      regularReviews: 30_000,
      empty: 10,
      pending: 300,
      flaggedPending: 150,
      qaPairs: 200,
      orders: 30_000,
    },
    other: {
      hot: 2,
      hotReviews: 400,
      fourStar: 3,
      fourStarReviews: 150,
      regular: 23,
      regularReviews: 505,
      empty: 2,
      pending: 6,
      flaggedPending: 2,
      qaPairs: 10,
      orders: 400,
    },
  },
  quick: {
    tenants: 4,
    pilot: {
      hot: 2,
      hotReviews: 700,
      fourStar: 3,
      fourStarReviews: 300,
      regular: 13,
      regularReviews: 400,
      empty: 2,
      pending: 30,
      flaggedPending: 15,
      qaPairs: 20,
      orders: 2_000,
    },
    other: {
      hot: 1,
      hotReviews: 100,
      fourStar: 1,
      fourStarReviews: 40,
      regular: 6,
      regularReviews: 60,
      empty: 1,
      pending: 4,
      flaggedPending: 2,
      qaPairs: 5,
      orders: 200,
    },
  },
};

const PLAN_ROTATION: readonly Plan[] = ["growth", "starter", "scale", "growth", "starter"];

export interface SeededTenant {
  readonly index: number;
  readonly label: string;
  readonly id: string;
  readonly publicKey: string;
  readonly host: "shopify" | "commerce";
  readonly shopKey: string;
  readonly plan: Plan;
  readonly hot: readonly string[];
  readonly fourStar: readonly string[];
  readonly regular: readonly string[];
  readonly empty: readonly string[];
  readonly published: number;
  readonly pending: number;
  readonly orders: number;
  readonly sampleReviewId: string;
  readonly groupKeys: readonly string[];
}

export interface Dataset {
  readonly mode: Mode;
  readonly tenants: readonly SeededTenant[];
  readonly pilot: SeededTenant;
  readonly partner: SeededTenant;
  readonly publishedReviews: number;
  readonly pendingReviews: number;
  readonly qaPairs: number;
  readonly productGroups: number;
  readonly syndicationTargets: number;
  readonly seedMs: number;
  readonly bulkInsertMs: number;
  readonly analyzeMs: number;
}

function split(total: number, parts: number): number[] {
  if (parts === 0) return [];
  const base = Math.floor(total / parts);
  const extra = total - base * parts;
  return Array.from({ length: parts }, (_, index) => base + (index < extra ? 1 : 0));
}

function productPlans(shape: TenantShape): ProductPlan[] {
  const plans: ProductPlan[] = [];
  const push = (kind: ProductKind, counts: readonly number[]) => {
    for (const reviews of counts) {
      plans.push({ productId: `p-${String(plans.length + 1).padStart(4, "0")}`, kind, reviews });
    }
  };
  push("hot", split(shape.hotReviews, shape.hot));
  push("four_star", split(shape.fourStarReviews, shape.fourStar));
  push("regular", split(shape.regularReviews, shape.regular));
  push(
    "empty",
    Array.from({ length: shape.empty }, () => 0),
  );
  return plans;
}

const BULK_PUBLISHED_SQL = `
  with plan as (
    select * from unnest($2::text[], $3::int[], $4::text[]) with ordinality as p(product_id, n, kind, ord)
  ), src as materialized (
    select
      gen_random_uuid() as id,
      p.product_id,
      p.ord,
      g,
      ((g::bigint * 7919 + p.ord * 104729) % 100)::int as roll,
      ((g::bigint * 15485863 + p.ord * 32452843) % 100)::int as verify_roll,
      $5::timestamptz - make_interval(secs => ((g::bigint * 48271 + p.ord * 15485867) % 62208000)::int) as at,
      p.kind
    from plan p cross join lateral generate_series(1, p.n) as g
  ), rated as materialized (
    select s.*,
      case s.kind
        when 'hot' then case when roll < 80 then 5 when roll < 92 then 4 when roll < 96 then 3 when roll < 98 then 2 else 1 end
        when 'four_star' then case when roll < 70 then 4 when roll < 85 then 3 when roll < 93 then 2 else 1 end
        else case when roll < 50 then 5 when roll < 70 then 4 when roll < 85 then 3 when roll < 93 then 2 else 1 end
      end::smallint as rating,
      'Seeded review ' || s.g || ' of ' || s.product_id || ': arrived on time, matches the listing, and holds up after weeks of daily use by the whole family.' as body
    from src s
  ), ins_review as (
    insert into review (
      id, tenant_id, subject_kind, product_id, author_customer_id, author_display_name,
      source, collection_method, app_verification_status, verification_method, verified_at,
      state, current_revision, published_revision, submitted_at, published_at, created_at,
      updated_at, published_rating)
    select id, $1, 'product', product_id, 'cust-' || ord || '-' || g, 'Shopper ' || g,
      'api', 'post_fulfillment',
      case when verify_roll < 75 then 'verified_buyer' else 'unverified' end::verification_status,
      case when verify_roll < 75 then 'order_match' else 'none' end::verification_method,
      case when verify_roll < 75 then at end,
      'published', 1, 1, at, at, at, at, rating
    from rated
  ), ins_revision as (
    insert into review_revision (tenant_id, review_id, n, title, body, rating, body_hash, submitted_at)
    select $1, id, 1, 'Seeded title ' || g, body, rating, encode(sha256(convert_to(body, 'UTF8')), 'hex'), at
    from rated
  ), ins_screening as (
    insert into screening_result (tenant_id, review_id, revision_n, state, at)
    select $1, id, 1, 'clean', at from rated
  )
  insert into decision (
    tenant_id, review_id, revision_n, scope, action, actor_kind, state_before, state_after,
    command_id, at)
  select $1, id, 1, 'review', 'publish', 'import', 'pending', 'published', 'seed:' || id, at
  from rated`;

const BULK_PENDING_SQL = `
  with src as materialized (
    select gen_random_uuid() as id, g,
      $2::text[] as products,
      $4::timestamptz - make_interval(secs => g * 600) as at
    from generate_series(1, $3::int) as g
  ), rows as materialized (
    select s.id, s.g, s.at, s.products[1 + (s.g % cardinality(s.products))] as product_id,
      'Pending review ' || s.g || ': waiting for a moderator to read it before it can be shown to shoppers on the storefront.' as body
    from src s
  ), ins_review as (
    insert into review (
      id, tenant_id, subject_kind, product_id, author_customer_id, author_display_name,
      source, collection_method, app_verification_status, verification_method,
      state, current_revision, submitted_at, created_at, updated_at)
    select id, $1, 'product', product_id, 'pending-cust-' || g, 'Pending Shopper ' || g,
      'onsite', 'unsolicited', 'unverified', 'none', 'pending', 1, at, at, at
    from rows
  ), ins_revision as (
    insert into review_revision (tenant_id, review_id, n, title, body, rating, body_hash, submitted_at)
    select $1, id, 1, 'Pending title ' || g, body, (1 + g % 5)::smallint,
      encode(sha256(convert_to(body, 'UTF8')), 'hex'), at
    from rows
  ), ins_screening as (
    insert into screening_result (tenant_id, review_id, revision_n, state, at)
    select $1, id, 1, case when g <= $5::int then 'flagged' else 'clean' end::screening_state, at
    from rows
  )
  insert into screening_flag (tenant_id, review_id, revision_n, check_kind, span, created_at)
  select $1, r.id, 1, k.check_kind, 'moderator', r.at
  from rows r
  cross join (values ('spam_links'::flag_check), ('personal_info'::flag_check)) as k(check_kind)
  where r.g <= $5::int`;

const BULK_ORDERS_SQL = `
  insert into review_request_order (
    tenant_id, order_id, customer_id, author_display_name, has_marketing_consent, items,
    created_at, updated_at)
  select $1, 'lt-order-' || g, 'lt-buyer-' || g, 'Verified Buyer ' || g, true,
    jsonb_build_array(jsonb_build_object(
      'lineItemId', 'lt-line-' || g,
      'productId', ($2::text[])[1 + (g % cardinality($2::text[]))],
      'title', 'Loadtest item',
      'imageUrl', null)),
    $4, $4
  from generate_series(1, $3::int) as g`;

const BULK_QA_SQL = `
  with q as (
    insert into product_question (
      tenant_id, product_id, author_display_name, body, state, submitted_at, published_at)
    select $1, ($2::text[])[1 + (g % cardinality($2::text[]))], 'Curious Shopper ' || g,
      'Does item ' || g || ' ship with every accessory shown in the listing photos?',
      'published', $4::timestamptz - make_interval(hours => g), $4::timestamptz - make_interval(hours => g)
    from generate_series(1, $3::int) as g
    returning id, submitted_at
  )
  insert into product_answer (tenant_id, question_id, author_kind, author_id, author_display_name, body, state, created_at)
  select $1, id, 'merchant', 'loadtest-merchant', 'Store Team',
    'Yes. Every accessory in the photos is in the box.', 'published', submitted_at
  from q`;

export function checkoutCroProfile() {
  const banner = {
    type: "rating_banner",
    scoreMode: "live",
    minReviewsToShow: 1,
    countFormat: "rounded_floor_plus",
    countFloorStep: 1000,
    maxStars: 5,
    starStyle: "trustpilot",
    starColor: "#00B67A",
    verifiedOnly: true,
    labelTemplate: "Average Rating | {count} Verified Reviews",
    backgroundColor: "#162447",
    backgroundEndColor: "#0F1A36",
    borderColor: "#283B6B",
    textColor: "#FFFFFF",
  };
  return {
    blocks: [
      { id: "lt-static-banner", slot: CHECKOUT_SLOT, order: 1, enabled: true, block: banner },
    ],
    experiments: [
      {
        experimentId: EXPERIMENT_ID,
        name: "Loadtest holdout vs rating banner with cart quote",
        slot: CHECKOUT_SLOT,
        status: "running",
        winnerVariantKey: null,
        variants: [
          {
            variantKey: "control",
            weight: 20,
            blocks: [{ id: "lt-control", order: 1, block: { type: "control_holdout" } }],
          },
          {
            variantKey: "banner_with_quote",
            weight: 80,
            blocks: [
              { id: "lt-banner", order: 1, block: banner },
              {
                id: "lt-quote",
                order: 2,
                block: {
                  type: "quote_card",
                  heading: "Verified Buyer Review",
                  matchMode: "cart_product_first",
                  verifiedOnly: true,
                  minRating: 5,
                  maxBodyChars: 160,
                  backgroundColor: "#1C1C1C",
                  borderColor: "#383838",
                  textColor: "#FFFFFF",
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

const BULK_CHUNK_REVIEWS = 8_000;
const BULK_CONCURRENCY = 6;

type BulkJob = () => Promise<unknown>;

function chunkPlans(plans: readonly ProductPlan[]): ProductPlan[][] {
  const chunks: ProductPlan[][] = [];
  let current: ProductPlan[] = [];
  let size = 0;
  for (const plan of plans) {
    if (size > 0 && size + plan.reviews > BULK_CHUNK_REVIEWS) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(plan);
    size += plan.reviews;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function tenantBulkJobs(
  owner: pg.Pool,
  tenantId: string,
  shape: TenantShape,
  plans: readonly ProductPlan[],
  now: Date,
): BulkJob[] {
  const withReviews = plans.filter((plan) => plan.reviews > 0);
  const reviewed = withReviews.map((plan) => plan.productId);
  return [
    ...chunkPlans(withReviews).map(
      (chunk) => () =>
        owner.query(BULK_PUBLISHED_SQL, [
          tenantId,
          chunk.map((plan) => plan.productId),
          chunk.map((plan) => plan.reviews),
          chunk.map((plan) => plan.kind),
          now,
        ]),
    ),
    () =>
      owner.query(BULK_PENDING_SQL, [tenantId, reviewed, shape.pending, now, shape.flaggedPending]),
    () => owner.query(BULK_ORDERS_SQL, [tenantId, reviewed, shape.orders, now]),
    () => owner.query(BULK_QA_SQL, [tenantId, reviewed, shape.qaPairs, now]),
  ];
}

async function runBulkJobs(jobs: readonly BulkJob[]): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: BULK_CONCURRENCY }, async () => {
      for (let job = jobs[next++]; job; job = jobs[next++]) await job();
    }),
  );
}

export async function seedDataset(environment: Environment, mode: Mode): Promise<Dataset> {
  const started = performance.now();
  const shape = SHAPES[mode];
  const { deps, database } = environment;
  const now = new Date();
  const tenants: SeededTenant[] = [];
  const bulkJobs: BulkJob[] = [];

  for (let index = 0; index < shape.tenants; index++) {
    const pilot = index === 0;
    const host = pilot || index % 2 === 0 ? "shopify" : "commerce";
    const label = pilot ? "enterprise-pilot" : `tenant-${String(index + 1).padStart(2, "0")}`;
    const shopKey = host === "shopify" ? `lt-${label}.myshopify.com` : `lt-${label}-org`;
    const plan: Plan =
      index < 2 ? "scale" : (PLAN_ROTATION[(index - 2) % PLAN_ROTATION.length] ?? "growth");
    const created = await deps.core.createTenant({ host, shopKey });
    if (plan !== "starter") {
      await deps.billing.recordSubscriptionUpdate(created.id, {
        planTier: plan,
        status: "active",
      });
    }
    await database.owner.query(
      `insert into host_install
         (tenant_id, host, deployment, shop_domain, install_state, installed_at, updated_at)
       values ($1, $2, $3, $4, 'installed', $5, $5)`,
      [
        created.id,
        host,
        host === "shopify" ? String(900_000_000 + index) : "default",
        shopKey,
        now,
      ],
    );
    const exported = await deps.core.exportProfile(created.id);
    const profile = { ...exported.profile, checkoutCro: checkoutCroProfile() };
    const planned = await deps.core.planProfile(created.id, profile);
    await deps.core.applyProfile(created.id, profile, planned, SEED_OPERATOR);

    const tenantShape = pilot ? shape.pilot : shape.other;
    const plans = productPlans(tenantShape);
    bulkJobs.push(...tenantBulkJobs(database.owner, created.id, tenantShape, plans, now));
    const ids = (kind: ProductKind) =>
      plans.filter((entry) => entry.kind === kind).map((entry) => entry.productId);
    tenants.push({
      index,
      label,
      id: created.id,
      publicKey: created.publicKey,
      host,
      shopKey,
      plan,
      hot: ids("hot"),
      fourStar: ids("four_star"),
      regular: ids("regular"),
      empty: ids("empty"),
      published: plans.reduce((sum, entry) => sum + entry.reviews, 0),
      pending: tenantShape.pending,
      orders: tenantShape.orders,
      sampleReviewId: "",
      groupKeys: [],
    });
  }

  const bulkStarted = performance.now();
  await runBulkJobs(bulkJobs);
  const bulkInsertMs = performance.now() - bulkStarted;
  const samples = await database.owner.query<{ tenantId: string; id: string }>(
    `select distinct on (tenant_id) tenant_id as "tenantId", id
     from review where state = 'published' order by tenant_id, id`,
  );
  for (const [index, tenant] of tenants.entries()) {
    const sampleReviewId = samples.rows.find((row) => row.tenantId === tenant.id)?.id ?? "";
    tenants[index] = { ...tenant, sampleReviewId };
  }

  const pilot = tenants[0];
  const partner = tenants[1];
  if (!pilot || !partner) throw new Error("The dataset needs at least two tenants");

  const groupKeys = [SHARED_GROUP_KEY, "pilot-family-2", "pilot-family-3", "pilot-family-4"];
  for (const [index, groupKey] of groupKeys.entries()) {
    await deps.productGroups.upsertGroup(pilot.id, {
      groupKey,
      scope: "sku_family",
      title: `Pilot family ${index + 1}`,
    });
    const members = [pilot.hot[index % pilot.hot.length], pilot.regular[index], pilot.fourStar[0]]
      .filter((productId): productId is string => productId !== undefined)
      .filter((productId, position, all) => all.indexOf(productId) === position)
      .slice(0, index === 0 ? 3 : 2);
    await deps.productGroups.addMembers(
      pilot.id,
      groupKey,
      members.map((productId, position) => ({
        productId,
        role: position === 0 ? "primary" : "variant",
      })),
    );
  }
  await deps.productGroups.upsertGroup(partner.id, {
    groupKey: "partner-own-family",
    scope: "sku_family",
    title: "Partner own family",
  });
  await deps.productGroups.addMembers(
    partner.id,
    "partner-own-family",
    partner.regular.slice(0, 2).map((productId) => ({ productId })),
  );
  const share = await deps.productGroups.grantShare(pilot.id, {
    groupKey: SHARED_GROUP_KEY,
    targetTenantId: partner.id,
    targetProductId: SHARED_TARGET_PRODUCT,
  });
  await deps.productGroups.acceptShare(partner.id, share.id);
  tenants[0] = { ...pilot, groupKeys };
  tenants[1] = { ...partner, groupKeys: ["partner-own-family"] };

  let syndicationTargets = 0;
  for (const partnerName of ["walmart", "powerreviews"] as const) {
    await deps.retailSyndicationDelivery.upsertTarget(pilot.id, {
      partner: partnerName,
      channel: "retail_syndication",
      transport: "https_push",
      endpointUrl: `https://${partnerName}.loadtest.invalid/reviews`,
    });
    syndicationTargets += 1;
  }

  const analyzeStarted = performance.now();
  await database.owner.query("analyze");
  const analyzeMs = performance.now() - analyzeStarted;
  for (const tenant of tenants) await deps.cro.refreshStoreSummary(tenant.id);

  const counts = await database.owner.query<{ published: number; pending: number; qa: number }>(
    `select
       (select count(*)::int from review where state = 'published') as published,
       (select count(*)::int from review where state = 'pending') as pending,
       (select count(*)::int from product_question where state = 'published') as qa`,
  );
  const [first, second] = tenants;
  if (!first || !second) throw new Error("The dataset needs at least two tenants");
  return {
    mode,
    tenants,
    pilot: first,
    partner: second,
    publishedReviews: counts.rows[0]?.published ?? 0,
    pendingReviews: counts.rows[0]?.pending ?? 0,
    qaPairs: counts.rows[0]?.qa ?? 0,
    productGroups: groupKeys.length + 1,
    syndicationTargets,
    seedMs: Math.round(performance.now() - started),
    bulkInsertMs: Math.round(bulkInsertMs),
    analyzeMs: Math.round(analyzeMs),
  };
}
