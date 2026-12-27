// Magic Story pilot cutover smoke: one end-to-end run, against a real migrated PG18 database, from
// governed profile apply through imports, product-group rollups, signed checkout blocks, lift
// statistics and syndication feeds. Every review is synthetic (example.com addresses, generated
// names); this script is the only place the pilot fixture is loaded.
//
//   DATABASE_URL=postgres://... node scripts/pilot-smoke.ts
//
// It creates a fresh tenant on each run and never deletes anything. Point it at a migrated staging
// or local database only.
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { createCheckoutBlocksHandler } from "../src/api/checkout-blocks.ts";
import { createSyndicationFeedHandler } from "../src/api/syndication-feed.ts";
import type { Actor } from "../src/domain/actor.ts";
import { signCheckoutBlockPayload } from "../src/domain/checkout-cro.ts";
import type { Clock } from "../src/domain/deadline.ts";
import { ReviewError } from "../src/domain/errors.ts";
import { derivedKeyring } from "../src/domain/keyring.ts";
import type { ProductGroupRatingRollup } from "../src/domain/product-groups.ts";
import {
  createCheckoutCroService,
  type RenderBlocksResponse,
} from "../src/service/checkout-cro.ts";
import { createImportService, type ImportReport } from "../src/service/importers.ts";
import { createProductGroupService } from "../src/service/product-groups.ts";
import { createReviewCore } from "../src/service/review-core.ts";
import { createSyndicationFeedService } from "../src/service/syndication-feed.ts";
import { withTenantTransaction } from "../src/store/db.ts";

const PROFILE_PATH = join(
  import.meta.dirname,
  "..",
  "examples",
  "magic-story-pilot.reviews-profile.json",
);
const EXPERIMENT_ID = "exp_checkout_reviews_banner_v1";
const SLOT = "before_express_checkout";
const HARDCOVER = "pilot-book-hardcover";
const SOFTCOVER = "pilot-book-softcover";
const GROUP_KEY = "pilot-book-family";
const OKENDO_ROWS = 120;
const POWERREVIEWS_ROWS = 30;
const CART_COUNT = 80;
const RENDER_BUDGET_MS = 50;
/** 1 through 5 stars, every one of them published and counted (16 CFR 465). */
const RATING_CYCLE = [5, 5, 4, 5, 3, 5, 4, 2, 5, 1] as const;

const OPERATOR: Actor = { kind: "person", id: "pilot-smoke-operator", role: "lead" };

export interface PilotSmokeOptions {
  readonly pool: pg.Pool;
  readonly clock?: Clock;
}

export interface PilotSmokeReport {
  readonly ok: true;
  readonly tenantId: string;
  readonly profile: { readonly version: number; readonly planHash: string };
  readonly imports: {
    readonly okendo: ImportReport["counts"];
    readonly powerreviewsXml: ImportReport["counts"];
    readonly reimportRejected: boolean;
    readonly reviewsInDb: number;
  };
  readonly productGroup: {
    readonly groupKey: string;
    readonly productIds: readonly string[];
    readonly rollup: ProductGroupRatingRollup;
    readonly expectedCount: number;
    readonly expectedAverage: number;
  };
  readonly checkout: {
    readonly carts: number;
    readonly variants: Readonly<Record<string, number>>;
    readonly sticky: boolean;
    readonly p95WarmRenderMs: number;
    readonly maxWarmRenderMs: number;
    readonly treatmentBlockTypes: readonly string[];
    readonly quoteMatchedProductId: string;
    readonly controlHoldoutOnly: boolean;
  };
  readonly lift: {
    readonly experimentId: string;
    readonly controlVariantKey: string | null;
    readonly currencyCode: "USD";
    readonly variants: readonly {
      readonly variantKey: string;
      readonly sessions: number;
      readonly orders: number;
      readonly completionRate: number;
      readonly revenuePerSessionCents: number;
      readonly aovCents: number;
      readonly completionZScore: number | null;
      readonly completionPValue: number | null;
      readonly bayesianProbToBeatControl: number | null;
    }[];
  };
  readonly feeds: {
    readonly google_v2_4: { readonly contentType: string; readonly bytes: number };
    readonly retail_syndication: {
      readonly contentType: string;
      readonly bytes: number;
      readonly reviewCount: number;
    };
    readonly channelMismatchRejected: boolean;
  };
  readonly durationMs: number;
}

class PilotSmokeFailure extends Error {
  constructor(step: string, message: string) {
    super(`pilot smoke failed at ${step}: ${message}`);
    this.name = "PilotSmokeFailure";
  }
}

function check(condition: unknown, step: string, message: string): asserts condition {
  if (!condition) throw new PilotSmokeFailure(step, message);
}

function csvCell(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

function ratingFor(index: number): number {
  return RATING_CYCLE[index % RATING_CYCLE.length] as number;
}

function productFor(index: number): string {
  return index % 2 === 0 ? HARDCOVER : SOFTCOVER;
}

function isoDaysAgo(now: Date, days: number): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString();
}

/** Synthetic Okendo CSV export: generated names, example.com addresses, no real customer data. */
export function syntheticOkendoCsv(now: Date, rows = OKENDO_ROWS): string {
  const header =
    "reviewid,productid,title,body,rating,datecreated,name,email,status,isverifiedbuyer";
  const lines = Array.from({ length: rows }, (_, i) => {
    const n = String(i + 1).padStart(3, "0");
    return [
      `okd-${n}`,
      productFor(i),
      `Story night ${n}`,
      `Synthetic pilot review ${n}: our reader asked for this book again at bedtime, rated ${ratingFor(i)}.`,
      String(ratingFor(i)),
      isoDaysAgo(now, 200 - i),
      `Pilot Reader ${n}`,
      `reader-okd-${n}@example.com`,
      "approved",
      "true",
    ]
      .map(csvCell)
      .join(",");
  });
  return [header, ...lines].join("\n");
}

/** Synthetic PowerReviews XML export, offset so no row matches an Okendo row. */
export function syntheticPowerReviewsXml(now: Date, rows = POWERREVIEWS_ROWS): string {
  const reviews = Array.from({ length: rows }, (_, i) => {
    const n = String(i + 1).padStart(3, "0");
    const rating = ratingFor(i + 3);
    return [
      "  <review>",
      `    <review_id>prx-${n}</review_id>`,
      `    <page_id>${productFor(i + 1)}</page_id>`,
      `    <rating>${rating}</rating>`,
      `    <headline>Gift review ${n}</headline>`,
      `    <comments>Synthetic PowerReviews pilot row ${n}, a gift for a niece, rated ${rating}.</comments>`,
      `    <nickname>Pilot Gifter ${n}</nickname>`,
      `    <email>gifter-prx-${n}@example.com</email>`,
      `    <created_date>${isoDaysAgo(now, 60 - i)}</created_date>`,
      "    <is_verified_buyer>true</is_verified_buyer>",
      "    <status>approved</status>",
      "  </review>",
    ].join("\n");
  });
  return ['<?xml version="1.0" encoding="UTF-8"?>', "<reviews>", ...reviews, "</reviews>"].join(
    "\n",
  );
}

function expectedRatings(): number[] {
  return [
    ...Array.from({ length: OKENDO_ROWS }, (_, i) => ratingFor(i)),
    ...Array.from({ length: POWERREVIEWS_ROWS }, (_, i) => ratingFor(i + 3)),
  ];
}

export async function runMagicStoryPilotSmoke(
  options: PilotSmokeOptions,
): Promise<PilotSmokeReport> {
  const { pool } = options;
  const clock: Clock = options.clock ?? { now: () => new Date() };
  const started = performance.now();

  // Per-run synthetic secrets: nothing here is a real credential, and none outlives the run.
  const keyring = derivedKeyring({ smoke: randomBytes(32) }, "smoke");
  const checkoutSecret = randomBytes(32).toString("hex");
  const core = createReviewCore({ pool, clock, keyring });

  // 1. Fresh tenant, governed profile apply (expectedVersion + planHash).
  const tenant = await core.createTenant({
    host: "commerce",
    shopKey: `pilot-smoke-${randomUUID()}.example.com`,
  });
  const tenantId = tenant.id;
  const profileDoc: unknown = JSON.parse(readFileSync(PROFILE_PATH, "utf8"));
  const plan = await core.planProfile(tenantId, profileDoc);
  const applied = await core.applyProfile(
    tenantId,
    profileDoc,
    { tenantId, baseVersion: plan.baseVersion, planHash: plan.planHash },
    OPERATOR,
  );
  check(applied.changed, "profile", "applying the pilot profile changed nothing");
  const exported = await core.exportProfile(tenantId);
  check(
    exported.profile.checkoutCro.experiments.some((e) => e.experimentId === EXPERIMENT_ID),
    "profile",
    `experiment ${EXPERIMENT_ID} is missing after apply`,
  );

  // 2. Imports: 120 Okendo CSV + 30 PowerReviews XML, then an identical re-run must be refused.
  const importer = createImportService({
    pool,
    clock,
    keyring,
    core,
    resolveProductId: ({ productId }) =>
      productId === HARDCOVER || productId === SOFTCOVER ? productId : null,
    verifyOrderMatch: async ({ email }) => email.endsWith("@example.com"),
  });
  const now = clock.now();
  const okendoCsv = syntheticOkendoCsv(now);
  const okendo = await importer.importOkendoCsv(tenantId, okendoCsv);
  check(
    okendo.counts.created === OKENDO_ROWS && okendo.counts.publishedOnImport === OKENDO_ROWS,
    "imports",
    `okendo created ${okendo.counts.created}, published ${okendo.counts.publishedOnImport}`,
  );
  const powerreviews = await importer.importPowerReviewsXml(
    tenantId,
    syntheticPowerReviewsXml(now),
  );
  check(
    powerreviews.counts.created === POWERREVIEWS_ROWS &&
      powerreviews.counts.publishedOnImport === POWERREVIEWS_ROWS,
    "imports",
    `powerreviews created ${powerreviews.counts.created}, published ${powerreviews.counts.publishedOnImport}`,
  );
  let reimportRejected = false;
  try {
    await importer.importOkendoCsv(tenantId, okendoCsv);
  } catch (error) {
    reimportRejected = error instanceof ReviewError && error.code === "command_conflict";
  }
  const reviewsInDb = await withTenantTransaction(pool, tenantId, async (db) => {
    const { rows } = await db.query<{ n: number }>(
      "select count(*)::int as n from review where tenant_id = $1",
      [tenantId],
    );
    return rows[0]?.n ?? 0;
  });
  const totalImported = OKENDO_ROWS + POWERREVIEWS_ROWS;
  check(reimportRejected, "imports", "re-importing the same Okendo file was not refused");
  check(
    reviewsInDb === totalImported,
    "imports",
    `expected ${totalImported}, found ${reviewsInDb}`,
  );

  // 3. SKU family across both book variants; the SQL rollup must match the fixture exactly.
  const productGroups = createProductGroupService({ pool, clock });
  await productGroups.upsertGroup(tenantId, {
    groupKey: GROUP_KEY,
    scope: "sku_family",
    title: "Pilot personalized book (all formats)",
  });
  const group = await productGroups.addMembers(tenantId, GROUP_KEY, [
    { productId: HARDCOVER, role: "primary" },
    { productId: SOFTCOVER, role: "variant" },
  ]);
  const ratings = expectedRatings();
  const expectedAverage = ratings.reduce((a, b) => a + b, 0) / ratings.length;
  const rollup = await productGroups.rollup(tenantId, HARDCOVER);
  const sibling = await productGroups.rollup(tenantId, SOFTCOVER);
  check(
    rollup.publishedCount === ratings.length && sibling.publishedCount === ratings.length,
    "product_group",
    `rollup counted ${rollup.publishedCount}/${sibling.publishedCount}, expected ${ratings.length}`,
  );
  check(
    rollup.averageRating !== null && Math.abs(rollup.averageRating - expectedAverage) < 1e-9,
    "product_group",
    `rollup average ${rollup.averageRating}, expected ${expectedAverage}`,
  );
  check(rollup.histogram[1] > 0, "product_group", "1-star reviews are missing from the rollup");

  // 4. Signed CHECKOUTBLOCKS1 renders over 40 deterministic carts, twice each (stickiness).
  const cro = createCheckoutCroService({
    pool,
    clock,
    core,
    tenantSecret: () => checkoutSecret,
  });
  await cro.refreshStoreSummary(tenantId);
  const checkoutBlocks = createCheckoutBlocksHandler({
    cro,
    clock,
    resolveTenant: async () => ({ tenantId, signingSecret: checkoutSecret }),
  });
  const render = async (cartToken: string): Promise<RenderBlocksResponse> => {
    const body = JSON.stringify({
      slot: SLOT,
      cartToken,
      cartLines: [{ productId: HARDCOVER, quantity: 1 }],
      subtotal: 4999,
      currencyCode: "USD",
    });
    const timestamp = String(Math.floor(clock.now().getTime() / 1000));
    const response = await checkoutBlocks(
      new Request("https://reviews.invalid/v1/checkout-blocks/render", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-archway-timestamp": timestamp,
          "x-archway-signature": signCheckoutBlockPayload(body, checkoutSecret, timestamp),
        },
        body,
      }),
    );
    check(response.status === 200, "checkout", `render ${cartToken} returned ${response.status}`);
    return (await response.json()) as RenderBlocksResponse;
  };

  const carts = Array.from(
    { length: CART_COUNT },
    (_, i) => `pilot_cart_${String(i).padStart(2, "0")}`,
  );
  const assignment = new Map<string, { variantKey: string; response: RenderBlocksResponse }>();
  for (const cartToken of carts) {
    const response = await render(cartToken);
    const variantKey = response.meta.experiment?.variantKey;
    check(variantKey, "checkout", `cart ${cartToken} got no experiment assignment`);
    assignment.set(cartToken, { variantKey, response });
  }
  const warmRenderSamples: number[] = [];
  let maxWarmRenderMs = 0;
  let sticky = true;
  for (const cartToken of carts) {
    const repeat = await render(cartToken);
    warmRenderSamples.push(repeat.meta.renderMs);
    maxWarmRenderMs = Math.max(maxWarmRenderMs, repeat.meta.renderMs);
    if (repeat.meta.experiment?.variantKey !== assignment.get(cartToken)?.variantKey)
      sticky = false;
  }
  warmRenderSamples.sort((a, b) => a - b);
  const p95WarmRenderMs =
    warmRenderSamples[
      Math.min(warmRenderSamples.length - 1, Math.floor(warmRenderSamples.length * 0.95))
    ] ?? 0;
  check(sticky, "checkout", "a cart changed variant between renders");
  check(
    p95WarmRenderMs < RENDER_BUDGET_MS,
    "checkout",
    `p95 warm render took ${p95WarmRenderMs}ms (budget ${RENDER_BUDGET_MS}ms; max ${maxWarmRenderMs}ms)`,
  );

  const variants: Record<string, number> = {};
  const treatmentTypes = new Set<string>();
  let quoteMatchedProductId = "";
  let controlHoldoutOnly = true;
  let controlSeen = false;
  for (const { variantKey, response } of assignment.values()) {
    variants[variantKey] = (variants[variantKey] ?? 0) + 1;
    if (variantKey === "control") {
      controlSeen = true;
      if (!response.blocks.every((b) => b.type === "control_holdout")) controlHoldoutOnly = false;
      continue;
    }
    for (const block of response.blocks) {
      treatmentTypes.add(block.type);
      if (block.type === "quote_card" && "matchedProductId" in block) {
        quoteMatchedProductId = String(block.matchedProductId);
      }
    }
  }
  check(controlSeen && controlHoldoutOnly, "checkout", "control did not render a bare holdout");
  for (const type of ["rating_banner", "trust_grid", "quote_card"]) {
    check(treatmentTypes.has(type), "checkout", `no treatment rendered a ${type}`);
  }
  check(
    quoteMatchedProductId === HARDCOVER,
    "checkout",
    `quote_card matched ${quoteMatchedProductId || "nothing"}, expected the cart product`,
  );

  // 5. Attributed orders/create payloads (each delivered twice), daily rollup, lift report.
  const perVariantIndex = new Map<string, number>();
  for (const [i, cartToken] of carts.entries()) {
    const { variantKey } = assignment.get(cartToken) as { variantKey: string };
    const k = perVariantIndex.get(variantKey) ?? 0;
    perVariantIndex.set(variantKey, k + 1);
    const converts = variantKey === "control" ? k % 3 === 0 : k % 3 !== 2;
    if (!converts) continue;
    const order = {
      orderId: `pilot_order_${String(i).padStart(2, "0")}`,
      cartToken,
      totalCents: 4999 + (i % 4) * 500,
      currencyCode: "USD",
      checkoutExperiments: { [EXPERIMENT_ID]: variantKey },
    };
    await cro.recordOrderAttribution(tenantId, order);
    await cro.recordOrderAttribution(tenantId, order);
  }
  await cro.refreshDailyRollups(tenantId);
  const lift = await cro.experimentLiftReport(tenantId, EXPERIMENT_ID);
  if (lift.currencyCode !== "USD") throw new Error("Pilot orders must reconcile in USD");
  const sessions = lift.variants.reduce((sum, v) => sum + v.sessions, 0);
  check(
    sessions === CART_COUNT,
    "lift",
    `report counted ${sessions} sessions, expected ${CART_COUNT}`,
  );
  const compared = lift.variants.filter((v) => v.liftVsControl !== null);
  check(compared.length > 0, "lift", "no treatment variant was compared to control");
  for (const v of compared) {
    const l = v.liftVsControl;
    check(
      l &&
        Number.isFinite(l.completionZScore) &&
        Number.isFinite(l.completionPValue) &&
        l.bayesianProbToBeatControl >= 0 &&
        l.bayesianProbToBeatControl <= 1,
      "lift",
      `variant ${v.variantKey} is missing z-score, p-value or Bayesian probability`,
    );
  }

  // 6. Rotate channel tokens through the admin route and fetch both XML feeds by path token.
  const syndication = createSyndicationFeedHandler({
    syndicationFeed: createSyndicationFeedService({ pool, clock }),
    authenticate: async () => ({ tenantId, actor: OPERATOR }),
  });
  const rotate = async (channel: string): Promise<string> => {
    const response = await syndication(
      new Request(`https://reviews.invalid/v1/admin/feeds/${channel}/rotate`, { method: "POST" }),
    );
    check(response.status === 200, "feeds", `rotating ${channel} returned ${response.status}`);
    return ((await response.json()) as { token: string }).token;
  };
  const fetchFeed = (channel: string, token: string) =>
    syndication(new Request(`https://reviews.invalid/v1/feeds/${channel}/${token}`));

  const googleToken = await rotate("google_v2_4");
  const retailToken = await rotate("retail_syndication");
  const googleRes = await fetchFeed("google_v2_4", googleToken);
  const googleXml = await googleRes.text();
  check(
    googleRes.status === 200 && googleXml.includes("<version>2.4</version>"),
    "feeds",
    `google_v2_4 feed returned ${googleRes.status} without <version>2.4</version>`,
  );
  const retailRes = await fetchFeed("retail_syndication", retailToken);
  const retailXml = await retailRes.text();
  check(
    retailRes.status === 200 && retailXml.includes('<syndication_feed version="1.0">'),
    "feeds",
    `retail_syndication feed returned ${retailRes.status} without its root element`,
  );
  check(
    googleRes.headers.get("cache-control") === "private, max-age=300",
    "feeds",
    "feed is not served with private, max-age=300",
  );
  const retailReviewCount = retailXml.match(/<review id=/g)?.length ?? 0;
  check(
    retailReviewCount === totalImported,
    "feeds",
    `retail feed carried ${retailReviewCount} reviews, expected ${totalImported}`,
  );
  const mismatch = await fetchFeed("google_v2_4", retailToken);
  check(mismatch.status === 404, "feeds", "a retail token was accepted on the google_v2_4 path");

  return {
    ok: true,
    tenantId,
    profile: { version: applied.version, planHash: plan.planHash },
    imports: {
      okendo: okendo.counts,
      powerreviewsXml: powerreviews.counts,
      reimportRejected,
      reviewsInDb,
    },
    productGroup: {
      groupKey: group.groupKey,
      productIds: group.productIds,
      rollup,
      expectedCount: ratings.length,
      expectedAverage,
    },
    checkout: {
      carts: carts.length,
      variants,
      sticky,
      p95WarmRenderMs,
      maxWarmRenderMs,
      treatmentBlockTypes: [...treatmentTypes].toSorted(),
      quoteMatchedProductId,
      controlHoldoutOnly,
    },
    lift: {
      experimentId: lift.experimentId,
      controlVariantKey: lift.controlVariantKey,
      currencyCode: lift.currencyCode,
      variants: lift.variants.map((v) => {
        if (v.revenuePerSessionCents === null || v.aovCents === null)
          throw new Error("Missing pilot revenue");
        return {
          variantKey: v.variantKey,
          sessions: v.sessions,
          orders: v.orders,
          completionRate: v.completionRate,
          revenuePerSessionCents: v.revenuePerSessionCents,
          aovCents: v.aovCents,
          completionZScore: v.liftVsControl?.completionZScore ?? null,
          completionPValue: v.liftVsControl?.completionPValue ?? null,
          bayesianProbToBeatControl: v.liftVsControl?.bayesianProbToBeatControl ?? null,
        };
      }),
    },
    feeds: {
      google_v2_4: {
        contentType: googleRes.headers.get("content-type") ?? "",
        bytes: googleXml.length,
      },
      retail_syndication: {
        contentType: retailRes.headers.get("content-type") ?? "",
        bytes: retailXml.length,
        reviewCount: retailReviewCount,
      },
      channelMismatchRejected: true,
    },
    durationMs: Math.round(performance.now() - started),
  };
}

if (import.meta.main) {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error("DATABASE_URL is required (a migrated, non-production PG18 database).");
    process.exit(1);
  }
  const pool = new pg.Pool({ connectionString, max: 4 });
  try {
    const report = await runMagicStoryPilotSmoke({ pool });
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
