import { randomSecret } from "@archwayai/host-kit/testing";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import {
  REVIEWS_CONFIG_SCHEMA_ID,
  REVIEWS_CONFIG_SCHEMA_VERSION,
} from "../../src/domain/config-v1.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { signAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createReviewsConfigService } from "../../src/service/config-v1.ts";
import { executeCustomerRedaction } from "../../src/service/customer-redaction.ts";
import type { ResolveShopSession } from "../../src/service/host-rating-adapters.ts";
import { enqueueWidgetRefresh } from "../../src/service/rating-sync.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { createReviewsWorkerRunner } from "../../src/service/worker-runner.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { activeProfileRevision, insertProfileRevision } from "../../src/store/profiles.ts";
import {
  FLOW_DELIVERY_LEASE_MS,
  claimDueFlowDeliveries,
  markFlowDeliveryDelivered,
  markFlowDeliveryFailed,
  type LeasedFlowDelivery,
} from "../../src/store/shopify-flow-deliveries.ts";
import {
  getWidgetRefreshProgress,
  reconcileWidgetRefreshJob,
} from "../../src/store/widget-refresh.ts";
import { createWorld, lead, MINUTE, reviewInput, type World } from "../support/world.ts";

const adminSecret = randomSecret();
const env = {
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: "https://reviews.example.org",
  KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: randomSecret(),
  SENDER_HMAC_SECRET: randomSecret(),
  ADMIN_HMAC_SECRET: adminSecret,
  SHOPIFY_CLIENT_ID: "shopify-app-r5b",
  SHOPIFY_CLIENT_SECRET: randomSecret(),
};
const SESSION = {
  graphqlEndpoint: "https://r5b.myshopify.com/admin/api/{version}/graphql.json",
  accessToken: "r5b-token-not-a-secret",
};

type Role = "lead" | "moderator";

function adminRequest(
  method: "GET" | "POST",
  path: string,
  tenantId: string,
  nowMs: number,
  role: Role = "lead",
): Request {
  const timestamp = Math.floor(nowMs / 1000);
  const actorId = `person-${role}`;
  const signature = signAdminS2SRequest({
    secret: adminSecret,
    timestamp,
    method,
    pathnameAndQuery: path,
    rawBody: "",
    tenantId,
    actorId,
    actorKind: "person",
    role,
  });
  return new Request(`${env.APP_BASE_URL}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-archway-timestamp": String(timestamp),
      "x-archway-tenant": tenantId,
      "x-archway-actor": actorId,
      "x-archway-actor-kind": "person",
      "x-archway-role": role,
      "x-archway-admin-signature": signature,
    },
  });
}

describe("durable widget refresh and Shopify Flow delivery outbox", () => {
  let w: World;
  let deps: ReturnType<typeof composeReviewsApp>;
  let app: ReturnType<typeof createReviewsAppHandler>;
  let worker: ReturnType<typeof createReviewsWorkerRunner>;
  /** Answers each `flowTriggerReceive` call; each test sets it. */
  let flowAnswer: () => Response = () => flowOk();
  /** Resolves the shop session of each send; a test may pause it. */
  let resolveSession: ResolveShopSession = async () => SESSION;
  const flowCalls: Array<{ handle: string; payload: Record<string, unknown> }> = [];

  const flowOk = () => Response.json({ data: { flowTriggerReceive: { userErrors: [] } } });
  const unavailable = () => new Response("unavailable", { status: 503 });

  beforeAll(async () => {
    w = await createWorld();
    deps = composeReviewsApp(w.pool, parseRuntimeConfig(env), w.clock, {
      resolveShopSession: (tenantId) => resolveSession(tenantId),
      shopifyFlowFetch: (async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as {
          variables: { handle: string; payload: Record<string, unknown> };
        };
        flowCalls.push(body.variables);
        return flowAnswer();
      }) as typeof fetch,
    });
    app = createReviewsAppHandler(deps);
    // No rating sync, so every queued metafield rewrite stays open for the test to read.
    worker = createReviewsWorkerRunner({
      pool: w.pool,
      clock: w.clock,
      core: deps.core,
      cro: deps.cro,
      requests: null,
      widgetRefresh: deps.widgetRefresh,
      ...(deps.shopifyFlowDeliveries ? { shopifyFlowDeliveries: deps.shopifyFlowDeliveries } : {}),
      tickBudgetMs: 0,
    });
  });
  afterAll(() => w.close());

  describe("widget refresh", () => {
    /** `count` products with one published review each, plus a pending and a store review. */
    async function shopWithReviewedProducts(count: number) {
      const tenant = await deps.core.createTenant({
        host: "shopify",
        shopKey: `r5b-${randomUUID()}.myshopify.com`,
      });
      await w.pool.query(
        `with created as (
           insert into review (tenant_id, subject_kind, product_id, source, collection_method,
             app_verification_status, verification_method, state, current_revision,
             published_revision, published_rating, submitted_at, published_at, created_at,
             updated_at)
           select $1, 'product', 'p-' || lpad(n::text, 4, '0'), 'onsite', 'unsolicited',
             'unverified', 'none', 'published'::publication_state, 1, 1, 4, $2, $2, $2, $2
           from generate_series(1, $3::int) n
           returning tenant_id, id, submitted_at
         )
         insert into review_revision (tenant_id, review_id, n, body, body_hash, rating, submitted_at)
         select tenant_id, id, 1, 'Review', 'hash', 4, submitted_at from created`,
        [tenant.id, w.clock.now(), count],
      );
      await deps.core.submitReview(
        tenant.id,
        reviewInput({ subject: { kind: "product", productId: "p-pending" } }),
      );
      const store = await deps.core.submitReview(
        tenant.id,
        reviewInput({ subject: { kind: "store" } }),
      );
      await deps.core.decide(
        tenant.id,
        store.reviewId,
        { action: "publish", revision: 1 },
        lead,
        `store-${tenant.id}`,
      );
      const open = await deps.core.outbox(tenant.id, { open: true });
      await deps.core.markOutboxDone(
        tenant.id,
        open.map((job) => job.id),
      );
      return tenant.id;
    }

    async function changePageSize(tenantId: string, pageSize: number) {
      const current = await deps.core.exportProfile(tenantId);
      const proposal = {
        schemaVersion: current.profile.schemaVersion,
        widgets: { ...current.profile.widgets, pageSize },
      };
      const plan = await deps.core.planProfile(tenantId, proposal);
      await deps.core.applyProfile(
        tenantId,
        proposal,
        { tenantId, baseVersion: current.version, planHash: plan.planHash },
        lead,
      );
    }

    /** Open `rewrite_widget_metafield` jobs per product. */
    async function openRewrites(tenantId: string): Promise<Map<string, number>> {
      const { rows } = await w.pool.query<{ productId: string; jobs: number }>(
        `select product_id as "productId", count(*)::int as jobs from outbox
         where tenant_id = $1 and kind = 'rewrite_widget_metafield' and done_at is null
         group by product_id`,
        [tenantId],
      );
      return new Map(rows.map((row) => [row.productId, row.jobs]));
    }

    const progress = (tenantId: string) =>
      withTenantTransaction(w.pool, tenantId, (db) => getWidgetRefreshProgress(db, tenantId));

    const allProducts = (count: number) =>
      Array.from({ length: count }, (_, i) => `p-${String(i + 1).padStart(4, "0")}`);

    it("rewrites all 505 reviewed products across several cursor batches, not the first 500", async () => {
      const tenantId = await shopWithReviewedProducts(505);
      // A product that already has an open rewrite counts as refreshed and gets no second job.
      await withTenantTransaction(w.pool, tenantId, (db) =>
        enqueueWidgetRefresh(db, tenantId, ["p-0001"], w.clock.now(), "answer_added"),
      );
      expect(await progress(tenantId)).toEqual({
        pendingJobs: 0,
        processedProducts: 0,
        failedProducts: 0,
        latestStatus: null,
      });

      await changePageSize(tenantId, 20);
      // The change runs the first batch of 200 itself.
      expect((await openRewrites(tenantId)).size).toBe(200);
      expect(await progress(tenantId)).toEqual({
        pendingJobs: 1,
        processedProducts: 200,
        failedProducts: 0,
        latestStatus: "pending",
      });

      const summary = await worker.runTick();
      expect(summary.widgetRefreshProducts).toBe(305);
      const rewrites = await openRewrites(tenantId);
      expect([...rewrites.keys()].toSorted()).toEqual(allProducts(505));
      expect([...rewrites.values()].every((jobs) => jobs === 1)).toBe(true);
      expect(await progress(tenantId)).toEqual({
        pendingJobs: 0,
        processedProducts: 505,
        failedProducts: 0,
        latestStatus: "completed",
      });

      // A completed job does nothing more.
      expect((await worker.runTick()).widgetRefreshProducts).toBeUndefined();
    });

    it("lets a newer settings change supersede a job in flight and still covers every product", async () => {
      const tenantId = await shopWithReviewedProducts(505);
      await changePageSize(tenantId, 20);
      const [older] = (
        await w.pool.query<{ id: string }>(
          "select id from widget_refresh_job where tenant_id = $1 and status = 'pending'",
          [tenantId],
        )
      ).rows;

      // The second change arrives through config v1 while the first job is at product 200.
      const partial = {
        schema: REVIEWS_CONFIG_SCHEMA_ID,
        schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
        resources: { widgets: { page_size: 30 } },
      };
      const plan = await deps.configV1.diffConfigV1(tenantId, partial);
      w.clock.advance(MINUTE);
      await deps.configV1.applyConfigV1(tenantId, lead, partial, {
        dryRun: false,
        expectedRevision: plan.base_revision,
        planHash: plan.plan_hash,
      });

      await worker.runTick();
      const { rows: jobs } = await w.pool.query<{
        id: string;
        status: string;
        processed: number;
      }>(
        `select id, status, processed_count as processed from widget_refresh_job
         where tenant_id = $1 order by created_at`,
        [tenantId],
      );
      expect(jobs).toEqual([
        { id: older?.id, status: "superseded", processed: 200 },
        { id: expect.any(String), status: "completed", processed: 505 },
      ]);
      const rewrites = await openRewrites(tenantId);
      expect([...rewrites.keys()].toSorted()).toEqual(allProducts(505));
      expect([...rewrites.values()].every((n) => n === 1)).toBe(true);
      expect(await progress(tenantId)).toMatchObject({
        pendingJobs: 0,
        processedProducts: 505,
        latestStatus: "completed",
      });
    });
    /** Writes a revision with a new page size in `db`, as a profile apply does. */
    async function writePageSizeRevision(
      db: Parameters<typeof insertProfileRevision>[0],
      tenantId: string,
      pageSize: number,
    ) {
      const active = await activeProfileRevision(db, tenantId);
      return insertProfileRevision(db, {
        tenantId,
        profile: { ...active!.profile, widgets: { ...active!.profile.widgets, pageSize } },
        approvedById: lead.id,
        approvedByRole: lead.role,
        now: w.clock.now(),
      });
    }

    const jobs = (tenantId: string) =>
      w.pool
        .query<{ version: number; status: string }>(
          `select profile_version as version, status from widget_refresh_job
           where tenant_id = $1 order by created_at, id`,
          [tenantId],
        )
        .then((r) => r.rows);

    it("commits the refresh job with the profile revision, and a rollback drops both", async () => {
      const tenantId = await shopWithReviewedProducts(3);
      const before = (await deps.core.exportProfile(tenantId)).version;
      const crash = new Error("crash before commit");
      await expect(
        withTenantTransaction(w.pool, tenantId, async (db) => {
          const version = await writePageSizeRevision(db, tenantId, 25);
          const jobId = await reconcileWidgetRefreshJob(
            db,
            tenantId,
            "widget_settings_changed",
            w.clock.now(),
          );
          expect(jobId).toEqual(expect.any(String));
          expect(version).toBe(before + 1);
          throw crash;
        }),
      ).rejects.toBe(crash);
      expect((await deps.core.exportProfile(tenantId)).version).toBe(before);
      expect(await jobs(tenantId)).toEqual([]);

      const version = await withTenantTransaction(w.pool, tenantId, async (db) => {
        const written = await writePageSizeRevision(db, tenantId, 25);
        await reconcileWidgetRefreshJob(db, tenantId, "widget_settings_changed", w.clock.now());
        return written;
      });
      expect(await jobs(tenantId)).toEqual([{ version, status: "pending" }]);
      // The same change again, in or after its transaction, queues nothing more.
      expect(
        await withTenantTransaction(w.pool, tenantId, (db) =>
          reconcileWidgetRefreshJob(db, tenantId, "widget_settings_changed", w.clock.now()),
        ),
      ).toBeNull();
      expect(await jobs(tenantId)).toEqual([{ version, status: "pending" }]);
    });

    it("queues the job a crash after the profile commit skipped on the next worker tick", async () => {
      const tenantId = await shopWithReviewedProducts(3);
      // The profile commits, and the process dies before anything queues the refresh.
      const version = await withTenantTransaction(w.pool, tenantId, (db) =>
        writePageSizeRevision(db, tenantId, 15),
      );
      expect(await jobs(tenantId)).toEqual([]);

      await worker.runTick();
      expect(await jobs(tenantId)).toEqual([{ version, status: "completed" }]);
      expect([...(await openRewrites(tenantId)).keys()].toSorted()).toEqual(allProducts(3));
      // Nothing is queued twice.
      await worker.runTick();
      expect(await jobs(tenantId)).toEqual([{ version, status: "completed" }]);
    });

    /** A throw from `beforeCommit` while `crashing` is a crash just before the commit. */
    const crash = new Error("crash before commit");
    let crashing = false;
    const beforeCommit = () => {
      if (crashing) throw crash;
    };
    const crashOnce = async <T>(run: () => Promise<T>) => {
      crashing = true;
      try {
        await expect(run()).rejects.toBe(crash);
      } finally {
        crashing = false;
      }
    };
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(5) }, "k1");

    it("commits the refresh job inside a public applyProfile, and a crash before commit drops both", async () => {
      const tenantId = await shopWithReviewedProducts(3);
      const core = createReviewCore({ pool: w.pool, clock: w.clock, keyring, beforeCommit });
      const current = await core.exportProfile(tenantId);
      const proposal = {
        schemaVersion: current.profile.schemaVersion,
        widgets: { ...current.profile.widgets, pageSize: 35 },
      };
      const plan = await core.planProfile(tenantId, proposal);
      const apply = () =>
        core.applyProfile(
          tenantId,
          proposal,
          { tenantId, baseVersion: current.version, planHash: plan.planHash },
          lead,
        );

      await crashOnce(apply);
      expect((await core.exportProfile(tenantId)).version).toBe(current.version);
      expect(await jobs(tenantId)).toEqual([]);

      // The service alone, with no post-commit hook, leaves the job committed with the revision.
      const { version } = await apply();
      expect(version).toBe(current.version + 1);
      expect(await jobs(tenantId)).toEqual([{ version, status: "pending" }]);
    });

    it("commits the refresh job inside a public applyConfigV1, and only for a widget change", async () => {
      const tenantId = await shopWithReviewedProducts(3);
      const config = createReviewsConfigService({
        pool: w.pool,
        clock: w.clock,
        keyring,
        beforeCommit,
      });
      const doc = (resources: Record<string, unknown>) => ({
        schema: REVIEWS_CONFIG_SCHEMA_ID,
        schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
        resources,
      });
      const planned = async (raw: Record<string, unknown>, idempotencyKey: string) => {
        const plan = await config.diffConfigV1(tenantId, raw);
        return () =>
          config.applyConfigV1(tenantId, lead, raw, {
            dryRun: false,
            expectedRevision: plan.base_revision,
            planHash: plan.plan_hash,
            idempotencyKey,
          });
      };

      const widgetChange = await planned(doc({ widgets: { page_size: 40 } }), "widgets-40");
      await crashOnce(widgetChange);
      expect(await jobs(tenantId)).toEqual([]);

      // The retry after the crash applies afresh; its job commits with it.
      const applied = await widgetChange();
      expect(applied).toMatchObject({ applied: true, idempotent_replay: false });
      const [job] = await jobs(tenantId);
      expect(job).toEqual({ version: expect.any(Number), status: "pending" });

      // A replay of the same apply, and an apply that leaves the widgets alone, queue no job.
      expect(await widgetChange()).toMatchObject({ idempotent_replay: true });
      const policyChange = await planned(doc({ publish_policy: { deadline_days: 5 } }), "policy");
      expect(await policyChange()).toMatchObject({ applied: true, idempotent_replay: false });
      expect(await jobs(tenantId)).toEqual([job]);
    });

    it("queues nothing for a profile change that leaves the widget settings alone", async () => {
      const tenantId = await shopWithReviewedProducts(3);
      await changePageSize(tenantId, 20);
      expect(await jobs(tenantId)).toHaveLength(1);
      // The same page size again is no change at all, and a change elsewhere is not a widget one.
      await changePageSize(tenantId, 20);
      const current = await deps.core.exportProfile(tenantId);
      const proposal = {
        schemaVersion: current.profile.schemaVersion,
        publishPolicy: { ...current.profile.publishPolicy, decision_sla_hours: 30 },
      };
      const plan = await deps.core.planProfile(tenantId, proposal);
      await deps.core.applyProfile(
        tenantId,
        proposal,
        { tenantId, baseVersion: current.version, planHash: plan.planHash },
        lead,
      );
      expect((await deps.core.exportProfile(tenantId)).version).toBe(current.version + 1);
      await worker.runTick();
      expect((await jobs(tenantId)).map((job) => job.status)).toEqual(["completed"]);
    });
  });

  describe("Shopify Flow deliveries", () => {
    async function shop() {
      const tenant = await deps.core.createTenant({
        host: "shopify",
        shopKey: `r5b-flow-${randomUUID()}.myshopify.com`,
      });
      return tenant.id;
    }

    /** Without `customerId` the review is a guest's. */
    async function publishReview(tenantId: string, customerId?: string) {
      const { reviewId } = await deps.core.submitReview(
        tenantId,
        reviewInput({
          subject: { kind: "product", productId: "123" },
          author: {
            ...(customerId ? { customerId } : {}),
            displayName: "Sam",
            email: `sam-${customerId ?? "guest"}@example.com`,
          },
          order: { orderId: `order-${customerId ?? "guest"}`, lineItemId: "li-1" },
        }),
      );
      const decision = await deps.core.decide(
        tenantId,
        reviewId,
        { action: "publish", revision: 1 },
        lead,
        `publish-${reviewId}`,
      );
      return { reviewId, decision };
    }

    interface DeliveryView {
      id: string;
      eventId: string;
      handle: string;
      status: string;
      attempts: number;
      lastError: string | null;
      nextAttemptAt: string;
    }

    async function list(tenantId: string, query = "", role: Role = "lead") {
      const path = `/v1/admin/integrations/flow-deliveries${query}`;
      const response = await app(
        adminRequest("GET", path, tenantId, w.clock.now().getTime(), role),
      );
      return {
        status: response.status,
        body: (await response.json()) as { deliveries: DeliveryView[] },
      };
    }

    /** The published review's delivery, once the submitted one (sent without a wait) settles. */
    async function published(tenantId: string): Promise<DeliveryView> {
      for (let i = 0; i < 50; i++) {
        const { deliveries } = (await list(tenantId)).body;
        const submitted = deliveries.find((d) => d.handle === "review-submitted");
        const found = deliveries.find((d) => d.handle === "review-published");
        if (found && submitted && submitted.status !== "pending") return found;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error("Expected a review-published delivery");
    }

    const replay = (tenantId: string, id: string, role: Role = "lead") =>
      app(
        adminRequest(
          "POST",
          `/v1/admin/integrations/flow-deliveries/${id}/replay`,
          tenantId,
          w.clock.now().getTime(),
          role,
        ),
      );

    it("records a trigger missing a declared field as skipped and never sends it", async () => {
      flowAnswer = flowOk;
      const tenantId = await shop();
      const before = flowCalls.length;
      const { reviewId, decision } = await publishReview(tenantId);
      const delivery = await published(tenantId);
      expect(delivery).toMatchObject({
        status: "skipped_missing_fields",
        attempts: 0,
        lastError: "required_field_missing",
      });
      expect(flowCalls.length).toBe(before);

      const { body } = await list(tenantId, "?status=skipped_missing_fields");
      expect(body.deliveries.map((d) => d.eventId).toSorted()).toEqual(
        [`review-published:${decision.id}`, `review-submitted:${reviewId}`].toSorted(),
      );
      expect((await list(tenantId, "?status=delivered")).body.deliveries).toEqual([]);
      // Skipped deliveries are not replayable.
      expect((await replay(tenantId, delivery.id)).status).toBe(404);
    });

    it("retries a transient failure after its backoff and never delivers one event twice", async () => {
      const tenantId = await shop();
      flowAnswer = unavailable;
      const { decision } = await publishReview(tenantId, "42");
      const delivery = await published(tenantId);
      expect(delivery).toMatchObject({
        eventId: `review-published:${decision.id}`,
        status: "failed",
        attempts: 1,
        lastError: "http_error",
      });
      expect(Date.parse(delivery.nextAttemptAt)).toBe(w.clock.now().getTime() + MINUTE);

      flowAnswer = flowOk;
      const callsBefore = flowCalls.length;
      // Not due yet.
      expect((await worker.runTick()).shopifyFlowDeliveriesAttempted).toBeUndefined();
      w.clock.advance(MINUTE);
      const summary = await worker.runTick();
      expect(summary.shopifyFlowDeliveriesAttempted).toBe(2);
      expect(flowCalls.length - callsBefore).toBe(2);
      const { body } = await list(tenantId, "?status=delivered");
      expect(body.deliveries.map((d) => [d.handle, d.attempts]).toSorted()).toEqual([
        ["review-published", 2],
        ["review-submitted", 2],
      ]);

      // The same event again records nothing and sends nothing.
      const again = await deps.shopifyFlowDeliveries?.dispatch(tenantId, {
        eventId: delivery.eventId,
        trigger: {
          handle: "review-published",
          productId: "123",
          customerId: "42",
          reviewId: "ignored",
          verifiedBuyer: false,
          incentiveDisclosed: false,
          hasMedia: false,
        },
      });
      expect(again).toBe("duplicate");
      expect(flowCalls.length - callsBefore).toBe(2);
    });

    it("dead-letters after the last attempt, and a lead's replay lets the worker deliver it", async () => {
      const tenantId = await shop();
      flowAnswer = unavailable;
      await publishReview(tenantId, "42");
      let delivery = await published(tenantId);
      for (const wait of [1, 5, 30, 120]) {
        w.clock.advance(wait * MINUTE);
        await worker.runTick();
      }
      delivery = (await list(tenantId)).body.deliveries.find((d) => d.id === delivery.id)!;
      expect(delivery).toMatchObject({ status: "dead_letter", attempts: 5 });
      // Nothing retries a dead letter.
      w.clock.advance(24 * 60 * MINUTE);
      expect((await worker.runTick()).shopifyFlowDeliveriesAttempted).toBeUndefined();

      const { body } = await list(tenantId, "?status=dead_letter");
      expect(body.deliveries.map((d) => d.handle).toSorted()).toEqual([
        "review-published",
        "review-submitted",
      ]);
      expect(JSON.stringify(body)).not.toContain(SESSION.accessToken);

      expect((await replay(tenantId, delivery.id, "moderator")).status).toBe(403);
      expect((await replay(tenantId, "not-a-uuid")).status).toBe(400);
      expect((await replay(tenantId, randomUUID())).status).toBe(404);
      const replayed = await replay(tenantId, delivery.id);
      expect(replayed.status).toBe(200);
      expect(await replayed.json()).toEqual({
        ok: true,
        replayed: true,
        id: delivery.id,
        status: "pending",
      });

      flowAnswer = flowOk;
      expect((await worker.runTick()).shopifyFlowDeliveriesAttempted).toBe(1);
      const after = (await list(tenantId)).body.deliveries;
      expect(after.find((d) => d.id === delivery.id)).toMatchObject({
        status: "delivered",
        attempts: 1,
        lastError: null,
      });
      expect(after.find((d) => d.handle === "review-submitted")?.status).toBe("dead_letter");
      // Delivered rows are not replayable.
      expect((await replay(tenantId, delivery.id)).status).toBe(404);
    });

    interface DeliveryRow {
      id: string;
      eventId: string;
      handle: string;
      status: string;
      attempts: number;
      reviewId: string | null;
      customerId: string | null;
      orderId: string | null;
      leaseToken: string | null;
      leasedUntil: Date | null;
    }

    const rows = (tenantId: string) =>
      w.pool
        .query<DeliveryRow>(
          `select id::text, event_id as "eventId", handle, status, attempts,
             review_id::text as "reviewId", shopify_customer_id as "customerId",
             shopify_order_id as "orderId", lease_token::text as "leaseToken",
             leased_until as "leasedUntil"
           from shopify_flow_delivery where tenant_id = $1 order by event_id`,
          [tenantId],
        )
        .then((r) => r.rows);

    /** Waits until no delivery is pending, so the sends right after each commit have finished. */
    async function settled(tenantId: string): Promise<DeliveryRow[]> {
      for (let i = 0; i < 50; i++) {
        const found = await rows(tenantId);
        if (found.length > 0 && found.every((d) => d.status !== "pending")) return found;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error("Expected settled deliveries");
    }

    /** A delivery as any earlier code path left it. A legacy row has only its payload. */
    async function seed(
      tenantId: string,
      eventId: string,
      status: string,
      subject: { customerId?: string; orderId?: string; reviewId?: string },
      payload: Record<string, unknown> = {},
    ) {
      await w.pool.query(
        `insert into shopify_flow_delivery (tenant_id, event_id, handle, payload_json, status,
           review_id, shopify_customer_id, shopify_order_id, next_attempt_at, created_at)
         values ($1, $2, 'review-published', $3::jsonb, $4, $5::uuid, $6, $7, $8, $8)`,
        [
          tenantId,
          eventId,
          JSON.stringify(payload),
          status,
          subject.reviewId ?? null,
          subject.customerId ?? null,
          subject.orderId ?? null,
          new Date(w.clock.now().getTime() - 1000),
        ],
      );
    }

    /** A `customers/redact` under way: its job is open and has not scrubbed anything yet. */
    const startRedaction = (tenantId: string, customerId: string) =>
      w.pool.query(
        `insert into customer_redaction_job (id, tenant_id, customer_id, created_at, updated_at)
         values (gen_random_uuid(), $1, $2, $3, $3)`,
        [tenantId, customerId, w.clock.now()],
      );

    const claim = (tenantId: string, limit: number) =>
      withTenantTransaction(w.pool, tenantId, (db) =>
        claimDueFlowDeliveries(db, tenantId, w.clock.now(), limit),
      );

    it("links every delivery to its review, customer and order, skipped ones included", async () => {
      flowAnswer = flowOk;
      const tenantId = await shop();
      const guest = await publishReview(tenantId);
      const member = await publishReview(tenantId, "gid://shopify/Customer/42");
      expect(
        await deps.shopifyFlowDeliveries?.dispatch(tenantId, {
          eventId: "checkout-experiment-converted:evt-1",
          trigger: {
            handle: "checkout-experiment-converted",
            orderId: "gid://shopify/Order/9001",
            experimentKey: "exp",
            variantKey: "b",
            orderSubtotalMinor: null,
            currencyCode: "USD",
          },
        }),
      ).toBe("skipped_missing_fields");
      const subjects = (await settled(tenantId)).map((d) => [
        d.eventId,
        d.status,
        d.reviewId,
        d.customerId,
        d.orderId,
      ]);
      expect(subjects).toEqual(
        [
          ["checkout-experiment-converted:evt-1", "skipped_missing_fields", null, null, "9001"],
          [
            `review-published:${guest.decision.id}`,
            "skipped_missing_fields",
            guest.reviewId,
            null,
            null,
          ],
          [`review-published:${member.decision.id}`, "delivered", member.reviewId, "42", null],
          [
            `review-submitted:${guest.reviewId}`,
            "skipped_missing_fields",
            guest.reviewId,
            null,
            null,
          ],
          [`review-submitted:${member.reviewId}`, "delivered", member.reviewId, "42", null],
        ].toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))),
      );
      // The list shows the review even for a skipped delivery, whose payload is empty.
      const listed = (await list(tenantId, "?status=skipped_missing_fields")).body.deliveries;
      expect(listed.filter((d) => d.handle === "review-published")).toEqual([
        expect.objectContaining({ reviewId: guest.reviewId }),
      ]);
      expect(JSON.stringify(listed)).not.toMatch(/leaseToken|shopifyCustomerId/);
    });

    it("customer redaction deletes the customer's, order's and review's deliveries in every status, and no one else's", async () => {
      flowAnswer = flowOk;
      const tenantId = await shop();
      const otherTenant = await shop();
      const mine = await publishReview(tenantId, "42");
      const theirs = await publishReview(tenantId, "43");
      await settled(tenantId);
      for (const status of ["pending", "failed", "dead_letter", "skipped_missing_fields"]) {
        await seed(tenantId, `customer-${status}`, status, { customerId: "42" });
      }
      await seed(tenantId, "order-dead", "dead_letter", { orderId: "9001" });
      await seed(tenantId, "review-failed", "failed", { reviewId: mine.reviewId });
      // Rows from before the subject columns existed, found by their payload.
      await seed(tenantId, "legacy-customer", "failed", {}, { product_id: 1, customer_id: 42 });
      await seed(tenantId, "legacy-order", "delivered", {}, { order_id: 9001 });
      await seed(tenantId, "legacy-review", "dead_letter", {}, { "Review ID": mine.reviewId });
      await seed(tenantId, "other-customer", "failed", { customerId: "43" });
      await seed(tenantId, "other-order", "failed", { orderId: "9002" });
      await seed(otherTenant, "other-tenant", "failed", { customerId: "42", orderId: "9001" });

      await executeCustomerRedaction(
        { pool: w.pool, clock: w.clock, core: deps.core, requests: deps.requests, cro: deps.cro },
        { tenantId, customerId: "42", ordersToRedact: ["9001"] },
      );

      expect((await rows(tenantId)).map((d) => d.eventId)).toEqual(
        [
          "other-customer",
          "other-order",
          `review-published:${theirs.decision.id}`,
          `review-submitted:${theirs.reviewId}`,
        ].toSorted(),
      );
      expect((await rows(otherTenant)).map((d) => d.eventId)).toEqual(["other-tenant"]);
    });

    it("never sends a delivery a worker claimed before its subject was erased", async () => {
      flowAnswer = unavailable;
      const tenantId = await shop();
      const redacted = await publishReview(tenantId, "42");
      const erased = await publishReview(tenantId, "43");
      expect((await settled(tenantId)).map((d) => d.status)).toEqual(Array(4).fill("failed"));
      w.clock.advance(MINUTE);
      const claimed = await claim(tenantId, 10);
      expect(claimed).toHaveLength(4);

      // While the worker holds them, customer 42's redaction starts and review 43 is erased.
      await startRedaction(tenantId, "42");
      await deps.core.eraseReview(tenantId, erased.reviewId);
      // Erasure deleted its deliveries with it.
      expect((await rows(tenantId)).map((d) => d.reviewId)).toEqual([
        redacted.reviewId,
        redacted.reviewId,
      ]);

      flowAnswer = flowOk;
      const before = flowCalls.length;
      const results = [];
      for (const delivery of claimed) {
        results.push([
          delivery.reviewId,
          await deps.shopifyFlowDeliveries?.sendLeased(tenantId, delivery),
        ]);
      }
      expect(results.toSorted()).toEqual(
        [
          [erased.reviewId, "superseded"],
          [erased.reviewId, "superseded"],
          [redacted.reviewId, "erased"],
          [redacted.reviewId, "erased"],
        ].toSorted(),
      );
      expect(flowCalls.length).toBe(before);
      expect(await rows(tenantId)).toEqual([]);
    });

    /**
     * Two shops, each with customer 42's published review, whose failed deliveries a worker
     * claimed and now sends. Returns once every send of `tenantA` waits on its session lookup;
     * `tenantB`'s sends do not wait. `finish` lets the lookup answer and collects the results.
     */
    async function sendsWaitingOnSession() {
      flowAnswer = unavailable;
      const tenantA = await shop();
      const tenantB = await shop();
      const a = await publishReview(tenantA, "42");
      const b = await publishReview(tenantB, "42");
      await settled(tenantA);
      await settled(tenantB);
      w.clock.advance(MINUTE);
      const claimedA = await claim(tenantA, 10);
      const claimedB = await claim(tenantB, 10);
      expect(claimedA).toHaveLength(2);
      expect(claimedB).toHaveLength(2);

      let answer!: () => void;
      const answered = new Promise<void>((resolve) => (answer = resolve));
      let waiting = 0;
      resolveSession = async (tenantId) => {
        if (tenantId === tenantA) {
          waiting++;
          await answered;
        }
        return SESSION;
      };
      flowAnswer = flowOk;
      const callsBefore = flowCalls.length;
      const flow = deps.shopifyFlowDeliveries!;
      const sendsA = Promise.all(claimedA.map((d) => flow.sendLeased(tenantA, d)));
      const sendsB = Promise.all(claimedB.map((d) => flow.sendLeased(tenantB, d)));
      while (waiting < claimedA.length) await new Promise((resolve) => setTimeout(resolve, 5));

      return {
        tenantA,
        tenantB,
        a,
        b,
        async finish() {
          answer();
          const results = { a: await sendsA, b: await sendsB };
          resolveSession = async () => SESSION;
          return { ...results, sent: flowCalls.slice(callsBefore) };
        },
      };
    }

    it("sends nothing for a review erased while its send waited on the shop session", async () => {
      const race = await sendsWaitingOnSession();
      await deps.core.eraseReview(race.tenantA, race.a.reviewId);

      const { a, b, sent } = await race.finish();
      expect(a).toEqual(["superseded", "superseded"]);
      expect(sent.map((call) => call.payload["Review ID"])).toEqual([
        race.b.reviewId,
        race.b.reviewId,
      ]);
      expect(b).toEqual(["delivered", "delivered"]);
      expect(await rows(race.tenantA)).toEqual([]);
      expect((await rows(race.tenantB)).map((d) => d.status)).toEqual(["delivered", "delivered"]);
    });

    it("sends nothing for a customer redacted while their send waited on the shop session", async () => {
      const race = await sendsWaitingOnSession();
      await executeCustomerRedaction(
        { pool: w.pool, clock: w.clock, core: deps.core, requests: deps.requests, cro: deps.cro },
        { tenantId: race.tenantA, customerId: "42" },
      );

      const { a, b, sent } = await race.finish();
      expect(a).toEqual(["superseded", "superseded"]);
      expect(sent.map((call) => call.payload["Review ID"])).toEqual([
        race.b.reviewId,
        race.b.reviewId,
      ]);
      expect(b).toEqual(["delivered", "delivered"]);
      expect(await rows(race.tenantA)).toEqual([]);
      expect((await rows(race.tenantB)).map((d) => d.status)).toEqual(["delivered", "delivered"]);
    });

    it("sends nothing and deletes the deliveries of a shop whose redaction began during the session lookup", async () => {
      const race = await sendsWaitingOnSession();
      await w.pool.query("update tenant set redact_requested_at = $2 where id = $1", [
        race.tenantA,
        w.clock.now(),
      ]);

      const { a, b, sent } = await race.finish();
      expect(a).toEqual(["erased", "erased"]);
      expect(sent.map((call) => call.payload["Review ID"])).toEqual([
        race.b.reviewId,
        race.b.reviewId,
      ]);
      expect(b).toEqual(["delivered", "delivered"]);
      expect(await rows(race.tenantA)).toEqual([]);
    });

    it("answers 404 to a replay after redaction started, and deletes the stale delivery", async () => {
      flowAnswer = () => new Response("bad request", { status: 400 });
      const tenantId = await shop();
      const { decision } = await publishReview(tenantId, "42");
      const dead = (await settled(tenantId)).find(
        (d) => d.eventId === `review-published:${decision.id}`,
      )!;
      expect(dead).toMatchObject({ status: "dead_letter", attempts: 1 });

      await startRedaction(tenantId, "42");
      flowAnswer = flowOk;
      const before = flowCalls.length;
      expect((await replay(tenantId, dead.id)).status).toBe(404);
      expect((await rows(tenantId)).map((d) => d.id)).not.toContain(dead.id);
      expect(await deps.shopifyFlowDeliveries?.replay(tenantId, dead.id)).toBe("not_found");
      expect(flowCalls.length).toBe(before);
    });

    it("never lets two concurrent claims take the same delivery", async () => {
      const tenantId = await shop();
      for (let i = 0; i < 6; i++) await seed(tenantId, `due-${i}`, "pending", {});

      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let claimedFirst!: (claimed: LeasedFlowDelivery[]) => void;
      const firstClaim = new Promise<LeasedFlowDelivery[]>((resolve) => (claimedFirst = resolve));
      // The first claim keeps its transaction open while the second one runs.
      const holding = withTenantTransaction(w.pool, tenantId, async (db) => {
        claimedFirst(await claimDueFlowDeliveries(db, tenantId, w.clock.now(), 4));
        await gate;
      });
      const first = await firstClaim;
      const second = await claim(tenantId, 10);
      release();
      await holding;

      expect(first).toHaveLength(4);
      expect(second).toHaveLength(2);
      const ids = [...first, ...second].map((d) => d.id);
      expect(new Set(ids).size).toBe(6);
      const tokens = [...first, ...second].map((d) => d.leaseToken);
      expect(new Set(tokens).size).toBe(6);
      // Both leases hold, so nothing is due until they end.
      expect(await claim(tenantId, 10)).toEqual([]);
      const [a, b] = await Promise.all([claim(tenantId, 10), claim(tenantId, 10)]);
      expect([...a!, ...b!]).toEqual([]);

      w.clock.advance(FLOW_DELIVERY_LEASE_MS);
      const [c, d] = await Promise.all([claim(tenantId, 6), claim(tenantId, 6)]);
      const again = [...c!, ...d!].map((delivery) => delivery.id);
      expect(again.toSorted()).toEqual(ids.toSorted());

      // A row made due by a writer that ignores leases, such as an older worker's replay during a
      // rolling deploy, stays with its sender until the lease ends.
      await w.pool.query(
        `update shopify_flow_delivery set next_attempt_at = $2 where tenant_id = $1`,
        [tenantId, new Date(w.clock.now().getTime() - 1000)],
      );
      expect(await claim(tenantId, 10)).toEqual([]);
    });

    it("answers 409 to a replay while a worker holds the delivery, and keeps its lease", async () => {
      flowAnswer = unavailable;
      const tenantId = await shop();
      const { decision } = await publishReview(tenantId, "42");
      await settled(tenantId);
      w.clock.advance(MINUTE);
      const held = (await claim(tenantId, 10)).find(
        (d) => d.eventId === `review-published:${decision.id}`,
      )!;
      const before = (await rows(tenantId)).find((d) => d.id === held.id);
      expect(before).toMatchObject({ status: "failed", leaseToken: held.leaseToken });

      const response = await replay(tenantId, held.id);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "delivery_in_flight" });
      expect((await rows(tenantId)).find((d) => d.id === held.id)).toEqual(before);

      // The worker's send fails again, which ends its lease; now a lead may replay it.
      expect(await deps.shopifyFlowDeliveries?.sendLeased(tenantId, held)).toBe("failed");
      expect((await replay(tenantId, held.id)).status).toBe(200);
    });

    it("never lets a worker whose lease ended record over the worker that reclaimed the delivery", async () => {
      const tenantId = await shop();
      await seed(tenantId, "slow", "pending", {});
      const [stale] = await claim(tenantId, 1);
      w.clock.advance(FLOW_DELIVERY_LEASE_MS);
      const [fresh] = await claim(tenantId, 1);
      expect(fresh?.id).toBe(stale?.id);
      expect(fresh?.leaseToken).not.toBe(stale?.leaseToken);

      const deliveredWith = (token: string | null | undefined) =>
        withTenantTransaction(w.pool, tenantId, (db) =>
          markFlowDeliveryDelivered(db, tenantId, stale!.id, token!, w.clock.now()),
        );
      const failedWith = (token: string | null | undefined) =>
        withTenantTransaction(w.pool, tenantId, (db) =>
          markFlowDeliveryFailed(
            db,
            tenantId,
            stale!.id,
            token!,
            { code: "http_error", retryable: false },
            w.clock.now(),
          ),
        );
      expect(await failedWith(stale?.leaseToken)).toBeNull();
      expect(await deliveredWith(stale?.leaseToken)).toBe(false);
      expect(await rows(tenantId)).toEqual([
        expect.objectContaining({ status: "pending", attempts: 0, leaseToken: fresh?.leaseToken }),
      ]);

      expect(await deliveredWith(fresh?.leaseToken)).toBe(true);
      expect(await rows(tenantId)).toEqual([
        expect.objectContaining({
          status: "delivered",
          attempts: 1,
          leaseToken: null,
          leasedUntil: null,
        }),
      ]);
      expect(await failedWith(stale?.leaseToken)).toBeNull();
    });

    it("commits a delivery with the caller's transaction, and the worker sends it after a crash", async () => {
      flowAnswer = flowOk;
      const tenantId = await shop();
      const flow = deps.shopifyFlowDeliveries!;
      const event = {
        eventId: `question-submitted:${randomUUID()}`,
        trigger: { handle: "question-submitted" as const, productId: "123", questionId: "q-1" },
      };
      const sent = () => flowCalls.filter((call) => call.payload["Question ID"] === "q-1").length;
      const crash = new Error("crash before commit");
      await expect(
        withTenantTransaction(w.pool, tenantId, async (db) => {
          expect(await flow.enqueueInTx(db, tenantId, event)).not.toBeNull();
          throw crash;
        }),
      ).rejects.toBe(crash);
      expect(await rows(tenantId)).toEqual([]);

      // The change commits with its delivery, then the process dies before the send.
      const leased = await withTenantTransaction(w.pool, tenantId, (db) =>
        flow.enqueueInTx(db, tenantId, event),
      );
      expect(await rows(tenantId)).toEqual([
        expect.objectContaining({ status: "pending", leaseToken: leased?.leaseToken }),
      ]);
      const before = sent();
      await worker.runTick();
      expect(sent()).toBe(before);
      w.clock.advance(FLOW_DELIVERY_LEASE_MS);
      await worker.runTick();
      expect(sent()).toBe(before + 1);
      expect((await rows(tenantId)).map((d) => d.status)).toEqual(["delivered"]);
      // A late send by the process that died cannot send it again.
      expect(await flow.sendLeased(tenantId, leased!)).toBe("superseded");
      expect(sent()).toBe(before + 1);
    });

    it("records and sends a publish whose trigger a crash after the commit lost", async () => {
      flowAnswer = flowOk;
      const tenantId = await shop();
      const { decision } = await publishReview(tenantId, "42");
      await settled(tenantId);
      const eventId = `review-published:${decision.id}`;
      // The publish committed and the process died before its post-commit dispatch.
      await w.pool.query(
        "delete from shopify_flow_delivery where tenant_id = $1 and event_id = $2",
        [tenantId, eventId],
      );
      const publishCalls = (reviewId: string) =>
        flowCalls.filter(
          (call) => call.payload["Review ID"] === reviewId && call.handle === "review-published",
        ).length;
      const before = publishCalls(decision.reviewId);

      // Too recent: the post-commit send of a publish just made records it.
      await worker.runTick();
      expect((await rows(tenantId)).map((d) => d.eventId)).not.toContain(eventId);
      w.clock.advance(2 * MINUTE);
      await worker.runTick();
      expect((await rows(tenantId)).find((d) => d.eventId === eventId)).toMatchObject({
        status: "delivered",
        reviewId: decision.reviewId,
        customerId: "42",
      });
      expect(publishCalls(decision.reviewId)).toBe(before + 1);
      await worker.runTick();
      expect(publishCalls(decision.reviewId)).toBe(before + 1);
    });

    it("commits each review webhook in the transaction of the submit or publish that made it, once", async () => {
      flowAnswer = flowOk;
      const tenantId = await shop();
      await deps.billing.recordSubscriptionUpdate(tenantId, {
        planTier: "growth",
        status: "ACTIVE",
      });
      await deps.outboundWebhooks.createEndpoint(
        tenantId,
        {
          url: `https://hooks-${tenantId}.example.com/reviews`,
          topics: ["review.submitted", "review.published"],
        },
        lead,
      );
      const { reviewId, decision } = await publishReview(tenantId, "42");

      const { rows: deliveries } = await w.pool.query<{ eventId: string; xmin: string }>(
        `select event_id as "eventId", xmin::text from outbound_webhook_delivery
         where tenant_id = $1 order by event_id`,
        [tenantId],
      );
      expect(deliveries.map((d) => d.eventId)).toEqual([
        `review.published:${decision.id}`,
        `review.submitted:${reviewId}`,
      ]);
      // Each row carries the id of the transaction that wrote it.
      const writtenBy = async (sql: string, id: string) =>
        (await w.pool.query<{ xmin: string }>(sql, [id])).rows[0]?.xmin;
      expect(deliveries[0]?.xmin).toBe(
        await writtenBy("select xmin::text from decision where id = $1", decision.id),
      );
      expect(deliveries[1]?.xmin).toBe(
        await writtenBy(
          "select xmin::text from review_revision where review_id = $1 and n = 1",
          reviewId,
        ),
      );
    });

    it("commits Flow and outbound webhook deliveries in the remoderation publish transaction", async () => {
      flowAnswer = unavailable;
      const tenantId = await shop();
      await deps.billing.recordSubscriptionUpdate(tenantId, {
        planTier: "growth",
        status: "ACTIVE",
      });
      await deps.outboundWebhooks.createEndpoint(
        tenantId,
        {
          url: `https://hooks-remod-${tenantId}.example.com/reviews`,
          topics: ["review.published"],
        },
        lead,
      );
      const header = "Review ID,Review Score,Review Content,Product ID,Review Status,Date";
      await deps.importer.importYotpoCsv(
        tenantId,
        `${header}\nremod-1,5,Solid mug,123,unpublished,2026-12-01`,
      );
      await deps.importer.importYotpoCsv(
        tenantId,
        `${header}\nremod-1,5,Solid mug,123,published,2026-12-01`,
      );
      const [item] = await deps.remoderation.listOpen(tenantId);
      expect(item).toBeDefined();
      await w.pool.query(
        `update review set author_customer_id = '42' where tenant_id = $1 and id = $2`,
        [tenantId, item!.reviewId],
      );

      // Hold the post-commit session lookup so we can inspect the committed rows before any send
      // updates the Flow delivery row (an UPDATE advances the row's MVCC xmin).
      let releaseSession!: () => void;
      const sessionReleased = new Promise<void>((resolve) => (releaseSession = resolve));
      let enteredSession!: () => void;
      const sessionEntered = new Promise<void>((resolve) => (enteredSession = resolve));
      resolveSession = async () => {
        enteredSession();
        await sessionReleased;
        return SESSION;
      };

      const resolving = deps.remoderation.resolve(tenantId, item!.id, "accept_incoming", lead, {
        expectedReviewRevision: item!.currentReviewRevision,
      });
      await sessionEntered;

      const {
        rows: [decision],
      } = await w.pool.query<{ id: string; xmin: string }>(
        `select id, xmin::text from decision
         where tenant_id = $1 and review_id = $2 and action = 'publish'`,
        [tenantId, item!.reviewId],
      );
      expect(decision).toBeDefined();
      const {
        rows: [flowDelivery],
      } = await w.pool.query<{ id: string; eventId: string; status: string; xmin: string }>(
        `select id, event_id as "eventId", status::text, xmin::text
         from shopify_flow_delivery
         where tenant_id = $1 and event_id = $2`,
        [tenantId, `review-published:${decision!.id}`],
      );
      const {
        rows: [webhookDelivery],
      } = await w.pool.query<{ eventId: string; xmin: string }>(
        `select event_id as "eventId", xmin::text
         from outbound_webhook_delivery
         where tenant_id = $1 and event_id = $2`,
        [tenantId, `review.published:${decision!.id}`],
      );
      expect(flowDelivery).toMatchObject({ status: "pending" });
      expect(webhookDelivery).toBeDefined();
      // Both deliveries committed in the exact same PostgreSQL transaction as the publish decision.
      expect(flowDelivery!.xmin).toBe(decision!.xmin);
      expect(webhookDelivery!.xmin).toBe(decision!.xmin);

      // Let the immediate send hit a 503 outage, then confirm the worker delivers it on retry.
      releaseSession();
      const resolved = await resolving;
      resolveSession = async () => SESSION;
      expect(resolved.reviewState).toBe("published");
      expect((await rows(tenantId)).find((d) => d.id === flowDelivery!.id)).toMatchObject({
        status: "failed",
        attempts: 1,
      });

      flowAnswer = flowOk;
      w.clock.advance(2 * 60 * MINUTE);
      await worker.runTick();
      expect((await rows(tenantId)).find((d) => d.id === flowDelivery!.id)).toMatchObject({
        status: "delivered",
        reviewId: item!.reviewId,
      });
    });

    it("refuses an unknown status filter", async () => {
      const tenantId = await shop();
      expect((await list(tenantId, "?status=lost")).status).toBe(400);
      expect((await list(tenantId, "", "moderator")).status).toBe(200);
    });
  });
});
