import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { createReviewsMcpServer } from "../../src/api/mcp.ts";
import {
  REVIEWS_CONFIG_SCHEMA_ID,
  REVIEWS_CONFIG_SCHEMA_VERSION,
  type ProductReviewGroupConfigV1,
  type ReviewsConfigDocumentV1,
} from "../../src/domain/config-v1.ts";
import { renderStructuredIncentiveDisclosure } from "../../src/domain/incentive-disclosure.ts";
import { decryptTenantText, derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { createCheckoutCroService } from "../../src/service/checkout-cro.ts";
import { createCollectionService } from "../../src/service/collection.ts";
import {
  ConfigV1Error,
  createReviewsConfigService,
  type ReviewsConfigService,
} from "../../src/service/config-v1.ts";
import { createGoogleFeedService } from "../../src/service/google-feed.ts";
import { createImportService } from "../../src/service/importers.ts";
import {
  createIncentiveService,
  createMemoryCouponProvider,
} from "../../src/service/incentives.ts";
import { createProductGroupService } from "../../src/service/product-groups.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { createReplyService } from "../../src/service/replies.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createRetailSyndicationDeliveryService } from "../../src/service/retail-syndication-delivery.ts";
import { createSyndicationFeedService } from "../../src/service/syndication-feed.ts";
import {
  createBillingService,
  createOutboundWebhookService,
} from "../../src/service/webhooks-and-billing.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { agent, createWorld, lead, reviewInput, type World } from "../support/world.ts";

function buildFullConfigFixture(shopDomain: string) {
  return {
    schema: REVIEWS_CONFIG_SCHEMA_ID,
    schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
    resources: {
      host: {
        kind: "shopify" as const,
        shop_domain: shopDomain,
        deployment: "production",
        storefront_base_url: `https://${shopDomain}`,
        secrets: {
          host_client_secret: { $secretRef: "env:REVIEWS_SHOPIFY_CLIENT_SECRET" },
          checkout_signing_secret: { $secretRef: "env:REVIEWS_CHECKOUT_SIGNING_SECRET" },
          revalidate_secret: { $secretRef: "custody:reviews/storefront-revalidate" },
        },
      },
      publish_policy: {
        checks: {
          profanity: true,
          personal_info: true,
          spam_links: false,
          duplicate: true,
        },
        auto_publish_clean: false,
        decision_sla_hours: 24,
        deadline_days: 7,
      },
      request_policy: {
        enabled: true,
        delay_basis: "delivered" as const,
        delay_days: 5,
        fallback_days: 10,
        reminders: 1,
        reminder_delay_days: 5,
        dedup_window_days: 14,
        max_products_per_request: 4,
        consent_mode: "subscribed_only" as const,
        excluded_product_ids: ["sku-gift-card"],
        sender_name: "Northwind Goods",
        sender_domain: "mail.northwind-goods.example",
        postal_address: "200 Harbor Way, Portland, OR 97201, USA",
        sender_adapter: "capture" as const,
      },
      widgets: {
        default_sort: "most_recent" as const,
        page_size: 15,
        show_verified_badge: true,
        show_photos: true,
        rich_snippets_product_json_ld: true,
        rich_snippets_store_reviews_json_ld: false as const,
        metafield_sync_enabled: true,
      },
      checkout_cro: {
        blocks: [
          {
            id: "checkout-rating-banner",
            slot: "before_express_checkout" as const,
            order: 1,
            enabled: true,
            block: {
              type: "rating_banner" as const,
              scoreMode: "live" as const,
              minReviewsToShow: 5,
              countFormat: "rounded_floor_plus" as const,
              countFloorStep: 100,
              maxStars: 5 as const,
              starStyle: "stars" as const,
              starColor: "#00B67A" as const,
              labelTemplate: "{score} from {count} verified reviews",
              backgroundColor: "#162447" as const,
              textColor: "#FFFFFF" as const,
            },
          },
        ],
        experiments: [],
      },
      incentive_program: {
        enabled: true,
        reward_type: "percentage_off" as const,
        reward_value: 15,
        currency_code: null,
        min_order_cents: 4000,
        code_prefix: "NORTH15",
        expires_in_days: 30,
        require_media: false,
        disclosure_text: renderStructuredIncentiveDisclosure({
          rewardType: "percentage_off",
          rewardValue: 15,
          requireMedia: false,
          presetId: "standard",
        }),
      },
      product_review_groups: [
        {
          group_key: "mug-family",
          scope: "sku_family",
          title: "Ceramic Mug Colorways",
          members: [
            { product_id: "mug-clay", role: "primary" },
            { product_id: "mug-sage", role: "variant" },
          ],
        },
        {
          group_key: "gift-bundle",
          scope: "bundle",
          title: "Morning Coffee Bundle",
          members: [
            { product_id: "bundle-morning", role: "primary" },
            { product_id: "mug-clay", role: "bundle_component" },
          ],
        },
      ] as ProductReviewGroupConfigV1[],
      outbound_webhooks: [
        {
          key: "crm-events",
          url: "https://hooks.northwind-goods.example/reviews",
          topics: ["incentive.issued" as const, "review.published" as const],
          enabled: true,
          signing_secret_ref: { $secretRef: "env:NORTHWIND_WEBHOOK_SECRET" },
        },
      ],
      retail_syndication_targets: [
        {
          partner: "walmart" as const,
          channel: "retail_syndication" as const,
          transport: "https_push" as const,
          endpoint_url: "https://syndication.walmart-partner.example/v1/reviews",
          partner_account_id: "nw-acct-42",
          auth_header_name: "x-api-key",
          auth_secret_ref: { $secretRef: "env:WALMART_SYNDICATION_TOKEN" },
          enabled: true,
        },
      ],
    },
  };
}

function countJsonNodes(v: unknown): number {
  let n = 0;
  const stack: unknown[] = [v];
  while (stack.length > 0) {
    const cur = stack.pop();
    n += 1;
    if (Array.isArray(cur)) for (const x of cur) stack.push(x);
    else if (cur && typeof cur === "object") for (const x of Object.values(cur)) stack.push(x);
  }
  return n;
}

describe("archway.reviews.config.v1 transactional service, HTTP API, MCP & FORCE RLS", () => {
  let w: World;
  const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  function buildStack(
    authResolver?: (req: Request) => { tenantId: string; actor: typeof lead | typeof agent } | null,
    options: {
      readonly resolveSecret?: (
        tenantId: string,
        ref: { readonly $secretRef: string },
      ) => string | undefined;
      readonly disableConfigV1?: boolean;
    } = {},
  ) {
    const configV1 = createReviewsConfigService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      ...(options.resolveSecret ? { resolveSecret: options.resolveSecret } : {}),
    });
    const cro = createCheckoutCroService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      tenantSecret: () => "test-cro-secret",
    });
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      senderHmacSecret: "test-sender-secret-32bytes-long!!",
      appBaseUrl: "https://reviews.example",
    });
    const collection = createCollectionService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
    });
    const feed = createGoogleFeedService({ pool: w.pool, clock: w.clock, core: w.core });
    const replies = createReplyService({ pool: w.pool, clock: w.clock, sender: requests.sender });
    const importer = createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      resolveProductId: () => "prod-1",
    });
    const productGroups = createProductGroupService({ pool: w.pool, clock: w.clock });
    const syndicationFeed = createSyndicationFeedService({ pool: w.pool, clock: w.clock });
    const incentives = createIncentiveService({ pool: w.pool, clock: w.clock });
    const outboundWebhooks = createOutboundWebhookService({
      pool: w.pool,
      clock: w.clock,
      keyring,
    });
    const billing = createBillingService({ pool: w.pool, clock: w.clock });
    const retailSyndicationDelivery = createRetailSyndicationDeliveryService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      syndicationFeed,
    });
    const qaAndAi = createQaAndAiService({ pool: w.pool, clock: w.clock, keyring });
    const mcp = createReviewsMcpServer({
      core: w.core,
      cro,
      requests,
      replies,
      importer,
      productGroups,
      syndicationFeed,
      qaAndAi,
      incentives,
      outboundWebhooks,
      billing,
      ...(options.disableConfigV1 ? {} : { configV1 }),
    });
    const app = createReviewsAppHandler({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      cro,
      requests,
      collection,
      feed,
      mcp,
      ...(options.disableConfigV1 ? {} : { configV1 }),
      productGroups,
      syndicationFeed,
      qaAndAi,
      incentives,
      outboundWebhooks,
      billing,
      retailSyndicationDelivery,
      authenticateAdmin: async (req) => authResolver?.(req) ?? null,
      resolveCheckoutTenant: async () => null,
    });
    return { configV1, mcp, app, productGroups, incentives, outboundWebhooks, billing, qaAndAi };
  }

  it("round-trips all 9 domains across clean tenants with identical content_sha256, zero UUIDs, and clean rollback", async () => {
    const { configV1 } = buildStack();
    const tenantA = await w.tenant("northwind-a.myshopify.com");
    const tenantB = await w.tenant("northwind-b.myshopify.com");

    const beforeA = await configV1.exportConfigV1(tenantA.id);
    const fixture = buildFullConfigFixture("northwind-a.myshopify.com");

    // Dry-run default does not mutate anything
    const dryReceipt = await configV1.applyConfigV1(tenantA.id, lead, fixture);
    expect(dryReceipt.dry_run).toBe(true);
    expect(dryReceipt.applied).toBe(false);
    expect((await configV1.exportConfigV1(tenantA.id)).content_sha256).toBe(beforeA.content_sha256);

    // Live apply with plan_hash + expected_revision
    const planA = await configV1.diffConfigV1(tenantA.id, fixture);
    expect(planA.has_changes).toBe(true);
    const appliedA = await configV1.applyConfigV1(tenantA.id, lead, fixture, {
      dryRun: false,
      expectedRevision: planA.base_revision,
      planHash: planA.plan_hash,
      idempotencyKey: "apply-tenant-a-v1",
    });
    expect(appliedA.applied).toBe(true);
    expect(appliedA.idempotent_replay).toBe(false);
    expect(appliedA.rollback_snapshot.content_sha256).toBe(beforeA.content_sha256);

    // Zero external host outbox jobs triggered by DB config apply
    expect(await w.core.outbox(tenantA.id)).toEqual([]);

    // Exported JSON contains zero tenant UUIDs and zero raw secrets
    const exportedA = await configV1.exportConfigV1(tenantA.id);
    const serializedA = JSON.stringify(exportedA.config);
    expect(serializedA).not.toContain(tenantA.id);
    expect(serializedA).not.toContain(["whsec", ""].join("_"));

    // Empty 2nd diff
    const secondDiff = await configV1.diffConfigV1(tenantA.id, exportedA.config);
    expect(secondDiff.in_sync).toBe(true);
    expect(secondDiff.has_changes).toBe(false);

    // Apply tenant A's export to clean tenant B -> identical content_sha256!
    const planB = await configV1.diffConfigV1(tenantB.id, exportedA.config);
    await configV1.applyConfigV1(tenantB.id, lead, exportedA.config, {
      dryRun: false,
      expectedRevision: planB.base_revision,
      planHash: planB.plan_hash,
      idempotencyKey: "apply-tenant-b-roundtrip",
    });
    const exportedB = await configV1.exportConfigV1(tenantB.id);
    expect(exportedB.content_sha256).toBe(exportedA.content_sha256);
    expect(exportedB.config).toEqual(exportedA.config);

    // Live screening immediately respects applied publish_policy (spam_links: false)
    const { reviewId } = await w.core.submitReview(
      tenantA.id,
      reviewInput({ content: { body: "Visit https://northwind-goods.example", rating: 4 } }),
    );
    expect((await w.core.moderationItem(tenantA.id, reviewId)).review.pending.flags).toEqual([]);

    // Partial edit preserves all unmentioned domains (incentive_program, groups, webhooks, syndication)
    const partial = {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: { publish_policy: { deadline_days: 5 } },
    };
    const partialPlan = await configV1.diffConfigV1(tenantA.id, partial);
    await configV1.applyConfigV1(tenantA.id, lead, partial, {
      dryRun: false,
      expectedRevision: partialPlan.base_revision,
      planHash: partialPlan.plan_hash,
    });
    const afterPartial = await configV1.exportConfigV1(tenantA.id);
    expect(afterPartial.config.resources.publish_policy.deadline_days).toBe(5);
    expect(afterPartial.config.resources.incentive_program).toEqual(
      exportedA.config.resources.incentive_program,
    );
    expect(afterPartial.config.resources.product_review_groups).toEqual(
      exportedA.config.resources.product_review_groups,
    );
    expect(afterPartial.config.resources.outbound_webhooks).toEqual(
      exportedA.config.resources.outbound_webhooks,
    );
    expect(afterPartial.config.resources.retail_syndication_targets).toEqual(
      exportedA.config.resources.retail_syndication_targets,
    );

    // Rollback via rollback_snapshot (with prune: true to remove newly added items) restores exact pre-apply content_sha256
    const rbPlan = await configV1.diffConfigV1(tenantA.id, appliedA.rollback_snapshot, {
      prune: true,
    });
    await expect(
      configV1.applyConfigV1(tenantA.id, lead, appliedA.rollback_snapshot, {
        dryRun: false,
        prune: true,
        expectedRevision: rbPlan.base_revision,
        planHash: rbPlan.plan_hash,
      }),
    ).rejects.toMatchObject({ status: 403, code: "DESTRUCTIVE_NOT_AUTHORIZED" });
    await configV1.applyConfigV1(tenantA.id, lead, appliedA.rollback_snapshot, {
      dryRun: false,
      prune: true,
      authorizeDestructive: true,
      expectedRevision: rbPlan.base_revision,
      planHash: rbPlan.plan_hash,
    });
    const afterRollback = await configV1.exportConfigV1(tenantA.id);
    expect(afterRollback.content_sha256).toBe(beforeA.content_sha256);
    expect(afterRollback.config).toEqual(beforeA.config);
  });

  it("enforces Idempotency-Key replay/conflict, optimistic concurrency, prune safety (preserving reviews/questions/tombstones), and legacy profile adapter", async () => {
    const { configV1, qaAndAi } = buildStack();
    const tenant = await w.tenant("guards-shop.myshopify.com");

    // Seed runtime data that prune=true must NEVER delete
    const { reviewId } = await w.core.submitReview(tenant.id, reviewInput());
    await qaAndAi.submitQuestion(tenant.id, {
      productId: "mug-clay",
      body: "Is this dishwasher safe?",
      email: "buyer@example.com",
    });

    const fixture = buildFullConfigFixture("guards-shop.myshopify.com");
    const plan = await configV1.diffConfigV1(tenant.id, fixture);

    // Agent actor forbidden on live apply
    await expect(
      configV1.applyConfigV1(tenant.id, agent, fixture, {
        dryRun: false,
        expectedRevision: plan.base_revision,
        planHash: plan.plan_hash,
      }),
    ).rejects.toMatchObject({ status: 403, code: "ACTOR_NOT_ALLOWED" });

    // Stale revision -> 409 REVISION_CONFLICT
    await expect(
      configV1.applyConfigV1(tenant.id, lead, fixture, {
        dryRun: false,
        expectedRevision: "cfg_0000000000000000",
        planHash: plan.plan_hash,
      }),
    ).rejects.toMatchObject({ status: 409, code: "REVISION_CONFLICT" });

    // Mismatched plan_hash -> 409 PLAN_HASH_CONFLICT
    await expect(
      configV1.applyConfigV1(tenant.id, lead, fixture, {
        dryRun: false,
        expectedRevision: plan.base_revision,
        planHash: "sha256:" + "0".repeat(64),
      }),
    ).rejects.toMatchObject({ status: 409, code: "PLAN_HASH_CONFLICT" });

    // Apply with Idempotency-Key
    const first = await configV1.applyConfigV1(tenant.id, lead, fixture, {
      dryRun: false,
      expectedRevision: plan.base_revision,
      planHash: plan.plan_hash,
      idempotencyKey: "idem-guards-1",
    });
    expect(first.applied).toBe(true);
    expect(first.idempotent_replay).toBe(false);

    // Exact replay returns stored receipt with idempotent_replay: true
    const replay = await configV1.applyConfigV1(tenant.id, lead, fixture, {
      dryRun: false,
      expectedRevision: plan.base_revision,
      planHash: plan.plan_hash,
      idempotencyKey: "idem-guards-1",
    });
    expect(replay.idempotent_replay).toBe(true);
    expect(replay.revision).toBe(first.revision);
    expect(replay.plan.plan_hash).toBe(first.plan.plan_hash);

    // Reusing same Idempotency-Key with different payload -> 409 IDEMPOTENCY_CONFLICT
    const different = buildFullConfigFixture("guards-shop.myshopify.com");
    different.resources.publish_policy.deadline_days = 11;
    await expect(
      configV1.applyConfigV1(tenant.id, lead, different, {
        dryRun: false,
        expectedRevision: plan.base_revision,
        planHash: plan.plan_hash,
        idempotencyKey: "idem-guards-1",
      }),
    ).rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_CONFLICT" });

    // Legacy archway.reviews.profile.v1 input works and reports adapted_from without wiping groups/webhooks
    const legacyPatch = {
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      publishPolicy: { deadline_days: 9 },
    };
    const legacyPlan = await configV1.diffConfigV1(tenant.id, legacyPatch);
    expect(legacyPlan.adapted_from).toBe(REVIEWS_PROFILE_SCHEMA_VERSION);
    const legacyApplied = await configV1.applyConfigV1(tenant.id, lead, legacyPatch, {
      dryRun: false,
      expectedRevision: legacyPlan.base_revision,
      planHash: legacyPlan.plan_hash,
    });
    expect(legacyApplied.adapted_from).toBe(REVIEWS_PROFILE_SCHEMA_VERSION);
    const afterLegacy = await configV1.exportConfigV1(tenant.id);
    expect(afterLegacy.config.resources.publish_policy.deadline_days).toBe(9);
    expect(afterLegacy.config.resources.product_review_groups).toHaveLength(2);
    expect(afterLegacy.config.resources.outbound_webhooks).toHaveLength(1);

    // Prune empties product_review_groups/webhooks/syndication, NEVER touches reviews or questions
    const pruneDoc = {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: {
        product_review_groups: [],
        outbound_webhooks: [],
        retail_syndication_targets: [],
      },
    };
    const prunePlan = await configV1.diffConfigV1(tenant.id, pruneDoc, { prune: true });
    expect(prunePlan.summary.delete).toBe(4);
    await expect(
      configV1.applyConfigV1(tenant.id, lead, pruneDoc, {
        dryRun: false,
        prune: true,
        expectedRevision: prunePlan.base_revision,
        planHash: prunePlan.plan_hash,
      }),
    ).rejects.toMatchObject({ status: 403, code: "DESTRUCTIVE_NOT_AUTHORIZED" });
    await configV1.applyConfigV1(tenant.id, lead, pruneDoc, {
      dryRun: false,
      prune: true,
      authorizeDestructive: true,
      expectedRevision: prunePlan.base_revision,
      planHash: prunePlan.plan_hash,
    });
    const afterPrune = await configV1.exportConfigV1(tenant.id);
    expect(afterPrune.config.resources.product_review_groups).toEqual([]);
    expect(afterPrune.config.resources.outbound_webhooks).toEqual([]);
    expect(afterPrune.config.resources.retail_syndication_targets).toEqual([]);

    // Reviews and questions are completely untouched
    expect((await w.core.moderationItem(tenant.id, reviewId)).review.id).toBe(reviewId);
    expect((await qaAndAi.listAdminQuestions(tenant.id, { state: "pending" }, lead)).length).toBe(
      1,
    );
  });

  it("changes one section although a rule refuses a stored value in another", async () => {
    const { configV1, productGroups } = buildStack();
    const { id } = await w.tenant();
    // The admin page stores this title. The scan takes its second word for a sign-in.
    const title = "Basic Moisturizing/Cleanser Duo";
    await productGroups.upsertGroup(id, { groupKey: "duo", scope: "bundle", title });
    const apply = async (resources: object, overlay?: Record<string, unknown>) => {
      const doc = {
        schema: REVIEWS_CONFIG_SCHEMA_ID,
        schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
        resources,
      };
      const options = overlay ? { overlay } : {};
      const plan = await configV1.diffConfigV1(id, doc, options);
      return configV1.applyConfigV1(id, lead, doc, {
        ...options,
        dryRun: false,
        expectedRevision: plan.base_revision,
        planHash: plan.plan_hash,
      });
    };

    await apply({ publish_policy: { deadline_days: 5 } });
    const { resources } = (await configV1.exportConfigV1(id)).config;
    expect(resources.publish_policy.deadline_days).toBe(5);
    expect(resources.product_review_groups).toMatchObject([{ group_key: "duo", title }]);

    // What is sent is still scanned, in the overlay too. The answer names the place, not the value.
    const sent = { product_review_groups: [{ group_key: "duo", scope: "bundle", title }] };
    const refused = {
      code: "SECRET_DETECTED",
      detail: {
        issues: [
          { path: "resources.product_review_groups[0].title", code: "RAW_SECRET_FORBIDDEN" },
        ],
      },
    };
    await expect(apply(sent)).rejects.toMatchObject(refused);
    await expect(apply({}, { resources: sent })).rejects.toMatchObject({ code: "SECRET_DETECTED" });
    for (const prefix of ["shpat_", "sk-", "sk-proj-", "sk-ant-", "re_", "mcp_"]) {
      const key = `${prefix}${"0123456789abcdef".repeat(2)}`;
      const echoed = await apply({ publish_policy: { [key]: 1 } }).catch((error: unknown) => error);
      expect(JSON.stringify(echoed)).toContain("issues");
      expect(JSON.stringify(echoed)).not.toContain(key);
    }
    await expect(apply({ publish_policy: { deadline_days: 0 } })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      detail: { issues: [{ message: "deadline_days must be a whole number from 1 to 14" }] },
    });
  });

  it("enforces FORCE RLS tenant isolation and append-only immutability on config_apply_receipt", async () => {
    const { configV1 } = buildStack();
    const tenantA = await w.tenant("rls-cfg-a.myshopify.com");
    const tenantB = await w.tenant("rls-cfg-b.myshopify.com");
    const beforeB = await configV1.exportConfigV1(tenantB.id);

    const fixtureA = buildFullConfigFixture("rls-cfg-a.myshopify.com");
    const planA = await configV1.diffConfigV1(tenantA.id, fixtureA);
    await configV1.applyConfigV1(tenantA.id, lead, fixtureA, {
      dryRun: false,
      expectedRevision: planA.base_revision,
      planHash: planA.plan_hash,
      idempotencyKey: "shared-idem-key",
    });

    // Tenant B is untouched
    expect((await configV1.exportConfigV1(tenantB.id)).content_sha256).toBe(beforeB.content_sha256);

    // Tenant B cannot replay Tenant A's receipt even with the same Idempotency-Key
    const fixtureB = buildFullConfigFixture("rls-cfg-b.myshopify.com");
    const planB = await configV1.diffConfigV1(tenantB.id, fixtureB);
    const applyB = await configV1.applyConfigV1(tenantB.id, lead, fixtureB, {
      dryRun: false,
      expectedRevision: planB.base_revision,
      planHash: planB.plan_hash,
      idempotencyKey: "shared-idem-key",
    });
    expect(applyB.idempotent_replay).toBe(false);
    expect(applyB.applied).toBe(true);

    // Append-only trigger blocks UPDATE, DELETE, TRUNCATE on config_apply_receipt
    await expect(
      withTenantTransaction(w.pool, tenantA.id, (db) =>
        db.query("update config_apply_receipt set plan_hash = 'tampered' where tenant_id = $1", [
          tenantA.id,
        ]),
      ),
    ).rejects.toMatchObject({ code: "55000" });
    await expect(
      withTenantTransaction(w.pool, tenantA.id, (db) =>
        db.query("delete from config_apply_receipt where tenant_id = $1", [tenantA.id]),
      ),
    ).rejects.toMatchObject({ code: "55000" });
    await expect(w.pool.query("truncate table config_apply_receipt")).rejects.toMatchObject({
      code: "55000",
    });

    // NOBYPASSRLS role sees zero rows without app.workspace_id and only its own tenant with app.workspace_id
    const client = await w.pool.connect();
    try {
      await client.query(`
        do $$
        begin
          if not exists (select 1 from pg_roles where rolname = 'reviews_cfg_rls_tester') then
            create role reviews_cfg_rls_tester nosuperuser nocreatedb nocreaterole nobypassrls;
          end if;
        end $$;
      `);
      await client.query("grant usage on schema public to reviews_cfg_rls_tester");
      await client.query("grant select, insert on config_apply_receipt to reviews_cfg_rls_tester");
      await client.query("begin");
      await client.query("set local role reviews_cfg_rls_tester");
      expect((await client.query("select tenant_id from config_apply_receipt")).rows).toEqual([]);
      await client.query("select set_config('app.workspace_id', $1, true)", [tenantA.id]);
      const rowsA = await client.query<{ tenant_id: string }>(
        "select tenant_id from config_apply_receipt",
      );
      expect(rowsA.rows).toEqual([{ tenant_id: tenantA.id }]);
      await expect(
        client.query(
          `insert into config_apply_receipt
             (tenant_id, idempotency_key_sha256, request_fingerprint_sha256, plan_hash,
              before_revision, after_revision, after_content_sha256, actor_id, actor_role,
              receipt_json, created_at)
           values ($1, $2, $2, 'sha256:x', 'cfg_a', 'cfg_b', $2, 'u', 'lead', '{}'::jsonb, now())`,
          [tenantB.id, "a".repeat(64)],
        ),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await client.query("rollback");
      client.release();
    }
  });

  it("serves HTTP /v1/config/* + /mcp/manifest and MCP reviews_config_* tools + schema resource", async () => {
    const tenant = await w.tenant("http-mcp-cfg.myshopify.com");
    const { app } = buildStack((req) => {
      const token = req.headers.get("authorization");
      if (token === "Bearer lead-token") return { tenantId: tenant.id, actor: lead };
      if (token === "Bearer agent-token") return { tenantId: tenant.id, actor: agent };
      return null;
    });

    // Public discovery endpoints: /v1/config/schema.json and /mcp/manifest
    const schemaRes = await app(new Request("https://reviews.invalid/v1/config/schema.json"));
    expect(schemaRes.status).toBe(200);
    const schemaBody = (await schemaRes.json()) as {
      $schema: string;
      properties: Record<string, unknown>;
    };
    expect(schemaBody.$schema).toBe("https://json-schema.org/draft/2020-12/schema");

    const manifestRes = await app(new Request("https://reviews.invalid/mcp/manifest"));
    expect(manifestRes.status).toBe(200);
    const manifest = (await manifestRes.json()) as {
      schema: string;
      tools: Array<{ name: string; approvalRequired?: boolean }>;
    };
    expect(manifest.schema).toBe("archway.mcp.v1");
    expect(manifest.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        "reviews_config_export",
        "reviews_config_validate",
        "reviews_config_diff",
        "reviews_config_apply",
      ]),
    );

    // Unauthenticated export -> 401
    expect((await app(new Request("https://reviews.invalid/v1/config/export"))).status).toBe(401);

    // Authenticated export -> ETag, X-Archway-Config-SHA256, Cache-Control: no-store
    const exportRes = await app(
      new Request("https://reviews.invalid/v1/config/export", {
        headers: { authorization: "Bearer lead-token" },
      }),
    );
    expect(exportRes.status).toBe(200);
    expect(exportRes.headers.get("cache-control")).toBe("private, no-store");
    const exported = (await exportRes.json()) as {
      revision: string;
      content_sha256: string;
      config: ReviewsConfigDocumentV1;
    };
    expect(exportRes.headers.get("etag")).toContain(exported.revision);
    expect(exportRes.headers.get("x-archway-config-sha256")).toBe(exported.content_sha256);

    const fixture = buildFullConfigFixture("http-mcp-cfg.myshopify.com");

    // Validate
    const validateRes = await app(
      new Request("https://reviews.invalid/v1/config/validate", {
        method: "POST",
        headers: {
          authorization: "Bearer agent-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ config: fixture }),
      }),
    );
    expect(validateRes.status).toBe(200);
    expect(await validateRes.json()).toMatchObject({ valid: true });

    // Diff (agent cannot propose outbound_webhooks/retail_syndication_targets -> 403; lead succeeds)
    const agentDiffBlocked = await app(
      new Request("https://reviews.invalid/v1/config/diff", {
        method: "POST",
        headers: {
          authorization: "Bearer agent-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ config: fixture }),
      }),
    );
    expect(agentDiffBlocked.status).toBe(403);

    const diffRes = await app(
      new Request("https://reviews.invalid/v1/config/diff", {
        method: "POST",
        headers: {
          authorization: "Bearer lead-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ config: fixture }),
      }),
    );
    expect(diffRes.status).toBe(200);
    const diffPlan = (await diffRes.json()) as { base_revision: string; plan_hash: string };

    // Apply with If-Match + Idempotency-Key
    const applyRes = await app(
      new Request("https://reviews.invalid/v1/config/apply", {
        method: "POST",
        headers: {
          authorization: "Bearer lead-token",
          "content-type": "application/json",
          "if-match": exportRes.headers.get("etag")!,
          "idempotency-key": "http-apply-1",
        },
        body: JSON.stringify({
          config: fixture,
          dry_run: false,
          plan_hash: diffPlan.plan_hash,
        }),
      }),
    );
    expect(applyRes.status).toBe(200);
    const appliedBody = (await applyRes.json()) as {
      applied: boolean;
      revision: string;
      idempotent_replay: boolean;
    };
    expect(appliedBody.applied).toBe(true);
    expect(appliedBody.idempotent_replay).toBe(false);

    // MCP JSON-RPC: resources/list + resources/read + reviews_config_* tools
    const rpc = (token: string, body: unknown) =>
      app(
        new Request("https://reviews.invalid/v1/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        }),
      );

    const resList = (await (
      await rpc("agent-token", { jsonrpc: "2.0", id: 1, method: "resources/list" })
    ).json()) as { result: { resources: Array<{ uri: string }> } };
    expect(resList.result.resources.map((r) => r.uri)).toContain("archway://reviews/config/schema");

    const resRead = (await (
      await rpc("agent-token", {
        jsonrpc: "2.0",
        id: 2,
        method: "resources/read",
        params: { uri: "archway://reviews/config/schema" },
      })
    ).json()) as { result: { contents: Array<{ text: string }> } };
    expect(JSON.parse(resRead.result.contents[0]!.text)).toMatchObject({
      $schema: "https://json-schema.org/draft/2020-12/schema",
    });

    // Agent export redacts person-only outbound_webhooks & retail_syndication_targets; lead sees full revision
    const mcpAgentExport = (await (
      await rpc("agent-token", {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "reviews_config_export", arguments: {} },
      })
    ).json()) as {
      result: {
        structuredContent: {
          revision: string;
          redacted_sections?: string[];
          config: ReviewsConfigDocumentV1;
        };
      };
    };
    expect(mcpAgentExport.result.structuredContent.redacted_sections).toEqual([
      "outbound_webhooks",
      "retail_syndication_targets",
      "ecosystem_integrations",
    ]);
    expect(mcpAgentExport.result.structuredContent.config.resources.outbound_webhooks).toEqual([]);
    expect(
      mcpAgentExport.result.structuredContent.config.resources.retail_syndication_targets,
    ).toEqual([]);

    const mcpLeadExport = (await (
      await rpc("lead-token", {
        jsonrpc: "2.0",
        id: 30,
        method: "tools/call",
        params: { name: "reviews_config_export", arguments: {} },
      })
    ).json()) as { result: { structuredContent: { revision: string; content_sha256: string } } };
    expect(mcpLeadExport.result.structuredContent.revision).toBe(appliedBody.revision);

    // MCP reviews_config_apply rejects agent actor (403 / -32001)
    const mcpAgentApply = (await (
      await rpc("agent-token", {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "reviews_config_apply",
          arguments: {
            config: {
              schema: REVIEWS_CONFIG_SCHEMA_ID,
              schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
              resources: { publish_policy: { deadline_days: 4 } },
            },
            dry_run: false,
            confirm: true,
          },
        },
      })
    ).json()) as { error: { code: number; message: string } };
    expect(mcpAgentApply.error).toMatchObject({ code: -32001, message: "actor_not_allowed" });

    // MCP reviews_config_apply requires confirm: true + plan_hash + expected_revision for live apply
    const mcpPatch = {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: { publish_policy: { deadline_days: 4 } },
    };
    const mcpMissingConfirm = (await (
      await rpc("lead-token", {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "reviews_config_apply",
          arguments: { config: mcpPatch, dry_run: false },
        },
      })
    ).json()) as { error: { code: number } };
    expect(mcpMissingConfirm.error.code).toBe(-32602);

    const mcpDiff = (await (
      await rpc("lead-token", {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "reviews_config_diff", arguments: { config: mcpPatch } },
      })
    ).json()) as { result: { structuredContent: { base_revision: string; plan_hash: string } } };

    const mcpApplyOk = (await (
      await rpc("lead-token", {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "reviews_config_apply",
          arguments: {
            config: mcpPatch,
            dry_run: false,
            confirm: true,
            expected_revision: mcpDiff.result.structuredContent.base_revision,
            plan_hash: mcpDiff.result.structuredContent.plan_hash,
            idempotency_key: "mcp-apply-1",
          },
        },
      })
    ).json()) as {
      result: { structuredContent: { applied: boolean; config: ReviewsConfigDocumentV1 } };
    };
    expect(mcpApplyOk.result.structuredContent.applied).toBe(true);
    expect(mcpApplyOk.result.structuredContent.config.resources.publish_policy.deadline_days).toBe(
      4,
    );
  });

  it("enforces P0-1/P0-3/P1-1/P1-2/P1-4/P1-5/P2-1/P2-2/P2-6/P2-8/NIT-2 security invariants across HTTP, MCP, and Postgres", async () => {
    const tenant = await w.tenant("sec-hardening.myshopify.com");
    const secretMap = new Map<string, string>([
      ["env:WALMART_SYNDICATION_TOKEN", "walmart-cred-v1"],
      ["env:NORTHWIND_WEBHOOK_SECRET", "webhook-secret-v1-32bytes-padding!!"],
    ]);
    const { configV1, app } = buildStack(
      (req) => {
        const token = req.headers.get("authorization");
        if (token === "Bearer lead-token") return { tenantId: tenant.id, actor: lead };
        if (token === "Bearer agent-token") return { tenantId: tenant.id, actor: agent };
        return null;
      },
      { resolveSecret: (_tenantId, ref) => secretMap.get(ref.$secretRef) },
    );

    const rpc = (token: string, body: unknown) =>
      app(
        new Request("https://reviews.invalid/v1/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        }),
      );

    // NIT-2: /mcp/manifest omits config endpoints/resources when configV1 is unset
    const noConfigStack = buildStack(undefined, { disableConfigV1: true });
    const minimalManifest = (await (
      await noConfigStack.app(new Request("https://reviews.invalid/mcp/manifest"))
    ).json()) as { endpoints: Record<string, string>; resources: unknown[] };
    expect(minimalManifest.endpoints).toEqual({ mcp: "/v1/mcp" });
    expect(minimalManifest.resources).toEqual([]);

    // P1-1: Unknown outer keys & wrong types rejected on HTTP /v1/config/* and MCP
    const badValidate = await app(
      new Request("https://reviews.invalid/v1/config/validate", {
        method: "POST",
        headers: { authorization: "Bearer lead-token", "content-type": "application/json" },
        body: JSON.stringify({
          config: { schema: REVIEWS_CONFIG_SCHEMA_ID, schema_version: "1", resources: {} },
          unexpected: true,
        }),
      }),
    );
    expect(badValidate.status).toBe(400);
    expect(await badValidate.json()).toMatchObject({ error: { code: "UNKNOWN_KEY" } });

    const badDiffType = await app(
      new Request("https://reviews.invalid/v1/config/diff", {
        method: "POST",
        headers: { authorization: "Bearer lead-token", "content-type": "application/json" },
        body: JSON.stringify({
          config: { schema: REVIEWS_CONFIG_SCHEMA_ID, schema_version: "1", resources: {} },
          prune: "true",
        }),
      }),
    );
    expect(badDiffType.status).toBe(400);

    const badMcpArgsType = (await (
      await rpc("lead-token", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "reviews_config_export", arguments: "not-an-object" },
      })
    ).json()) as { error: { code: number } };
    expect(badMcpArgsType.error.code).toBe(-32602);

    const badMcpExtraKey = (await (
      await rpc("lead-token", {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "reviews_config_export", arguments: { bogus: 1 } },
      })
    ).json()) as { error: { code: number } };
    expect(badMcpExtraKey.error.code).toBe(-32602);

    // P0-1: Empty, whitespace, quoted-empty, and wildcard preconditions fail closed across HTTP & MCP
    const tinyPatch = {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: { publish_policy: { deadline_days: 9 } },
    };
    for (const badIfMatch of ["", "   ", '""', 'W/""', "*"]) {
      const res = await app(
        new Request("https://reviews.invalid/v1/config/apply", {
          method: "POST",
          headers: {
            authorization: "Bearer lead-token",
            "content-type": "application/json",
            "if-match": badIfMatch,
          },
          body: JSON.stringify({ config: tinyPatch, dry_run: true }),
        }),
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: "INVALID_PRECONDITION" } });
    }
    const mcpEmptyQuoteRev = (await (
      await rpc("lead-token", {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "reviews_config_apply",
          arguments: { config: tinyPatch, expected_revision: '""', dry_run: true },
        },
      })
    ).json()) as { error: { code: number } };
    expect(mcpEmptyQuoteRev.error.code).toBe(-32602);

    // P1-2: Conflicting If-Match vs body.expected_revision & Idempotency-Key vs body.idempotency_key -> 400
    const revConflictHdr = await app(
      new Request("https://reviews.invalid/v1/config/apply", {
        method: "POST",
        headers: {
          authorization: "Bearer lead-token",
          "content-type": "application/json",
          "if-match": '"cfg_0123456789abcdef"',
        },
        body: JSON.stringify({
          config: tinyPatch,
          dry_run: true,
          expected_revision: "cfg_fedcba9876543210",
        }),
      }),
    );
    expect(revConflictHdr.status).toBe(400);
    expect(await revConflictHdr.json()).toMatchObject({
      error: { code: "CONFLICTING_PRECONDITION" },
    });

    const idemConflictHdr = await app(
      new Request("https://reviews.invalid/v1/config/apply", {
        method: "POST",
        headers: {
          authorization: "Bearer lead-token",
          "content-type": "application/json",
          "idempotency-key": "key-from-header",
        },
        body: JSON.stringify({
          config: tinyPatch,
          dry_run: true,
          idempotency_key: "key-from-body",
        }),
      }),
    );
    expect(idemConflictHdr.status).toBe(400);
    expect(await idemConflictHdr.json()).toMatchObject({
      error: { code: "CONFLICTING_PRECONDITION" },
    });

    // P1-2: Unfenced HTTP live apply (dry_run: false without revision/plan_hash) -> 400 PRECONDITION_REQUIRED
    const unfenced = await app(
      new Request("https://reviews.invalid/v1/config/apply", {
        method: "POST",
        headers: { authorization: "Bearer lead-token", "content-type": "application/json" },
        body: JSON.stringify({ config: tinyPatch, dry_run: false }),
      }),
    );
    expect(unfenced.status).toBe(400);
    expect(await unfenced.json()).toMatchObject({ error: { code: "PRECONDITION_REQUIRED" } });

    // P2-8: MCP reviews_config_apply allows agent dry_run: true on non-sensitive sections while rejecting live apply
    const agentMcpDryRun = (await (
      await rpc("agent-token", {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "reviews_config_apply",
          arguments: { config: tinyPatch, dry_run: true },
        },
      })
    ).json()) as {
      result: { structuredContent: { dry_run: boolean; applied: boolean } };
    };
    expect(agentMcpDryRun.result.structuredContent).toMatchObject({
      dry_run: true,
      applied: false,
    });

    // P1-4: Uppercase tenantId canonicalization & full fixture apply
    const upperTenantId = tenant.id.toUpperCase();
    const fixture = buildFullConfigFixture("sec-hardening.myshopify.com");
    const upperPlan = await configV1.diffConfigV1(upperTenantId, fixture);
    const upperApplied = await configV1.applyConfigV1(upperTenantId, lead, fixture, {
      dryRun: false,
      expectedRevision: upperPlan.base_revision,
      planHash: upperPlan.plan_hash,
      idempotencyKey: "sec-idem-live-1",
    });
    expect(upperApplied.applied).toBe(true);

    // A dry run never reads apply receipts, so it cannot probe which keys were used.
    await expect(
      configV1.applyConfigV1(tenant.id, lead, tinyPatch, {
        dryRun: true,
        idempotencyKey: "sec-idem-live-1",
      }),
    ).resolves.toMatchObject({ dry_run: true, applied: false, idempotent_replay: false });
    await expect(
      configV1.applyConfigV1(tenant.id, lead, tinyPatch, {
        dryRun: false,
        idempotencyKey: "sec-idem-live-1",
        expectedRevision: upperApplied.revision,
        planHash: upperPlan.plan_hash,
      }),
    ).rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_CONFLICT" });

    // P2-6: No-op live apply skips DB writes (preserves updated_at) and records idempotency receipt
    const beforeUpdatedAt = await withTenantTransaction(w.pool, tenant.id, async (db) => {
      const r = await db.query<{ updated_at: Date }>(
        "select updated_at from incentive_program where tenant_id = $1",
        [tenant.id],
      );
      return r.rows[0]!.updated_at.toISOString();
    });
    const noopPlan = await configV1.diffConfigV1(tenant.id, upperApplied.config);
    expect(noopPlan.has_changes).toBe(false);
    w.clock.advance(60_000);
    const noopApplied = await configV1.applyConfigV1(tenant.id, lead, upperApplied.config, {
      dryRun: false,
      expectedRevision: noopPlan.base_revision,
      planHash: noopPlan.plan_hash,
      idempotencyKey: "sec-noop-apply",
    });
    expect(noopApplied.applied).toBe(false);
    const afterUpdatedAt = await withTenantTransaction(w.pool, tenant.id, async (db) => {
      const r = await db.query<{ updated_at: Date }>(
        "select updated_at from incentive_program where tenant_id = $1",
        [tenant.id],
      );
      return r.rows[0]!.updated_at.toISOString();
    });
    expect(afterUpdatedAt).toBe(beforeUpdatedAt);

    // P0-3: Presigned query string stored in DB is stripped unconditionally on export (even for lead)
    await withTenantTransaction(w.pool, tenant.id, async (db) => {
      await db.query(
        `update retail_syndication_target
            set endpoint_url = 'https://syndication.walmart-partner.example/v1/reviews?X-Amz-Signature=topsecret123'
          where tenant_id = $1 and partner = 'walmart'`,
        [tenant.id],
      );
      await db.query(
        `update outbound_webhook_endpoint
            set url = 'https://hooks.northwind-goods.example/reviews?token=leak456'
          where tenant_id = $1 and config_key = 'crm-events'`,
        [tenant.id],
      );
    });
    const strippedExport = await configV1.exportConfigV1(tenant.id, lead);
    expect(strippedExport.config.resources.retail_syndication_targets[0]!.endpoint_url).toBe(
      "https://syndication.walmart-partner.example/v1/reviews",
    );
    expect(strippedExport.config.resources.outbound_webhooks[0]!.url).toBe(
      "https://hooks.northwind-goods.example/reviews",
    );

    // P1-5: Full-URL path change on shared host does NOT carry over old webhook secret;
    // syndication target URL/header/ref change without resolvable credential fails 400 CREDENTIAL_REQUIRED_ON_CHANGE;
    // unsafe CRLF credential fails 400 INVALID_RESOLVED_CREDENTIAL
    const beforeWebhookRow = await withTenantTransaction(w.pool, tenant.id, async (db) => {
      const r = await db.query<{ signing_secret_enc: string; signing_secret_key_id: string }>(
        "select signing_secret_enc, signing_secret_key_id from outbound_webhook_endpoint where tenant_id = $1 and config_key = 'crm-events'",
        [tenant.id],
      );
      return r.rows[0]!;
    });
    // Also proves P1-4: ciphertext sealed via uppercase tenantId decrypts cleanly under canonical lowercase tenant.id!
    expect(
      decryptTenantText(
        keyring,
        tenant.id,
        "outbound_webhook_secret",
        beforeWebhookRow.signing_secret_key_id,
        beforeWebhookRow.signing_secret_enc,
      ),
    ).toBe("webhook-secret-v1-32bytes-padding!!");
    secretMap.set("env:NORTHWIND_WEBHOOK_SECRET", "webhook-secret-v2-rotated-32bytes!!");
    const movedWebhookPatch = {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: {
        outbound_webhooks: [
          {
            key: "crm-events",
            url: "https://hooks.northwind-goods.example/new-path",
            topics: ["incentive.issued" as const, "review.published" as const],
            enabled: true,
            signing_secret_ref: { $secretRef: "env:NORTHWIND_WEBHOOK_SECRET" },
          },
        ],
      },
    };
    const movedWhPlan = await configV1.diffConfigV1(tenant.id, movedWebhookPatch);
    await configV1.applyConfigV1(tenant.id, lead, movedWebhookPatch, {
      dryRun: false,
      expectedRevision: movedWhPlan.base_revision,
      planHash: movedWhPlan.plan_hash,
    });
    const afterWebhookRow = await withTenantTransaction(w.pool, tenant.id, async (db) => {
      const r = await db.query<{ signing_secret_enc: string; signing_secret_key_id: string }>(
        "select signing_secret_enc, signing_secret_key_id from outbound_webhook_endpoint where tenant_id = $1 and config_key = 'crm-events'",
        [tenant.id],
      );
      return r.rows[0]!;
    });
    expect(afterWebhookRow.signing_secret_enc).not.toBe(beforeWebhookRow.signing_secret_enc);
    expect(
      decryptTenantText(
        keyring,
        tenant.id,
        "outbound_webhook_secret",
        afterWebhookRow.signing_secret_key_id,
        afterWebhookRow.signing_secret_enc,
      ),
    ).toBe("webhook-secret-v2-rotated-32bytes!!");

    // NIT-R1: Empty/whitespace resolved webhook secret fails 400 INVALID_CREDENTIAL
    secretMap.set("env:NORTHWIND_WEBHOOK_SECRET", "   ");
    const blankSecretWhPatch = {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: {
        outbound_webhooks: [
          {
            key: "crm-events",
            url: "https://hooks.northwind-goods.example/blank-check",
            topics: ["review.published" as const],
            enabled: true,
            signing_secret_ref: { $secretRef: "env:NORTHWIND_WEBHOOK_SECRET" },
          },
        ],
      },
    };
    const blankWhPlan = await configV1.diffConfigV1(tenant.id, blankSecretWhPatch);
    await expect(
      configV1.applyConfigV1(tenant.id, lead, blankSecretWhPatch, {
        dryRun: false,
        expectedRevision: blankWhPlan.base_revision,
        planHash: blankWhPlan.plan_hash,
      }),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_CREDENTIAL" });

    // Syndication target URL path change when secret is NOT resolvable -> 400 CREDENTIAL_REQUIRED_ON_CHANGE
    secretMap.delete("env:WALMART_SYNDICATION_TOKEN");
    const movedSynPatch = {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: {
        retail_syndication_targets: [
          {
            partner: "walmart" as const,
            channel: "retail_syndication" as const,
            transport: "https_push" as const,
            endpoint_url: "https://syndication.walmart-partner.example/v2/reviews",
            partner_account_id: "nw-acct-42",
            auth_header_name: "x-api-key",
            auth_secret_ref: { $secretRef: "env:WALMART_SYNDICATION_TOKEN" },
            enabled: true,
          },
        ],
      },
    };
    const movedSynPlan = await configV1.diffConfigV1(tenant.id, movedSynPatch);
    await expect(
      configV1.applyConfigV1(tenant.id, lead, movedSynPatch, {
        dryRun: false,
        expectedRevision: movedSynPlan.base_revision,
        planHash: movedSynPlan.plan_hash,
      }),
    ).rejects.toMatchObject({ status: 400, code: "CREDENTIAL_REQUIRED_ON_CHANGE" });

    // Unsafe CRLF in resolved syndication credential -> 400 INVALID_CREDENTIAL
    secretMap.set("env:WALMART_SYNDICATION_TOKEN", "bad\r\nInjected: header");
    await expect(
      configV1.applyConfigV1(tenant.id, lead, movedSynPatch, {
        dryRun: false,
        expectedRevision: movedSynPlan.base_revision,
        planHash: movedSynPlan.plan_hash,
      }),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_CREDENTIAL" });

    // P2-1: Refuse pruning retail_syndication_targets with open GDPR removal deliveries (409)
    await withTenantTransaction(w.pool, tenant.id, async (db) => {
      const targetRow = await db.query<{ id: string }>(
        "select id from retail_syndication_target where tenant_id = $1 and partner = 'walmart'",
        [tenant.id],
      );
      await db.query(
        `insert into retail_syndication_delivery
           (id, tenant_id, target_id, batch_key, status, review_count, payload_sha256,
            payload_bytes, attempts, next_attempt_at, created_at, delivery_kind, removed_review_ids)
         values (gen_random_uuid(), $1, $2, 'gdpr-removal-1', 'pending', 1, $3, 128, 0, now(), now(), 'removal', '{}'::uuid[])`,
        [tenant.id, targetRow.rows[0]!.id, "b".repeat(64)],
      );
    });
    const pruneSynDoc = {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: { retail_syndication_targets: [] },
    };
    const pruneSynPlan = await configV1.diffConfigV1(tenant.id, pruneSynDoc, { prune: true });
    await expect(
      configV1.applyConfigV1(tenant.id, lead, pruneSynDoc, {
        dryRun: false,
        prune: true,
        authorizeDestructive: true,
        expectedRevision: pruneSynPlan.base_revision,
        planHash: pruneSynPlan.plan_hash,
      }),
    ).rejects.toMatchObject({ status: 409, code: "PRUNE_BLOCKED_PENDING_REMOVAL" });

    // P2-2: Uninstalled / redacting tenant rejected on live apply (409 TENANT_INACTIVE)
    await w.pool.query("update tenant set uninstalled_at = now() where id = $1", [tenant.id]);
    const inactivePlan = await configV1.diffConfigV1(tenant.id, tinyPatch);
    await expect(
      configV1.applyConfigV1(tenant.id, lead, tinyPatch, {
        dryRun: false,
        expectedRevision: inactivePlan.base_revision,
        planHash: inactivePlan.plan_hash,
      }),
    ).rejects.toMatchObject({ status: 409, code: "TENANT_INACTIVE" });
  });

  it("R16 P2-07 & P2-08 enforce expanded config node and byte bounds across profile, webhook, and config apply paths", async () => {
    const tenant = await w.tenant("r16-limits.myshopify.com");
    const { configV1 } = buildStack(() => ({ tenantId: tenant.id, actor: lead }));

    // 9,950 exclusions rejected on legacy profile plan/apply so rollback snapshots stay <= 10,000 nodes.
    const exportedProfile = await w.core.exportProfile(tenant.id);
    const overNodes = Array.from({ length: 9_950 }, (_, i) => `sku-item-${i}`);
    await expect(
      w.core.planProfile(tenant.id, {
        ...exportedProfile.profile,
        requestPolicy: { ...exportedProfile.profile.requestPolicy, excludedProductIds: overNodes },
      }),
    ).rejects.toMatchObject({ code: "profile_invalid" });

    // Oversized canonical config (> 900 KiB) rejected before commit on validate and diff.
    const longPrefix = "k".repeat(115);
    const overBytes = Array.from(
      { length: 8_200 },
      (_, i) => `${longPrefix}-${String(i).padStart(5, "0")}`,
    );
    const overBytesDoc = {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: { request_policy: { excluded_product_ids: overBytes } },
    };
    const checkedOverBytes = configV1.validateConfigV1(overBytesDoc);
    expect(checkedOverBytes.valid).toBe(false);
    expect(checkedOverBytes.issues[0]?.code).toBe("STRUCTURE_LIMIT_EXCEEDED");
    await expect(configV1.diffConfigV1(tenant.id, overBytesDoc)).rejects.toMatchObject({
      status: 400,
      code: "CONFIG_INVALID",
    });

    // 9,000 x 65-char exclusion IDs fit within 900 KiB doc limit and 8 MiB receipt limit.
    const prefix59 = "p".repeat(59);
    const validLarge = Array.from(
      { length: 9_000 },
      (_, i) => `${prefix59}-${String(i).padStart(5, "0")}`,
    );
    const validLargeDoc = {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: { request_policy: { excluded_product_ids: validLarge } },
    };
    const plan = await configV1.diffConfigV1(tenant.id, validLargeDoc);
    const receipt = await configV1.applyConfigV1(tenant.id, lead, validLargeDoc, {
      dryRun: false,
      expectedRevision: plan.base_revision,
      planHash: plan.plan_hash,
      idempotencyKey: "r16-large-9000",
    });
    expect(receipt.applied).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(receipt), "utf8")).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(configV1.validateConfigV1(receipt.rollback_snapshot).valid).toBe(true);
  });

  it("R17 P2-01..06 enforces atomic group upserts, serialization locks, policy/disable byte bounds, host slot projection, and 501-member rollbacks", async () => {
    // P2-02: Atomic group upsert rolls back the group when combined members exceed 10,000 nodes.
    const tenantAtomic = await w.tenant("r17-atomic.myshopify.com");
    const { configV1, productGroups } = buildStack(() => ({
      tenantId: tenantAtomic.id,
      actor: lead,
    }));
    const exportedAtomic = await configV1.exportConfigV1(tenantAtomic.id);
    // Count current nodes to land at exactly 9,995 nodes.
    const baseNodes = countJsonNodes(exportedAtomic.config);
    const padCount = 9_995 - baseNodes;
    const padIds = Array.from({ length: padCount }, (_, i) => `p${i}`);
    const padDoc = {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: { request_policy: { excluded_product_ids: padIds } },
    };
    const padPlan = await configV1.diffConfigV1(tenantAtomic.id, padDoc);
    await configV1.applyConfigV1(tenantAtomic.id, lead, padDoc, {
      dryRun: false,
      expectedRevision: padPlan.base_revision,
      planHash: padPlan.plan_hash,
      idempotencyKey: "r17-pad-9995",
    });
    expect(countJsonNodes((await configV1.exportConfigV1(tenantAtomic.id)).config)).toBe(9_995);

    // P2-02: Group (5 nodes) + 1 member (3 nodes) = 10,003 > 10,000 -> must fail AND leave 0 groups persisted.
    await expect(
      productGroups.upsertGroup(
        tenantAtomic.id,
        { groupKey: "atomic-grp", scope: "bundle", title: "Atomic" },
        [{ productId: "sku-one", role: "primary" }],
      ),
    ).rejects.toMatchObject({ code: "invalid_command" });
    expect(await productGroups.listGroups(tenantAtomic.id)).toHaveLength(0);

    // P2-01: Two concurrent 5-node group creations at 9,995 nodes serialize; only one succeeds (10,000), the second fails.
    const results = await Promise.allSettled([
      productGroups.createGroup(tenantAtomic.id, {
        groupKey: "race-a",
        scope: "bundle",
        title: "Race A",
      }),
      productGroups.createGroup(tenantAtomic.id, {
        groupKey: "race-b",
        scope: "bundle",
        title: "Race B",
      }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(countJsonNodes((await configV1.exportConfigV1(tenantAtomic.id)).config)).toBe(10_000);

    // P2-05: At 10,000 nodes after Config v1 apply, planning a profile adding a new host secret slot fails during planProfile (not just applyProfile).
    const curProf = await w.core.exportProfile(tenantAtomic.id);
    await expect(
      w.core.planProfile(tenantAtomic.id, {
        ...curProf.profile,
        host: {
          ...curProf.profile.host,
          secretSlots: {
            ...curProf.profile.host.secretSlots,
            revalidateSecretSlot: "NEW_REVALIDATE_SLOT",
          },
        },
      }),
    ).rejects.toMatchObject({ code: "profile_invalid" });

    // P2-04: Legacy publishPolicy at exact 921,600-byte boundary rejects increasing decision_sla_hours from 48 to 100 (+1 byte).
    const tenantBytes = await w.tenant("r17-bytes.myshopify.com");
    const stackBytes = buildStack(() => ({ tenantId: tenantBytes.id, actor: lead }));
    const expBytes = await stackBytes.configV1.exportConfigV1(tenantBytes.id);
    const targetBytes = 900 * 1024;
    const baseLen = Buffer.byteLength(JSON.stringify(expBytes.config), "utf8");
    const entryLen = 100;
    const fullCount = Math.floor((targetBytes - baseLen - 10) / entryLen);
    const byteIds = Array.from(
      { length: fullCount },
      (_, i) => `sku-${"a".repeat(88)}${String(i).padStart(5, "0")}`,
    );
    const diffCheck = await stackBytes.configV1.diffConfigV1(tenantBytes.id, {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: { request_policy: { excluded_product_ids: byteIds } },
    });
    const rem = targetBytes - Buffer.byteLength(JSON.stringify(diffCheck.desired), "utf8");
    byteIds.push(`z${"b".repeat(rem - 4)}`);
    const exactBytesDoc = {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: { request_policy: { excluded_product_ids: byteIds } },
    };
    const exactBytesPlan = await stackBytes.configV1.diffConfigV1(tenantBytes.id, exactBytesDoc);
    await stackBytes.configV1.applyConfigV1(tenantBytes.id, lead, exactBytesDoc, {
      dryRun: false,
      expectedRevision: exactBytesPlan.base_revision,
      planHash: exactBytesPlan.plan_hash,
      idempotencyKey: "r17-exact-bytes",
    });
    expect(
      Buffer.byteLength(
        JSON.stringify((await stackBytes.configV1.exportConfigV1(tenantBytes.id)).config),
        "utf8",
      ),
    ).toBe(targetBytes);
    await expect(
      w.core.publishPolicy(
        tenantBytes.id,
        {
          checks: { profanity: true, personal_info: true, spam_links: true, duplicate: true },
          auto_publish_clean: false,
          decision_sla_hours: 100,
          deadline_days: 14,
        },
        lead,
      ),
    ).rejects.toMatchObject({ code: "policy_invalid" });

    // P2-06: 500 members + 1 incremental member = 501 members produces a valid re-applicable rollback snapshot.
    const tenant501 = await w.tenant("r17-501.myshopify.com");
    const stack501 = buildStack(() => ({ tenantId: tenant501.id, actor: lead }));
    const first500 = Array.from({ length: 500 }, (_, i) => ({
      productId: `sku-m-${String(i).padStart(4, "0")}`,
      role: "member" as const,
    }));
    await stack501.productGroups.createGroup(
      tenant501.id,
      { groupKey: "large-grp", scope: "sku_family", title: "Large group" },
      first500,
    );
    await stack501.productGroups.addMembers(tenant501.id, "large-grp", [
      { productId: "sku-m-0500", role: "member" },
    ]);
    const widgetPatch = {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: { widgets: { page_size: 25 } },
    };
    const wPlan = await stack501.configV1.diffConfigV1(tenant501.id, widgetPatch);
    const wReceipt = await stack501.configV1.applyConfigV1(tenant501.id, lead, widgetPatch, {
      dryRun: false,
      expectedRevision: wPlan.base_revision,
      planHash: wPlan.plan_hash,
      idempotencyKey: "r17-501-widget",
    });
    expect(wReceipt.rollback_snapshot.resources.product_review_groups[0]?.members).toHaveLength(
      501,
    );
    expect(stack501.configV1.validateConfigV1(wReceipt.rollback_snapshot).valid).toBe(true);
    const rbPlan = await stack501.configV1.diffConfigV1(tenant501.id, wReceipt.rollback_snapshot);
    expect(rbPlan.has_changes).toBe(true);

    // R18 P2-04 & P2-05: repeatable-read snapshot exports stay consistent without blocking, and webhook deletion serializes with config apply.
    const tenantConc = await w.tenant("r18-concurrency.myshopify.com");
    const stackConc = buildStack(() => ({ tenantId: tenantConc.id, actor: lead }));
    await stackConc.billing.recordSubscriptionUpdate(tenantConc.id, {
      planTier: "scale",
      status: "active",
      externalSubscriptionId: "sub_r18_concurrency",
    });
    const createdHook = await stackConc.outboundWebhooks.createEndpoint(
      tenantConc.id,
      { url: "https://hooks.example.com/r18", topics: ["review.published"] },
      lead,
    );
    const beforeConc = await stackConc.configV1.exportConfigV1(tenantConc.id);
    const disableHookDoc = {
      ...beforeConc.config,
      resources: {
        ...beforeConc.config.resources,
        outbound_webhooks: beforeConc.config.resources.outbound_webhooks.map((wh) => ({
          ...wh,
          enabled: false,
        })),
      },
    };
    const concPlan = await stackConc.configV1.diffConfigV1(tenantConc.id, disableHookDoc);
    const [delResult, applyResult, exportResult] = await Promise.allSettled([
      stackConc.outboundWebhooks.deleteEndpoint(tenantConc.id, createdHook.endpoint.id, lead),
      stackConc.configV1.applyConfigV1(tenantConc.id, lead, disableHookDoc, {
        dryRun: false,
        expectedRevision: concPlan.base_revision,
        planHash: concPlan.plan_hash,
        idempotencyKey: "r18-webhook-race",
      }),
      stackConc.configV1.exportConfigV1(tenantConc.id),
    ]);
    expect(delResult.status).toBe("fulfilled");
    expect(exportResult.status).toBe("fulfilled");
    if (exportResult.status === "fulfilled") {
      expect(stackConc.configV1.validateConfigV1(exportResult.value.config).valid).toBe(true);
    }
    if (applyResult.status === "fulfilled") {
      expect(applyResult.value.after_revision).toBe(concPlan.desired_revision);
    } else {
      expect(applyResult.reason).toMatchObject({ status: 409, code: "REVISION_CONFLICT" });
    }
  });
});

/** What `promise` rejects with, or null. */
function caught(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (error: unknown) => error,
  );
}

/** The diff, a dry run and a live apply of `doc` all fail closed with 409. */
async function expectLegacyRefused(
  store: { readonly tenantId: string; readonly configV1: ReviewsConfigService },
  doc: ReviewsConfigDocumentV1,
  currencyCode: string,
) {
  const refusal = {
    status: 409,
    code: "LEGACY_CURRENCY_RECONCILIATION_REQUIRED",
    detail: { currencyCode },
  };
  const diffError = await caught(store.configV1.diffConfigV1(store.tenantId, doc));
  expect(diffError).toBeInstanceOf(ConfigV1Error);
  expect(diffError).toMatchObject(refusal);
  const { revision } = await store.configV1.exportConfigV1(store.tenantId);
  for (const dryRun of [true, false]) {
    const error = await caught(
      store.configV1.applyConfigV1(store.tenantId, lead, doc, {
        dryRun,
        expectedRevision: revision,
        planHash: `sha256:${"0".repeat(64)}`,
      }),
    );
    expect(error).toBeInstanceOf(ConfigV1Error);
    expect(error).toMatchObject(refusal);
  }
}

/** The export with `patch` applied to one section. */
/** What a hundredths amount is in the currency's minor units: JPY has 0 decimals, KWD 3. */
const minorUnits = (currencyCode: "JPY" | "KWD", hundredths: number) =>
  currencyCode === "JPY" ? hundredths / 100 : hundredths * 10;

function edited(
  doc: ReviewsConfigDocumentV1,
  section: "incentive_program" | "widgets",
  patch: Record<string, unknown>,
): ReviewsConfigDocumentV1 {
  return {
    ...doc,
    resources: { ...doc.resources, [section]: { ...doc.resources[section], ...patch } },
  };
}

// R39-P1-01: a program saved in hundredths before 0077 keeps its unit through Config v1. An edit
// that leaves the reward alone writes the stored hundredths back, still marked legacy, and an
// edit that restates the reward is refused until the merchant confirms the amount.
describe("Config v1 apply on a pre-0077 legacy_hundredths incentive program", () => {
  let w: World;
  const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
  const HISTORICAL_DISCLOSURE = "Reviewer received a coupon for sharing an honest review.";

  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function legacyStore(
    currencyCode: "JPY" | "KWD",
    options: {
      readonly rewardValue?: number;
      readonly minOrderCents?: number;
      readonly disclosureText?: string;
    } = {},
  ) {
    const tenant = await w.tenant();
    const rewardValue = options.rewardValue ?? 10_000;
    await w.pool.query(
      `insert into incentive_program
         (tenant_id, enabled, reward_type, reward_value, currency_code, min_order_cents,
          code_prefix, expires_in_days, require_media, disclosure_text, updated_at,
          amount_unit_scale)
       values ($1, true, 'fixed_amount_off', $2, $3, $5, 'LEGACY', 7, false, $4, now(),
               'legacy_hundredths')`,
      [
        tenant.id,
        rewardValue,
        currencyCode,
        // What a pre-0077 release showed for these hundredths: JPY 10000 was ¥100.
        options.disclosureText ??
          renderStructuredIncentiveDisclosure({
            rewardType: "fixed_amount_off",
            rewardValue: minorUnits(currencyCode, rewardValue),
            currencyCode,
            requireMedia: false,
            presetId: "standard",
          }),
        options.minOrderCents ?? 500_000,
      ],
    );
    const provider = createMemoryCouponProvider();
    return {
      tenantId: tenant.id,
      provider,
      configV1: createReviewsConfigService({ pool: w.pool, clock: w.clock, keyring }),
      incentives: createIncentiveService({
        pool: w.pool,
        clock: w.clock,
        couponProvider: provider,
      }),
    };
  }

  const storedRow = async (tenantId: string) =>
    (
      await w.pool.query<Record<string, unknown>>(
        "select to_jsonb(p) as row from incentive_program p where tenant_id = $1",
        [tenantId],
      )
    ).rows[0]!.row as Record<string, unknown>;

  /** A manual award on a fresh review that passed checks: refused before any provider call. */
  async function expectIssueRefused(store: Awaited<ReturnType<typeof legacyStore>>, n: number) {
    const { reviewId } = await w.core.submitReview(
      store.tenantId,
      reviewInput({ order: { orderId: `legacy-order-${n}`, lineItemId: "li-1" } }),
    );
    await expect(store.incentives.issueForReview(store.tenantId, reviewId)).rejects.toMatchObject({
      code: "command_conflict",
      detail: { reason: "legacy_currency_amount_reconciliation_required" },
    });
    expect(store.provider.issued).toEqual([]);
    const { rows } = await w.pool.query(
      "select 1 from incentive_issuance where tenant_id = $1 and review_id = $2",
      [store.tenantId, reviewId],
    );
    expect(rows).toEqual([]);
  }

  async function applyBoth(
    store: Awaited<ReturnType<typeof legacyStore>>,
    doc: ReviewsConfigDocumentV1,
  ) {
    const plan = await store.configV1.diffConfigV1(store.tenantId, doc);
    expect(plan.has_changes).toBe(true);
    const dry = await store.configV1.applyConfigV1(store.tenantId, lead, doc);
    expect(dry).toMatchObject({ dry_run: true, applied: false });
    const live = await store.configV1.applyConfigV1(store.tenantId, lead, doc, {
      dryRun: false,
      expectedRevision: plan.base_revision,
      planHash: plan.plan_hash,
    });
    expect(live.applied).toBe(true);
  }

  it.each([
    ["JPY", "¥200"],
    ["KWD", "KWD\u00a0200.000"],
  ] as const)(
    "%s: a rating-gated stored disclosure states the %s minimum in Studio and the export, and diffs clean (R41-P2-03, R42-P2-01)",
    async (currencyCode, minimum) => {
      const store = await legacyStore(currencyCode, {
        minOrderCents: 20_000,
        disclosureText: "Only 5-star reviews get coupons.",
      });
      const stated = `Reviewer received a thank-you coupon on orders of ${minimum} or more after submitting an honest review (equal reward for all ratings).`;
      const studio = await store.incentives.getProgram(store.tenantId);
      expect(studio).toMatchObject({
        rewardValue: 10_000,
        minOrderCents: 20_000,
        amountUnitScale: "legacy_hundredths",
        disclosureText: stated,
      });
      const exported = await store.configV1.exportConfigV1(store.tenantId);
      const section = exported.config.resources.incentive_program;
      expect(section).toMatchObject({
        reward_value: 10_000,
        min_order_cents: 20_000,
        amount_unit_scale: "legacy_hundredths",
        disclosure_text: stated,
      });
      const plan = await store.configV1.diffConfigV1(store.tenantId, exported.config);
      expect(plan.summary).toMatchObject({ create: 0, update: 0, delete: 0 });
    },
  );

  it.each([
    ["JPY", "¥100", "¥200"],
    ["KWD", "KWD\u00a0100.000", "KWD\u00a0200.000"],
  ] as const)(
    "%s: a rating-gated stored disclosure asking for media states %s off orders of %s in Studio and the export, and diffs clean (R42-P2-01)",
    async (currencyCode, amount, minimum) => {
      const store = await legacyStore(currencyCode, {
        minOrderCents: 20_000,
        disclosureText: "Only 5-star reviews get coupons.",
      });
      await w.pool.query("update incentive_program set require_media = true where tenant_id = $1", [
        store.tenantId,
      ]);
      const stated = `Reviewer received a thank-you coupon for ${amount} off on orders of ${minimum} or more after submitting an honest review with a photo or video (equal reward for all ratings).`;
      expect((await store.incentives.getProgram(store.tenantId)).disclosureText).toBe(stated);
      const exported = await store.configV1.exportConfigV1(store.tenantId);
      expect(exported.config.resources.incentive_program).toMatchObject({
        reward_value: 10_000,
        min_order_cents: 20_000,
        amount_unit_scale: "legacy_hundredths",
        disclosure_text: stated,
      });
      expect(store.configV1.validateConfigV1(exported.config).valid).toBe(true);
      const plan = await store.configV1.diffConfigV1(store.tenantId, exported.config);
      expect(plan.summary).toMatchObject({ create: 0, update: 0, delete: 0 });
    },
  );

  it.each(["JPY", "KWD"] as const)(
    "%s: an expires_in_days-only edit keeps the hundredths and the coupon refusal",
    async (currencyCode) => {
      const store = await legacyStore(currencyCode);
      const exported = await store.configV1.exportConfigV1(store.tenantId);
      expect(exported.config.resources.incentive_program).toMatchObject({
        reward_value: 10_000,
        min_order_cents: 500_000,
        currency_code: currencyCode,
        expires_in_days: 7,
      });
      await applyBoth(store, edited(exported.config, "incentive_program", { expires_in_days: 14 }));
      expect(await storedRow(store.tenantId)).toMatchObject({
        amount_unit_scale: "legacy_hundredths",
        reward_value: 10_000,
        min_order_cents: 500_000,
        currency_code: currencyCode,
        expires_in_days: 14,
      });
      await expectIssueRefused(store, 1);
    },
  );

  it.each(["JPY", "KWD"] as const)(
    "%s: a widgets-only edit with a repaired historical disclosure keeps the hundredths",
    async (currencyCode) => {
      const store = await legacyStore(currencyCode, { disclosureText: HISTORICAL_DISCLOSURE });
      const exported = await store.configV1.exportConfigV1(store.tenantId);
      // The export repairs the historical wording, so a live apply rewrites the program.
      expect(exported.config.resources.incentive_program.disclosure_text).not.toBe(
        HISTORICAL_DISCLOSURE,
      );
      const pageSize = exported.config.resources.widgets.page_size === 20 ? 10 : 20;
      await applyBoth(store, edited(exported.config, "widgets", { page_size: pageSize }));
      expect(await storedRow(store.tenantId)).toMatchObject({
        amount_unit_scale: "legacy_hundredths",
        reward_value: 10_000,
        min_order_cents: 500_000,
        currency_code: currencyCode,
        disclosure_text: exported.config.resources.incentive_program.disclosure_text,
      });
      expect(
        (await store.configV1.exportConfigV1(store.tenantId)).config.resources.widgets.page_size,
      ).toBe(pageSize);
      await expectIssueRefused(store, 2);
    },
  );

  const monetaryEdits = [
    ["reward_value", { reward_value: 20_000, disclosure_text: undefined }],
    [
      "currency_code",
      { currency_code: "USD", disclosure_text: undefined, amount_unit_scale: undefined },
    ],
    ["min_order_cents", { min_order_cents: 1000 }],
    [
      "reward_type",
      {
        reward_type: "percentage_off",
        reward_value: 10,
        currency_code: null,
        disclosure_text: undefined,
        amount_unit_scale: undefined,
      },
    ],
  ] as const;
  it.each(
    (["JPY", "KWD"] as const).flatMap((currencyCode) =>
      monetaryEdits.map(([field, patch]) => [currencyCode, field, patch] as const),
    ),
  )(
    "%s: changing %s is refused with 409 on dry run and live apply",
    async (currencyCode, _field, patch) => {
      const store = await legacyStore(currencyCode);
      const before = await storedRow(store.tenantId);
      const exported = await store.configV1.exportConfigV1(store.tenantId);
      const doc = edited(exported.config, "incentive_program", patch);
      await expectLegacyRefused(store, doc, currencyCode);
      expect(await storedRow(store.tenantId)).toEqual(before);
    },
  );

  async function confirmedStore(currencyCode: "JPY" | "KWD", minOrderCents: number | null) {
    const tenant = await w.tenant();
    const incentives = createIncentiveService({
      pool: w.pool,
      clock: w.clock,
      couponProvider: createMemoryCouponProvider(),
    });
    await incentives.upsertProgram(
      tenant.id,
      {
        enabled: true,
        rewardType: "fixed_amount_off",
        rewardValue: 10_000,
        currencyCode,
        minOrderCents,
        codePrefix: "LEGACY",
        expiresInDays: 7,
        requireMedia: false,
        disclosurePresetId: "standard",
      },
      lead,
    );
    return {
      tenantId: tenant.id,
      incentives,
      configV1: createReviewsConfigService({ pool: w.pool, clock: w.clock, keyring }),
    };
  }

  it.each(["JPY", "KWD"] as const)(
    "%s: exports the hundredths marker, so the legacy 10000 and a confirmed 10000 hash differently",
    async (currencyCode) => {
      const legacy = await legacyStore(currencyCode);
      const confirmed = await confirmedStore(currencyCode, 500_000);
      const legacyExport = await legacy.configV1.exportConfigV1(legacy.tenantId);
      const confirmedExport = await confirmed.configV1.exportConfigV1(confirmed.tenantId);
      expect(legacyExport.config.resources.incentive_program).toMatchObject({
        reward_value: 10_000,
        min_order_cents: 500_000,
        amount_unit_scale: "legacy_hundredths",
      });
      expect(confirmedExport.config.resources.incentive_program).not.toHaveProperty(
        "amount_unit_scale",
      );
      // The same stored numbers state different amounts: hundredths against minor units.
      const {
        amount_unit_scale: _scale,
        disclosure_text: legacyDisclosure,
        ...legacyTerms
      } = legacyExport.config.resources.incentive_program;
      const { disclosure_text: confirmedDisclosure, ...confirmedTerms } =
        confirmedExport.config.resources.incentive_program;
      expect(legacyTerms).toEqual(confirmedTerms);
      expect(legacyDisclosure).toContain(
        currencyCode === "JPY"
          ? "¥100 off on orders of ¥5,000 or more"
          : "KWD\u00a0100.000 off on orders of KWD\u00a05,000.000 or more",
      );
      expect(confirmedDisclosure).toContain(
        currencyCode === "JPY"
          ? "¥10,000 off on orders of ¥500,000 or more"
          : "KWD\u00a010.000 off on orders of KWD\u00a0500.000 or more",
      );
      expect(legacyExport.content_sha256).not.toBe(confirmedExport.content_sha256);
      expect(legacy.configV1.validateConfigV1(legacyExport.config).valid).toBe(true);
      const plan = await legacy.configV1.diffConfigV1(legacy.tenantId, legacyExport.config);
      expect(plan.has_changes).toBe(false);
    },
  );

  it.each(
    (["JPY", "KWD"] as const).flatMap((currencyCode) =>
      ([500_000, null] as const).map((minOrderCents) => [currencyCode, minOrderCents] as const),
    ),
  )(
    "%s (minimum %s): refuses the legacy export on a fresh store with 409",
    async (currencyCode, minOrderCents) => {
      const source = await legacyStore(currencyCode);
      if (minOrderCents === null) {
        await w.pool.query(
          "update incentive_program set min_order_cents = null where tenant_id = $1",
          [source.tenantId],
        );
      }
      const exported = await source.configV1.exportConfigV1(source.tenantId);
      expect(exported.config.resources.incentive_program).toMatchObject({
        min_order_cents: minOrderCents,
        amount_unit_scale: "legacy_hundredths",
      });
      const fresh = await w.tenant();
      const target = {
        tenantId: fresh.id,
        configV1: createReviewsConfigService({ pool: w.pool, clock: w.clock, keyring }),
      };
      await expectLegacyRefused(target, exported.config, currencyCode);
      const { rows } = await w.pool.query("select 1 from incentive_program where tenant_id = $1", [
        fresh.id,
      ]);
      expect(rows).toEqual([]);
    },
  );

  it.each(["JPY", "KWD"] as const)(
    "%s: refuses a pre-reconciliation rollback snapshot after the store confirms minor units",
    async (currencyCode) => {
      const store = await legacyStore(currencyCode);
      const exported = await store.configV1.exportConfigV1(store.tenantId);
      const dry = await store.configV1.applyConfigV1(
        store.tenantId,
        lead,
        edited(exported.config, "incentive_program", { expires_in_days: 14 }),
      );
      const snapshot = dry.rollback_snapshot;
      expect(snapshot.resources.incentive_program.amount_unit_scale).toBe("legacy_hundredths");
      await store.incentives.upsertProgram(
        store.tenantId,
        {
          enabled: true,
          rewardType: "fixed_amount_off",
          rewardValue: 10_000,
          currencyCode,
          minOrderCents: 500_000,
          codePrefix: "LEGACY",
          expiresInDays: 7,
          requireMedia: false,
          disclosurePresetId: "standard",
        },
        lead,
      );
      const confirmed = await storedRow(store.tenantId);
      expect(confirmed).toMatchObject({ amount_unit_scale: "iso4217_minor", reward_value: 10_000 });
      await expectLegacyRefused(store, snapshot, currencyCode);
      expect(await storedRow(store.tenantId)).toEqual(confirmed);
    },
  );

  it("refuses restating the legacy amounts as minor units through Config v1", async () => {
    const store = await legacyStore("JPY");
    const before = await storedRow(store.tenantId);
    const exported = await store.configV1.exportConfigV1(store.tenantId);
    await expectLegacyRefused(
      store,
      // The disclosure is restated too, so only the reconciliation guard can refuse it.
      edited(exported.config, "incentive_program", {
        amount_unit_scale: "iso4217_minor",
        disclosure_text: undefined,
      }),
      "JPY",
    );
    expect(await storedRow(store.tenantId)).toEqual(before);
  });

  it.each([
    [
      "a 2-decimal currency",
      { rewardType: "fixed_amount_off", rewardValue: 500, currencyCode: "USD" },
    ],
    ["a percentage", { rewardType: "percentage_off", rewardValue: 10, currencyCode: null }],
  ] as const)("rejects legacy_hundredths on %s as invalid", async (_label, facts) => {
    const store = await legacyStore("JPY");
    const exported = await store.configV1.exportConfigV1(store.tenantId);
    const section = {
      reward_type: facts.rewardType,
      reward_value: facts.rewardValue,
      currency_code: facts.currencyCode,
      min_order_cents: null,
      disclosure_text: renderStructuredIncentiveDisclosure({
        ...facts,
        requireMedia: false,
        presetId: "standard",
      }),
    };
    const valid = edited(exported.config, "incentive_program", section);
    const { amount_unit_scale: _scale, ...confirmedSection } = valid.resources.incentive_program;
    expect(
      store.configV1.validateConfigV1(
        edited(valid, "incentive_program", { ...confirmedSection, amount_unit_scale: undefined }),
      ).valid,
    ).toBe(true);
    const result = store.configV1.validateConfigV1(
      edited(valid, "incentive_program", { amount_unit_scale: "legacy_hundredths" }),
    );
    expect(result.valid).toBe(false);
    expect(result.issues).toEqual([
      expect.objectContaining({ path: "resources.incentive_program.amount_unit_scale" }),
    ]);
  });

  it("writes back a raw legacy amount above today's cap unchanged on a non-monetary edit", async () => {
    const store = await legacyStore("JPY", { rewardValue: 200_000 });
    const exported = await store.configV1.exportConfigV1(store.tenantId);
    expect(exported.config.resources.incentive_program.reward_value).toBe(100_000);
    await applyBoth(store, edited(exported.config, "incentive_program", { expires_in_days: 14 }));
    expect(await storedRow(store.tenantId)).toMatchObject({
      amount_unit_scale: "legacy_hundredths",
      reward_value: 200_000,
      min_order_cents: 500_000,
      expires_in_days: 14,
    });
    await expectIssueRefused(store, 3);
  });
});
