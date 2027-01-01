import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { derivedKeyring, encryptTenantText } from "../../src/domain/keyring.ts";
import {
  dueAtForModerationAlert,
  MODERATION_ALERT_TOPIC_BY_KIND,
  moderationAlertEventId,
  type ModerationAlertRecord,
} from "../../src/domain/moderation-alerts.ts";
import {
  isValidEventId,
  prepareOutboundPayload,
  verifyOutboundWebhookSignature,
} from "../../src/domain/outbound-webhooks.ts";
import {
  REVIEWS_CONFIG_SCHEMA_ID,
  REVIEWS_CONFIG_SCHEMA_VERSION,
} from "../../src/domain/config-v1.ts";
import { DEFAULT_PUBLISH_POLICY } from "../../src/domain/policy.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createRatingSyncService } from "../../src/service/rating-sync.ts";
import { createReviewCore, type ReviewLifecycleEvent } from "../../src/service/review-core.ts";
import {
  OUTBOUND_WEBHOOK_SECRET_PURPOSE,
  type WebhookTransportRequest,
} from "../../src/service/webhooks-and-billing.ts";
import { createReviewsWorkerRunner } from "../../src/service/worker-runner.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { migrate } from "../../src/store/migrate.ts";
import { insertSanitizedMedia } from "../../src/store/requests.ts";
import { setupCounts } from "../../src/store/setup-status.ts";
import {
  createWorld,
  DAY,
  enableMetafieldSync,
  lead,
  MINUTE,
  reviewInput,
  type World,
} from "../support/world.ts";

const HOUR = 60 * MINUTE;
const PUBLIC_IP = "93.184.216.34";
const secret = () => randomBytes(32).toString("base64");
const env = {
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: "https://reviews.example.org",
  KEYRING_JSON: JSON.stringify({ primary: secret() }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: secret(),
  SENDER_HMAC_SECRET: secret(),
  ADMIN_HMAC_SECRET: secret(),
};
const config = parseRuntimeConfig(env);
const ALERT_TOPICS = Object.values(MODERATION_ALERT_TOPIC_BY_KIND);
const RECORD_KEYS = [
  "active",
  "deadlineAt",
  "deadlineDays",
  "decisionSlaHours",
  "dueAt",
  "flagChecks",
  "id",
  "kind",
  "policyVersion",
  "productId",
  "reviewId",
  "revisionN",
  "screening",
  "subjectKind",
  "submittedAt",
  "triggeredAt",
];
const FORBIDDEN = /rating|star|score|sentiment|title|body|span|author|email|customer/i;
const SECRET_BODY = "Zanzibar-teapot see https://spam-zanzibar.example";
const SECRET_NAME = "Quentin-Zebra";
const SECRET_EMAIL = "quentin.zebra@example.com";

function signedBy(request: WebhookTransportRequest, signingSecret: string, nowSec: number) {
  return verifyOutboundWebhookSignature({
    secret: signingSecret,
    timestampSec: Number(request.headers["x-archway-timestamp"]),
    eventId: request.headers["x-archway-event-id"] ?? "",
    topic: request.headers["x-archway-topic"] ?? "",
    rawBody: request.body,
    signature: request.headers["x-archway-signature"] ?? "",
    nowSec,
  });
}

const kindsOf = (alerts: readonly ModerationAlertRecord[], reviewId: string) =>
  alerts.filter((alert) => alert.reviewId === reviewId).map((alert) => alert.kind);

const countAlerts = (db: pg.PoolClient) =>
  db
    .query<{ n: number }>("select count(*)::int as n from moderation_alert")
    .then((result) => result.rows[0]?.n);

const noWait = async (): Promise<void> => {};

const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations/", import.meta.url));
const SEND_LEASE_MS = 10_000 + 30_000;

type QueryHook = (sql: string, query: () => Promise<pg.QueryResult>) => Promise<pg.QueryResult>;

function bound<T extends object>(target: T, prop: string | symbol): unknown {
  const value: unknown = Reflect.get(target, prop, target);
  return typeof value === "function" ? value.bind(target) : value;
}

/** `pool`, with every query on a checked-out client passed through `hook`. */
function hookedPool(pool: pg.Pool, hook: QueryHook): pg.Pool {
  const wrap = (client: pg.PoolClient) =>
    new Proxy(client, {
      get: (target, prop) =>
        prop === "query"
          ? (text: string, values?: unknown[]) => hook(text, () => target.query(text, values))
          : bound(target, prop),
    });
  return new Proxy(pool, {
    get: (target, prop) =>
      prop === "connect" ? async () => wrap(await target.connect()) : bound(target, prop),
  });
}

describe("moderation alerts", () => {
  let w: World;
  let deps: ReturnType<typeof composeReviewsApp>;
  const sent: WebhookTransportRequest[] = [];
  let beforeResolve = noWait;

  beforeAll(async () => {
    w = await createWorld();
    deps = composeReviewsApp(w.pool, config, w.clock, {
      outboundWebhookResolveHostIps: async () => {
        await beforeResolve();
        return [PUBLIC_IP];
      },
      outboundWebhookTransport: async (request) => {
        sent.push(request);
        await beforeSend();
        return { status: 200 };
      },
    });
  });
  afterAll(() => w.close());
  let beforeSend = noWait;

  let shop = 0;
  async function tenant(plan: "starter" | "growth" = "starter") {
    const row = await deps.core.createTenant({
      host: "shopify",
      shopKey: `alerts-${(shop += 1)}.myshopify.com`,
    });
    if (plan === "growth") {
      await deps.billing.recordSubscriptionUpdate(row.id, { planTier: "growth", status: "ACTIVE" });
    }
    return row.id;
  }

  async function endpoint(tenantId: string): Promise<string> {
    const created = await deps.outboundWebhooks.createEndpoint(
      tenantId,
      { url: `https://hooks-${tenantId}.example.com/alerts`, topics: ALERT_TOPICS },
      lead,
    );
    return created.signingSecret;
  }

  let order = 0;
  function submit(tenantId: string, kind: "clean" | "flagged", productId = "prod-1") {
    order += 1;
    return deps.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId },
        content:
          kind === "clean"
            ? { title: "Fine", body: `A fine mug number ${order}.`, rating: 2 }
            : { title: "Link", body: `Mug ${order} see https://spam-${order}.example`, rating: 1 },
        author: { customerId: `cust-${order}`, displayName: "Sam", email: `s${order}@example.com` },
        order: { orderId: `order-${order}`, lineItemId: `li-${order}` },
      }),
    );
  }

  async function storedKinds(tenantId: string, reviewId?: string) {
    const { rows } = await w.pool.query<{ kind: string; n: number }>(
      `select kind, revision_n as n from moderation_alert
       where tenant_id = $1 and ($2::uuid is null or review_id = $2)
       order by revision_n, kind`,
      [tenantId, reviewId ?? null],
    );
    return rows.map((row) => `${row.kind}:r${row.n}`);
  }

  /** Holds every dispatcher at the DNS step, which comes before the last check and the send. */
  function pauseResolver() {
    const held: (() => void)[] = [];
    beforeResolve = () => new Promise<void>((resolve) => held.push(resolve));
    return {
      reached: (n: number) => expect.poll(() => held.length).toBe(n),
      resume() {
        beforeResolve = noWait;
        for (const release of held) release();
      },
    };
  }

  async function deliveries(tenantId: string) {
    const { rows } = await w.pool.query<{
      id: string;
      status: string;
      eventId: string;
      payload: Record<string, unknown>;
      reviewId: string | null;
      leased: boolean;
      lastError: string | null;
    }>(
      `select id, status, event_id as "eventId", payload_json as payload, review_id as "reviewId",
         leased_until is not null as leased, last_error as "lastError"
       from outbound_webhook_delivery where tenant_id = $1 order by created_at, topic`,
      [tenantId],
    );
    return rows;
  }

  /** Holds every send of `deps` after the transport is called and before it answers. */
  function pauseTransport() {
    const held: (() => void)[] = [];
    beforeSend = () => new Promise<void>((resolve) => held.push(resolve));
    return {
      reached: (n: number) => expect.poll(() => held.length).toBe(n),
      resume() {
        beforeSend = noWait;
        for (const release of held) release();
      },
    };
  }

  async function leases(tenantId: string) {
    const { rows } = await w.pool.query<{
      status: string;
      endpointId: string | null;
      reviewId: string | null;
      leasedUntil: Date | null;
    }>(
      `select status, endpoint_id as "endpointId", review_id as "reviewId",
         leased_until as "leasedUntil"
       from outbound_webhook_delivery where tenant_id = $1 order by created_at, id`,
      [tenantId],
    );
    return rows;
  }

  async function endpointIds(tenantId: string) {
    const { rows } = await w.pool.query<{ id: string }>(
      "select id from outbound_webhook_endpoint where tenant_id = $1 order by created_at",
      [tenantId],
    );
    return rows.map((row) => row.id);
  }

  async function generation(tenantId: string) {
    const { rows } = await w.pool.query<{ generation: string }>(
      "select lifecycle_generation as generation from tenant where id = $1",
      [tenantId],
    );
    return Number(rows[0]?.generation);
  }

  async function scrubbedAt(reviewId: string) {
    const { rows } = await w.pool.query<{ scrubbedAt: Date | null }>(
      `select scrubbed_at as "scrubbedAt" from review where id = $1`,
      [reviewId],
    );
    return rows[0]?.scrubbedAt;
  }

  /** A Growth tenant with one review whose decision SLA alert is queued and due. */
  async function queuedAlert() {
    const id = await tenant("growth");
    await endpoint(id);
    const { reviewId } = await submit(id, "clean");
    w.clock.advance(48 * HOUR);
    expect(await deps.core.sweepModerationAlerts(id)).toHaveLength(1);
    sent.length = 0;
    return { id, reviewId };
  }

  async function installHost(tenantId: string, installState = "installed") {
    await w.pool.query(
      `insert into host_install (tenant_id, host, shop_domain, install_state, installed_at, updated_at)
       values ($1::uuid, 'shopify', $1::uuid::text || '.myshopify.com', $2, $3, $3)`,
      [tenantId, installState, w.clock.now()],
    );
  }

  async function questionEvents(tenantId: string, count: number) {
    await deps.outboundWebhooks.createEndpoint(
      tenantId,
      { url: `https://hooks-${tenantId}.example.com/qa`, topics: ["question.submitted"] },
      lead,
    );
    for (let n = 1; n <= count; n++) {
      await deps.outboundWebhooks.enqueueEvent(tenantId, {
        eventId: `question.submitted:q-${n}`,
        topic: "question.submitted",
        payload: { questionId: `q-${n}`, productId: "prod-1" },
      });
    }
  }

  /** Queries of this database that wait on a lock and contain `fragment`. */
  async function lockWaiters(fragment: string) {
    const { rows } = await w.pool.query<{ n: number }>(
      `select count(*)::int as n from pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock'
         and position($1 in query) > 0`,
      [fragment],
    );
    return rows[0]?.n;
  }

  const TENANT_SHARE_LOCK = "from tenant where id = $1 for share";
  const DELIVERY_ROW_LOCK =
    "from outbound_webhook_delivery where tenant_id = $1 and id = $2 for update";

  async function clearFlags(tenantId: string, reviewId: string) {
    const { rows } = await w.pool.query<{ id: string }>(
      "select id from screening_flag where review_id = $1 and status = 'open'",
      [reviewId],
    );
    for (const { id } of rows) await deps.core.resolveFlag(tenantId, id, "clear", lead);
  }

  it("keeps the alert clock and event ids in the pure domain", () => {
    const submitted = new Date("2026-12-01T09:00:00.000Z");
    expect(dueAtForModerationAlert(submitted, "decision_sla", 48).toISOString()).toBe(
      "2026-12-03T09:00:00.000Z",
    );
    expect(dueAtForModerationAlert(submitted, "flagged_day_3", 48).toISOString()).toBe(
      "2026-12-04T09:00:00.000Z",
    );
    expect(dueAtForModerationAlert(submitted, "flagged_day_10", 1).toISOString()).toBe(
      "2026-12-11T09:00:00.000Z",
    );
    const alertId = "7f0d3c1e-5a4b-4c8d-9e2f-1a2b3c4d5e6f";
    expect(moderationAlertEventId(alertId)).toBe(`moderation_alert:${alertId}`);
    expect(isValidEventId(moderationAlertEventId(alertId))).toBe(true);
  });

  it("fires decision_sla once at the SLA for clean and flagged reviews, never before or twice", async () => {
    const id = await tenant();
    const submittedAt = w.clock.now();
    const clean = await submit(id, "clean");
    const flagged = await submit(id, "flagged");

    w.clock.advance(48 * HOUR - MINUTE);
    expect(await deps.core.sweepModerationAlerts(id)).toEqual([]);

    w.clock.advance(MINUTE);
    const alerts = await deps.core.sweepModerationAlerts(id);
    expect(alerts.map((alert) => alert.kind)).toEqual(["decision_sla", "decision_sla"]);
    expect(alerts.find((alert) => alert.reviewId === flagged.reviewId)).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      kind: "decision_sla",
      reviewId: flagged.reviewId,
      revisionN: 1,
      subjectKind: "product",
      productId: "prod-1",
      screening: "flagged",
      flagChecks: ["spam_links"],
      submittedAt,
      dueAt: new Date(submittedAt.getTime() + 48 * HOUR),
      deadlineAt: new Date(submittedAt.getTime() + 14 * DAY),
      decisionSlaHours: 48,
      deadlineDays: 14,
      policyVersion: 1,
      triggeredAt: w.clock.now(),
      active: true,
    });
    expect(alerts.find((alert) => alert.reviewId === clean.reviewId)).toMatchObject({
      screening: "clean",
      flagChecks: [],
    });

    expect(await deps.core.sweepModerationAlerts(id)).toEqual([]);
    w.clock.advance(HOUR);
    expect(await deps.core.sweepModerationAlerts(id)).toEqual([]);
    expect(await storedKinds(id)).toEqual(["decision_sla:r1", "decision_sla:r1"]);
  });

  it("fires flagged_day_3 and flagged_day_10 only while a flag is unresolved", async () => {
    const id = await tenant();
    const clean = await submit(id, "clean");
    const flagged = await submit(id, "flagged");
    const cleared = await submit(id, "flagged");
    await clearFlags(id, cleared.reviewId);

    w.clock.advance(3 * DAY - MINUTE);
    const early = await deps.core.sweepModerationAlerts(id);
    expect(early.map((alert) => alert.kind)).toEqual([
      "decision_sla",
      "decision_sla",
      "decision_sla",
    ]);
    expect(early.find((alert) => alert.reviewId === cleared.reviewId)).toMatchObject({
      screening: "flagged",
      flagChecks: [],
    });

    w.clock.advance(MINUTE);
    const day3 = await deps.core.sweepModerationAlerts(id);
    expect(day3.map((alert) => [alert.reviewId, alert.kind])).toEqual([
      [flagged.reviewId, "flagged_day_3"],
    ]);

    w.clock.advance(7 * DAY - MINUTE);
    expect(await deps.core.sweepModerationAlerts(id)).toEqual([]);
    w.clock.advance(MINUTE);
    const day10 = await deps.core.sweepModerationAlerts(id);
    expect(day10.map((alert) => [alert.reviewId, alert.kind])).toEqual([
      [flagged.reviewId, "flagged_day_10"],
    ]);

    expect(await storedKinds(id, clean.reviewId)).toEqual(["decision_sla:r1"]);
    expect(await storedKinds(id, cleared.reviewId)).toEqual(["decision_sla:r1"]);
    expect(await storedKinds(id, flagged.reviewId)).toEqual([
      "decision_sla:r1",
      "flagged_day_10:r1",
      "flagged_day_3:r1",
    ]);
    // Three reviews are late. The one with three alerts still counts once.
    expect(await setupCounts(w.pool, id)).toMatchObject({ pendingModeration: 3, activeAlerts: 3 });
  });

  it("still fires flagged alerts for an upheld flag", async () => {
    const id = await tenant();
    const { reviewId } = await submit(id, "flagged");
    const { rows } = await w.pool.query<{ id: string }>(
      "select id from screening_flag where review_id = $1",
      [reviewId],
    );
    for (const flag of rows) await deps.core.resolveFlag(id, flag.id, "uphold", lead);
    w.clock.advance(3 * DAY);
    expect(kindsOf(await deps.core.sweepModerationAlerts(id), reviewId)).toEqual([
      "decision_sla",
      "flagged_day_3",
    ]);
  });

  it("never fires at or after the deadline, or for a kind that falls due at the deadline", async () => {
    const id = await tenant();
    const late = await submit(id, "flagged");
    w.clock.advance(14 * DAY);
    expect(await deps.core.sweepModerationAlerts(id)).toEqual([]);
    expect(await storedKinds(id, late.reviewId)).toEqual([]);

    const short = await tenant();
    await deps.core.publishPolicy(
      short,
      { ...DEFAULT_PUBLISH_POLICY, decision_sla_hours: 72, deadline_days: 3 },
      lead,
    );
    const { reviewId } = await submit(short, "flagged");
    for (const step of [3 * DAY - MINUTE, MINUTE, DAY]) {
      w.clock.advance(step);
      expect(await deps.core.sweepModerationAlerts(short)).toEqual([]);
    }
    expect(await storedKinds(short, reviewId)).toEqual([]);

    const tight = await tenant();
    await deps.core.publishPolicy(
      tight,
      { ...DEFAULT_PUBLISH_POLICY, decision_sla_hours: 24, deadline_days: 3 },
      lead,
    );
    const other = await submit(tight, "flagged");
    w.clock.advance(3 * DAY - MINUTE);
    const alerts = await deps.core.sweepModerationAlerts(tight);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      reviewId: other.reviewId,
      kind: "decision_sla",
      decisionSlaHours: 24,
      deadlineDays: 3,
      policyVersion: 2,
    });
  });

  it("alerts on the pending edit of a published review and restarts the clock on a new revision", async () => {
    const id = await tenant();
    const { reviewId } = await submit(id, "clean");
    await w.decide(id, reviewId, { action: "publish" }, lead, "cmd-publish-edit");
    w.clock.advance(5 * DAY);
    expect(await deps.core.sweepModerationAlerts(id)).toEqual([]);

    await deps.core.submitRevision(id, reviewId, {
      body: "Edited see https://edit-spam.example",
      rating: 5,
    });
    const editedAt = w.clock.now();
    w.clock.advance(48 * HOUR - MINUTE);
    expect(await deps.core.sweepModerationAlerts(id)).toEqual([]);
    w.clock.advance(MINUTE);
    const alerts = await deps.core.sweepModerationAlerts(id);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      reviewId,
      kind: "decision_sla",
      revisionN: 2,
      screening: "flagged",
      flagChecks: ["spam_links"],
      submittedAt: editedAt,
    });

    const pending = await submit(id, "flagged");
    w.clock.advance(3 * DAY);
    expect(kindsOf(await deps.core.sweepModerationAlerts(id), pending.reviewId)).toEqual([
      "decision_sla",
      "flagged_day_3",
    ]);
    await deps.core.submitRevision(id, pending.reviewId, {
      body: "Second try see https://again-spam.example",
      rating: 1,
    });
    expect(await deps.core.sweepModerationAlerts(id)).toEqual([]);
    w.clock.advance(3 * DAY);
    expect(kindsOf(await deps.core.sweepModerationAlerts(id), pending.reviewId)).toEqual([
      "decision_sla",
      "flagged_day_3",
    ]);
    expect(await storedKinds(id, pending.reviewId)).toEqual([
      "decision_sla:r1",
      "flagged_day_3:r1",
      "decision_sla:r2",
      "flagged_day_3:r2",
    ]);
  });

  it("starts the clock of a photo added to an old published review at its upload", async () => {
    const id = await tenant();
    const { reviewId } = await submit(id, "clean");
    await w.decide(id, reviewId, { action: "publish" }, lead, "cmd-late-photo");
    w.clock.advance(10 * DAY);
    const uploadedAt = w.clock.now();
    await withTenantTransaction(w.pool, id, (db) =>
      insertSanitizedMedia(db, {
        tenantId: id,
        reviewId,
        storageKey: `late-photo-${reviewId}`,
        mimeType: "image/png",
        byteLength: 1,
        sha256: "0".repeat(64),
        width: 1,
        height: 1,
        now: uploadedAt,
      }),
    );
    expect(await deps.core.sweepModerationAlerts(id)).toEqual([]);

    w.clock.advance(48 * HOUR - MINUTE);
    expect(await deps.core.sweepModerationAlerts(id)).toEqual([]);
    w.clock.advance(MINUTE);
    const alerts = await deps.core.sweepModerationAlerts(id);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      reviewId,
      kind: "decision_sla",
      revisionN: 1,
      dueAt: new Date(uploadedAt.getTime() + 48 * HOUR),
      deadlineAt: new Date(uploadedAt.getTime() + 14 * DAY),
      active: true,
    });
  });

  it("keeps a text alert inactive, and fires no flag alert, once only a photo waits", async () => {
    const id = await tenant();
    const { reviewId } = await submit(id, "flagged");
    w.clock.advance(48 * HOUR);
    expect(kindsOf(await deps.core.sweepModerationAlerts(id), reviewId)).toEqual(["decision_sla"]);
    await w.decide(id, reviewId, { action: "publish" }, lead, "cmd-text-then-photo");
    await withTenantTransaction(w.pool, id, (db) =>
      insertSanitizedMedia(db, {
        tenantId: id,
        reviewId,
        storageKey: `text-then-photo-${reviewId}`,
        mimeType: "image/png",
        byteLength: 1,
        sha256: "0".repeat(64),
        width: 1,
        height: 1,
        now: w.clock.now(),
      }),
    );

    expect(await deps.core.listModerationAlerts(id, { activeOnly: true })).toEqual([]);
    expect((await deps.setupStatus.setupStatus(id)).counts).toMatchObject({
      pendingModeration: 1,
      activeAlerts: 0,
    });
    w.clock.advance(3 * DAY);
    expect(kindsOf(await deps.core.sweepModerationAlerts(id), reviewId)).not.toContain(
      "flagged_day_3",
    );
  });

  it("shows the live text, not a rejected edit, when only a photo waits", async () => {
    const id = await tenant();
    const { reviewId } = await submit(id, "clean");
    await w.decide(id, reviewId, { action: "publish" }, lead, "cmd-live-1");
    await deps.core.submitRevision(id, reviewId, { body: "An edit nobody wants.", rating: 3 });
    await w.decide(
      id,
      reviewId,
      { action: "reject", reason: "unrelated", evidence: { kind: "span", quote: "edit" } },
      lead,
      "cmd-live-2",
    );
    await withTenantTransaction(w.pool, id, (db) =>
      insertSanitizedMedia(db, {
        tenantId: id,
        reviewId,
        storageKey: `live-text-${reviewId}`,
        mimeType: "image/png",
        byteLength: 1,
        sha256: "0".repeat(64),
        width: 1,
        height: 1,
        now: w.clock.now(),
      }),
    );

    const [item] = await deps.core.moderationQueue(id);
    expect(item?.review.id).toBe(reviewId);
    expect(item?.review.pending.n).toBe(1);
    expect(item?.published?.n).toBe(1);
    expect(item?.review.pending.body).toBe(item?.published?.body);
  });

  it("stays silent once the waiting revision is decided", async () => {
    const id = await tenant();
    const published = await submit(id, "clean");
    const rejectedEdit = await submit(id, "clean");
    await w.decide(id, published.reviewId, { action: "publish" }, lead, "cmd-decided-1");
    await w.decide(id, rejectedEdit.reviewId, { action: "publish" }, lead, "cmd-decided-2");
    await deps.core.submitRevision(id, rejectedEdit.reviewId, {
      body: "An edit nobody wants.",
      rating: 3,
    });
    await w.decide(
      id,
      rejectedEdit.reviewId,
      { action: "reject", reason: "unrelated", evidence: { kind: "span", quote: "edit" } },
      lead,
      "cmd-decided-3",
    );
    w.clock.advance(10 * DAY);
    expect(await deps.core.sweepModerationAlerts(id)).toEqual([]);
  });

  it("lists each alert as active only while its revision still waits, past 100 active alerts", async () => {
    const id = await tenant();
    const published = await submit(id, "clean");
    const rejected = await submit(id, "clean");
    const revised = await submit(id, "clean");
    w.clock.advance(48 * HOUR);
    expect(await deps.core.sweepModerationAlerts(id)).toHaveLength(3);
    await w.decide(id, published.reviewId, { action: "publish" }, lead, "cmd-active-publish");
    await w.decide(
      id,
      rejected.reviewId,
      { action: "reject", reason: "unrelated", evidence: { kind: "span", quote: "fine mug" } },
      lead,
      "cmd-active-reject",
    );
    await deps.core.submitRevision(id, revised.reviewId, { body: "A second try.", rating: 3 });

    await w.pool.query(
      `with pending as (
         insert into review (tenant_id, subject_kind, source, collection_method, app_verification_status,
           verification_method, state, current_revision, submitted_at, created_at, updated_at)
         select $1, 'store', 'onsite', 'unsolicited', 'unverified', 'none', 'pending', 1, $2, $2, $2
         from generate_series(1, 120)
         returning tenant_id, id, submitted_at
       )
       insert into review_revision (tenant_id, review_id, n, body, body_hash, rating, submitted_at)
       select tenant_id, id, 1, 'Waiting', 'hash', 1, submitted_at from pending`,
      [id, new Date(w.clock.now().getTime() - 48 * HOUR)],
    );
    w.clock.advance(MINUTE);
    expect(await deps.core.sweepModerationAlerts(id)).toHaveLength(120);

    const all = await deps.core.listModerationAlerts(id, { limit: 500, activeOnly: false });
    expect(all).toHaveLength(123);
    expect(
      all
        .filter((alert) => !alert.active)
        .map((alert) => alert.reviewId)
        .toSorted(),
    ).toEqual([published.reviewId, rejected.reviewId, revised.reviewId].toSorted());
    expect(all.filter((alert) => alert.active)).toHaveLength(120);

    const firstPage = await deps.core.listModerationAlerts(id, { activeOnly: false });
    expect(firstPage).toHaveLength(100);
    expect(firstPage.every((alert) => alert.active)).toBe(true);

    const activePage = await deps.core.listModerationAlerts(id, { activeOnly: true });
    expect(activePage).toHaveLength(100);
    expect(activePage.every((alert) => alert.active)).toBe(true);
    const activeIds = new Set(activePage.map((alert) => alert.id));
    const pastActivePage = all.filter((alert) => !activeIds.has(alert.id));
    expect(pastActivePage).toHaveLength(23);
    expect(pastActivePage.filter((alert) => alert.active)).toHaveLength(20);
  });

  it("stores and serves nothing about the rating, the text or the author", async () => {
    const { rows: columns } = await w.pool.query<{ name: string }>(
      `select column_name as name from information_schema.columns
       where table_schema = 'public' and table_name = 'moderation_alert' order by 1`,
    );
    expect(columns.map((column) => column.name)).toEqual([
      "deadline_at",
      "deadline_days",
      "decision_sla_hours",
      "due_at",
      "id",
      "kind",
      "policy_version",
      "review_id",
      "revision_n",
      "tenant_id",
      "triggered_at",
    ]);

    const id = await tenant("growth");
    const signingSecret = await endpoint(id);
    const { reviewId } = await deps.core.submitReview(
      id,
      reviewInput({
        content: { title: "Zanzibar-title", body: SECRET_BODY, rating: 1 },
        author: { customerId: "cust-zanzibar", displayName: SECRET_NAME, email: SECRET_EMAIL },
        order: { orderId: "order-zanzibar", lineItemId: "li-zanzibar" },
      }),
    );
    w.clock.advance(3 * DAY);
    const alerts = await deps.core.sweepModerationAlerts(id);
    expect(alerts.map((alert) => alert.kind)).toEqual(["decision_sla", "flagged_day_3"]);

    const listed = await deps.core.listModerationAlerts(id);
    expect(listed).toHaveLength(2);
    for (const alert of [...alerts, ...listed]) {
      expect(Object.keys(alert).toSorted()).toEqual(RECORD_KEYS);
      expect(Object.keys(alert).filter((key) => FORBIDDEN.test(key))).toEqual([]);
    }

    sent.length = 0;
    expect(await deps.outboundWebhooks.dispatchDueDeliveries(id)).toMatchObject({ delivered: 2 });
    expect(sent.map((request) => request.headers["x-archway-topic"]).toSorted()).toEqual([
      "moderation.flagged_day_3",
      "moderation.sla_breached",
    ]);
    for (const request of sent) {
      const envelope = JSON.parse(request.body) as { data: Record<string, unknown> };
      expect(Object.keys(envelope.data).toSorted()).toEqual(
        RECORD_KEYS.filter((key) => key !== "active")
          .map((key) => (key === "id" ? "alertId" : key))
          .toSorted(),
      );
      expect(envelope.data).toMatchObject({ reviewId, flagChecks: ["spam_links"] });
      expect(signedBy(request, signingSecret, Math.floor(w.clock.now().getTime() / 1000))).toBe(
        true,
      );
      expect(signedBy(request, "whsec_wrong", Math.floor(w.clock.now().getTime() / 1000))).toBe(
        false,
      );
    }
    const everything = JSON.stringify([alerts, listed, sent.map((request) => request.body)]);
    for (const leak of ["Zanzibar", SECRET_NAME, SECRET_EMAIL, "cust-zanzibar", "spam-zanzibar"]) {
      expect(everything).not.toContain(leak);
    }

    for (const topic of ALERT_TOPICS) {
      const shaped = prepareOutboundPayload(topic, {
        reviewId,
        rating: 1,
        starRating: 1,
        nested: { stars: 1, sentimentScore: -1, kept: true },
      });
      expect(shaped).toEqual({ ok: true, value: { reviewId, nested: { kept: true } } });
    }
  });

  it("delivers signed alert webhooks from one worker tick and skips them on the Starter plan", async () => {
    const world = await createWorld();
    const delivered: WebhookTransportRequest[] = [];
    try {
      const app = composeReviewsApp(world.pool, config, world.clock, {
        outboundWebhookResolveHostIps: async () => [PUBLIC_IP],
        outboundWebhookTransport: async (request) => {
          delivered.push(request);
          return { status: 200 };
        },
      });
      const growth = (await app.core.createTenant({ host: "commerce", shopKey: "g.example.com" }))
        .id;
      const starter = (await app.core.createTenant({ host: "commerce", shopKey: "s.example.com" }))
        .id;
      await app.billing.recordSubscriptionUpdate(growth, { planTier: "growth", status: "ACTIVE" });
      const { signingSecret } = await app.outboundWebhooks.createEndpoint(
        growth,
        { url: "https://hooks.example.com/alerts", topics: ALERT_TOPICS },
        lead,
      );
      const flaggedInput = reviewInput({
        content: { body: "Mug see https://tick-spam.example", rating: 1 },
      });
      const overdue = await app.core.submitReview(
        growth,
        reviewInput({ order: { orderId: "order-overdue", lineItemId: "li-overdue" } }),
      );
      world.clock.advance(4 * DAY);
      const stalled = await app.core.submitReview(growth, flaggedInput);
      await app.core.submitReview(starter, flaggedInput);
      world.clock.advance(10 * DAY);

      const stages: string[] = [];
      const core = {
        ...app.core,
        sweepDeadlines: async (id: string) => {
          stages.push("deadlines");
          return app.core.sweepDeadlines(id);
        },
        sweepModerationAlerts: async (id: string) => {
          stages.push("alerts");
          return app.core.sweepModerationAlerts(id);
        },
      };
      const outboundWebhooks = {
        dispatchDueDeliveries: async (id: string) => {
          stages.push("dispatch");
          return app.outboundWebhooks.dispatchDueDeliveries(id);
        },
      };
      const runner = createReviewsWorkerRunner({
        ...app,
        core,
        outboundWebhooks,
        requests: null,
      });
      const summary = await runner.runTick();
      expect(summary).toMatchObject({
        tenantsProcessed: 2,
        deadlinesPublished: 1,
        moderationAlertsTriggered: 6,
        outboundWebhooksAttempted: 3,
        errors: 0,
      });
      expect(stages).toEqual([
        "deadlines",
        "alerts",
        "dispatch",
        "deadlines",
        "alerts",
        "dispatch",
      ]);

      const stored = await app.core.listModerationAlerts(growth);
      expect(stored.map((alert) => alert.reviewId)).toEqual(Array(3).fill(stalled.reviewId));
      expect(delivered.map((request) => request.headers["x-archway-event-id"]).toSorted()).toEqual(
        stored.map((alert) => moderationAlertEventId(alert.id)).toSorted(),
      );
      for (const request of delivered) {
        expect(
          signedBy(request, signingSecret, Math.floor(world.clock.now().getTime() / 1000)),
        ).toBe(true);
        expect(JSON.parse(request.body)).toMatchObject({
          id: request.headers["x-archway-event-id"],
          topic: request.headers["x-archway-topic"],
          data: { reviewId: stalled.reviewId, revisionN: 1, screening: "flagged" },
        });
      }
      const { rows } = await world.pool.query<{ tenant: string; alerts: number; hooks: number }>(
        `select t.id as tenant,
           (select count(*)::int from moderation_alert a where a.tenant_id = t.id) as alerts,
           (select count(*)::int from outbound_webhook_delivery d where d.tenant_id = t.id) as hooks
         from tenant t`,
      );
      expect(rows.toSorted((a, b) => b.hooks - a.hooks)).toEqual([
        { tenant: growth, alerts: 3, hooks: 3 },
        { tenant: starter, alerts: 3, hooks: 0 },
      ]);
      expect(
        (await world.pool.query("select state from review where id = $1", [overdue.reviewId])).rows,
      ).toEqual([{ state: "published" }]);

      delivered.length = 0;
      expect(await runner.runTick()).not.toHaveProperty("moderationAlertsTriggered");
      expect(delivered).toEqual([]);
    } finally {
      await world.close();
    }
  });

  it("rolls the alert and its queued webhook back together when the in-transaction hook fails", async () => {
    const id = await tenant("growth");
    await endpoint(id);
    const { reviewId } = await submit(id, "clean");
    w.clock.advance(48 * HOUR);
    let fail = true;
    const inTx: { alerts: number; hooks: number }[] = [];
    const seen: string[] = [];
    const failing = createReviewCore({
      pool: w.pool,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      onModerationAlertInTx: async (db, tenantId, alert) => {
        const enqueued = await deps.outboundWebhooks.enqueueEventInTx(db, tenantId, {
          eventId: moderationAlertEventId(alert.id),
          topic: MODERATION_ALERT_TOPIC_BY_KIND[alert.kind],
          payload: { alertId: alert.id, reviewId: alert.reviewId },
        });
        expect(enqueued).toBe(1);
        const { rows } = await db.query<{ alerts: number; hooks: number }>(
          `select (select count(*)::int from moderation_alert
              where tenant_id = $1 and id = $2) as alerts,
             (select count(*)::int from outbound_webhook_delivery
              where tenant_id = $1 and review_id = $3) as hooks`,
          [tenantId, alert.id, alert.reviewId],
        );
        inTx.push(...rows);
        if (fail) throw new Error("hook failed after the enqueue");
      },
      onModerationAlert: (_tenantId, alert) => {
        seen.push(alert.kind);
        throw new Error("post-commit hooks never fail a sweep");
      },
    });
    await expect(failing.sweepModerationAlerts(id)).rejects.toThrow(
      "hook failed after the enqueue",
    );
    expect(inTx).toEqual([{ alerts: 1, hooks: 1 }]);
    expect(await storedKinds(id, reviewId)).toEqual([]);
    expect(await deliveries(id)).toEqual([]);
    expect(seen).toEqual([]);
    fail = false;
    expect(kindsOf(await failing.sweepModerationAlerts(id), reviewId)).toEqual(["decision_sla"]);
    expect(inTx).toEqual([
      { alerts: 1, hooks: 1 },
      { alerts: 1, hooks: 1 },
    ]);
    expect(await deliveries(id)).toMatchObject([{ status: "pending", reviewId }]);
    expect(seen).toEqual(["decision_sla"]);
  });

  it("records each alert once across concurrent sweeps", async () => {
    const id = await tenant("growth");
    await endpoint(id);
    for (let n = 0; n < 12; n++) await submit(id, n % 2 ? "flagged" : "clean");
    w.clock.advance(3 * DAY);
    const sweeps = await Promise.all(
      Array.from({ length: 4 }, () => deps.core.sweepModerationAlerts(id)),
    );
    expect(sweeps.flat()).toHaveLength(18);
    expect(new Set(sweeps.flat().map((alert) => alert.id)).size).toBe(18);
    const { rows } = await w.pool.query<{ alerts: number; hooks: number; events: number }>(
      `select (select count(*)::int from moderation_alert where tenant_id = $1) as alerts,
         (select count(*)::int from outbound_webhook_delivery where tenant_id = $1) as hooks,
         (select count(distinct event_id)::int from outbound_webhook_delivery
          where tenant_id = $1) as events`,
      [id],
    );
    expect(rows).toEqual([{ alerts: 18, hooks: 18, events: 18 }]);
  });

  it("sweeps and enqueues on a pool of one connection", async () => {
    const id = await tenant("growth");
    await endpoint(id);
    await submit(id, "flagged");
    w.clock.advance(3 * DAY);
    const single = new pg.Pool({ connectionString: w.pool.options.connectionString, max: 1 });
    try {
      const app = composeReviewsApp(single, config, w.clock, {
        outboundWebhookResolveHostIps: async () => [PUBLIC_IP],
        outboundWebhookTransport: async () => ({ status: 200 }),
      });
      const [first, second] = await Promise.all([
        app.core.sweepModerationAlerts(id),
        app.core.sweepModerationAlerts(id),
      ]);
      expect([...first, ...second].map((alert) => alert.kind)).toEqual([
        "decision_sla",
        "flagged_day_3",
      ]);
      expect(await app.outboundWebhooks.dispatchDueDeliveries(id)).toMatchObject({ delivered: 2 });
    } finally {
      await single.end();
    }
  });

  it("leaves a review that a decision has locked for the next sweep, without waiting", async () => {
    const id = await tenant();
    const held = await submit(id, "clean");
    const free = await submit(id, "clean");
    w.clock.advance(48 * HOUR);
    const client = await w.pool.connect();
    try {
      await client.query("begin");
      await client.query("select 1 from review where id = $1 for update", [held.reviewId]);
      const alerts = await deps.core.sweepModerationAlerts(id);
      expect(alerts.map((alert) => alert.reviewId)).toEqual([free.reviewId]);
    } finally {
      await client.query("rollback");
      client.release();
    }
    const next = await deps.core.sweepModerationAlerts(id);
    expect(next.map((alert) => alert.reviewId)).toEqual([held.reviewId]);
  });

  it("bounds one sweep to 200 candidates, oldest first", async () => {
    const id = await tenant();
    await w.pool.query(
      `with pending as (
         insert into review (tenant_id, subject_kind, source, collection_method, app_verification_status,
           verification_method, state, current_revision, submitted_at, created_at, updated_at)
         select $1, 'store', 'onsite', 'unsolicited', 'unverified', 'none', 'pending', 1,
           $2::timestamptz - n * interval '1 minute', $2, $2 from generate_series(1, 260) n
         returning tenant_id, id, submitted_at
       )
       insert into review_revision (tenant_id, review_id, n, body, body_hash, rating, submitted_at)
       select tenant_id, id, 1, 'Waiting', 'hash', 1, submitted_at from pending`,
      [id, new Date(w.clock.now().getTime() - 48 * HOUR)],
    );
    const first = await deps.core.sweepModerationAlerts(id);
    expect(first).toHaveLength(200);
    expect(first[0]?.submittedAt.getTime()).toBe(
      w.clock.now().getTime() - 48 * HOUR - 260 * MINUTE,
    );
    expect(first.every((alert) => alert.subjectKind === "store" && alert.productId === null)).toBe(
      true,
    );
    expect(await deps.core.sweepModerationAlerts(id)).toHaveLength(60);
    expect(await deps.core.sweepModerationAlerts(id)).toEqual([]);
  });

  it("caps one sweep at exactly 200 review and kind pairs, and enqueues the same number", async () => {
    const id = await tenant("growth");
    await endpoint(id);
    const flagged = await submit(id, "flagged");
    w.clock.advance(11 * DAY);
    await w.pool.query(
      `with pending as (
         insert into review (tenant_id, subject_kind, source, collection_method, app_verification_status,
           verification_method, state, current_revision, submitted_at, created_at, updated_at)
         select $1, 'store', 'onsite', 'unsolicited', 'unverified', 'none', 'pending', 1, $2, $2, $2
         from generate_series(1, 199)
         returning tenant_id, id, submitted_at
       )
       insert into review_revision (tenant_id, review_id, n, body, body_hash, rating, submitted_at)
       select tenant_id, id, 1, 'Waiting', 'hash', 1, submitted_at from pending`,
      [id, new Date(w.clock.now().getTime() - 12 * DAY)],
    );
    const counts = async () => {
      const { rows } = await w.pool.query<{ alerts: number; hooks: number }>(
        `select (select count(*)::int from moderation_alert where tenant_id = $1) as alerts,
           (select count(*)::int from outbound_webhook_delivery where tenant_id = $1) as hooks`,
        [id],
      );
      return rows[0];
    };

    const first = await deps.core.sweepModerationAlerts(id);
    expect(first).toHaveLength(200);
    expect(kindsOf(first, flagged.reviewId)).toEqual(["decision_sla"]);
    expect(await counts()).toEqual({ alerts: 200, hooks: 200 });

    const second = await deps.core.sweepModerationAlerts(id);
    expect(second.map((alert) => [alert.reviewId, alert.kind])).toEqual([
      [flagged.reviewId, "flagged_day_10"],
      [flagged.reviewId, "flagged_day_3"],
    ]);
    expect(await counts()).toEqual({ alerts: 202, hooks: 202 });

    expect(await deps.core.sweepModerationAlerts(id)).toEqual([]);
    expect(await counts()).toEqual({ alerts: 202, hooks: 202 });
  });

  it("reads the time after the tenant lock, so a deadline that passes during the wait fires nothing", async () => {
    const id = await tenant();
    await submit(id, "flagged");
    w.clock.advance(14 * DAY - MINUTE);
    const holder = await w.pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select 1 from tenant where id = $1 for update", [id]);
      const sweep = deps.core.sweepModerationAlerts(id);
      await expect.poll(() => lockWaiters(TENANT_SHARE_LOCK)).toBe(1);
      w.clock.advance(MINUTE);
      await holder.query("rollback");
      expect(await sweep).toEqual([]);
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    expect(await storedKinds(id)).toEqual([]);
  });

  it.each(["uninstalled_at", "redact_requested_at"] as const)(
    "records nothing for a tenant with %s set",
    async (column) => {
      const id = await tenant();
      await submit(id, "flagged");
      w.clock.advance(3 * DAY);
      await w.pool.query(
        `update tenant set uninstalled_at = $2${column === "uninstalled_at" ? "" : ", redact_requested_at = $2"} where id = $1`,
        [id, w.clock.now()],
      );
      expect(await deps.core.sweepModerationAlerts(id)).toEqual([]);
      expect(await storedKinds(id)).toEqual([]);
    },
  );

  it("gives alert webhooks an opaque event id and strips every delivery of an erased review", async () => {
    const id = await tenant("growth");
    await endpoint(id);
    const gone = await submit(id, "flagged");
    const kept = await submit(id, "flagged");
    w.clock.advance(10 * DAY);
    const alerts = await deps.core.sweepModerationAlerts(id);
    expect(alerts).toHaveLength(6);

    const queued = await deliveries(id);
    expect(queued.map((row) => row.eventId).toSorted()).toEqual(
      alerts.map((alert) => `moderation_alert:${alert.id}`).toSorted(),
    );
    for (const row of queued) {
      expect(row.eventId).toMatch(/^moderation_alert:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
      expect(row.eventId).not.toContain(String(row.reviewId));
      expect(row.payload.reviewId).toBe(row.reviewId);
    }
    const [delivered, dead] = queued.filter((row) => row.reviewId === gone.reviewId);
    await w.pool.query(
      `update outbound_webhook_delivery set status = case id when $1 then 'delivered' else 'dead_letter' end
       where id in ($1, $2)`,
      [delivered?.id, dead?.id],
    );

    await deps.core.eraseReview(id, gone.reviewId);
    const erased = [
      { status: "delivered", payload: {}, reviewId: null, leased: false },
      { status: "dead_letter", payload: {}, reviewId: null, leased: false },
      { status: "dead_letter", payload: {}, reviewId: null, leased: false },
    ];
    const afterErase = (await deliveries(id)).filter((row) => row.payload.reviewId === undefined);
    expect(afterErase).toMatchObject(erased);
    expect(afterErase.map((row) => row.eventId)).toEqual(
      afterErase.map((row) => `erased:${row.id}`),
    );
    expect(await storedKinds(id, gone.reviewId)).toEqual([]);

    await deps.core.finalizeErasure(id, gone.reviewId);
    const afterFinalize = await deliveries(id);
    expect(afterFinalize.filter((row) => row.payload.reviewId === undefined)).toEqual(afterErase);
    expect(afterFinalize.filter((row) => row.reviewId === kept.reviewId)).toMatchObject(
      Array.from({ length: 3 }, () => ({
        status: "pending",
        payload: { reviewId: kept.reviewId },
      })),
    );
    expect(await storedKinds(id, kept.reviewId)).toEqual([
      "decision_sla:r1",
      "flagged_day_10:r1",
      "flagged_day_3:r1",
    ]);

    const log = JSON.stringify(await deps.outboundWebhooks.listDeliveries(id, {}, lead));
    expect(log).not.toContain(gone.reviewId);
    for (const alert of alerts) {
      if (alert.reviewId === gone.reviewId) expect(log).not.toContain(alert.id);
    }
    expect(await deps.core.sweepModerationAlerts(id)).toEqual([]);
  });

  it("sends nothing for a queued alert once its review is erased, before finalization", async () => {
    const id = await tenant("growth");
    await endpoint(id);
    const { reviewId } = await submit(id, "flagged");
    w.clock.advance(3 * DAY);
    expect(await deps.core.sweepModerationAlerts(id)).toHaveLength(2);
    await deps.core.eraseReview(id, reviewId);

    sent.length = 0;
    expect(await deps.outboundWebhooks.dispatchDueDeliveries(id)).toMatchObject({ claimed: 0 });
    expect(sent).toEqual([]);
  });

  it("sends nothing when the review is erased while a dispatcher holds the delivery, and holds finalization until the lease is gone", async () => {
    const id = await tenant("growth");
    await endpoint(id);
    const { reviewId } = await submit(id, "flagged");
    w.clock.advance(3 * DAY);
    expect(await deps.core.sweepModerationAlerts(id)).toHaveLength(2);

    sent.length = 0;
    const resolver = pauseResolver();
    const dispatch = deps.outboundWebhooks.dispatchDueDeliveries(id);
    try {
      // Both deliveries share one pending resolution for this tenant and hostname.
      await resolver.reached(1);
      expect(await deliveries(id)).toMatchObject([{ leased: true }, { leased: true }]);
      await deps.core.eraseReview(id, reviewId);
      const held = await deliveries(id);
      expect(held).toMatchObject(
        Array.from({ length: 2 }, () => ({
          status: "dead_letter",
          payload: {},
          reviewId,
          leased: true,
        })),
      );
      expect(held.map((row) => row.eventId)).toEqual(held.map((row) => `erased:${row.id}`));
      await expect(deps.core.finalizeErasure(id, reviewId)).rejects.toMatchObject({
        code: "erasure_jobs_pending",
      });
      expect(await deps.core.finalizePendingErasures(id)).toEqual([]);
    } finally {
      resolver.resume();
    }
    expect(await dispatch).toEqual({ claimed: 2, delivered: 0, retried: 0, deadLettered: 0 });
    expect(sent).toEqual([]);
    expect(await deliveries(id)).toMatchObject(
      Array.from({ length: 2 }, () => ({ status: "dead_letter", reviewId, leased: false })),
    );

    await deps.core.finalizeErasure(id, reviewId);
    expect(await deliveries(id)).toMatchObject(
      Array.from({ length: 2 }, () => ({
        status: "dead_letter",
        payload: {},
        reviewId: null,
        leased: false,
      })),
    );
    const { rows } = await w.pool.query("select scrubbed_at from review where id = $1", [reviewId]);
    expect(rows[0]?.scrubbed_at).toBeInstanceOf(Date);
  });

  it("lets finalization through once an abandoned lease has expired", async () => {
    const id = await tenant("growth");
    await endpoint(id);
    const { reviewId } = await submit(id, "flagged");
    w.clock.advance(3 * DAY);
    await deps.core.sweepModerationAlerts(id);
    await w.pool.query(
      "update outbound_webhook_delivery set leased_until = $2 where tenant_id = $1",
      [id, new Date(w.clock.now().getTime() + MINUTE)],
    );
    await deps.core.eraseReview(id, reviewId);
    await expect(deps.core.finalizeErasure(id, reviewId)).rejects.toMatchObject({
      code: "erasure_jobs_pending",
    });
    w.clock.advance(MINUTE);
    await deps.core.finalizeErasure(id, reviewId);
    expect(await deliveries(id)).toMatchObject(
      Array.from({ length: 2 }, () => ({ payload: {}, reviewId: null })),
    );
  });

  it("clears the lease after a send that an erasure overtook, so finalization does not wait it out", async () => {
    const id = await tenant("growth");
    await endpoint(id);
    const { reviewId } = await submit(id, "clean");
    w.clock.advance(48 * HOUR);
    await deps.core.sweepModerationAlerts(id);
    const world = composeReviewsApp(w.pool, config, w.clock, {
      outboundWebhookResolveHostIps: async () => [PUBLIC_IP],
      outboundWebhookTransport: async () => {
        await deps.core.eraseReview(id, reviewId);
        return { status: 200 };
      },
    });
    expect(await world.outboundWebhooks.dispatchDueDeliveries(id)).toMatchObject({
      claimed: 1,
      delivered: 0,
    });
    expect(await deliveries(id)).toMatchObject([
      { status: "dead_letter", payload: {}, reviewId, leased: false },
    ]);
    await deps.core.finalizeErasure(id, reviewId);
    expect(await deliveries(id)).toMatchObject([{ status: "dead_letter", reviewId: null }]);
  });

  it("sends nothing after an uninstall that commits between the sweep and the dispatch, or after a reinstall", async () => {
    const id = await tenant("growth");
    await endpoint(id);
    await submit(id, "flagged");
    w.clock.advance(3 * DAY);
    expect(await deps.core.sweepModerationAlerts(id)).toHaveLength(2);
    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [id, w.clock.now()]);

    sent.length = 0;
    expect(await deps.outboundWebhooks.dispatchDueDeliveries(id)).toMatchObject({ claimed: 0 });
    expect(sent).toEqual([]);

    await w.pool.query("update tenant set uninstalled_at = null where id = $1", [id]);
    expect(await deps.outboundWebhooks.dispatchDueDeliveries(id)).toMatchObject({ claimed: 0 });
    expect(sent).toEqual([]);
    expect(await deliveries(id)).toMatchObject(
      Array.from({ length: 2 }, () => ({
        status: "dead_letter",
        lastError: "tenant_lifecycle_changed",
      })),
    );

    w.clock.advance(7 * DAY);
    expect(await deps.core.sweepModerationAlerts(id)).toHaveLength(1);
    expect(await deps.outboundWebhooks.dispatchDueDeliveries(id)).toMatchObject({ delivered: 1 });
    expect(sent.map((request) => request.headers["x-archway-topic"])).toEqual([
      "moderation.flagged_day_10",
    ]);
  });

  it.each(["tenant", "host_install"] as const)(
    "sends nothing when an uninstall on %s commits while a dispatcher holds the delivery",
    async (table) => {
      const id = await tenant("growth");
      await endpoint(id);
      await submit(id, "clean");
      w.clock.advance(48 * HOUR);
      await deps.core.sweepModerationAlerts(id);
      await w.pool.query(
        `insert into host_install (tenant_id, host, shop_domain, installed_at, updated_at)
         values ($1::uuid, 'shopify', $1::uuid::text || '.myshopify.com', $2, $2)`,
        [id, w.clock.now()],
      );

      sent.length = 0;
      const resolver = pauseResolver();
      const dispatch = deps.outboundWebhooks.dispatchDueDeliveries(id);
      try {
        await resolver.reached(1);
        await w.pool.query(
          `update ${table} set uninstalled_at = $2 where ${table === "tenant" ? "id" : "tenant_id"} = $1`,
          [id, w.clock.now()],
        );
      } finally {
        resolver.resume();
      }
      expect(await dispatch).toEqual({ claimed: 1, delivered: 0, retried: 0, deadLettered: 0 });
      expect(sent).toEqual([]);
      expect(await deliveries(id)).toMatchObject([{ status: "pending", leased: false }]);
    },
  );

  it("extends the lease when the last check passes with 1s of the claim left, so an erasure 2s into the send still waits for it", async () => {
    const { id, reviewId } = await queuedAlert();
    const resolver = pauseResolver();
    const transport = pauseTransport();
    const dispatch = deps.outboundWebhooks.dispatchDueDeliveries(id);
    try {
      await resolver.reached(1);
      w.clock.advance(59_000);
      resolver.resume();
      await transport.reached(1);
      expect(await leases(id)).toMatchObject([
        { status: "pending", leasedUntil: new Date(w.clock.now().getTime() + SEND_LEASE_MS) },
      ]);
      w.clock.advance(2_000);
      await deps.core.eraseReview(id, reviewId);
      await expect(deps.core.finalizeErasure(id, reviewId)).rejects.toMatchObject({
        code: "erasure_jobs_pending",
      });
    } finally {
      resolver.resume();
      transport.resume();
    }
    expect(await dispatch).toEqual({ claimed: 1, delivered: 0, retried: 0, deadLettered: 0 });
    expect(sent).toHaveLength(1);
    expect(await deliveries(id)).toMatchObject([{ status: "dead_letter", leased: false }]);
    await deps.core.finalizeErasure(id, reviewId);
    expect(await scrubbedAt(reviewId)).toBeInstanceOf(Date);
  });

  it("sends nothing when the last check comes after the claim's lease has run out", async () => {
    const { id } = await queuedAlert();
    const resolver = pauseResolver();
    const dispatch = deps.outboundWebhooks.dispatchDueDeliveries(id);
    try {
      await resolver.reached(1);
      w.clock.advance(61_000);
    } finally {
      resolver.resume();
    }
    expect(await dispatch).toEqual({ claimed: 1, delivered: 0, retried: 0, deadLettered: 0 });
    expect(sent).toEqual([]);
    expect(await deliveries(id)).toMatchObject([{ status: "pending", leased: false }]);
  });

  it("sends nothing when the last check's commit returns too late to cover the send, after an erasure finished in the gap", async () => {
    const { id, reviewId } = await queuedAlert();
    let confirming = false;
    const pool = hookedPool(w.pool, async (sql, query) => {
      const result = await query();
      if (sql.includes("greatest(d.next_attempt_at")) confirming = result.rowCount === 1;
      else if (sql === "commit" && confirming) {
        confirming = false;
        w.clock.advance(SEND_LEASE_MS + 1_000);
        await deps.core.eraseReview(id, reviewId);
        await deps.core.finalizeErasure(id, reviewId);
      }
      return result;
    });
    const requests: WebhookTransportRequest[] = [];
    const stalled = composeReviewsApp(pool, config, w.clock, {
      outboundWebhookResolveHostIps: async () => [PUBLIC_IP],
      outboundWebhookTransport: async (request) => {
        requests.push(request);
        return { status: 200 };
      },
    });
    expect(await stalled.outboundWebhooks.dispatchDueDeliveries(id)).toEqual({
      claimed: 1,
      delivered: 0,
      retried: 0,
      deadLettered: 0,
    });
    expect(requests).toEqual([]);
    expect(await scrubbedAt(reviewId)).toBeInstanceOf(Date);
    expect(await deliveries(id)).toMatchObject([
      { status: "dead_letter", payload: {}, reviewId: null, leased: false },
    ]);
  });

  it("refuses the last check when the claim runs out while it waits for the tenant lock", async () => {
    const { id } = await queuedAlert();
    const resolver = pauseResolver();
    const dispatch = deps.outboundWebhooks.dispatchDueDeliveries(id);
    const holder = await w.pool.connect();
    try {
      await resolver.reached(1);
      w.clock.advance(59_000);
      await holder.query("begin");
      await holder.query("select 1 from tenant where id = $1 for update", [id]);
      resolver.resume();
      await expect.poll(() => lockWaiters(TENANT_SHARE_LOCK)).toBe(1);
      w.clock.advance(2_000);
      await holder.query("commit");
    } finally {
      resolver.resume();
      await holder.query("rollback");
      holder.release();
    }
    expect(await dispatch).toEqual({ claimed: 1, delivered: 0, retried: 0, deadLettered: 0 });
    expect(sent).toEqual([]);
    expect(await deliveries(id)).toMatchObject([{ status: "pending", leased: false }]);
  });

  it("withdraws a send whose endpoint URL changes in place during the DNS step, and sends the next attempt to the new URL", async () => {
    const { id } = await queuedAlert();
    const newUrl = `https://rotated-${id}.example.com/alerts`;
    const resolver = pauseResolver();
    const dispatch = deps.outboundWebhooks.dispatchDueDeliveries(id);
    try {
      await resolver.reached(1);
      await w.pool.query("update outbound_webhook_endpoint set url = $2 where tenant_id = $1", [
        id,
        newUrl,
      ]);
    } finally {
      resolver.resume();
    }
    expect(await dispatch).toEqual({ claimed: 1, delivered: 0, retried: 0, deadLettered: 0 });
    expect(sent).toEqual([]);
    expect(await deliveries(id)).toMatchObject([{ status: "pending", leased: false }]);

    expect(await deps.outboundWebhooks.dispatchDueDeliveries(id)).toMatchObject({ delivered: 1 });
    expect(sent.map((request) => request.url.href)).toEqual([newUrl]);
  });

  it("sends nothing when the claim runs out while the last check waits for the delivery row lock", async () => {
    const { id } = await queuedAlert();
    const resolver = pauseResolver();
    const dispatch = deps.outboundWebhooks.dispatchDueDeliveries(id);
    const holder = await w.pool.connect();
    try {
      await resolver.reached(1);
      await holder.query("begin");
      await holder.query(
        "select 1 from outbound_webhook_delivery where tenant_id = $1 for update",
        [id],
      );
      resolver.resume();
      await expect.poll(() => lockWaiters(DELIVERY_ROW_LOCK)).toBe(1);
      w.clock.advance(61_000);
      await holder.query("commit");
    } finally {
      resolver.resume();
      await holder.query("rollback");
      holder.release();
    }
    expect(await dispatch).toEqual({ claimed: 1, delivered: 0, retried: 0, deadLettered: 0 });
    expect(sent).toEqual([]);
    expect(await deliveries(id)).toMatchObject([{ status: "pending", leased: false }]);
  });

  it("withdraws a send whose signing secret alone rotates during the DNS step, and signs the next attempt with the new secret", async () => {
    const { id } = await queuedAlert();
    const { rows } = await w.pool.query<{ url: string }>(
      "select url from outbound_webhook_endpoint where tenant_id = $1",
      [id],
    );
    const rotatedSecret = `whsec_${randomBytes(24).toString("hex")}`;
    const sealed = encryptTenantText(
      config.keyring,
      id,
      OUTBOUND_WEBHOOK_SECRET_PURPOSE,
      rotatedSecret,
    );
    const resolver = pauseResolver();
    const dispatch = deps.outboundWebhooks.dispatchDueDeliveries(id);
    try {
      await resolver.reached(1);
      await w.pool.query(
        `update outbound_webhook_endpoint
         set signing_secret_enc = $2, signing_secret_key_id = $3
         where tenant_id = $1`,
        [id, sealed.ciphertext, sealed.keyId],
      );
    } finally {
      resolver.resume();
    }
    expect(await dispatch).toEqual({ claimed: 1, delivered: 0, retried: 0, deadLettered: 0 });
    expect(sent).toEqual([]);
    expect(await deliveries(id)).toMatchObject([{ status: "pending", leased: false }]);

    expect(await deps.outboundWebhooks.dispatchDueDeliveries(id)).toMatchObject({ delivered: 1 });
    expect(sent.map((request) => request.url.href)).toEqual(rows.map((row) => row.url));
    const [request] = sent;
    const nowSec = Math.floor(w.clock.now().getTime() / 1000);
    expect(request && signedBy(request, rotatedSecret, nowSec)).toBe(true);
  });

  it.each([200, 500])(
    "waits for an open uninstall before it records a %i, then records nothing and gives the lease up",
    async (status) => {
      const { id } = await queuedAlert();
      const held: (() => void)[] = [];
      const settling = composeReviewsApp(w.pool, config, w.clock, {
        outboundWebhookResolveHostIps: async () => [PUBLIC_IP],
        outboundWebhookTransport: async () => {
          await new Promise<void>((resolve) => held.push(resolve));
          return { status };
        },
      });
      const dispatch = settling.outboundWebhooks.dispatchDueDeliveries(id);
      const uninstall = await w.pool.connect();
      try {
        await expect.poll(() => held.length).toBe(1);
        await uninstall.query("begin");
        await uninstall.query("update tenant set uninstalled_at = $2 where id = $1", [
          id,
          w.clock.now(),
        ]);
        for (const release of held) release();
        await expect.poll(() => lockWaiters(TENANT_SHARE_LOCK)).toBe(1);
        await uninstall.query("commit");
      } finally {
        for (const release of held) release();
        await uninstall.query("rollback");
        uninstall.release();
      }
      expect(await dispatch).toEqual({ claimed: 1, delivered: 0, retried: 0, deadLettered: 0 });
      const { rows } = await w.pool.query(
        `select status, attempts, last_status_code as "lastStatusCode",
           leased_until as "leasedUntil"
         from outbound_webhook_delivery where tenant_id = $1`,
        [id],
      );
      expect(rows).toEqual([
        { status: "pending", attempts: 0, lastStatusCode: null, leasedUntil: null },
      ]);
    },
  );

  it("records no delivery when an uninstall commits during the send, and gives the lease up", async () => {
    const { id } = await queuedAlert();
    const transport = pauseTransport();
    const dispatch = deps.outboundWebhooks.dispatchDueDeliveries(id);
    try {
      await transport.reached(1);
      await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
        id,
        w.clock.now(),
      ]);
    } finally {
      transport.resume();
    }
    expect(await dispatch).toEqual({ claimed: 1, delivered: 0, retried: 0, deadLettered: 0 });
    expect(sent).toHaveLength(1);
    expect(await deliveries(id)).toMatchObject([{ status: "pending", leased: false }]);
  });

  it("leaves a replacement dispatcher's lease alone when the first dispatcher's send settles late", async () => {
    const { id } = await queuedAlert();
    const replacementSent: WebhookTransportRequest[] = [];
    const replacement = composeReviewsApp(w.pool, config, w.clock, {
      outboundWebhookResolveHostIps: async () => {
        await beforeResolve();
        return [PUBLIC_IP];
      },
      outboundWebhookTransport: async (request) => {
        replacementSent.push(request);
        return { status: 200 };
      },
    });
    const transport = pauseTransport();
    const first = deps.outboundWebhooks.dispatchDueDeliveries(id);
    let resolver = { resume: () => {} };
    let second: Promise<unknown> = Promise.resolve();
    try {
      await transport.reached(1);
      const replacementResolver = pauseResolver();
      resolver = replacementResolver;
      w.clock.advance(60_000);
      second = replacement.outboundWebhooks.dispatchDueDeliveries(id);
      await replacementResolver.reached(1);
      const reclaimed = await leases(id);
      expect(reclaimed).toMatchObject([
        { status: "pending", leasedUntil: new Date(w.clock.now().getTime() + 60_000) },
      ]);
      transport.resume();
      expect(await first).toEqual({ claimed: 1, delivered: 0, retried: 0, deadLettered: 0 });
      expect(await leases(id)).toEqual(reclaimed);
    } finally {
      transport.resume();
      resolver.resume();
    }
    expect(await second).toEqual({ claimed: 1, delivered: 1, retried: 0, deadLettered: 0 });
    expect(sent).toHaveLength(1);
    expect(replacementSent).toHaveLength(1);
    expect(await deliveries(id)).toMatchObject([{ status: "delivered", leased: false }]);
  });

  it.each(["the admin API", "a config-v1 prune"] as const)(
    "keeps a held delivery when %s deletes its endpoint, so finalization waits for the send",
    async (path) => {
      const { id, reviewId } = await queuedAlert();
      const [endpointId] = await endpointIds(id);
      const transport = pauseTransport();
      const dispatch = deps.outboundWebhooks.dispatchDueDeliveries(id);
      try {
        await transport.reached(1);
        if (path === "the admin API") {
          await deps.outboundWebhooks.deleteEndpoint(id, endpointId ?? "", lead);
        } else {
          const pruneDoc = {
            schema: REVIEWS_CONFIG_SCHEMA_ID,
            schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
            resources: { outbound_webhooks: [] },
          };
          const plan = await deps.configV1.diffConfigV1(id, pruneDoc, { prune: true });
          expect(plan.summary.delete).toBe(1);
          await deps.configV1.applyConfigV1(id, lead, pruneDoc, {
            dryRun: false,
            prune: true,
            authorizeDestructive: true,
            expectedRevision: plan.base_revision,
            planHash: plan.plan_hash,
          });
        }
        expect(await endpointIds(id)).toEqual([]);
        expect(await leases(id)).toMatchObject([
          { status: "dead_letter", endpointId: null, reviewId, leasedUntil: expect.any(Date) },
        ]);
        await deps.core.eraseReview(id, reviewId);
        await expect(deps.core.finalizeErasure(id, reviewId)).rejects.toMatchObject({
          code: "erasure_jobs_pending",
        });
      } finally {
        transport.resume();
      }
      expect(await dispatch).toEqual({ claimed: 1, delivered: 0, retried: 0, deadLettered: 0 });
      expect(await leases(id)).toEqual([]);
      await deps.core.finalizeErasure(id, reviewId);
      expect(await scrubbedAt(reviewId)).toBeInstanceOf(Date);
    },
  );

  it("keeps a redacting tenant's held delivery, and its review unscrubbed, until the send settles", async () => {
    const { id, reviewId } = await queuedAlert();
    const transport = pauseTransport();
    const dispatch = deps.outboundWebhooks.dispatchDueDeliveries(id);
    try {
      await transport.reached(1);
      await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
        id,
        w.clock.now(),
      ]);
      expect(await deps.core.requestTenantRedaction(id)).toBe(true);
      for (let pass = 0; pass < 2; pass++) {
        expect(await deps.core.processTenantRedaction(id)).toMatchObject({
          completed: false,
          remainingReviews: 1,
        });
        expect(await scrubbedAt(reviewId)).toBeNull();
        expect(await leases(id)).toMatchObject([
          { status: "dead_letter", reviewId, leasedUntil: expect.any(Date) },
        ]);
        expect(await endpointIds(id)).toHaveLength(1);
      }
    } finally {
      transport.resume();
    }
    expect(await dispatch).toEqual({ claimed: 1, delivered: 0, retried: 0, deadLettered: 0 });
    expect(await deps.core.processTenantRedaction(id)).toMatchObject({
      completed: true,
      remainingReviews: 0,
    });
    expect(await scrubbedAt(reviewId)).toBeInstanceOf(Date);
    expect(await leases(id)).toEqual([]);
    expect(await endpointIds(id)).toEqual([]);
  });

  it("leaves a reinstalled tenant's new endpoint and delivery alone when a redaction worker that checked before the reinstall resumes", async () => {
    const id = await tenant("growth");
    await endpoint(id);
    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [id, w.clock.now()]);
    expect(await deps.core.requestTenantRedaction(id)).toBe(true);

    let checked = false;
    const held: (() => void)[] = [];
    const pool = hookedPool(w.pool, async (sql, query) => {
      const result = await query();
      if (sql.includes("lifecycle_generation::text as generation")) checked = true;
      else if (sql === "commit" && checked) {
        checked = false;
        await new Promise<void>((resolve) => held.push(resolve));
      }
      return result;
    });
    const workerA = createReviewCore({
      pool,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
    });
    const first = workerA.processTenantRedaction(id);
    try {
      await expect.poll(() => held.length).toBe(1);
      expect(await deps.core.processTenantRedaction(id)).toMatchObject({ completed: true });
      await w.pool.query(
        `update tenant set uninstalled_at = null, redact_requested_at = null, redacted_at = null
         where id = $1`,
        [id],
      );
      await deps.billing.recordSubscriptionUpdate(id, { planTier: "growth", status: "ACTIVE" });
      await questionEvents(id, 1);
    } finally {
      for (const release of held) release();
    }
    const outcome = await first.catch((error: unknown) => error);
    const { rows: endpoints } = await w.pool.query<{ enabled: boolean }>(
      "select enabled from outbound_webhook_endpoint where tenant_id = $1",
      [id],
    );
    expect(endpoints).toEqual([{ enabled: true }]);
    expect(await deliveries(id)).toMatchObject([{ status: "pending", lastError: null }]);
    expect(outcome).toMatchObject({ completed: false });
  });

  it("returns idle, without illegal_transition, when the tenant is redacted and reinstalled while a worker waits on deleteHostGrant", async () => {
    const id = await tenant("growth");
    await endpoint(id);
    await submit(id, "clean");
    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [id, w.clock.now()]);
    expect(await deps.core.requestTenantRedaction(id)).toBe(true);

    const held: ((deleted: boolean) => void)[] = [];
    const first = deps.core.processTenantRedaction(id, {
      deleteHostGrant: () => new Promise<boolean>((resolve) => held.push(resolve)),
    });
    try {
      await expect.poll(() => held.length).toBe(1);
      expect(await deps.core.processTenantRedaction(id)).toMatchObject({ completed: true });
      await w.pool.query(
        `update tenant set uninstalled_at = null, redact_requested_at = null, redacted_at = null
         where id = $1`,
        [id],
      );
      await deps.billing.recordSubscriptionUpdate(id, { planTier: "growth", status: "ACTIVE" });
      await questionEvents(id, 1);
    } finally {
      for (const release of held) release(true);
    }
    expect(await first).toMatchObject({ completed: false, remainingReviews: 0 });
    const { rows: endpoints } = await w.pool.query<{ enabled: boolean }>(
      "select enabled from outbound_webhook_endpoint where tenant_id = $1",
      [id],
    );
    expect(endpoints).toEqual([{ enabled: true }]);
    expect(await deliveries(id)).toMatchObject([{ status: "pending", lastError: null }]);
    const { rows: tenantRows } = await w.pool.query<{ live: boolean }>(
      `select uninstalled_at is null and redact_requested_at is null and redacted_at is null as live
       from tenant where id = $1`,
      [id],
    );
    expect(tenantRows).toEqual([{ live: true }]);
  });

  it("keeps a worker paused in cycle one's deleteHostGrant from finishing redaction cycle two", async () => {
    const id = await tenant("growth");
    await submit(id, "clean");
    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [id, w.clock.now()]);
    expect(await deps.core.requestTenantRedaction(id)).toBe(true);

    const cycleOneGrant: ((deleted: boolean) => void)[] = [];
    const workerA = deps.core.processTenantRedaction(id, {
      deleteHostGrant: () => new Promise<boolean>((resolve) => cycleOneGrant.push(resolve)),
    });
    let cycleTwoGrantCalls = 0;
    try {
      await expect.poll(() => cycleOneGrant.length).toBe(1);
      expect(await deps.core.processTenantRedaction(id)).toMatchObject({ completed: true });

      w.clock.advance(MINUTE);
      await w.pool.query(
        `update tenant set uninstalled_at = null, redact_requested_at = null, redacted_at = null
         where id = $1`,
        [id],
      );
      await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
        id,
        w.clock.now(),
      ]);
      expect(await deps.core.requestTenantRedaction(id)).toBe(true);
      expect(
        await deps.core.processTenantRedaction(id, {
          deleteHostGrant: async () => {
            cycleTwoGrantCalls++;
            return false;
          },
        }),
      ).toMatchObject({ completed: false, remainingHostGrants: 1 });
    } finally {
      for (const release of cycleOneGrant) release(true);
    }

    expect(await workerA).toMatchObject({ completed: false, remainingReviews: 0 });
    const redacted = async () => {
      const { rows } = await w.pool.query<{ redacted: boolean }>(
        "select redacted_at is not null as redacted from tenant where id = $1",
        [id],
      );
      return rows[0]?.redacted;
    };
    expect(await redacted()).toBe(false);

    expect(
      await deps.core.processTenantRedaction(id, {
        deleteHostGrant: async () => {
          cycleTwoGrantCalls++;
          return false;
        },
      }),
    ).toMatchObject({ completed: false, remainingHostGrants: 1 });
    expect(cycleTwoGrantCalls).toBe(2);
    expect(await redacted()).toBe(false);

    expect(
      await deps.core.processTenantRedaction(id, {
        deleteHostGrant: async () => {
          cycleTwoGrantCalls++;
          return true;
        },
      }),
    ).toMatchObject({ completed: true, remainingHostGrants: 0 });
    expect(cycleTwoGrantCalls).toBe(3);
    expect(await redacted()).toBe(true);
  });

  it("leaves a reinstalled shop's host jobs open when a redaction worker paused in the syndication dispatch resumes", async () => {
    const world = await createWorld();
    try {
      const app = composeReviewsApp(world.pool, config, world.clock);
      const id = (await app.core.createTenant({ host: "commerce", shopKey: "r.example.com" })).id;
      await enableMetafieldSync(world.pool, id, world.clock.now());
      const ratings: string[] = [];
      const widgets: string[] = [];
      const ratingSync = createRatingSyncService({
        pool: world.pool,
        clock: world.clock,
        core: app.core,
        writeHostMetafields: async (payload) => {
          ratings.push(payload.productId);
        },
        writeWidgetMetafield: async (input) => {
          widgets.push(input.productId);
        },
        purgeCdn: async () => {},
        revalidateStorefront: async () => {},
      });
      const held: (() => void)[] = [];
      const runner = createReviewsWorkerRunner({
        ...app,
        requests: null,
        ratingSync,
        retailSyndicationDelivery: {
          dispatchDueDeliveries: async () => {
            if (held.length === 0) await new Promise<void>((resolve) => held.push(resolve));
            return { claimed: 0, delivered: 0, retried: 0, deadLettered: 0 };
          },
        },
      });
      const publish = async (productId: string, key: string) => {
        const { reviewId } = await app.core.submitReview(
          id,
          reviewInput({
            subject: { kind: "product", productId },
            order: { orderId: `order-${key}`, lineItemId: `li-${key}` },
          }),
        );
        await world.decide(id, reviewId, { action: "publish" }, lead, `cmd-${key}`);
      };
      const openHostJobs = async () =>
        (await app.core.outbox(id, { open: true }))
          .filter((job) => job.kind === "sync_rating" || job.kind === "rewrite_widget_metafield")
          .map((job) => `${job.kind}:${job.productId}`)
          .toSorted();

      await publish("prod-before", "before");
      await world.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
        id,
        world.clock.now(),
      ]);
      expect(await app.core.requestTenantRedaction(id)).toBe(true);

      const workerA = runner.runTick();
      try {
        await expect.poll(() => held.length).toBe(1);
        expect(await openHostJobs()).toEqual([]);
        const workerB = createReviewsWorkerRunner({ ...app, requests: null, ratingSync });
        expect(await workerB.runTick()).toMatchObject({ errors: 0 });
        const { rows } = await world.pool.query<{ redacted: boolean }>(
          "select redacted_at is not null as redacted from tenant where id = $1",
          [id],
        );
        expect(rows).toEqual([{ redacted: true }]);

        world.clock.advance(MINUTE);
        await world.pool.query(
          `update tenant set uninstalled_at = null, redact_requested_at = null, redacted_at = null
           where id = $1`,
          [id],
        );
        await publish("prod-after", "after");
        expect(await openHostJobs()).toEqual([
          "rewrite_widget_metafield:prod-after",
          "sync_rating:prod-after",
        ]);
      } finally {
        for (const release of held) release();
      }
      await workerA;
      expect(await openHostJobs()).toEqual([
        "rewrite_widget_metafield:prod-after",
        "sync_rating:prod-after",
      ]);
      expect({ ratings, widgets }).toEqual({ ratings: [], widgets: [] });

      expect(await runner.runTick()).toMatchObject({ tenantsProcessed: 1, errors: 0 });
      expect({ ratings, widgets }).toEqual({ ratings: ["prod-after"], widgets: ["prod-after"] });
      expect(await openHostJobs()).toEqual([]);
    } finally {
      await world.close();
    }
  });

  it("resumes a cache-only drain from its own cursor, past 2,500 older stuck jobs, without moving the full drain's cursor", async () => {
    const world = await createWorld();
    try {
      const app = composeReviewsApp(world.pool, config, world.clock, {
        ratingSync: { drainOutbox: (...args) => ratingSync.drainOutbox(...args) },
      });
      const id = (await app.core.createTenant({ host: "commerce", shopKey: "c.example.com" })).id;
      const purged: string[][] = [];
      const revalidated: string[][] = [];
      const ratingSync = createRatingSyncService({
        pool: world.pool,
        clock: world.clock,
        core: app.core,
        purgeCdn: async (keys) => {
          purged.push([...keys]);
        },
        revalidateStorefront: async (tags) => {
          revalidated.push([...tags]);
          throw new Error("storefront down");
        },
      });
      const runner = createReviewsWorkerRunner({ ...app, requests: null, ratingSync });
      const { reviewId } = await app.core.submitReview(
        id,
        reviewInput({
          subject: { kind: "product", productId: "prod-erased" },
          order: { orderId: "order-erased", lineItemId: "li-erased" },
        }),
      );
      await world.decide(id, reviewId, { action: "publish" }, lead, "cmd-erased");
      await world.pool.query(
        "update outbox set done_at = $2 where tenant_id = $1 and done_at is null",
        [id, world.clock.now()],
      );
      await world.pool.query(
        `insert into outbox (tenant_id, review_id, kind, product_id, cause, payload, created_at)
         select $1, $2, 'revalidate_storefront', 'seed-' || lpad(n::text, 4, '0'), 'publish',
                '{}'::jsonb, $3
         from generate_series(1, 2500) as n
         order by n`,
        [id, reviewId, world.clock.now()],
      );
      const openJobs = async (kind: string, cause: string) => {
        const { rows } = await world.pool.query<{ seeds: number; others: number }>(
          `select count(*) filter (where product_id like 'seed-%')::int as seeds,
                  count(*) filter (where product_id not like 'seed-%')::int as others
           from outbox
           where tenant_id = $1 and done_at is null and kind = $2 and cause = $3`,
          [id, kind, cause],
        );
        return rows[0];
      };
      const seedTags = () => revalidated.flat().filter((tag) => tag.startsWith("product:seed-"));

      world.clock.advance(MINUTE);
      await world.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
        id,
        world.clock.now(),
      ]);
      expect(await app.core.requestTenantRedaction(id)).toBe(true);

      expect(await runner.runTick()).toMatchObject({ errors: 0 });
      expect(await openJobs("purge_cdn", "erase")).toEqual({ seeds: 0, others: 1 });
      expect(purged).toEqual([]);
      expect(seedTags().length).toBeGreaterThan(0);

      revalidated.length = 0;
      await expect(ratingSync.drainOutbox(id)).rejects.toThrow("storefront down");
      expect(seedTags()).toContain("product:seed-0001");

      revalidated.length = 0;
      expect(await runner.runTick()).toMatchObject({ errors: 0 });
      expect(await openJobs("purge_cdn", "erase")).toEqual({ seeds: 0, others: 0 });
      expect(purged.length).toBeGreaterThan(0);
      expect(seedTags()).toEqual([]);
      expect(await openJobs("revalidate_storefront", "publish")).toEqual({
        seeds: 2500,
        others: 0,
      });

      revalidated.length = 0;
      await expect(ratingSync.drainOutbox(id)).rejects.toThrow("storefront down");
      expect(revalidated.flat()).toContain("product:prod-erased");
      expect(seedTags()).toEqual([]);
    } finally {
      await world.close();
    }
  });

  it("leaves the host jobs of a tenant reinstalled earlier in the same tick open for its next active tick", async () => {
    const world = await createWorld();
    try {
      const app = composeReviewsApp(world.pool, config, world.clock);
      const ids = [
        (await app.core.createTenant({ host: "commerce", shopKey: "t1.example.com" })).id,
        (await app.core.createTenant({ host: "commerce", shopKey: "t2.example.com" })).id,
      ].toSorted();
      const [first, second] = ids;
      if (first === undefined || second === undefined) throw new Error("two tenants expected");
      for (const tenantId of ids)
        await enableMetafieldSync(world.pool, tenantId, world.clock.now());
      const ratings: string[] = [];
      const widgets: string[] = [];
      const ratingSync = createRatingSyncService({
        pool: world.pool,
        clock: world.clock,
        core: app.core,
        writeHostMetafields: async (payload) => {
          ratings.push(payload.productId);
        },
        writeWidgetMetafield: async (input) => {
          widgets.push(input.productId);
        },
        purgeCdn: async () => {},
        revalidateStorefront: async () => {},
      });
      const reinstallSecond = async () => {
        await world.pool.query("update tenant set uninstalled_at = null where id = $1", [second]);
        const { reviewId } = await app.core.submitReview(
          second,
          reviewInput({
            subject: { kind: "product", productId: "prod-back" },
            order: { orderId: "order-back", lineItemId: "li-back" },
          }),
        );
        await world.decide(second, reviewId, { action: "publish" }, lead, "cmd-back");
      };
      let duringFirst: (() => Promise<void>) | undefined = reinstallSecond;
      const runner = createReviewsWorkerRunner({
        ...app,
        requests: null,
        ratingSync: {
          drainOutbox: async (tenantId, options) => {
            const hook = tenantId === first ? duringFirst : undefined;
            duringFirst = undefined;
            await hook?.();
            return ratingSync.drainOutbox(tenantId, options);
          },
        },
      });
      const openHostJobs = async () =>
        (await app.core.outbox(second, { open: true }))
          .filter((job) => job.kind === "sync_rating" || job.kind === "rewrite_widget_metafield")
          .map((job) => `${job.kind}:${job.productId}`)
          .toSorted();

      await world.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
        second,
        world.clock.now(),
      ]);

      expect(await runner.runTick()).toMatchObject({ tenantsProcessed: 1, errors: 0 });
      expect(duringFirst).toBeUndefined();
      expect(await openHostJobs()).toEqual([
        "rewrite_widget_metafield:prod-back",
        "sync_rating:prod-back",
      ]);
      expect({ ratings, widgets }).toEqual({ ratings: [], widgets: [] });

      expect(await runner.runTick()).toMatchObject({ tenantsProcessed: 2, errors: 0 });
      expect({ ratings, widgets }).toEqual({ ratings: ["prod-back"], widgets: ["prod-back"] });
      expect(await openHostJobs()).toEqual([]);
    } finally {
      await world.close();
    }
  });

  it("reads the host install after the tenant lock, so a reinstall the worker waited on keeps its host jobs open", async () => {
    const world = await createWorld();
    try {
      const app = composeReviewsApp(world.pool, config, world.clock);
      const id = (await app.core.createTenant({ host: "commerce", shopKey: "w.example.com" })).id;
      await enableMetafieldSync(world.pool, id, world.clock.now());
      await world.pool.query(
        `insert into host_install (tenant_id, host, shop_domain, install_state, installed_at, updated_at)
         values ($1::uuid, 'shopify', 'w.myshopify.com', 'installed', $2, $2)`,
        [id, world.clock.now()],
      );
      const ratings: string[] = [];
      const widgets: string[] = [];
      const ratingSync = createRatingSyncService({
        pool: world.pool,
        clock: world.clock,
        core: app.core,
        writeHostMetafields: async (payload) => {
          ratings.push(payload.productId);
        },
        writeWidgetMetafield: async (input) => {
          widgets.push(input.productId);
        },
        purgeCdn: async () => {},
        revalidateStorefront: async () => {},
      });
      const drains: string[] = [];
      const runner = createReviewsWorkerRunner({
        ...app,
        requests: null,
        ratingSync: {
          drainOutbox: async (tenantId, options) => {
            drains.push(options?.onlyCacheInvalidations === true ? "cache-only" : "full");
            return ratingSync.drainOutbox(tenantId, options);
          },
        },
      });
      const openHostJobs = async () =>
        (await app.core.outbox(id, { open: true }))
          .filter((job) => job.kind === "sync_rating" || job.kind === "rewrite_widget_metafield")
          .map((job) => `${job.kind}:${job.productId}`)
          .toSorted();

      const { reviewId } = await app.core.submitReview(
        id,
        reviewInput({
          subject: { kind: "product", productId: "prod-waited" },
          order: { orderId: "order-waited", lineItemId: "li-waited" },
        }),
      );
      await world.decide(id, reviewId, { action: "publish" }, lead, "cmd-waited");
      await world.pool.query(
        `update host_install set install_state = 'uninstalled', uninstalled_at = $2
         where tenant_id = $1`,
        [id, world.clock.now()],
      );
      await world.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
        id,
        world.clock.now(),
      ]);
      expect(await openHostJobs()).toEqual([
        "rewrite_widget_metafield:prod-waited",
        "sync_rating:prod-waited",
      ]);

      const reinstall = await world.pool.connect();
      let tick: ReturnType<typeof runner.runTick> | undefined;
      try {
        await reinstall.query("begin");
        const { rows } = await reinstall.query<{ pid: number }>("select pg_backend_pid() as pid");
        const reinstallPid = rows[0]?.pid;
        await reinstall.query("update tenant set uninstalled_at = null where id = $1", [id]);
        await reinstall.query(
          `update host_install set install_state = 'installed', uninstalled_at = null
           where tenant_id = $1`,
          [id],
        );
        tick = runner.runTick();
        await expect
          .poll(async () => {
            const blocked = await world.pool.query(
              `select 1 from pg_stat_activity
               where position('for share' in query) > 0
                 and $1::int = any(pg_blocking_pids(pid))`,
              [reinstallPid],
            );
            return blocked.rows.length;
          })
          .toBe(1);
        await reinstall.query("commit");
      } finally {
        reinstall.release(true);
      }
      expect(await tick).toMatchObject({ tenantsProcessed: 0, errors: 0 });
      expect(drains).toEqual([]);
      expect(await openHostJobs()).toEqual([
        "rewrite_widget_metafield:prod-waited",
        "sync_rating:prod-waited",
      ]);
      expect({ ratings, widgets }).toEqual({ ratings: [], widgets: [] });

      expect(await runner.runTick()).toMatchObject({ tenantsProcessed: 1, errors: 0 });
      expect(drains).toEqual(["full"]);
      expect({ ratings, widgets }).toEqual({
        ratings: ["prod-waited"],
        widgets: ["prod-waited"],
      });
      expect(await openHostJobs()).toEqual([]);
    } finally {
      await world.close();
    }
  });

  it("stamps a row from a writer that does not know the new columns, so a reinstall never replays it", async () => {
    const id = await tenant("growth");
    await endpoint(id);
    const { reviewId } = await submit(id, "clean");
    const [endpointId] = await endpointIds(id);
    await w.pool.query(
      `insert into outbound_webhook_delivery
         (tenant_id, endpoint_id, event_id, topic, payload_json, status, attempts,
          next_attempt_at, created_at)
       values ($1, $2, 'old-writer', 'moderation.sla_breached',
         jsonb_build_object('reviewId', $3::text), 'pending', 0, $4, $4)`,
      [id, endpointId, reviewId, w.clock.now()],
    );
    const stamped = await w.pool.query<{ generation: string; reviewId: string }>(
      `select lifecycle_generation as generation, review_id as "reviewId"
       from outbound_webhook_delivery where tenant_id = $1`,
      [id],
    );
    expect(stamped.rows).toEqual([{ generation: String(await generation(id)), reviewId }]);

    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [id, w.clock.now()]);
    await w.pool.query("update tenant set uninstalled_at = null where id = $1", [id]);
    sent.length = 0;
    expect(await deps.outboundWebhooks.dispatchDueDeliveries(id)).toEqual({
      claimed: 0,
      delivered: 0,
      retried: 0,
      deadLettered: 1,
    });
    expect(sent).toEqual([]);
    expect(await deliveries(id)).toMatchObject([
      { status: "dead_letter", lastError: "tenant_lifecycle_changed" },
    ]);
  });

  it("quarantines a pending row from before 0027, whose generation is unknown, on upgrade", async () => {
    const adminUrl = inject("pgAdminUrl");
    const name = `alerts_0027_${process.pid}_${Date.now()}`;
    const before0027 = mkdtempSync(join(tmpdir(), "migrations-before-0027-"));
    cpSync(MIGRATIONS_DIR, before0027, {
      recursive: true,
      filter: (source) => !source.endsWith(".sql") || basename(source) < "0027",
    });
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${name}`);
    const url = new URL(adminUrl);
    url.pathname = `/${name}`;
    const upgrade = new pg.Pool({ connectionString: url.toString(), max: 1 });
    let dropping = false;
    upgrade.on("error", (err: Error & { code?: string }) => {
      if (dropping && err.code === "57P01") return;
      throw err;
    });
    try {
      await migrate(upgrade, before0027);
      await upgrade.query(
        `with t as (
           insert into tenant (host, shop_key, public_key, created_at)
           values ('shopify', 'legacy.myshopify.com', 'pk_legacy', now()) returning id
         ), e as (
           insert into outbound_webhook_endpoint
             (tenant_id, url, topics, signing_secret_enc, signing_secret_key_id, created_at,
              updated_at)
           select id, 'https://hooks.example.com', '{review.published}', 'x', 'k1', now(), now()
           from t returning tenant_id, id
         )
         insert into outbound_webhook_delivery
           (tenant_id, endpoint_id, event_id, topic, payload_json, status, attempts,
            next_attempt_at, created_at)
         select e.tenant_id, e.id, v.event_id, 'review.published', '{}', v.status, 0, now(), now()
         from e cross join (values ('queued', 'pending'), ('sent', 'delivered')) v (event_id, status)`,
      );
      expect((await migrate(upgrade)).applied[0]).toBe("0027_moderation_alerts.sql");
      const rows = await upgrade.query(
        `select event_id as "eventId", status, last_error as "lastError"
         from outbound_webhook_delivery order by event_id`,
      );
      expect(rows.rows).toEqual([
        {
          eventId: "queued",
          status: "dead_letter",
          lastError: "pre_0027_unknown_lifecycle_generation",
        },
        { eventId: "sent", status: "delivered", lastError: null },
      ]);
    } finally {
      dropping = true;
      await upgrade.end();
      await admin.query(`drop database if exists ${name} with (force)`);
      await admin.end();
      rmSync(before0027, { recursive: true, force: true });
    }
  });

  it("sends nothing for a tenant whose host install is uninstalled with no uninstall time", async () => {
    const id = await tenant("growth");
    await endpoint(id);
    await installHost(id, "uninstalled");
    await submit(id, "clean");
    w.clock.advance(48 * HOUR);
    expect(await deps.core.sweepModerationAlerts(id)).toHaveLength(1);
    sent.length = 0;
    expect(await deps.outboundWebhooks.dispatchDueDeliveries(id)).toEqual({
      claimed: 0,
      delivered: 0,
      retried: 0,
      deadLettered: 0,
    });
    expect(sent).toEqual([]);
    expect(await deliveries(id)).toMatchObject([{ status: "pending", leased: false }]);
  });

  it("withdraws a send when the host alone is uninstalled and reinstalled during the wait", async () => {
    const id = await tenant("growth");
    await endpoint(id);
    await installHost(id);
    await submit(id, "clean");
    w.clock.advance(48 * HOUR);
    await deps.core.sweepModerationAlerts(id);
    sent.length = 0;
    const before = await generation(id);
    const resolver = pauseResolver();
    const dispatch = deps.outboundWebhooks.dispatchDueDeliveries(id);
    try {
      await resolver.reached(1);
      await w.pool.query(
        `update host_install set install_state = 'uninstalled', uninstalled_at = $2
         where tenant_id = $1`,
        [id, w.clock.now()],
      );
      await w.pool.query(
        `update host_install set install_state = 'installed', uninstalled_at = null
         where tenant_id = $1`,
        [id],
      );
      expect(await generation(id)).toBe(before + 2);
    } finally {
      resolver.resume();
    }
    expect(await dispatch).toEqual({ claimed: 1, delivered: 0, retried: 0, deadLettered: 0 });
    expect(sent).toEqual([]);
    w.clock.advance(60_000);
    expect(await deps.outboundWebhooks.dispatchDueDeliveries(id)).toMatchObject({
      claimed: 0,
      deadLettered: 1,
    });
    expect(sent).toEqual([]);
  });

  it("treats a deleted host install as an uninstall", async () => {
    const id = await tenant("growth");
    await endpoint(id);
    await installHost(id);
    await submit(id, "clean");
    w.clock.advance(48 * HOUR);
    await deps.core.sweepModerationAlerts(id);
    sent.length = 0;
    await w.pool.query("delete from host_install where tenant_id = $1", [id]);
    const { rows } = await w.pool.query("select uninstalled_at from tenant where id = $1", [id]);
    expect(rows[0]?.uninstalled_at).toBeInstanceOf(Date);
    expect(await deps.outboundWebhooks.dispatchDueDeliveries(id)).toMatchObject({ claimed: 0 });
    expect(sent).toEqual([]);
  });

  it("queues nothing for a review event that arrives after the review is erased and scrubbed", async () => {
    const id = await tenant("growth");
    await deps.outboundWebhooks.createEndpoint(
      id,
      { url: `https://hooks-${id}.example.com/reviews`, topics: ["review.submitted"] },
      lead,
    );
    const events: ReviewLifecycleEvent[] = [];
    const late = createReviewCore({
      pool: w.pool,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      onReviewEvent: (event) => {
        events.push(event);
      },
    });
    const { reviewId } = await late.submitReview(id, reviewInput());
    expect(events).toMatchObject([{ kind: "review.submitted", reviewId }]);
    expect(await deliveries(id)).toEqual([]);
    await deps.core.eraseReview(id, reviewId);
    await deps.core.finalizeErasure(id, reviewId);

    const replay = () =>
      deps.outboundWebhooks.enqueueEvent(id, {
        eventId: `review.submitted:${reviewId}`,
        topic: "review.submitted",
        payload: { reviewId, productId: "prod-1" },
      });
    expect(await replay()).toEqual({ enqueued: 0 });
    expect(await deliveries(id)).toEqual([]);
  });

  it("queues nothing when an event id is replayed after its review is erased and scrubbed", async () => {
    const id = await tenant("growth");
    await deps.outboundWebhooks.createEndpoint(
      id,
      { url: `https://hooks-${id}.example.com/reviews`, topics: ["review.submitted"] },
      lead,
    );
    const { reviewId } = await submit(id, "clean");
    expect(await deliveries(id)).toMatchObject([{ eventId: `review.submitted:${reviewId}` }]);
    await deps.core.eraseReview(id, reviewId);
    await deps.core.finalizeErasure(id, reviewId);

    expect(
      await deps.outboundWebhooks.enqueueEvent(id, {
        eventId: `review.submitted:${reviewId}`,
        topic: "review.submitted",
        payload: { reviewId, productId: "prod-1" },
      }),
    ).toEqual({ enqueued: 0 });
    const rows = await deliveries(id);
    expect(rows).toMatchObject([{ status: "dead_letter", payload: {}, reviewId: null }]);
    expect(rows.map((row) => row.eventId)).toEqual(rows.map((row) => `erased:${row.id}`));
  });

  it("gives up the lease of every claimed row when result writes fail, also of the row no worker reached", async () => {
    const id = await tenant("growth");
    await questionEvents(id, 9);
    let failures = 0;
    const pool = hookedPool(w.pool, async (sql, query) => {
      if (sql.includes("set status = 'delivered'") && failures < 8) {
        failures += 1;
        throw new Error("result write failed");
      }
      return query();
    });
    const requests: WebhookTransportRequest[] = [];
    const failing = composeReviewsApp(pool, config, w.clock, {
      outboundWebhookResolveHostIps: async () => [PUBLIC_IP],
      outboundWebhookTransport: async (request) => {
        requests.push(request);
        return { status: 200 };
      },
    });
    await expect(failing.outboundWebhooks.dispatchDueDeliveries(id)).rejects.toThrow(
      "result write failed",
    );
    expect(failures).toBe(8);
    expect(requests).toHaveLength(8);
    expect(await leases(id)).toEqual(
      Array.from({ length: 9 }, () =>
        expect.objectContaining({ status: "pending", leasedUntil: null }),
      ),
    );
  });

  it("dead-letters at most `limit` stale rows in one claim and counts them", async () => {
    const id = await tenant("growth");
    await questionEvents(id, 2);
    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [id, w.clock.now()]);
    await w.pool.query("update tenant set uninstalled_at = null where id = $1", [id]);
    for (const stale of [1, 2]) {
      expect(await deps.outboundWebhooks.dispatchDueDeliveries(id, { limit: 1 })).toEqual({
        claimed: 0,
        delivered: 0,
        retried: 0,
        deadLettered: 1,
      });
      const statuses = (await leases(id)).map((row) => row.status).toSorted();
      expect(statuses).toEqual(
        stale === 1 ? ["dead_letter", "pending"] : ["dead_letter", "dead_letter"],
      );
    }
  });

  it("drops an erased review's alerts through the trigger, for an eraser that does not know the table", async () => {
    const id = await tenant();
    const gone = await submit(id, "flagged");
    const kept = await submit(id, "flagged");
    w.clock.advance(3 * DAY);
    await deps.core.sweepModerationAlerts(id);
    await w.pool.query("update review set state = 'erased', erased_at = $2 where id = $1", [
      gone.reviewId,
      w.clock.now(),
    ]);
    expect(await storedKinds(id, gone.reviewId)).toEqual([]);
    expect(await storedKinds(id, kept.reviewId)).toEqual(["decision_sla:r1", "flagged_day_3:r1"]);
  });

  it("refuses an alert that names another tenant's review or a revision that does not exist", async () => {
    const id = await tenant();
    const other = await tenant();
    const { reviewId } = await submit(id, "clean");
    const insert = (tenantId: string, revisionN: number) =>
      w.pool.query(
        `insert into moderation_alert (tenant_id, review_id, revision_n, kind, policy_version,
           decision_sla_hours, deadline_days, due_at, deadline_at, triggered_at)
         values ($1, $2, $3, 'decision_sla', 1, 48, 14, $4, $4, $4)`,
        [tenantId, reviewId, revisionN, w.clock.now()],
      );
    await expect(insert(other, 1)).rejects.toMatchObject({ code: "23503" });
    await expect(insert(id, 2)).rejects.toMatchObject({ code: "23503" });
    await insert(id, 1);
  });

  it("deletes every alert of a redacted tenant and none of another tenant", async () => {
    const gone = await tenant();
    const stays = await tenant();
    await submit(gone, "flagged");
    await submit(stays, "flagged");
    w.clock.advance(3 * DAY);
    expect(await deps.core.sweepModerationAlerts(gone)).toHaveLength(2);
    expect(await deps.core.sweepModerationAlerts(stays)).toHaveLength(2);

    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
      gone,
      w.clock.now(),
    ]);
    expect(await deps.core.requestTenantRedaction(gone)).toBe(true);
    const settle = async () => {
      const open = await deps.core.outbox(gone, { open: true });
      await deps.core.markOutboxDone(
        gone,
        open.map((job) => job.id),
      );
    };
    expect(
      await deps.core.processTenantRedaction(gone, { drainCacheInvalidations: settle }),
    ).toMatchObject({ completed: true });
    expect(await storedKinds(gone)).toEqual([]);
    expect(await storedKinds(stays)).toEqual(["decision_sla:r1", "flagged_day_3:r1"]);
  });

  describe("as reviews_app under FORCE row level security", () => {
    let app: pg.Pool;
    beforeAll(async () => {
      await w.pool.query(`
        do $$
        begin
          if not exists (select 1 from pg_roles where rolname = 'reviews_app') then
            create role reviews_app nologin nosuperuser nocreatedb nocreaterole nobypassrls;
          end if;
        exception when duplicate_object or unique_violation then null;
        end $$;`);
      await w.pool.query(
        readFileSync(new URL("../../scripts/grant-app-role.sql", import.meta.url), "utf8"),
      );
      app = new pg.Pool({
        connectionString: w.pool.options.connectionString,
        options: "-c role=reviews_app",
        max: 2,
      });
    });
    afterAll(() => app.end());

    async function scoped<T>(tenantId: string | null, run: (db: pg.PoolClient) => Promise<T>) {
      const db = await app.connect();
      try {
        await db.query("begin");
        if (tenantId) await db.query("select set_config('app.workspace_id', $1, true)", [tenantId]);
        return await run(db);
      } finally {
        await db.query("rollback");
        db.release();
      }
    }

    it("forces the tenant policy and grants the app role delete for erasure", async () => {
      const { rows } = await w.pool.query(
        `select c.relrowsecurity as enabled, c.relforcerowsecurity as forced,
           array(select polname::text from pg_policy where polrelid = c.oid) as policies,
           array(select p from unnest(array['select', 'insert', 'update', 'delete']) p
             where has_table_privilege('reviews_app', c.oid, p)) as granted
         from pg_class c where c.oid = 'public.moderation_alert'::regclass`,
      );
      expect(rows).toEqual([
        {
          enabled: true,
          forced: true,
          policies: ["moderation_alert_tenant_isolation"],
          granted: ["select", "insert", "update", "delete"],
        },
      ]);
    });

    it("sweeps, lists and erases as the app role, and hides one tenant's alerts from another", async () => {
      const appCore = createReviewCore({
        pool: app,
        clock: w.clock,
        keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      });
      const a = (await appCore.createTenant({ host: "shopify", shopKey: "rls-a.myshopify.com" }))
        .id;
      const b = (await appCore.createTenant({ host: "shopify", shopKey: "rls-b.myshopify.com" }))
        .id;
      const mine = await appCore.submitReview(a, reviewInput());
      await appCore.submitReview(b, reviewInput());
      w.clock.advance(48 * HOUR);
      expect(await appCore.sweepModerationAlerts(a)).toHaveLength(1);
      expect(await appCore.sweepModerationAlerts(b)).toHaveLength(1);
      expect((await appCore.listModerationAlerts(a)).map((alert) => alert.reviewId)).toEqual([
        mine.reviewId,
      ]);

      expect(await scoped(null, countAlerts)).toBe(0);
      expect(await scoped(a, countAlerts)).toBe(1);
      await scoped(b, async (db) => {
        expect(await countAlerts(db)).toBe(1);
        const seen = await db.query("select 1 from moderation_alert where tenant_id = $1", [a]);
        expect(seen.rowCount).toBe(0);
        const updated = await db.query(
          "update moderation_alert set kind = 'flagged_day_3' where tenant_id = $1",
          [a],
        );
        expect(updated.rowCount).toBe(0);
        const deleted = await db.query("delete from moderation_alert where review_id = $1", [
          mine.reviewId,
        ]);
        expect(deleted.rowCount).toBe(0);
        await db.query("savepoint forged");
        await expect(
          db.query(
            `insert into moderation_alert (tenant_id, review_id, revision_n, kind, policy_version,
               decision_sla_hours, deadline_days, due_at, deadline_at, triggered_at)
             values ($1, $2, 1, 'flagged_day_10', 1, 48, 14, now(), now(), now())`,
            [a, mine.reviewId],
          ),
        ).rejects.toMatchObject({ code: "42501" });
        await db.query("rollback to savepoint forged");
      });
      expect(await storedKinds(a)).toEqual(["decision_sla:r1"]);

      await appCore.eraseReview(a, mine.reviewId);
      await appCore.finalizeErasure(a, mine.reviewId);
      expect(await storedKinds(a)).toEqual([]);
      expect(await storedKinds(b)).toEqual(["decision_sla:r1"]);
    });
    it("queues, sends and strips alert webhooks as the app role", async () => {
      const delivered: WebhookTransportRequest[] = [];
      const asApp = composeReviewsApp(app, config, w.clock, {
        outboundWebhookResolveHostIps: async () => [PUBLIC_IP],
        outboundWebhookTransport: async (request) => {
          delivered.push(request);
          return { status: 200 };
        },
      });
      const id = (
        await asApp.core.createTenant({ host: "shopify", shopKey: "rls-hooks.myshopify.com" })
      ).id;
      await asApp.billing.recordSubscriptionUpdate(id, { planTier: "growth", status: "ACTIVE" });
      await asApp.outboundWebhooks.createEndpoint(
        id,
        { url: "https://hooks-rls.example.com/alerts", topics: ALERT_TOPICS },
        lead,
      );
      const mine = await asApp.core.submitReview(id, reviewInput());
      w.clock.advance(48 * HOUR);
      const [alert] = await asApp.core.sweepModerationAlerts(id);
      expect(await asApp.outboundWebhooks.dispatchDueDeliveries(id)).toMatchObject({
        claimed: 1,
        delivered: 1,
      });
      expect(delivered.map((request) => request.headers["x-archway-event-id"])).toEqual([
        `moderation_alert:${alert?.id}`,
      ]);

      await asApp.core.eraseReview(id, mine.reviewId);
      await asApp.core.finalizeErasure(id, mine.reviewId);
      expect(await deliveries(id)).toMatchObject([
        { status: "delivered", payload: {}, reviewId: null, leased: false },
      ]);
      expect(await storedKinds(id)).toEqual([]);
    });
  });
});
