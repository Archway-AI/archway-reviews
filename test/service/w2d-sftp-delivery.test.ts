import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRetailSyndicationHandler } from "../../src/api/retail-syndication.ts";
import { resolveEntitlements } from "../../src/domain/billing.ts";
import {
  REVIEWS_CONFIG_SCHEMA_ID,
  REVIEWS_CONFIG_SCHEMA_VERSION,
  validateReviewsConfigV1,
} from "../../src/domain/config-v1.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { readCurrentConfigInTx } from "../../src/service/config-limits.ts";
import {
  createRetailSyndicationDeliveryService,
  type SyndicationHttpRequest,
} from "../../src/service/retail-syndication-delivery.ts";
import { createShadowSftpTransport } from "../../src/service/shadow-fence.ts";
import { SftpTransportError, type SftpUploadRequest } from "../../src/service/sftp-transport.ts";
import { createSyndicationFeedService } from "../../src/service/syndication-feed.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { FAKE_PRIVATE_KEY, makeHostKey, sftpTargetInput } from "../support/sftp-host-key.ts";
import { DAY, createWorld, lead, reviewInput, type World } from "../support/world.ts";

const PUBLIC_IP = "93.184.216.34";
const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

let w: World;
beforeAll(async () => {
  w = await createWorld();
});
afterAll(async () => {
  await w.close();
});

function setup(
  options: {
    readonly ips?: readonly string[];
    readonly onResolve?: () => Promise<void>;
    readonly sftp?: (request: SftpUploadRequest) => Promise<void>;
  } = {},
) {
  const sftpRequests: SftpUploadRequest[] = [];
  const httpRequests: SyndicationHttpRequest[] = [];
  const svc = createRetailSyndicationDeliveryService({
    pool: w.pool,
    keyring,
    clock: w.clock,
    syndicationFeed: createSyndicationFeedService({ pool: w.pool, clock: w.clock }),
    resolveHostIps: async () => {
      await options.onResolve?.();
      return options.ips ?? [PUBLIC_IP];
    },
    transportImpl: async (request) => {
      httpRequests.push(request);
      return { status: 200 };
    },
    sftpTransport: async (request) => {
      sftpRequests.push(request);
      await options.sftp?.(request);
    },
  });
  return { svc, sftpRequests, httpRequests };
}

async function publishedReview(tenantId: string, tag: string) {
  const { reviewId } = await w.core.submitReview(
    tenantId,
    reviewInput({
      subject: { kind: "product", productId: "prod-sftp" },
      content: { title: `Title ${tag}`, body: `Review body ${tag} for prod-sftp.`, rating: 5 },
      author: { customerId: `cust-${tag}`, displayName: `Buyer ${tag}`, email: `${tag}@ex.com` },
      order: { orderId: `order-${tag}`, lineItemId: `li-${tag}` },
    }),
  );
  await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${tag}`);
  return reviewId;
}

async function deliveryRow(id: string) {
  const { rows } = await w.pool.query<{
    status: string;
    lastHttpStatus: number | null;
    lastError: string | null;
  }>(
    `select status, last_http_status as "lastHttpStatus", last_error as "lastError"
     from retail_syndication_delivery where id = $1`,
    [id],
  );
  return rows[0];
}

describe("sftp_direct targets", () => {
  it("seals the private key, exposes only the pinned destination and never the key", async () => {
    const { id: tenantId } = await w.tenant();
    const { svc } = setup();
    const input = sftpTargetInput();
    const view = await svc.upsertTarget(tenantId, input);

    expect(view).toMatchObject({
      transport: "sftp_direct",
      endpointUrl: "sftp://sftp.partner.example.com:22/inbound/reviews",
      hasCredential: true,
      sftp: {
        host: "sftp.partner.example.com",
        port: 22,
        username: "archway",
        remotePath: "/inbound/reviews",
        hostKeySha256: input.sftpHostKeySha256,
      },
    });
    const wire = JSON.stringify(await svc.listTargets(tenantId));
    expect(wire).not.toContain("FAKE-TEST-KEY");
    expect(wire).not.toContain(input.sftpHostPublicKey.split(" ")[1] as string);

    const { rows } = await w.pool.query<{
      ciphertext: Buffer;
      sftp_host_public_key: string;
      sftp_port: number;
    }>(
      `select credential_ciphertext as ciphertext, sftp_host_public_key, sftp_port
       from retail_syndication_target where tenant_id = $1`,
      [tenantId],
    );
    expect(rows[0]?.ciphertext.toString("utf8")).not.toContain("FAKE-TEST-KEY");
    expect(rows[0]?.ciphertext.length).toBeGreaterThan(0);
    expect(rows[0]).toMatchObject({ sftp_host_public_key: input.sftpHostPublicKey, sftp_port: 22 });
  });

  it("requires a key to create, and a new key when the host, port, user or host key changes", async () => {
    const { id: tenantId } = await w.tenant();
    const { svc } = setup();
    const { credential: _omit, ...withoutKey } = sftpTargetInput();
    await expect(svc.upsertTarget(tenantId, withoutKey)).rejects.toMatchObject({
      code: "invalid_content",
      detail: { reason: "sftp_private_key_required" },
    });

    const created = await svc.upsertTarget(tenantId, sftpTargetInput());
    const key = makeHostKey();
    const stored = await w.pool.query<{ k: string }>(
      `select sftp_host_public_key as k from retail_syndication_target where tenant_id = $1`,
      [tenantId],
    );
    const { credential: _drop, ...keepKey } = sftpTargetInput({
      sftpHostPublicKey: stored.rows[0]?.k,
      sftpHostKeySha256: created.sftp?.hostKeySha256,
    });

    // A new remote folder alone keeps the stored key.
    expect(
      await svc.upsertTarget(tenantId, { ...keepKey, sftpRemotePath: "/inbound/v2" }),
    ).toMatchObject({ hasCredential: true, sftp: { remotePath: "/inbound/v2" } });

    for (const change of [
      { sftpHost: "other.partner.example.com" },
      { sftpPort: 2222 },
      { sftpUsername: "someone" },
      { sftpHostPublicKey: key.line, sftpHostKeySha256: key.fingerprint },
    ]) {
      await expect(svc.upsertTarget(tenantId, { ...keepKey, ...change })).rejects.toMatchObject({
        detail: { reason: "credential_required_on_endpoint_change" },
      });
    }
    expect(
      await svc.upsertTarget(tenantId, {
        ...keepKey,
        sftpPort: 2222,
        credential: FAKE_PRIVATE_KEY,
      }),
    ).toMatchObject({ sftp: { port: 2222 } });
  });

  it("does not carry an sftp display URL into an https target, or the key to a new endpoint", async () => {
    const { id: tenantId } = await w.tenant();
    const { svc } = setup();
    await svc.upsertTarget(tenantId, sftpTargetInput());
    const https = { partner: "walmart", channel: "retail_syndication", transport: "https_push" };
    await expect(svc.upsertTarget(tenantId, https)).rejects.toMatchObject({
      detail: { reason: "invalid_endpoint_url" },
    });
    const moved = await svc.upsertTarget(tenantId, {
      ...https,
      endpointUrl: "https://partner.example.com/in",
      credential: null,
    });
    expect(moved).toMatchObject({ transport: "https_push", sftp: null, hasCredential: false });
    const { rows } = await w.pool.query(
      `select sftp_host, sftp_host_public_key from retail_syndication_target where tenant_id = $1`,
      [tenantId],
    );
    expect(rows).toEqual([{ sftp_host: null, sftp_host_public_key: null }]);
  });
});

describe("sftp_direct delivery", () => {
  it.each(["shopify", "commerce"] as const)(
    "sends only the corrected %s survivor after an erasure during dispatch authorization",
    async (host) => {
      const { id } = await w.core.createTenant({ host, shopKey: `claim-${host}.example.org` });
      const erased = await publishedReview(id, "erased");
      const kept = await publishedReview(id, "retained");
      const { svc } = setup();
      const target = await svc.upsertTarget(id, sftpTargetInput());
      const queued = await svc.enqueueDelivery(id, target.id, { batchKey: "late-erasure" });
      expect(queued.reviewCount).toBe(2);

      const pool = await reviewsAppPool(w.pool, 1);
      try {
        const events: { stage: string; held: number }[] = [];
        function record(stage: string) {
          events.push({ stage, held: pool.totalCount - pool.idleCount });
        }
        const uploads: string[] = [];
        const dispatcher = createRetailSyndicationDeliveryService({
          pool,
          keyring,
          clock: w.clock,
          // Only the dispatcher's plan check can introduce a change after DNS.
          syndicationFeed: createSyndicationFeedService({ pool, clock: w.clock }),
          async resolveHostIps() {
            record("dns");
            return [PUBLIC_IP];
          },
          async getEntitlementsInTx(_db, tenantId) {
            expect(tenantId).toBe(id);
            if (events.at(-1)?.stage === "dns") {
              await w.core.eraseReview(id, erased);
              await w.core.submitRevision(id, kept, { body: "The base cracked.", rating: 1 });
              await w.decide(id, kept, { action: "publish" }, lead, "correct-retained");
              record("changed");
            }
            return resolveEntitlements({ planTier: "scale", status: "active" });
          },
          async transportImpl() {
            throw new Error("Unexpected HTTP delivery");
          },
          async sftpTransport({ body }) {
            record("sftp");
            uploads.push(body);
          },
        });

        expect(await dispatcher.dispatchDueDeliveries(id)).toMatchObject({
          claimed: 1,
          delivered: 1,
        });
        expect(events).toEqual([
          { stage: "dns", held: 0 },
          { stage: "changed", held: 1 },
          { stage: "sftp", held: 0 },
        ]);
        expect(uploads).toHaveLength(1);
        expect(JSON.parse(uploads[0]!).reviews).toMatchObject([
          { reviewId: kept, text: "The base cracked.", rating: 1 },
        ]);
        expect(uploads[0]).not.toContain(erased);
        expect(uploads[0]).not.toContain("Review body erased");
        expect(uploads[0]).not.toContain("Review body retained");
        const deliveries = await dispatcher.listDeliveries(id);
        expect(deliveries).toContainEqual(
          expect.objectContaining({ id: queued.deliveryId, status: "delivered", reviewCount: 1 }),
        );
        expect(deliveries).toContainEqual(
          expect.objectContaining({ batchKey: `erase:${erased}`, status: "pending", attempts: 0 }),
        );
      } finally {
        await pool.end();
      }
    },
  );

  it("excludes a review erased while the destination is resolving", async () => {
    const { id } = await w.tenant();
    const gone = await publishedReview(id, "withdrawn");
    const kept = await publishedReview(id, "retained");
    const { svc, sftpRequests } = setup({
      onResolve: async () => {
        await w.core.eraseReview(id, gone);
      },
    });
    const target = await svc.upsertTarget(id, sftpTargetInput());
    await svc.enqueueDelivery(id, target.id, { batchKey: "dns-withdrawal" });
    expect(await svc.dispatchDueDeliveries(id)).toMatchObject({ delivered: 1 });
    expect(sftpRequests).toHaveLength(1);
    expect(sftpRequests[0]!.body).toContain(kept);
    expect(sftpRequests[0]!.body).not.toContain(gone);
    expect(sftpRequests[0]!.body).not.toContain("Review body withdrawn");
  });

  it("uploads through the adapter on the pinned IP with the opened key and records no HTTP status", async () => {
    const { id: tenantId } = await w.tenant();
    const reviewId = await publishedReview(tenantId, "ok");
    const { svc, sftpRequests, httpRequests } = setup();
    const input = sftpTargetInput({ sftpPort: 2222 });
    const target = await svc.upsertTarget(tenantId, input);
    const { deliveryId } = await svc.enqueueDelivery(tenantId, target.id, {
      batchKey: "2026-12-24/a:b@c",
    });

    expect(await svc.dispatchDueDeliveries(tenantId)).toEqual({
      claimed: 1,
      delivered: 1,
      retried: 0,
      deadLettered: 0,
    });
    expect(httpRequests).toHaveLength(0);
    expect(sftpRequests).toHaveLength(1);
    const request = sftpRequests[0]!;
    expect(request).toMatchObject({
      hostAlias: "sftp.partner.example.com",
      pinnedIp: PUBLIC_IP,
      port: 2222,
      username: "archway",
      remoteDir: "/inbound/reviews",
      hostPublicKey: input.sftpHostPublicKey,
      privateKey: FAKE_PRIVATE_KEY,
    });
    expect(request.fileName).toMatch(/^walmart-2026-12-24_a_b_c-\d+\.json$/);
    expect(request.body).toContain(reviewId);
    expect(request.timeoutMs).toBeGreaterThan(0);
    expect(await deliveryRow(deliveryId)).toEqual({
      status: "delivered",
      lastHttpStatus: null,
      lastError: null,
    });
  });

  it("refuses a host that now resolves privately, without calling the adapter", async () => {
    const { id: tenantId } = await w.tenant();
    await publishedReview(tenantId, "rebind");
    const { svc, sftpRequests } = setup({ ips: ["10.0.0.7"] });
    const target = await svc.upsertTarget(tenantId, sftpTargetInput());
    const { deliveryId } = await svc.enqueueDelivery(tenantId, target.id, { batchKey: "rebind" });
    expect(await svc.dispatchDueDeliveries(tenantId)).toMatchObject({ retried: 1 });
    expect(sftpRequests).toHaveLength(0);
    expect(await deliveryRow(deliveryId)).toMatchObject({
      status: "failed",
      lastError: "ssrf_rejected:private_ip",
    });
  });

  it("fails closed when the stored key cannot be opened", async () => {
    const { id: tenantId } = await w.tenant();
    await publishedReview(tenantId, "nokey");
    const { svc, sftpRequests } = setup();
    const target = await svc.upsertTarget(tenantId, sftpTargetInput());
    const { deliveryId } = await svc.enqueueDelivery(tenantId, target.id, { batchKey: "nokey" });
    await w.pool.query(`update retail_syndication_target set credential_tag = $2 where id = $1`, [
      target.id,
      Buffer.alloc(16),
    ]);
    expect(await svc.dispatchDueDeliveries(tenantId)).toMatchObject({ retried: 1 });
    expect(sftpRequests).toHaveLength(0);
    expect(await deliveryRow(deliveryId)).toMatchObject({ lastError: "credential_unavailable" });
  });

  it.each([
    [new SftpTransportError("host_key_rejected"), "sftp_host_key_rejected"],
    [new SftpTransportError("auth_failed"), "sftp_auth_failed"],
    [new SftpTransportError("timeout"), "sftp_timeout"],
    [new SftpTransportError("sftp_failed"), "sftp_failed"],
    [new Error("ENOENT /tmp/secret-path"), "sftp_failed"],
  ])("records %s as %s and nothing else", async (error, expected) => {
    const { id: tenantId } = await w.tenant();
    await publishedReview(tenantId, "fail");
    const { svc } = setup({
      sftp: async () => {
        throw error;
      },
    });
    const target = await svc.upsertTarget(tenantId, sftpTargetInput());
    const { deliveryId } = await svc.enqueueDelivery(tenantId, target.id, { batchKey: "fail" });
    expect(await svc.dispatchDueDeliveries(tenantId)).toMatchObject({ retried: 1 });
    expect(await deliveryRow(deliveryId)).toMatchObject({ status: "failed", lastError: expected });
  });
});

describe("sftp shadow transport", () => {
  it("records the destination, size and digest, never the key or the body", async () => {
    const lines: string[] = [];
    const adapter = createShadowSftpTransport({ log: (line) => lines.push(line) });
    const body = '{"secret-review-body":"SENTINEL-BODY"}';
    await adapter({
      hostAlias: "sftp.partner.example.com",
      pinnedIp: PUBLIC_IP,
      port: 2222,
      username: "archway",
      remoteDir: "/inbound/reviews",
      fileName: "walmart-b-1.json",
      hostPublicKey: makeHostKey().line,
      privateKey: FAKE_PRIVATE_KEY,
      body,
      timeoutMs: 1000,
    });
    expect(lines).toHaveLength(1);
    const logged = JSON.parse(lines[0] as string) as Record<string, unknown>;
    expect(logged).toMatchObject({
      action: "retail_syndication_sftp",
      hostAlias: "sftp.partner.example.com",
      port: 2222,
      username: "archway",
      remoteDir: "/inbound/reviews",
      fileName: "walmart-b-1.json",
      bodyBytes: Buffer.byteLength(body),
    });
    expect(logged.bodySha256).toMatch(/^[0-9a-f]{64}$/);
    expect(lines[0]).not.toContain("FAKE-TEST-KEY");
    expect(lines[0]).not.toContain("SENTINEL-BODY");
    expect(lines[0]).not.toContain("ssh-ed25519");
  });
});

describe("config-v1 and sftp_direct targets", () => {
  it("omits them from the exported document", async () => {
    const { id: tenantId } = await w.tenant();
    const { svc } = setup();
    await svc.upsertTarget(tenantId, sftpTargetInput());
    await svc.upsertTarget(tenantId, {
      partner: "target",
      channel: "retail_syndication",
      transport: "https_push",
      endpointUrl: "https://partner.example.com/in",
    });
    const { doc } = await withTenantTransaction(w.pool, tenantId, (db) =>
      readCurrentConfigInTx(db, tenantId, "shopify", { fallbackMissingPolicy: true }),
    );
    expect(doc.resources.retail_syndication_targets.map((t) => t.partner)).toEqual(["target"]);
  });

  it("rejects an sftp_direct target in a config document", () => {
    const result = validateReviewsConfigV1({
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: {
        retail_syndication_targets: [
          {
            partner: "walmart",
            channel: "retail_syndication",
            transport: "sftp_direct",
            endpoint_url: "https://partner.example.com/in",
          },
        ],
      },
    });
    expect(result.valid).toBe(false);
    expect(result.issues).toEqual([
      expect.objectContaining({
        path: "resources.retail_syndication_targets[0].transport",
        code: "INVALID_SYNDICATION_TARGET",
      }),
    ]);
  });
});

async function insertDelivery(
  tenantId: string,
  targetId: string,
  row: {
    readonly status: "pending" | "delivered" | "failed" | "dead_letter";
    readonly ageDays: number;
    readonly reviewCount?: number;
    readonly removal?: boolean;
    readonly deliveredAgeDays?: number;
  },
) {
  const created = new Date(w.clock.now().getTime() - row.ageDays * DAY);
  const delivered =
    row.status === "delivered"
      ? new Date(w.clock.now().getTime() - (row.deliveredAgeDays ?? row.ageDays) * DAY)
      : null;
  await w.pool.query(
    `insert into retail_syndication_delivery (id, tenant_id, target_id, delivery_kind, batch_key,
       removed_review_ids, status, review_count, payload_sha256, payload_bytes, attempts,
       next_attempt_at, created_at, delivered_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 10, 1, $10, $10, $11)`,
    [
      randomUUID(),
      tenantId,
      targetId,
      row.removal ? "removal" : "snapshot",
      `b-${randomUUID()}`,
      row.removal ? [randomUUID()] : null,
      row.status,
      row.reviewCount ?? 0,
      "a".repeat(64),
      created,
      delivered,
    ],
  );
}

describe("syndication analytics", () => {
  it("counts the window, the success rate, the latest sync and the feed pulls", async () => {
    const { id: tenantId } = await w.tenant();
    const { svc } = setup();
    const walmart = await svc.upsertTarget(tenantId, sftpTargetInput());
    const target = await svc.upsertTarget(tenantId, {
      partner: "target",
      channel: "retail_syndication",
      transport: "https_push",
      endpointUrl: "https://partner.example.com/in",
    });
    await svc.upsertTarget(tenantId, {
      partner: "bazaarvoice",
      channel: "retail_syndication",
      transport: "https_push",
      endpointUrl: "https://bv.example.com/in",
    });

    await insertDelivery(tenantId, walmart.id, { status: "delivered", ageDays: 2, reviewCount: 7 });
    await insertDelivery(tenantId, walmart.id, { status: "delivered", ageDays: 1, reviewCount: 9 });
    await insertDelivery(tenantId, walmart.id, { status: "failed", ageDays: 3 });
    await insertDelivery(tenantId, walmart.id, { status: "dead_letter", ageDays: 4 });
    await insertDelivery(tenantId, walmart.id, { status: "pending", ageDays: 0 });
    await insertDelivery(tenantId, walmart.id, { status: "delivered", ageDays: 1, removal: true });
    // Outside a 30-day window, yet it is still the all-time latest sync for `target`.
    await insertDelivery(tenantId, target.id, {
      status: "delivered",
      ageDays: 60,
      reviewCount: 4,
    });
    for (const [ageDays, reviewCount] of [
      [1, 12],
      [5, 10],
      [45, 3],
    ] as const) {
      await w.pool.query(
        `insert into syndication_export_log (tenant_id, channel, review_count, exported_at)
         values ($1, 'google_v2_4', $2, $3)`,
        [tenantId, reviewCount, new Date(w.clock.now().getTime() - ageDays * DAY)],
      );
    }

    const report = await svc.syndicationAnalytics(tenantId);
    expect(report.windowDays).toBe(30);
    expect(report.generatedAt).toEqual(w.clock.now());
    const byPartner = Object.fromEntries(report.partners.map((p) => [p.partner, p]));
    expect(byPartner.walmart).toMatchObject({
      targetId: walmart.id,
      transport: "sftp_direct",
      enabled: true,
      deliveries: { delivered: 3, failed: 1, deadLetter: 1, pending: 1 },
      reviewsSyndicated: 9,
      removalBatchesDelivered: 1,
    });
    expect(byPartner.walmart?.successRate).toBeCloseTo(3 / 5);
    expect(byPartner.walmart?.lastSuccessfulSyncAt).toEqual(
      new Date(w.clock.now().getTime() - DAY),
    );
    expect(byPartner.target).toMatchObject({
      deliveries: { delivered: 0, failed: 0, deadLetter: 0, pending: 0 },
      successRate: null,
      reviewsSyndicated: 4,
      removalBatchesDelivered: 0,
    });
    expect(byPartner.target?.lastSuccessfulSyncAt).toEqual(
      new Date(w.clock.now().getTime() - 60 * DAY),
    );
    expect(byPartner.bazaarvoice).toMatchObject({
      successRate: null,
      reviewsSyndicated: null,
      lastSuccessfulSyncAt: null,
    });

    const google = report.feeds.find((f) => f.channel === "google_v2_4");
    expect(google).toMatchObject({ pullCount: 2, reviewsLastPull: 12 });
    expect(google?.lastPulledAt).toEqual(new Date(w.clock.now().getTime() - DAY));
    expect(report.feeds.find((f) => f.channel === "tiktok_shop")).toEqual({
      channel: "tiktok_shop",
      pullCount: 0,
      reviewsLastPull: null,
      lastPulledAt: null,
    });

    const wide = await svc.syndicationAnalytics(tenantId, { days: 90 });
    expect(wide.feeds.find((f) => f.channel === "google_v2_4")?.pullCount).toBe(3);
    expect(
      Object.fromEntries(wide.partners.map((p) => [p.partner, p])).target?.deliveries.delivered,
    ).toBe(1);
  });

  it("is tenant-scoped", async () => {
    const { id: a } = await w.tenant();
    const { id: b } = await w.tenant();
    const { svc } = setup();
    await svc.upsertTarget(a, sftpTargetInput());
    expect((await svc.syndicationAnalytics(b)).partners).toEqual([]);
  });

  it.each([0, 366, 1.5, Number.NaN])("rejects days=%s", async (days) => {
    const { id: tenantId } = await w.tenant();
    await expect(setup().svc.syndicationAnalytics(tenantId, { days })).rejects.toMatchObject({
      code: "invalid_command",
    });
  });
});

describe("GET /v1/admin/syndication/analytics", () => {
  it("answers the report and validates days strictly", async () => {
    const { id: tenantId } = await w.tenant();
    const { svc } = setup();
    await svc.upsertTarget(tenantId, sftpTargetInput());
    const handler = createRetailSyndicationHandler({
      retailSyndicationDelivery: svc,
      authenticate: async () => ({ tenantId, actor: lead }),
    });
    const get = (query: string) =>
      handler(new Request(`https://reviews.example.org/v1/admin/syndication/analytics${query}`));

    const ok = await get("?days=7");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({
      windowDays: 7,
      partners: [{ partner: "walmart", transport: "sftp_direct" }],
      feeds: expect.any(Array),
    });
    expect(((await (await get("")).json()) as { windowDays: number }).windowDays).toBe(30);

    for (const bad of ["?days=0", "?days=366", "?days=abc", "?days=-1", "?days=1.5", "?days="]) {
      const res = await get(bad);
      expect(res.status, bad).toBe(400);
    }
    const post = await handler(
      new Request("https://reviews.example.org/v1/admin/syndication/analytics", { method: "POST" }),
    );
    expect(post.status).toBe(404);
  });

  it("answers 401 without a session", async () => {
    const { svc } = setup();
    const handler = createRetailSyndicationHandler({
      retailSyndicationDelivery: svc,
      authenticate: async () => null,
    });
    const res = await handler(
      new Request("https://reviews.example.org/v1/admin/syndication/analytics"),
    );
    expect(res.status).toBe(401);
  });
});
