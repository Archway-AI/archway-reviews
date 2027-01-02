import { inspect } from "node:util";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createConfigV1HttpHandler } from "../../src/api/config-v1.ts";
import { REVIEWS_MCP_TOOLS } from "../../src/api/mcp.ts";
import {
  CONFIG_ADAPTER_CONFORMANCE_INVARIANT_IDS,
  runConfigAdapterConformanceSuite,
  type ConfigAdapterConformanceHarness,
  type ConfigAdapterSurfaceCheck,
} from "../../src/domain/config-kit/conformance.ts";
import { FORBIDDEN_SECRET_FIELD_NAMES } from "../../src/domain/config-kit/secrets.ts";
import {
  REVIEWS_CONFIG_SCHEMA_ID,
  REVIEWS_CONFIG_SCHEMA_VERSION,
  canonicalizeReviewsConfigV1,
  type ReviewsConfigDiffPlan,
  type ReviewsConfigDocumentV1,
} from "../../src/domain/config-v1.ts";
import { renderStructuredIncentiveDisclosure } from "../../src/domain/incentive-disclosure.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { DEFAULT_PUBLISH_POLICY } from "../../src/domain/policy.ts";
import {
  DEFAULT_REQUEST_POLICY,
  DEFAULT_REVIEWS_PROFILE,
  type ReviewsProfileV1,
} from "../../src/domain/reviews-profile.ts";
import {
  CONFIG_ADAPTER_CONTRACT_VERSION,
  ConfigAdapterError,
  createReviewsConfigAdapter,
  isConfigAdapterError,
  type ConfigPrincipal,
  type ReviewsConfigAdapterPlanRaw,
  type TenantContext,
} from "../../src/service/config-adapter.ts";
import {
  ConfigV1Error,
  createReviewsConfigService,
  type ReviewsConfigApplyReceipt,
  type ReviewsConfigService,
} from "../../src/service/config-v1.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { insertProfileRevision, insertRequestPolicy } from "../../src/store/profiles.ts";
import { insertPolicy } from "../../src/store/tenants.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, lead, type World } from "../support/world.ts";

const TENANT_A_ID = "11111111-1111-4111-8111-111111111111";
const TENANT_B_ID = "22222222-2222-4222-8222-222222222222";
const CLEAN_TENANT_ID = "33333333-3333-4333-8333-333333333333";

async function seedTenantWithId(
  world: World,
  id: string,
  shopDomain: string,
  publicKey: string,
): Promise<string> {
  const now = world.clock.now();
  await world.pool.query(
    `insert into tenant (id, host, shop_key, public_key, created_at)
     values ($1, 'shopify', $2, $3, $4)`,
    [id, shopDomain, publicKey, now],
  );
  await withTenantTransaction(world.pool, id, async (db) => {
    await insertPolicy(db, {
      tenantId: id,
      config: DEFAULT_PUBLISH_POLICY,
      approvedById: "system",
      approvedByRole: "default",
      now,
    });
    await insertRequestPolicy(db, {
      tenantId: id,
      config: DEFAULT_REQUEST_POLICY,
      approvedById: "system",
      approvedByRole: "default",
      now,
    });
    const initialProfile: ReviewsProfileV1 = {
      ...DEFAULT_REVIEWS_PROFILE,
      host: {
        ...DEFAULT_REVIEWS_PROFILE.host,
        kind: "shopify",
        shopDomain,
      },
    };
    await insertProfileRevision(db, {
      tenantId: id,
      profile: initialProfile,
      approvedById: "system",
      approvedByRole: "default",
      now,
    });
  });
  return id;
}

const OWNER_PRINCIPAL: ConfigPrincipal = {
  actorId: "usr_reviews_owner",
  actorKind: "person",
  role: "lead",
  canWrite: true,
  canApplyDestructive: true,
};

const EDITOR_NON_DESTRUCTIVE_PRINCIPAL: ConfigPrincipal = {
  actorId: "usr_reviews_editor",
  actorKind: "person",
  role: "editor",
  canWrite: true,
  canApplyDestructive: false,
};

const AGENT_PRINCIPAL: ConfigPrincipal = {
  actorId: "agt_reviews_automation",
  actorKind: "agent",
  role: "automation",
  canWrite: true,
  canApplyDestructive: true,
};

const READ_ONLY_PRINCIPAL: ConfigPrincipal = {
  actorId: "usr_reviews_viewer",
  actorKind: "person",
  role: "moderator",
  canWrite: false,
  canApplyDestructive: false,
};

function buildSeededConfig(shopDomain: string): ReviewsConfigDocumentV1 {
  return canonicalizeReviewsConfigV1({
    schema: REVIEWS_CONFIG_SCHEMA_ID,
    schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
    resources: {
      host: {
        kind: "shopify",
        shop_domain: shopDomain,
        deployment: "production",
        storefront_base_url: "https://northwind-goods.example",
        secrets: {
          host_client_secret: { $secretRef: "env:REVIEWS_SHOPIFY_CLIENT_SECRET" },
          checkout_signing_secret: { $secretRef: "env:REVIEWS_CHECKOUT_SIGNING_SECRET" },
          revalidate_secret: null,
        },
      },
      publish_policy: {
        checks: { profanity: true, personal_info: true, spam_links: true, duplicate: true },
        auto_publish_clean: false,
        decision_sla_hours: 48,
        deadline_days: 12,
      },
      request_policy: {
        enabled: true,
        delay_basis: "delivered",
        delay_days: 7,
        fallback_days: 14,
        reminders: 1,
        reminder_delay_days: 5,
        dedup_window_days: 7,
        max_products_per_request: 5,
        consent_mode: "subscribed_only",
        excluded_product_ids: ["sku-gift-card"],
        sender_name: "Northwind Goods",
        sender_domain: "mail.northwind-goods.example",
        postal_address: "200 Harbor Way, Portland, OR 97201, USA",
        sender_adapter: "capture",
      },
      widgets: {
        default_sort: "most_recent",
        page_size: 10,
        show_verified_badge: true,
        show_photos: true,
        rich_snippets_product_json_ld: true,
        rich_snippets_store_reviews_json_ld: false,
        metafield_sync_enabled: true,
      },
      incentive_program: {
        enabled: true,
        reward_type: "percentage_off",
        reward_value: 10,
        currency_code: null,
        min_order_cents: 5000,
        code_prefix: "NORTHWIND",
        expires_in_days: 30,
        require_media: false,
        disclosure_text: renderStructuredIncentiveDisclosure({
          rewardType: "percentage_off",
          rewardValue: 10,
          requireMedia: false,
          presetId: "standard",
        }),
      },
      product_review_groups: [
        {
          group_key: "ceramic-mugs",
          scope: "sku_family",
          title: "Ceramic Mugs",
          members: [
            { product_id: "mug-blue", role: "member" },
            { product_id: "mug-clay", role: "primary" },
          ],
        },
        {
          group_key: "travel-tumblers",
          scope: "sku_family",
          title: "Travel Tumblers",
          members: [{ product_id: "tumbler-16oz", role: "primary" }],
        },
      ],
      outbound_webhooks: [
        {
          key: "ops-alerts",
          url: "https://hooks.northwind-goods.example/reviews-ops",
          topics: ["review.published"],
          enabled: true,
          signing_secret_ref: { $secretRef: "env:REVIEWS_WEBHOOK_SECRET_OPS" },
        },
        {
          key: "analytics-sink",
          url: "https://hooks.northwind-goods.example/reviews-analytics",
          topics: ["review.submitted"],
          enabled: false,
          signing_secret_ref: { $secretRef: "env:REVIEWS_WEBHOOK_SECRET_ANALYTICS" },
        },
      ],
      retail_syndication_targets: [
        {
          partner: "walmart",
          channel: "retail_syndication",
          transport: "https_push",
          endpoint_url: "https://partner.northwind-goods.example/walmart/reviews",
          partner_account_id: "nw-wm-01",
          auth_header_name: "x-api-key",
          auth_secret_ref: { $secretRef: "env:WALMART_SYNDICATION_KEY" },
          enabled: true,
        },
      ],
      ecosystem_integrations: [
        {
          kind: "klaviyo",
          enabled: true,
          settings: { sync_profile_attributes: true },
          credential_ref: { $secretRef: "env:KLAVIYO_PRIVATE_API_KEY" },
        },
      ],
    },
  });
}

function buildDesiredUpdate(base: ReviewsConfigDocumentV1): ReviewsConfigDocumentV1 {
  const cloned = structuredClone(base);
  return canonicalizeReviewsConfigV1({
    schema: REVIEWS_CONFIG_SCHEMA_ID,
    schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
    resources: {
      ...cloned.resources,
      publish_policy: {
        ...cloned.resources.publish_policy,
        deadline_days: 9,
      },
      widgets: {
        ...cloned.resources.widgets,
        page_size: 15,
      },
    },
  });
}

function buildConcurrentUpdate(base: ReviewsConfigDocumentV1): ReviewsConfigDocumentV1 {
  const cloned = structuredClone(base);
  return canonicalizeReviewsConfigV1({
    schema: REVIEWS_CONFIG_SCHEMA_ID,
    schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
    resources: {
      ...cloned.resources,
      publish_policy: {
        ...cloned.resources.publish_policy,
        decision_sla_hours: 24,
      },
      request_policy: {
        ...cloned.resources.request_policy,
        delay_days: 10,
      },
    },
  });
}

function buildDestructiveUpdate(base: ReviewsConfigDocumentV1): ReviewsConfigDocumentV1 {
  const cloned = structuredClone(base);
  return canonicalizeReviewsConfigV1({
    schema: REVIEWS_CONFIG_SCHEMA_ID,
    schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
    resources: {
      ...cloned.resources,
      product_review_groups: cloned.resources.product_review_groups.filter(
        (g) => g.group_key === "ceramic-mugs",
      ),
      outbound_webhooks: cloned.resources.outbound_webhooks.filter((w) => w.key === "ops-alerts"),
      retail_syndication_targets: [],
      ecosystem_integrations: [],
    },
  });
}

function buildConformanceSeededConfig(shopDomain: string): ReviewsConfigDocumentV1 {
  const full = buildSeededConfig(shopDomain);
  return canonicalizeReviewsConfigV1({
    schema: REVIEWS_CONFIG_SCHEMA_ID,
    schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
    resources: {
      ...full.resources,
      outbound_webhooks: [],
      retail_syndication_targets: [],
      ecosystem_integrations: [],
    },
  });
}

function buildConformanceDestructiveUpdate(base: ReviewsConfigDocumentV1): ReviewsConfigDocumentV1 {
  const cloned = structuredClone(base);
  return canonicalizeReviewsConfigV1({
    schema: REVIEWS_CONFIG_SCHEMA_ID,
    schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
    resources: {
      ...cloned.resources,
      product_review_groups: cloned.resources.product_review_groups.filter(
        (g) => g.group_key === "ceramic-mugs",
      ),
    },
  });
}

function assertZeroEcho(error: unknown, secret: string, label: string): void {
  const inspected = inspect(error, { depth: null, showHidden: true });
  const rawFields = [
    error instanceof Error ? error.message : String(error),
    error instanceof Error ? (error.stack ?? "") : "",
    inspected,
  ];
  if (error instanceof ConfigAdapterError) {
    expect(error.details, `${label}: ConfigAdapterError.details must be undefined`).toBeUndefined();
    expect(error.cause, `${label}: ConfigAdapterError.cause must be undefined`).toBeUndefined();
  }
  for (const field of rawFields) {
    expect(field.includes(secret), `${label}: leaked secret probe into error`).toBe(false);
  }
}

function buildHttpSurfaceCheck(
  configV1: ReviewsConfigService,
): ConfigAdapterSurfaceCheck<ReviewsConfigDocumentV1, ReviewsConfigAdapterPlanRaw> {
  const callHttp = async (
    ctx: TenantContext,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Response> => {
    const handler = createConfigV1HttpHandler({
      configV1,
      authenticate: async () => ({
        tenantId: ctx.tenantId,
        actor:
          ctx.principal.actorKind === "person"
            ? {
                kind: "person",
                id: ctx.principal.actorId,
                role: ctx.principal.canWrite ? "lead" : "moderator",
              }
            : { kind: "agent", id: ctx.principal.actorId },
        canApplyDestructive:
          ctx.principal.actorKind === "person" &&
          ctx.principal.canWrite === true &&
          ctx.principal.canApplyDestructive === true,
      }),
      listMcpTools: () => REVIEWS_MCP_TOOLS,
    });
    const reqInit: RequestInit = {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    };
    return handler(new Request(`https://reviews.archway.test${path}`, reqInit));
  };

  return {
    async validate(ctx, input) {
      const validateRes = await callHttp(ctx, "POST", "/v1/config/validate", { config: input });
      expect(validateRes.status).toBe(200);
      const validateBody = (await validateRes.json()) as { valid: boolean };

      const diffRes = await callHttp(ctx, "POST", "/v1/config/diff", { config: input });
      if (diffRes.status === 200) {
        expect(validateBody.valid).toBe(true);
        return { rejected: false };
      }

      expect(validateBody.valid).toBe(false);
      const diffBody = (await diffRes.json()) as {
        error?: { code?: string; message?: string };
      };
      return {
        rejected: true,
        ...(diffBody.error?.code !== undefined ? { code: diffBody.error.code } : {}),
        statusCode: diffRes.status,
      };
    },

    async export(ctx) {
      const res = await callHttp(ctx, "GET", "/v1/config/export");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { config: ReviewsConfigDocumentV1 };
      return body.config;
    },

    async plan(ctx, desired, options) {
      const exportRes = await callHttp(ctx, "GET", "/v1/config/export");
      expect(exportRes.status).toBe(200);
      const current = ((await exportRes.json()) as { config: ReviewsConfigDocumentV1 }).config;

      const diffRes = await callHttp(ctx, "POST", "/v1/config/diff", {
        config: desired,
        ...(options?.prune ? { prune: true } : {}),
      });
      expect(diffRes.status).toBe(200);
      const diff = (await diffRes.json()) as ReviewsConfigDiffPlan;
      const canonicalDesired = canonicalizeReviewsConfigV1(desired);
      return {
        tenantId: ctx.tenantId,
        schema: diff.schema,
        configVersion: diff.schema_version,
        observedRevision: diff.base_revision,
        desiredContentSha256: canonicalDesired.content_sha256,
        planHash: diff.plan_hash,
        prune: diff.prune,
        hasChanges: diff.has_changes,
        destructiveCount: diff.summary.delete,
        raw: {
          plan: diff,
          desired: canonicalDesired,
          current,
        },
      };
    },

    async apply(ctx, plan, options) {
      const headers: Record<string, string> = {
        "if-match": `"${plan.observedRevision}"`,
      };
      if (ctx.idempotencyKey !== undefined) {
        headers["idempotency-key"] = ctx.idempotencyKey;
      }
      const res = await callHttp(
        ctx,
        "POST",
        "/v1/config/apply",
        {
          config: plan.raw.desired,
          dry_run: options?.dryRun === true,
          prune: plan.prune,
          plan_hash: plan.planHash,
          ...(options?.authorizeDestructive !== undefined
            ? { authorize_destructive: options.authorizeDestructive }
            : {}),
        },
        headers,
      );
      expect(res.status).toBe(200);
      const receipt = (await res.json()) as ReviewsConfigApplyReceipt;
      return {
        applied: receipt.applied,
        dryRun: receipt.dry_run,
        idempotentReplay: receipt.idempotent_replay,
        beforeRevision: receipt.before_revision,
        afterRevision: receipt.after_revision,
        planHash: receipt.plan.plan_hash,
        effectiveConfig: receipt.config,
      };
    },
  };
}

describe("Archway Reviews ConfigAdapter (archway.config-adapter.v1) — Live PG18 + FORCE RLS Conformance", () => {
  let w: World;
  let appPool: pg.Pool;
  const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(11) }, "k1");

  const makeService = (beforeCommit?: () => void | Promise<void>) =>
    createReviewsConfigService({
      pool: appPool,
      clock: w.clock,
      keyring,
      resolveSecret: (_tenantId, ref) => `resolved-${ref.$secretRef.replace(/[^A-Za-z0-9]/g, "_")}`,
      ...(beforeCommit ? { beforeCommit } : {}),
    });

  beforeAll(async () => {
    w = await createWorld();
    appPool = await reviewsAppPool(w.pool, 6);
  });

  afterAll(async () => {
    await appPool.end();
    await w.close();
  });

  it("verifies PostgreSQL 18 runtime role reviews_app is NOSUPERUSER NOBYPASSRLS and FORCE RLS is active on all config tables", async () => {
    const roleCheck = await appPool.query<{
      current_user: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
    }>(
      `select current_user, r.rolsuper, r.rolbypassrls
         from pg_roles r
        where r.rolname = current_user`,
    );
    expect(roleCheck.rows[0]).toEqual({
      current_user: "reviews_app",
      rolsuper: false,
      rolbypassrls: false,
    });

    const rlsCheck = await w.pool.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `select relname, relrowsecurity, relforcerowsecurity
         from pg_class
        where relname in (
          'tenant_profile_revision',
          'publish_policy',
          'request_policy',
          'incentive_program',
          'product_review_group',
          'product_review_group_member',
          'outbound_webhook_endpoint',
          'retail_syndication_target',
          'integration_connector',
          'config_apply_receipt'
        )
        order by relname`,
    );
    expect(rlsCheck.rows).toHaveLength(10);
    for (const row of rlsCheck.rows) {
      expect(row.relrowsecurity, `${row.relname} must enable RLS`).toBe(true);
      expect(row.relforcerowsecurity, `${row.relname} must FORCE RLS`).toBe(true);
    }
  });

  it("passes all 9/9 canonical @archwayai/config-kit conformance invariants with live PG18 FORCE RLS and HTTP single-authority parity", async () => {
    const baseAdapter = createReviewsConfigAdapter(makeService());
    expect(baseAdapter.contractVersion).toBe(CONFIG_ADAPTER_CONTRACT_VERSION);
    expect(baseAdapter.appSlug).toBe("reviews");
    expect(baseAdapter.schema).toBe(REVIEWS_CONFIG_SCHEMA_ID);
    expect(baseAdapter.configVersion).toBe(REVIEWS_CONFIG_SCHEMA_VERSION);

    const fixtureCleanup = new WeakMap<object, () => Promise<void>>();

    const harness: ConfigAdapterConformanceHarness<
      ReviewsConfigDocumentV1,
      ReviewsConfigAdapterPlanRaw
    > = {
      principals: {
        personDestructive: OWNER_PRINCIPAL,
        personNonDestructive: EDITOR_NON_DESTRUCTIVE_PRINCIPAL,
        agent: AGENT_PRINCIPAL,
        readOnly: READ_ONLY_PRINCIPAL,
      },
      permittedStatusCodes: {
        VALIDATION_FAILED: [400],
        UNSUPPORTED_SCHEMA_VERSION: [400],
        SECRET_DETECTED: [400],
      },
      extraInvalidInputs: [
        {
          schema: REVIEWS_CONFIG_SCHEMA_ID,
          schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
          resources: {
            publish_policy: { deadline_days: 999 },
          },
        },
      ],
      async setup() {
        const freshWorld = await createWorld();
        const freshAppPool = await reviewsAppPool(freshWorld.pool, 4);
        const freshConfigV1 = createReviewsConfigService({
          pool: freshAppPool,
          clock: freshWorld.clock,
          keyring,
          resolveSecret: (_tenantId, ref) =>
            `resolved-${ref.$secretRef.replace(/[^A-Za-z0-9]/g, "_")}`,
        });
        const adapter = createReviewsConfigAdapter(freshConfigV1);
        const surfaceCheck = buildHttpSurfaceCheck(freshConfigV1);

        const shopA = "conformance-a.myshopify.com";
        const shopB = "conformance-b.myshopify.com";
        const shopClean = "conformance-clean.myshopify.com";

        const tenantAId = await seedTenantWithId(freshWorld, TENANT_A_ID, shopA, "pk_conf_a");
        const tenantBId = await seedTenantWithId(freshWorld, TENANT_B_ID, shopB, "pk_conf_b");
        const cleanTenantId = await seedTenantWithId(
          freshWorld,
          CLEAN_TENANT_ID,
          shopClean,
          "pk_conf_clean",
        );

        // Seed tenantA with non-person-only resources (including product_review_groups)
        // so agent dry-run conformance operates strictly within Reviews' person-only boundary
        // while dedicated tests below exercise all 3 person-only sections + redaction.
        const seeded = buildConformanceSeededConfig(shopA);
        const ctxA: TenantContext = {
          tenantId: tenantAId,
          principal: OWNER_PRINCIPAL,
          surface: "cli",
        };
        const seedPlan = await adapter.plan(ctxA, seeded, { prune: false });
        const seedApplied = await adapter.apply(ctxA, seedPlan, { dryRun: false });
        expect(seedApplied.applied).toBe(true);

        const exportedA = await adapter.export(ctxA);
        const fixture = {
          adapter,
          tenantAId,
          tenantBId,
          cleanTenantId,
          desiredConfig: buildDesiredUpdate(exportedA),
          concurrentDesiredConfig: buildConcurrentUpdate(exportedA),
          destructiveDesiredConfig: buildConformanceDestructiveUpdate(exportedA),
          surfaceCheck,
        };
        fixtureCleanup.set(fixture, async () => {
          await freshAppPool.end();
          await freshWorld.close();
        });
        return fixture;
      },
      async teardown(fixture) {
        const cleanup = fixtureCleanup.get(fixture);
        if (cleanup) await cleanup();
      },
    };

    const report = await runConfigAdapterConformanceSuite(harness);
    expect(report.passed).toBe(true);
    expect(report.partial).toBe(false);
    expect(report.results).toHaveLength(CONFIG_ADAPTER_CONFORMANCE_INVARIANT_IDS.length);
    for (const entry of report.results) {
      expect(entry.ok, `Invariant ${entry.id} failed: ${entry.error ?? ""}`).toBe(true);
      expect(entry.skipped).not.toBe(true);
    }
  });

  it("enforces zero-echo across all ConfigAdapterError codes, exhaustive forbidden secret fields, nested arrays/objects, and direct applyConfigV1 conflicts (CON-02-R1)", async () => {
    const configV1 = makeService();
    const adapter = createReviewsConfigAdapter(configV1);
    const tenant = await w.tenant("zero-echo-reviews.myshopify.com");
    const ctx: TenantContext = {
      tenantId: tenant.id,
      principal: OWNER_PRINCIPAL,
      surface: "http",
    };

    const base = await adapter.export(ctx);
    const vendorTokenProbes = [
      ["sk", "live", "ReviewsZeroEchoProbe0123456789abcdef"].join("_"),
      ["sk", "ant", "ReviewsAnthropicProbe0123456789abcdef"].join("-"),
      ["shpat", "ReviewsShopifyProbe0123456789abcdef"].join("_"),
      ["whsec", "ReviewsWebhookProbe0123456789abcdef"].join("_"),
    ];
    const secretProbes = [...vendorTokenProbes, "reviews-plaintext-field-secret-9988776655"];

    // 1. Exhaustive forbidden secret field names (scalar, nested object, array)
    for (const fieldName of FORBIDDEN_SECRET_FIELD_NAMES) {
      const probe = `probe-${fieldName}-secret-44332211`;
      const badShapes =
        fieldName === "authorization"
          ? [
              probe,
              [probe],
              [{ inner: probe }],
              { clientSecret: probe },
              { token: vendorTokenProbes[0] },
            ]
          : [probe, { nested: probe }, [probe], [{ inner: probe }]];
      for (const badVal of badShapes) {
        const payload = structuredClone(base) as unknown as Record<string, unknown>;
        (payload.resources as Record<string, unknown>)[fieldName] = badVal;
        let caught: unknown;
        try {
          adapter.validate(payload);
        } catch (err) {
          caught = err;
        }
        expect(isConfigAdapterError(caught), `${fieldName} must throw ConfigAdapterError`).toBe(
          true,
        );
        expect((caught as ConfigAdapterError).code).toBe("SECRET_DETECTED");
        expect((caught as ConfigAdapterError).statusCode).toBe(400);
        assertZeroEcho(caught, probe, `forbidden field ${fieldName}`);
        assertZeroEcho(caught, vendorTokenProbes[0]!, `forbidden field ${fieldName}`);
      }
    }

    // 2. Vendor tokens in string fields, malformed $secretRef, schema/version, and untrusted labels
    for (const secret of vendorTokenProbes) {
      const tokenDoc = structuredClone(base);
      const tokenPayload = {
        ...tokenDoc,
        resources: {
          ...tokenDoc.resources,
          request_policy: {
            ...tokenDoc.resources.request_policy,
            sender_name: secret,
          },
        },
      };
      let errToken: unknown;
      try {
        adapter.validate(tokenPayload);
      } catch (err) {
        errToken = err;
      }
      expect(isConfigAdapterError(errToken)).toBe(true);
      expect((errToken as ConfigAdapterError).code).toBe("SECRET_DETECTED");
      assertZeroEcho(errToken, secret, "raw vendor token in sender_name");
    }

    for (const secret of secretProbes) {
      let errSchema: unknown;
      try {
        adapter.validate({ ...base, schema: secret });
      } catch (err) {
        errSchema = err;
      }
      expect(isConfigAdapterError(errSchema)).toBe(true);
      expect((errSchema as ConfigAdapterError).code).toBe("UNSUPPORTED_SCHEMA_VERSION");
      assertZeroEcho(errSchema, secret, "secret in schema");

      let errVersion: unknown;
      try {
        adapter.validate({ ...base, schema_version: secret });
      } catch (err) {
        errVersion = err;
      }
      expect(isConfigAdapterError(errVersion)).toBe(true);
      expect((errVersion as ConfigAdapterError).code).toBe("UNSUPPORTED_SCHEMA_VERSION");
      assertZeroEcho(errVersion, secret, "secret in schema_version");

      let errTenant: unknown;
      try {
        await adapter.export({ ...ctx, tenantId: secret });
      } catch (err) {
        errTenant = err;
      }
      expect(isConfigAdapterError(errTenant)).toBe(true);
      expect((errTenant as ConfigAdapterError).code).toBe("VALIDATION_FAILED");
      assertZeroEcho(errTenant, secret, "secret in tenantId");
    }

    // 3. Direct applyConfigV1() conflict errors must NEVER echo caller-supplied revision/planHash/idempotencyKey
    const seeded = buildSeededConfig("zero-echo-reviews.myshopify.com");
    const seedPlan = await configV1.diffConfigV1(tenant.id, seeded);
    await configV1.applyConfigV1(tenant.id, lead, seeded, {
      dryRun: false,
      expectedRevision: seedPlan.base_revision,
      planHash: seedPlan.plan_hash,
    });
    const current = await configV1.exportConfigV1(tenant.id, lead);
    const updated = buildDesiredUpdate(current.config);
    const validPlan = await configV1.diffConfigV1(tenant.id, updated);

    const bogusRevision = "cfg_deadbeefcafebabe";
    const bogusPlanHash = `sha256:${"cafebabe".repeat(8)}`;
    const idemProbe = "idem-zero-echo-probe-77665544";

    for (const dryRun of [true, false] as const) {
      const revErr = await configV1
        .applyConfigV1(tenant.id, lead, updated, {
          dryRun,
          expectedRevision: bogusRevision,
          planHash: validPlan.plan_hash,
        })
        .catch((e: unknown) => e);
      expect(revErr).toBeInstanceOf(ConfigV1Error);
      expect((revErr as ConfigV1Error).code).toBe("REVISION_CONFLICT");
      expect((revErr as ConfigV1Error).status).toBe(409);
      expect((revErr as ConfigV1Error).detail).toBeUndefined();
      expect(inspect(revErr, { depth: null, showHidden: true })).not.toContain(bogusRevision);

      const hashErr = await configV1
        .applyConfigV1(tenant.id, lead, updated, {
          dryRun,
          expectedRevision: validPlan.base_revision,
          planHash: bogusPlanHash,
        })
        .catch((e: unknown) => e);
      expect(hashErr).toBeInstanceOf(ConfigV1Error);
      expect((hashErr as ConfigV1Error).code).toBe("PLAN_HASH_CONFLICT");
      expect((hashErr as ConfigV1Error).status).toBe(409);
      expect((hashErr as ConfigV1Error).detail).toBeUndefined();
      expect(inspect(hashErr, { depth: null, showHidden: true })).not.toContain(bogusPlanHash);
    }

    await configV1.applyConfigV1(tenant.id, lead, current.config, {
      dryRun: false,
      expectedRevision: current.revision,
      planHash: (await configV1.diffConfigV1(tenant.id, current.config)).plan_hash,
      idempotencyKey: idemProbe,
    });
    const idemErr = await configV1
      .applyConfigV1(tenant.id, lead, updated, {
        dryRun: false,
        expectedRevision: validPlan.base_revision,
        planHash: validPlan.plan_hash,
        idempotencyKey: idemProbe,
      })
      .catch((e: unknown) => e);
    expect(idemErr).toBeInstanceOf(ConfigV1Error);
    expect((idemErr as ConfigV1Error).code).toBe("IDEMPOTENCY_CONFLICT");
    expect((idemErr as ConfigV1Error).status).toBe(409);
    expect(inspect(idemErr, { depth: null, showHidden: true })).not.toContain(idemProbe);
  });

  it("enforces principal-scoped idempotency receipts, destructive-auth-before-replay, and concurrent advisory-lock serialization", async () => {
    let releaseHold: (() => void) | undefined;
    let enteredCommit: (() => void) | undefined;
    const commitEntered = new Promise<void>((resolve) => {
      enteredCommit = resolve;
    });
    const commitHold = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    let shouldHold = false;

    const configV1 = makeService(async () => {
      if (shouldHold) {
        shouldHold = false;
        enteredCommit?.();
        await commitHold;
      }
    });
    const adapter = createReviewsConfigAdapter(configV1);

    const tenant = await w.tenant("idempotency-race.myshopify.com");
    const baseCtx: TenantContext = {
      tenantId: tenant.id,
      principal: OWNER_PRINCIPAL,
      surface: "http",
    };

    const seeded = buildSeededConfig("idempotency-race.myshopify.com");
    const seedPlan = await adapter.plan(baseCtx, seeded, { prune: false });
    await adapter.apply(baseCtx, seedPlan, { dryRun: false });

    // 1. Concurrent advisory-lock race: two live applies from the same plan -> 1 wins, 1 rejects with STALE_PLAN
    const current = await adapter.export(baseCtx);
    const update1 = buildDesiredUpdate(current);
    const update2 = buildConcurrentUpdate(current);
    const plan1 = await adapter.plan(baseCtx, update1, { prune: false });
    const plan2 = await adapter.plan(baseCtx, update2, { prune: false });

    shouldHold = true;
    const firstPromise = adapter.apply(baseCtx, plan1, { dryRun: false });
    await commitEntered;
    const secondPromise = adapter.apply(baseCtx, plan2, { dryRun: false }).catch((e: unknown) => e);
    releaseHold?.();

    const [firstResult, secondResult] = await Promise.all([firstPromise, secondPromise]);
    expect(firstResult.applied).toBe(true);
    expect(isConfigAdapterError(secondResult)).toBe(true);
    expect((secondResult as ConfigAdapterError).code).toBe("STALE_PLAN");
    expect((secondResult as ConfigAdapterError).statusCode).toBe(409);

    // 2. Principal-scoped idempotency + destructive authorization re-checked before replay
    const postRace = await adapter.export(baseCtx);
    const destructive = buildDestructiveUpdate(postRace);
    const destructivePlan = await adapter.plan(baseCtx, destructive, { prune: true });
    expect(destructivePlan.destructiveCount).toBeGreaterThan(0);

    const idemCtxOwner: TenantContext = {
      tenantId: tenant.id,
      principal: OWNER_PRINCIPAL,
      surface: "http",
      idempotencyKey: "destructive-idem-key-1",
    };
    const firstDestructive = await adapter.apply(idemCtxOwner, destructivePlan, {
      dryRun: false,
      authorizeDestructive: true,
    });
    expect(firstDestructive.applied).toBe(true);
    expect(firstDestructive.idempotentReplay).toBe(false);

    // Same principal WITH authorizeDestructive: true replays cleanly
    const replayed = await adapter.apply(idemCtxOwner, destructivePlan, {
      dryRun: false,
      authorizeDestructive: true,
    });
    expect(replayed.idempotentReplay).toBe(true);
    expect(replayed.afterRevision).toBe(firstDestructive.afterRevision);

    // Same principal WITHOUT authorizeDestructive fails closed with DESTRUCTIVE_NOT_AUTHORIZED before replay
    const unconfirmedReplay = await adapter
      .apply(idemCtxOwner, destructivePlan, { dryRun: false, authorizeDestructive: false })
      .catch((e: unknown) => e);
    expect(isConfigAdapterError(unconfirmedReplay)).toBe(true);
    expect((unconfirmedReplay as ConfigAdapterError).code).toBe("DESTRUCTIVE_NOT_AUTHORIZED");

    // Different principal reusing same idempotencyKey fails closed with IDEMPOTENCY_CONFLICT
    const otherOwnerCtx: TenantContext = {
      tenantId: tenant.id,
      principal: { ...OWNER_PRINCIPAL, actorId: "usr_reviews_other_owner" },
      surface: "http",
      idempotencyKey: "destructive-idem-key-1",
    };
    const crossPrincipalReplay = await adapter
      .apply(otherOwnerCtx, destructivePlan, { dryRun: false, authorizeDestructive: true })
      .catch((e: unknown) => e);
    expect(isConfigAdapterError(crossPrincipalReplay)).toBe(true);
    expect((crossPrincipalReplay as ConfigAdapterError).code).toBe("IDEMPOTENCY_CONFLICT");

    // Same actor with revoked canApplyDestructive fails closed with DESTRUCTIVE_NOT_AUTHORIZED before replay
    const revokedOwnerCtx: TenantContext = {
      tenantId: tenant.id,
      principal: { ...OWNER_PRINCIPAL, canApplyDestructive: false },
      surface: "http",
      idempotencyKey: "destructive-idem-key-1",
    };
    const revokedReplay = await adapter
      .apply(revokedOwnerCtx, destructivePlan, { dryRun: false, authorizeDestructive: true })
      .catch((e: unknown) => e);
    expect(isConfigAdapterError(revokedReplay)).toBe(true);
    expect((revokedReplay as ConfigAdapterError).code).toBe("DESTRUCTIVE_NOT_AUTHORIZED");
  });

  it("REV-7K-P1-01..P1-05: enforces strict person-only redaction, deep-frozen verifier plans, pre-await actor/tenant snapshots, and HTTP non-destructive parity", async () => {
    const configV1 = makeService();
    const adapter = createReviewsConfigAdapter(configV1);

    const tenantA = await w.tenant("pass7k-a.myshopify.com");
    const tenantB = await w.tenant("pass7k-b.myshopify.com");
    const ownerCtxA: TenantContext = {
      tenantId: tenantA.id,
      principal: OWNER_PRINCIPAL,
      surface: "http",
    };

    const seeded = buildSeededConfig("pass7k-a.myshopify.com");
    const seedPlan = await adapter.plan(ownerCtxA, seeded, { prune: false });
    await adapter.apply(ownerCtxA, seedPlan, { dryRun: false });

    // 1. REV-7K-P1-01: Non-person caller supplying verifyReconstructedPlan on dryRun: true
    //    NEVER bypasses person-only section refusal or redaction.
    const agentActor = { kind: "agent" as const, id: "agt_7k_probe" };
    const touchesPersonOnly = {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: {
        outbound_webhooks: [],
      },
    };
    const agentRefused = await configV1
      .applyConfigV1(tenantA.id, agentActor, touchesPersonOnly, {
        dryRun: true,
        verifyReconstructedPlan: () => {},
      })
      .catch((e: unknown) => e);
    expect(agentRefused).toBeInstanceOf(ConfigV1Error);
    expect((agentRefused as ConfigV1Error).code).toBe("ACTOR_NOT_ALLOWED");
    expect((agentRefused as ConfigV1Error).status).toBe(403);

    const safeNonPersonUpdate = {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: {
        widgets: { page_size: 12 },
      },
    };
    const agentDryReceipt = await configV1.applyConfigV1(
      tenantA.id,
      agentActor,
      safeNonPersonUpdate,
      {
        dryRun: true,
        verifyReconstructedPlan: () => {},
      },
    );
    expect(agentDryReceipt.config.resources.outbound_webhooks).toEqual([]);
    expect(agentDryReceipt.config.resources.retail_syndication_targets).toEqual([]);
    expect(agentDryReceipt.config.resources.ecosystem_integrations).toEqual([]);
    expect(agentDryReceipt.rollback_snapshot.resources.outbound_webhooks).toEqual([]);

    // 2. REV-7K-P1-02: verifyReconstructedPlan receives a detached, recursively frozen clone
    //    and cannot mutate plan.summary.delete or plan.effective_desired.
    const currentA = await configV1.exportConfigV1(tenantA.id, lead);
    const destructive = buildDestructiveUpdate(currentA.config);
    const destructiveDiff = await configV1.diffConfigV1(tenantA.id, destructive, {
      prune: true,
      actor: lead,
    });
    expect(destructiveDiff.summary.delete).toBeGreaterThan(0);

    let freezeThrew = false;
    const mutatedPlanErr = await configV1
      .applyConfigV1(tenantA.id, lead, destructive, {
        dryRun: false,
        prune: true,
        expectedRevision: destructiveDiff.base_revision,
        planHash: destructiveDiff.plan_hash,
        authorizeDestructive: false,
        verifyReconstructedPlan: (planArg) => {
          expect(Object.isFrozen(planArg)).toBe(true);
          expect(Object.isFrozen(planArg.summary)).toBe(true);
          expect(Object.isFrozen(planArg.effective_desired)).toBe(true);
          try {
            (planArg.summary as { delete: number }).delete = 0;
          } catch (err) {
            if (err instanceof TypeError) freezeThrew = true;
          }
          try {
            (planArg.effective_desired.resources.widgets as { page_size: number }).page_size = 999;
          } catch {
            // expected frozen
          }
        },
      })
      .catch((e: unknown) => e);
    expect(freezeThrew).toBe(true);
    expect(mutatedPlanErr).toBeInstanceOf(ConfigV1Error);
    expect((mutatedPlanErr as ConfigV1Error).code).toBe("DESTRUCTIVE_NOT_AUTHORIZED");
    expect((mutatedPlanErr as ConfigV1Error).status).toBe(403);

    // 3. REV-7K-P1-03: In-flight mutation of actor/options during DB acquisition cannot escalate role or bypass auth.
    let releaseDelay: (() => void) | undefined;
    let enteredDelay: (() => void) | undefined;
    const delayEntered = new Promise<void>((resolve) => {
      enteredDelay = resolve;
    });
    const delayGate = new Promise<void>((resolve) => {
      releaseDelay = resolve;
    });
    let shouldDelay = false;
    const delayedPool = new Proxy(appPool, {
      get(target, prop, receiver) {
        if (prop === "connect") {
          return async () => {
            if (shouldDelay) {
              shouldDelay = false;
              enteredDelay?.();
              await delayGate;
            }
            return target.connect();
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const delayedService = createReviewsConfigService({
      pool: delayedPool,
      clock: w.clock,
      keyring,
    });
    const mutableActor = { kind: "person" as const, id: "usr_mut_7k", role: "lead" };
    const mutableOpts = {
      dryRun: false,
      prune: true,
      expectedRevision: destructiveDiff.base_revision,
      planHash: destructiveDiff.plan_hash,
      canApplyDestructive: false,
      authorizeDestructive: false,
    };

    shouldDelay = true;
    const inFlight = delayedService
      .applyConfigV1(tenantA.id, mutableActor, destructive, mutableOpts)
      .catch((e: unknown) => e);
    await delayEntered;
    // Mutate actor & options mid-flight before the transaction runs
    mutableOpts.canApplyDestructive = true;
    mutableOpts.authorizeDestructive = true;
    mutableOpts.dryRun = true;
    mutableActor.id = "usr_hijacked_audit_actor";
    releaseDelay?.();

    const inFlightErr = await inFlight;
    expect(inFlightErr).toBeInstanceOf(ConfigV1Error);
    expect((inFlightErr as ConfigV1Error).code).toBe("DESTRUCTIVE_NOT_AUTHORIZED");
    expect((inFlightErr as ConfigV1Error).status).toBe(403);

    // 4. REV-7K-P1-04: Mutating ctx.tenantId mid-flight during adapter.plan() produces zero cross-tenant bleed.
    const observedDiffTenants: string[] = [];
    const mutableCtx = {
      tenantId: tenantA.id,
      principal: { ...OWNER_PRINCIPAL },
      surface: "cli" as const,
    };
    const wrappedConfigV1: ReviewsConfigService = {
      ...configV1,
      async exportConfigV1(tid, act) {
        const res = await configV1.exportConfigV1(tid, act);
        mutableCtx.tenantId = tenantB.id;
        return res;
      },
      async diffConfigV1(tid, rawDoc, opts) {
        observedDiffTenants.push(tid);
        return configV1.diffConfigV1(tid, rawDoc, opts);
      },
    };
    const wrappedAdapter = createReviewsConfigAdapter(wrappedConfigV1);
    const desiredA = buildDesiredUpdate(currentA.config);
    const plannedA = await wrappedAdapter.plan(mutableCtx, desiredA, { prune: false });
    expect(observedDiffTenants).toEqual([tenantA.id]);
    expect(plannedA.tenantId).toBe(tenantA.id);

    // 5. REV-7K-P1-05: HTTP handler preserves non-destructive entitlement of EDITOR_NON_DESTRUCTIVE_PRINCIPAL
    //    and returns 403 on destructive apply AND on destructive idempotency replay.
    const callRawHttp = async (
      principal: ConfigPrincipal,
      body: Record<string, unknown>,
      headers: Record<string, string>,
    ) => {
      const handler = createConfigV1HttpHandler({
        configV1,
        authenticate: async () => ({
          tenantId: tenantA.id,
          actor:
            principal.actorKind === "person"
              ? {
                  kind: "person",
                  id: principal.actorId,
                  role: principal.canWrite ? "lead" : "moderator",
                }
              : { kind: "agent", id: principal.actorId },
          canApplyDestructive:
            principal.actorKind === "person" &&
            principal.canWrite === true &&
            principal.canApplyDestructive === true,
        }),
        listMcpTools: () => REVIEWS_MCP_TOOLS,
      });
      return handler(
        new Request("https://reviews.archway.test/v1/config/apply", {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        }),
      );
    };

    const editorDestructiveRes = await callRawHttp(
      EDITOR_NON_DESTRUCTIVE_PRINCIPAL,
      {
        config: destructive,
        dry_run: false,
        prune: true,
        plan_hash: destructiveDiff.plan_hash,
        authorize_destructive: true,
      },
      { "if-match": `"${destructiveDiff.base_revision}"` },
    );
    expect(editorDestructiveRes.status).toBe(403);
    expect(await editorDestructiveRes.json()).toMatchObject({
      error: { code: "DESTRUCTIVE_NOT_AUTHORIZED" },
    });

    // Owner succeeds with idempotency-key; same actor with revoked canApplyDestructive gets 403 on HTTP replay
    const ownerHttpDestructiveRes = await callRawHttp(
      OWNER_PRINCIPAL,
      {
        config: destructive,
        dry_run: false,
        prune: true,
        plan_hash: destructiveDiff.plan_hash,
        authorize_destructive: true,
      },
      {
        "if-match": `"${destructiveDiff.base_revision}"`,
        "idempotency-key": "http-destructive-replay-7k",
      },
    );
    expect(ownerHttpDestructiveRes.status).toBe(200);

    const revokedHttpReplayRes = await callRawHttp(
      { ...OWNER_PRINCIPAL, canApplyDestructive: false },
      {
        config: destructive,
        dry_run: false,
        prune: true,
        plan_hash: destructiveDiff.plan_hash,
        authorize_destructive: true,
      },
      {
        "if-match": `"${destructiveDiff.base_revision}"`,
        "idempotency-key": "http-destructive-replay-7k",
      },
    );
    expect(revokedHttpReplayRes.status).toBe(403);
    expect(await revokedHttpReplayRes.json()).toMatchObject({
      error: { code: "DESTRUCTIVE_NOT_AUTHORIZED" },
    });
  });
});
