import { createHash } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveEntitlements } from "../../src/domain/billing.ts";
import { derivedKeyring, type Keyring } from "../../src/domain/keyring.ts";
import {
  REMOVAL_WIRE_PREFIX,
  SYNDICATION_RETRY_DELAYS_MS,
  isValidBatchKey,
  signSyndicationPayload,
} from "../../src/domain/retail-syndication-delivery.ts";
import type { CatalogProductMeta } from "../../src/service/catalog-and-media-import.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import {
  DEFAULT_SYNDICATION_TIMEOUT_MS,
  SYNDICATION_DISPATCH_LEASE_MS,
  createRetailSyndicationDeliveryService,
  type SyndicationHttpRequest,
} from "../../src/service/retail-syndication-delivery.ts";
import {
  SHOP_APP_SYNC_MAX_REVIEWS,
  createShopAppSyncService,
  type ShopAppSyncServiceDeps,
} from "../../src/service/shop-app-sync.ts";
import { createSyndicationFeedService } from "../../src/service/syndication-feed.ts";
import { markTenantUninstalled } from "../../src/store/requests.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { ensureManagedShopifyTenant } from "../../src/api/host-oauth.ts";
import { tenantInstall } from "../../src/store/setup-status.ts";
import { reviewsAppPool } from "../support/db.ts";
import { sftpTargetInput } from "../support/sftp-host-key.ts";
import {
  DAY,
  createWorld,
  installTestShop,
  lead,
  reviewInput,
  type World,
} from "../support/world.ts";

const k1 = new Uint8Array(32).fill(7);
const k2 = new Uint8Array(32).fill(9);
const keyringK1 = derivedKeyring({ k1 }, "k1");
const PUBLIC_IP = "93.184.216.34";
const SECRET = "partner-secret-DO-NOT-LEAK-123";

let w: World;
beforeAll(async () => {
  w = await createWorld();
});
afterAll(async () => {
  await w.close();
});

interface Recorder {
  readonly requests: SyndicationHttpRequest[];
  status: number;
  throwError: Error | null;
}

function recorder(status = 200): Recorder {
  return { requests: [], status, throwError: null };
}

function deliveryService(
  rec: Recorder,
  options: {
    readonly keyring?: Keyring;
    readonly pool?: pg.Pool;
    readonly ips?: Readonly<Record<string, readonly string[]>>;
    readonly onRender?: () => Promise<void>;
    readonly onResolve?: () => Promise<void>;
    readonly onPrepared?: () => void;
    readonly onSend?: () => void | Promise<void>;
    readonly maxTickMs?: number;
    readonly removalPageSize?: number;
  } = {},
) {
  const pool = options.pool ?? w.pool;
  const feed = createSyndicationFeedService({ pool, clock: w.clock });
  return createRetailSyndicationDeliveryService({
    pool,
    keyring: options.keyring ?? keyringK1,
    clock: w.clock,
    syndicationFeed: {
      async prepareDeliverySnapshot(tenantId, channel, request) {
        await options.onRender?.();
        const read = await feed.prepareDeliverySnapshot(tenantId, channel, request);
        options.onPrepared?.();
        return read;
      },
    },
    resolveHostIps: async (host) => {
      await options.onResolve?.();
      return options.ips?.[host] ?? [PUBLIC_IP];
    },
    ...(options.maxTickMs === undefined ? {} : { maxTickMs: options.maxTickMs }),
    ...(options.removalPageSize === undefined ? {} : { removalPageSize: options.removalPageSize }),
    transportImpl: async (request) => {
      rec.requests.push(request);
      await options.onSend?.();
      if (rec.throwError) throw rec.throwError;
      return { status: rec.status };
    },
  });
}

async function publishedProductReview(
  tenantId: string,
  productId: string,
  rating: number,
  tag: string,
): Promise<string> {
  const { reviewId } = await w.core.submitReview(
    tenantId,
    reviewInput({
      subject: { kind: "product", productId },
      content: { title: `Title ${tag}`, body: `Review body ${tag} for ${productId}.`, rating },
      author: { customerId: `cust-${tag}`, displayName: `Buyer ${tag}`, email: `${tag}@ex.com` },
      order: { orderId: `order-${tag}`, lineItemId: `li-${tag}` },
    }),
  );
  await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${tag}`);
  return reviewId;
}

async function publishedStoreReview(tenantId: string, rating: number, tag: string) {
  const { reviewId } = await w.core.submitReview(
    tenantId,
    reviewInput({
      subject: { kind: "store" },
      content: { title: `Store ${tag}`, body: `Store review body ${tag}.`, rating },
      author: { customerId: `cust-${tag}`, displayName: `Shopper ${tag}`, email: `${tag}@ex.com` },
      order: { orderId: `order-${tag}`, lineItemId: `li-${tag}` },
    }),
  );
  await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${tag}`);
  return reviewId;
}

async function leasedTargets(tenantId: string) {
  const { rows } = await w.pool.query<{ n: number }>(
    `select count(*)::int as n from retail_syndication_target
     where tenant_id = $1 and dispatch_lease_token is not null`,
    [tenantId],
  );
  return rows[0]?.n;
}

async function deliveryRow(id: string) {
  const { rows } = await w.pool.query(
    `select status, attempts, next_attempt_at as "nextAttemptAt", last_http_status as "lastHttpStatus",
       last_error as "lastError", payload_sha256 as "payloadSha256", review_count as "reviewCount"
     from retail_syndication_delivery where id = $1`,
    [id],
  );
  return rows[0] as {
    status: string;
    attempts: number;
    nextAttemptAt: Date;
    lastHttpStatus: number | null;
    lastError: string | null;
    payloadSha256: string;
    reviewCount: number;
  };
}

describe("retail syndication targets", () => {
  it("refuses to carry a stored credential to another endpoint URL (path or query included) or auth header", async () => {
    const { id: tenantId } = await w.tenant("credential-move.myshopify.com");
    const svc = deliveryService(recorder());
    const kept = {
      partner: "walmart",
      channel: "retail_syndication",
      transport: "https_push",
      endpointUrl: "https://walmart.example.com/reviews",
      authHeaderName: "x-api-key",
    };
    await svc.upsertTarget(tenantId, { ...kept, credential: SECRET });

    expect(await svc.upsertTarget(tenantId, { ...kept })).toMatchObject({ hasCredential: true });

    for (const change of [
      { endpointUrl: "https://walmart.example.com/v2/reviews" },
      { endpointUrl: "https://walmart.example.com/reviews?next=1" },
      { endpointUrl: "https://collector.example.net/reviews" },
      { authHeaderName: "x-forwarded-key" },
    ]) {
      await expect(svc.upsertTarget(tenantId, { ...kept, ...change })).rejects.toMatchObject({
        code: "invalid_content",
        detail: { reason: "credential_required_on_endpoint_change" },
      });
    }
    const { rows } = await w.pool.query(
      `select endpoint_url, auth_header_name from retail_syndication_target where tenant_id = $1`,
      [tenantId],
    );
    expect(rows).toEqual([
      { endpoint_url: "https://walmart.example.com/reviews", auth_header_name: "x-api-key" },
    ]);

    const moved = { ...kept, endpointUrl: "https://collector.example.net/reviews" };
    expect(await svc.upsertTarget(tenantId, { ...moved, credential: null })).toMatchObject({
      hasCredential: false,
    });
    expect(
      await svc.upsertTarget(tenantId, { ...moved, authHeaderName: "x-forwarded-key" }),
    ).toMatchObject({ hasCredential: false, authHeaderName: "x-forwarded-key" });
    expect(
      await svc.upsertTarget(tenantId, { ...kept, credential: "a-new-partner-credential-1" }),
    ).toMatchObject({ hasCredential: true });
  });

  it("seals credentials, redacts views, rotates keys and fails closed on AAD tampering", async () => {
    const { id: tenantId } = await w.tenant("targets.myshopify.com");
    const rec = recorder();
    const svc = deliveryService(rec);

    const view = await svc.upsertTarget(tenantId, {
      partner: "walmart",
      channel: "retail_syndication",
      transport: "https_push",
      endpointUrl: "https://walmart.example.com/reviews?sig=presigned-secret",
      partnerAccountId: "seller-1",
      credential: SECRET,
    });
    expect(view).toMatchObject({
      partner: "walmart",
      hasCredential: true,
      authHeaderName: "authorization",
      endpointUrl: "https://walmart.example.com/reviews?[redacted]",
      enabled: true,
    });
    expect(JSON.stringify(view)).not.toContain(SECRET);
    expect(JSON.stringify(view)).not.toContain("presigned-secret");

    const { rows: raw } = await w.pool.query(
      `select key_id, credential_ciphertext, credential_iv, credential_tag
       from retail_syndication_target where id = $1`,
      [view.id],
    );
    expect(raw[0].key_id).toBe("k1");
    expect(raw[0].credential_iv).toHaveLength(12);
    expect(raw[0].credential_tag).toHaveLength(16);
    expect(Buffer.from(raw[0].credential_ciphertext).includes(Buffer.from(SECRET))).toBe(false);

    const again = await svc.upsertTarget(tenantId, {
      partner: "walmart",
      channel: "retail_syndication",
      transport: "signed_put",
      endpointUrl: "https://walmart.example.com/reviews?sig=presigned-secret",
    });
    expect(again).toMatchObject({ id: view.id, hasCredential: true, transport: "signed_put" });
    expect(await svc.listTargets(tenantId)).toHaveLength(1);

    await expect(
      svc.upsertTarget(tenantId, {
        partner: "walmart",
        channel: "retail_syndication",
        transport: "https_push",
        endpointUrl: "https://169.254.169.254/latest",
      }),
    ).rejects.toMatchObject({ code: "invalid_content" });
    await expect(
      svc.upsertTarget(tenantId, { partner: "amazon", channel: "x", transport: "y" }),
    ).rejects.toMatchObject({ code: "invalid_content" });

    await publishedProductReview(tenantId, "prod-rot", 2, "rot-1");
    const rotated = derivedKeyring({ k1, k2 }, "k2");
    const rotatedSvc = deliveryService(rec, { keyring: rotated });
    const first = await rotatedSvc.enqueueDelivery(tenantId, view.id, { batchKey: "rot-1" });
    expect(await rotatedSvc.dispatchDueDeliveries(tenantId)).toMatchObject({ delivered: 1 });
    expect(rec.requests.at(-1)!.headers.authorization).toBe(SECRET);
    expect(rec.requests.at(-1)!.method).toBe("PUT");
    expect((await deliveryRow(first.deliveryId)).status).toBe("delivered");

    await rotatedSvc.upsertTarget(tenantId, {
      partner: "walmart",
      channel: "retail_syndication",
      transport: "https_push",
      endpointUrl: "https://walmart.example.com/v2",
      credential: `${SECRET}-v2`,
    });
    const { rows: afterRotate } = await w.pool.query(
      "select key_id from retail_syndication_target where id = $1",
      [view.id],
    );
    expect(afterRotate[0].key_id).toBe("k2");
    await rotatedSvc.enqueueDelivery(tenantId, view.id, { batchKey: "rot-2" });
    await rotatedSvc.dispatchDueDeliveries(tenantId);
    expect(rec.requests.at(-1)!.headers.authorization).toBe(`${SECRET}-v2`);

    const other = await svc.upsertTarget(tenantId, {
      partner: "target",
      channel: "retail_syndication",
      transport: "https_push",
      endpointUrl: "https://target.example.com/in",
      credential: "target-secret",
    });
    await w.pool.query(
      `update retail_syndication_target t set key_id = s.key_id,
         credential_ciphertext = s.credential_ciphertext, credential_iv = s.credential_iv,
         credential_tag = s.credential_tag
       from retail_syndication_target s where t.id = $1 and s.id = $2`,
      [other.id, view.id],
    );
    const sent = rec.requests.length;
    const tampered = await rotatedSvc.enqueueDelivery(tenantId, other.id, { batchKey: "aad" });
    expect(await rotatedSvc.dispatchDueDeliveries(tenantId)).toMatchObject({ retried: 1 });
    expect(rec.requests.length).toBe(sent);
    expect(await deliveryRow(tampered.deliveryId)).toMatchObject({
      status: "failed",
      lastError: "credential_unavailable",
    });

    expect(
      await svc.disableTarget(tenantId, other.id, { expectedUpdatedAt: other.updatedAt }),
    ).toMatchObject({ enabled: false });
    await expect(
      svc.enqueueDelivery(tenantId, other.id, { batchKey: "after-disable" }),
    ).rejects.toMatchObject({ code: "invalid_command" });
    await expect(
      svc.disableTarget(tenantId, "00000000-0000-4000-8000-000000000000", {
        expectedUpdatedAt: other.updatedAt,
      }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("refuses to disable without a valid expectedUpdatedAt", async () => {
    const { id: tenantId } = await w.tenant("disable-unversioned.myshopify.com");
    const svc = deliveryService(recorder());
    const target = await bazaarvoiceTarget(svc, tenantId);
    for (const options of [undefined, {}, { expectedUpdatedAt: new Date("nope") }]) {
      await expect(
        (svc.disableTarget as (...args: unknown[]) => Promise<unknown>)(
          tenantId,
          target.id,
          options,
        ),
      ).rejects.toMatchObject({ code: "invalid_command", detail: { field: "expectedUpdatedAt" } });
    }
    expect((await svc.listTargets(tenantId))[0]?.enabled).toBe(true);
    await expect(
      svc.disableTarget(tenantId, target.id, { expectedUpdatedAt: new Date(0) }),
    ).rejects.toMatchObject({ code: "stale_revision" });
  });

  it("is FORCE RLS on both tables and invisible to NOBYPASSRLS reviews_app without app.tenant_id", async () => {
    const { id: tenantA } = await w.tenant("rls-a.myshopify.com");
    const { id: tenantB } = await w.tenant("rls-b.myshopify.com");
    const rec = recorder();
    const svc = deliveryService(rec);
    await publishedProductReview(tenantA, "prod-rls", 4, "rls-a");
    const targetA = await svc.upsertTarget(tenantA, {
      partner: "bazaarvoice",
      channel: "retail_syndication",
      transport: "https_push",
      endpointUrl: "https://bv.example.com/in",
    });
    await svc.enqueueDelivery(tenantA, targetA.id, { batchKey: "rls" });
    await svc.upsertTarget(tenantB, {
      partner: "bazaarvoice",
      channel: "retail_syndication",
      transport: "https_push",
      endpointUrl: "https://bv.example.com/in",
    });

    const role = "reviews_app";
    const admin = await w.pool.connect();
    try {
      await admin.query(`
        do $$
        begin
          if not exists (select 1 from pg_roles where rolname = '${role}') then
            create role ${role} nosuperuser nocreatedb nocreaterole nobypassrls;
          end if;
        exception when duplicate_object then null;
        end $$;
      `);
      await admin.query(`grant usage on schema public to ${role}`);
      await admin.query(
        `grant select, insert, update, delete
         on public.retail_syndication_target, public.retail_syndication_delivery to ${role}`,
      );
      const { rows: roleRows } = await admin.query(
        "select rolbypassrls, rolsuper from pg_roles where rolname = $1",
        [role],
      );
      expect(roleRows[0]).toEqual({ rolbypassrls: false, rolsuper: false });
      const { rows: rls } = await admin.query(
        `select relname, relrowsecurity, relforcerowsecurity from pg_class
         where relnamespace = 'public'::regnamespace
           and relname in ('retail_syndication_target', 'retail_syndication_delivery')
         order by relname`,
      );
      expect(rls).toEqual([
        {
          relname: "retail_syndication_delivery",
          relrowsecurity: true,
          relforcerowsecurity: true,
        },
        { relname: "retail_syndication_target", relrowsecurity: true, relforcerowsecurity: true },
      ]);
    } finally {
      admin.release();
    }

    const restricted = new pg.Pool({
      connectionString: w.pool.options.connectionString,
      options: `-c role=${role}`,
      max: 2,
    });
    try {
      for (const table of ["retail_syndication_target", "retail_syndication_delivery"]) {
        const { rows } = await restricted.query(`select count(*)::int as n from public.${table}`);
        expect(rows[0].n).toBe(0);
      }
      const client = await restricted.connect();
      try {
        await client.query("begin");
        await client.query("select set_config('app.tenant_id', $1, true)", [tenantA]);
        const { rows: targets } = await client.query(
          "select tenant_id from public.retail_syndication_target",
        );
        expect(targets).toEqual([{ tenant_id: tenantA }]);
        const { rows: deliveries } = await client.query(
          "select tenant_id from public.retail_syndication_delivery",
        );
        expect(deliveries).toEqual([{ tenant_id: tenantA }]);
        await client.query("savepoint s");
        await expect(
          client.query("update public.retail_syndication_target set tenant_id = $1", [tenantB]),
        ).rejects.toMatchObject({ code: "42501" });
        await client.query("rollback to savepoint s");
        await client.query("commit");
      } finally {
        client.release();
      }

      const appSvc = createRetailSyndicationDeliveryService({
        pool: restricted,
        keyring: keyringK1,
        clock: w.clock,
        syndicationFeed: createSyndicationFeedService({ pool: restricted, clock: w.clock }),
      });
      expect((await appSvc.listTargets(tenantA)).map((t) => t.id)).toEqual([targetA.id]);
      expect(await appSvc.listDeliveries(tenantA)).toHaveLength(1);
      expect(await appSvc.listDeliveries(tenantB)).toHaveLength(0);
    } finally {
      await restricted.end();
    }
  });
});

describe("retail syndication delivery", () => {
  it("enqueues idempotently, dispatches signed payloads with low stars, and re-renders on retry", async () => {
    const { id: tenantId } = await w.tenant("deliver.myshopify.com");
    const lowStar = await publishedProductReview(tenantId, "prod-d", 1, "d-1");
    const highStar = await publishedProductReview(tenantId, "prod-d", 5, "d-5");
    const rec = recorder(202);
    const svc = deliveryService(rec);
    const target = await svc.upsertTarget(tenantId, {
      partner: "powerreviews",
      channel: "retail_syndication",
      transport: "https_push",
      endpointUrl: "https://pr.example.com/ingest",
      authHeaderName: "x-api-key",
      credential: SECRET,
    });

    const first = await svc.enqueueDelivery(tenantId, target.id, { batchKey: "2026-12-01" });
    expect(first).toMatchObject({ duplicate: false, reviewCount: 2 });
    expect(first.payloadSha256).toMatch(/^[0-9a-f]{64}$/);
    const again = await svc.enqueueDelivery(tenantId, target.id, { batchKey: "2026-12-01" });
    expect(again).toEqual({ ...first, duplicate: true });
    await expect(
      svc.enqueueDelivery(tenantId, target.id, { batchKey: "bad key\n" }),
    ).rejects.toMatchObject({ code: "invalid_command" });

    expect(await svc.dispatchDueDeliveries(tenantId)).toEqual({
      claimed: 1,
      delivered: 1,
      retried: 0,
      deadLettered: 0,
    });
    const req = rec.requests[0]!;
    expect(req.method).toBe("POST");
    expect(req.pinnedIp).toBe(PUBLIC_IP);
    expect(req.body).toContain(`<review id="${lowStar}">`);
    expect(req.body).toContain(`<review id="${highStar}">`);
    expect(req.headers["x-api-key"]).toBe(SECRET);
    expect(req.headers["x-archway-batch-key"]).toBe("2026-12-01");
    expect(req.headers["x-archway-payload-sha256"]).toBe(
      createHash("sha256").update(req.body).digest("hex"),
    );
    const ts = Number(req.headers["x-archway-syndication-timestamp"]);
    expect(req.headers["x-archway-signature"]).toBe(signSyndicationPayload(SECRET, ts, req.body));
    expect(await deliveryRow(first.deliveryId)).toMatchObject({
      status: "delivered",
      attempts: 1,
      lastHttpStatus: 202,
      lastError: null,
    });
    expect(await svc.dispatchDueDeliveries(tenantId)).toMatchObject({ claimed: 0 });

    const second = await svc.enqueueDelivery(tenantId, target.id, { batchKey: "2026-12-02" });
    expect(second.reviewCount).toBe(2);
    await w.core.eraseReview(tenantId, lowStar);
    expect(await svc.dispatchDueDeliveries(tenantId)).toMatchObject({ claimed: 1, delivered: 1 });
    expect(rec.requests[1]?.headers["x-archway-batch-key"]).toBe(`removal#erase:${lowStar}`);
    expect(await svc.dispatchDueDeliveries(tenantId)).toMatchObject({ claimed: 1, delivered: 1 });
    expect(rec.requests[2]?.headers["x-archway-batch-key"]).toBe("2026-12-02");
    for (const request of rec.requests.slice(1)) {
      expect(request.body).not.toContain(lowStar);
      expect(request.body).toContain(highStar);
    }
    expect(await deliveryRow(second.deliveryId)).toMatchObject({
      status: "delivered",
      reviewCount: 1,
    });

    expect(
      (await svc.listDeliveries(tenantId, { targetId: target.id })).map((d) => d.batchKey),
    ).toEqual(expect.arrayContaining(["2026-12-01", "2026-12-02"]));
  });

  it("stops starting deliveries once the tenant's tick budget is spent and hands the rest back at once", async () => {
    const { id: tenantId } = await w.tenant("budget.myshopify.com");
    await publishedProductReview(tenantId, "prod-b", 4, "b-4");
    const rec = recorder();
    let slowSends = 1;
    const svc = deliveryService(rec, {
      maxTickMs: 5_000,
      onSend: () => {
        if (slowSends-- > 0) w.clock.advance(6_000);
      },
    });
    const ids: string[] = [];
    for (const partner of ["powerreviews", "walmart", "target"]) {
      const target = await svc.upsertTarget(tenantId, {
        partner,
        channel: "retail_syndication",
        transport: "https_push",
        endpointUrl: `https://${partner}.example.com/ingest`,
      });
      ids.push((await svc.enqueueDelivery(tenantId, target.id, { batchKey: "budget" })).deliveryId);
    }

    expect(await svc.dispatchDueDeliveries(tenantId)).toEqual({
      claimed: 3,
      delivered: 1,
      retried: 0,
      deadLettered: 0,
    });
    expect(rec.requests).toHaveLength(1);
    const rows = await Promise.all(ids.map(deliveryRow));
    const waiting = rows.filter((row) => row.status === "pending");
    expect(waiting).toHaveLength(2);
    for (const row of waiting) {
      expect(row.attempts).toBe(0);
      expect(row.nextAttemptAt).toEqual(w.clock.now());
    }
    expect(await leasedTargets(tenantId)).toBe(0);

    expect(await svc.dispatchDueDeliveries(tenantId)).toEqual({
      claimed: 2,
      delivered: 2,
      retried: 0,
      deadLettered: 0,
    });
    expect(rec.requests).toHaveLength(3);
  });

  it("backs off on the schedule, dead-letters after six attempts and never stores the credential", async () => {
    const { id: tenantId } = await w.tenant("retry.myshopify.com");
    await publishedProductReview(tenantId, "prod-r", 3, "r-3");
    const rec = recorder(503);
    const svc = deliveryService(rec);
    const target = await svc.upsertTarget(tenantId, {
      partner: "target",
      channel: "retail_syndication",
      transport: "sftp_manifest",
      endpointUrl: "https://handoff.example.com/manifest",
      credential: SECRET,
    });
    const { deliveryId } = await svc.enqueueDelivery(tenantId, target.id, { batchKey: "retry" });

    for (let attempt = 1; attempt <= 5; attempt++) {
      const started = w.clock.now();
      expect(await svc.dispatchDueDeliveries(tenantId)).toMatchObject({ claimed: 1, retried: 1 });
      const row = await deliveryRow(deliveryId);
      expect(row).toMatchObject({
        status: "failed",
        attempts: attempt,
        lastHttpStatus: 503,
        lastError: "http_503",
      });
      expect(row.nextAttemptAt.getTime()).toBe(
        started.getTime() + SYNDICATION_RETRY_DELAYS_MS[attempt - 1]!,
      );
      expect(await svc.dispatchDueDeliveries(tenantId)).toMatchObject({ claimed: 0 });
      w.clock.advance(SYNDICATION_RETRY_DELAYS_MS[attempt - 1]!);
    }
    expect(await svc.dispatchDueDeliveries(tenantId)).toMatchObject({
      claimed: 1,
      deadLettered: 1,
    });
    expect(await deliveryRow(deliveryId)).toMatchObject({ status: "dead_letter", attempts: 6 });
    w.clock.advance(DAY);
    expect(await svc.dispatchDueDeliveries(tenantId)).toMatchObject({ claimed: 0 });

    const manifest = JSON.parse(rec.requests[0]!.body) as Record<string, unknown>;
    expect(manifest).toMatchObject({ partner: "target", batch_key: "retry", review_count: 1 });

    rec.throwError = new Error(`connect failed for ${SECRET}`);
    const leaky = await svc.enqueueDelivery(tenantId, target.id, { batchKey: "leaky" });
    await svc.dispatchDueDeliveries(tenantId);
    expect(await deliveryRow(leaky.deliveryId)).toMatchObject({ lastError: "network_error" });

    const { rows } = await w.pool.query(
      "select coalesce(string_agg(last_error, '|'), '') as errors from retail_syndication_delivery where tenant_id = $1",
      [tenantId],
    );
    expect(rows[0].errors).not.toContain(SECRET);
  });

  it("re-checks SSRF at dispatch: a host that now resolves privately is refused unsent", async () => {
    const { id: tenantId } = await w.tenant("ssrf.myshopify.com");
    await publishedProductReview(tenantId, "prod-s", 4, "s-4");
    const rec = recorder();
    const svc = deliveryService(rec, { ips: { "rebind.example.com": ["10.0.0.7"] } });
    const target = await svc.upsertTarget(tenantId, {
      partner: "bazaarvoice",
      channel: "retail_syndication",
      transport: "https_push",
      endpointUrl: "https://rebind.example.com/in",
    });
    const { deliveryId } = await svc.enqueueDelivery(tenantId, target.id, { batchKey: "ssrf" });
    expect(await svc.dispatchDueDeliveries(tenantId)).toMatchObject({ retried: 1 });
    expect(rec.requests).toHaveLength(0);
    expect(await deliveryRow(deliveryId)).toMatchObject({
      status: "failed",
      lastError: "ssrf_rejected:private_ip",
    });
  });

  it.each(["render", "dns"] as const)(
    "does not send when another dispatcher takes the lease during %s",
    async (stage) => {
      const { id: tenantId } = await w.tenant(`lease-${stage}.myshopify.com`);
      await publishedProductReview(tenantId, "prod-l", 4, `l-${stage}`);
      const rec = recorder();
      const setup = deliveryService(rec);
      const target = await setup.upsertTarget(tenantId, {
        partner: "powerreviews",
        channel: "retail_syndication",
        transport: "https_push",
        endpointUrl: "https://pr.example.com/ingest",
        credential: SECRET,
      });
      const { deliveryId } = await setup.enqueueDelivery(tenantId, target.id, {
        batchKey: `lease-${stage}`,
      });

      const stolenUntil = new Date(w.clock.now().getTime() + 7 * DAY);
      const steal = async () => {
        await w.pool.query(
          `update retail_syndication_delivery set next_attempt_at = $2 where id = $1`,
          [deliveryId, stolenUntil],
        );
      };
      const dispatcher = deliveryService(
        rec,
        stage === "render" ? { onRender: steal } : { onResolve: steal },
      );

      expect(await dispatcher.dispatchDueDeliveries(tenantId)).toEqual({
        claimed: 1,
        delivered: 0,
        retried: 0,
        deadLettered: 0,
      });
      expect(rec.requests).toHaveLength(0);
      expect(await deliveryRow(deliveryId)).toMatchObject({
        status: "pending",
        attempts: 0,
        lastError: null,
        nextAttemptAt: stolenUntil,
      });
    },
  );

  it("evaluates Google Seller Ratings over published store reviews in the last 365 days", async () => {
    const { id: tenantId } = await w.tenant("gsr.myshopify.com");
    const stale = await publishedStoreReview(tenantId, 5, "gsr-old");
    w.clock.advance(400 * DAY);
    const one = await publishedStoreReview(tenantId, 1, "gsr-1");
    const two = await publishedStoreReview(tenantId, 2, "gsr-2");
    await publishedProductReview(tenantId, "prod-gsr", 5, "gsr-p");

    const rec = recorder();
    const svc = deliveryService(rec);
    expect(await svc.evaluateGoogleSellerRatings(tenantId)).toEqual({
      eligible: false,
      reviewCount12m: 2,
      averageRating: 1.5,
      issues: ["insufficient_reviews:2<100", "average_rating_below_minimum:1.5<3.5"],
    });

    const target = await svc.upsertTarget(tenantId, {
      partner: "google_seller_ratings",
      channel: "google_v2_4",
      transport: "https_push",
      endpointUrl: "https://gsr.example.com/in",
    });
    expect(await svc.enqueueDelivery(tenantId, target.id, { batchKey: "gsr" })).toMatchObject({
      reviewCount: 2,
    });
    await svc.dispatchDueDeliveries(tenantId);
    const body = JSON.parse(rec.requests[0]!.body) as {
      merchant: { domain: string };
      reviews: { reviewId: string }[];
    };
    expect(body.merchant.domain).toBe("gsr.myshopify.com");
    expect(body.reviews.map((r) => r.reviewId).toSorted()).toEqual([one, two].toSorted());
    expect(body.reviews.map((r) => r.reviewId)).not.toContain(stale);
  });
});

function shopAppRow(id: string, productId: string) {
  return {
    id,
    productId,
    rating: 4,
    body: `Shop App body for ${id}.`,
    createdAt: new Date(w.clock.now().getTime() - DAY).toISOString(),
    verifiedPurchase: false,
  };
}

async function bazaarvoiceTarget(svc: ReturnType<typeof deliveryService>, tenantId: string) {
  return svc.upsertTarget(tenantId, {
    partner: "bazaarvoice",
    channel: "retail_syndication",
    transport: "https_push",
    endpointUrl: "https://bv.example.com/ingest",
    credential: SECRET,
  });
}

async function settleOutbox(tenantId: string) {
  const open = await w.core.outbox(tenantId, { open: true });
  await w.core.markOutboxDone(
    tenantId,
    open.map((job) => job.id),
  );
}

async function batchKeys(tenantId: string) {
  const { rows } = await w.pool.query<{ batchKey: string; status: string }>(
    `select batch_key as "batchKey", status from retail_syndication_delivery
     where tenant_id = $1 order by batch_key`,
    [tenantId],
  );
  return rows;
}

function deferred() {
  const gate: { open?: () => void } = {};
  const promise = new Promise<void>((resolve) => {
    gate.open = resolve;
  });
  return { promise, resolve: () => gate.open?.() };
}

async function uninstall(tenantId: string) {
  await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
    tenantId,
    w.clock.now(),
  ]);
}

async function targetCount(tenantId: string) {
  const { rowCount } = await w.pool.query(
    "select 1 from retail_syndication_target where tenant_id = $1",
    [tenantId],
  );
  return rowCount;
}

function batchKeyOf(request: SyndicationHttpRequest | undefined) {
  return request?.headers["x-archway-batch-key"];
}

function hookedPool(hook: () => Promise<void>): pg.Pool {
  const pool: pg.Pool = Object.create(w.pool);
  pool.connect = async () => {
    await hook();
    return w.pool.connect();
  };
  return pool;
}

async function removalRows(tenantId: string) {
  const { rows } = await w.pool.query<{ partner: string; batchKey: string; removed: string[] }>(
    `select t.partner, d.batch_key as "batchKey", d.removed_review_ids as removed
     from retail_syndication_delivery d
     join retail_syndication_target t on t.id = d.target_id
     where d.tenant_id = $1 and d.delivery_kind = 'removal'
     order by t.partner, d.batch_key`,
    [tenantId],
  );
  return rows;
}

function pushTarget(
  svc: ReturnType<typeof deliveryService>,
  tenantId: string,
  partner: "walmart" | "powerreviews" | "google_seller_ratings" | "bazaarvoice",
) {
  return svc.upsertTarget(tenantId, {
    partner,
    channel: partner === "google_seller_ratings" ? "google_v2_4" : "retail_syndication",
    transport: "https_push",
    endpointUrl: `https://${partner.replaceAll("_", "-")}.example.com/ingest`,
  });
}

function removedIds(body: string) {
  return [...body.matchAll(/<Review id="([^"]+)" removed="true" \/>/g)].map((match) => match[1]);
}

const catalogMug = (productId: string, handle: string, gtin: string): CatalogProductMeta => ({
  productId,
  title: `Mug ${handle}`,
  handle,
  productUrl: `https://store.example.com/products/${handle}`,
  sku: `SKU-${handle}`,
  gtin,
  brand: null,
  mpn: null,
});

const powerReviewsRows = (xml: string) => xml.match(/<review id="[^"]+">[\s\S]*?<\/review>/g) ?? [];

function deliveryWithPlan(
  rec: Recorder,
  status: () => "active" | "cancelled",
  onLookup: (stage: "catalog" | "dns", ids?: readonly string[]) => Promise<void>,
  products: readonly CatalogProductMeta[] = [],
) {
  const shared = {
    pool: w.pool,
    clock: w.clock,
    getEntitlements: async () => resolveEntitlements({ planTier: "scale", status: status() }),
  };
  const catalogErrors: unknown[] = [];
  const syndicationFeed = createSyndicationFeedService({
    ...shared,
    catalog: {
      async resolveProducts(_tenantId, ids) {
        await onLookup("catalog", ids);
        return new Map(
          products.filter((p) => ids.includes(p.productId)).map((p) => [p.productId, p] as const),
        );
      },
    },
    onCatalogError: (error) => catalogErrors.push(error),
  });
  const service = createRetailSyndicationDeliveryService({
    ...shared,
    syndicationFeed,
    keyring: keyringK1,
    async resolveHostIps() {
      await onLookup("dns");
      return [PUBLIC_IP];
    },
    async transportImpl(request) {
      rec.requests.push(request);
      return { status: rec.status };
    },
  });
  return { service, catalogErrors };
}

describe.each(["shopify", "commerce"] as const)("final dispatch on %s", (host) => {
  let pool: pg.Pool;
  beforeAll(async () => {
    pool = await reviewsAppPool(w.pool, 2);
  });
  afterAll(async () => {
    await pool.end();
  });

  it.each(["powerreviews", "google_seller_ratings", "walmart", "bazaarvoice"] as const)(
    "sends a correction and excludes an erasure committed during the final %s plan check",
    async (partner) => {
      const { id } = await w.core.createTenant({
        host,
        shopKey: `claim-${host}-${partner.replaceAll("_", "-")}.example.org`,
      });
      const publish = (tag: string) =>
        partner === "google_seller_ratings"
          ? publishedStoreReview(id, 5, tag)
          : publishedProductReview(id, "111", 5, tag);
      const kept = await publish("claim-kept");
      const gone = await publish("claim-gone");
      const setup = deliveryService(recorder());
      const target =
        partner === "walmart"
          ? await setup.upsertTarget(id, sftpTargetInput())
          : await pushTarget(setup, id, partner);
      const queued = await setup.enqueueDelivery(id, target.id, { batchKey: "claim" });
      expect(queued.reviewCount).toBe(2);

      const correction = "The handle broke after two days.";
      const plan = resolveEntitlements({ planTier: "scale", status: "active" });
      let resolved = false;
      let changed = false;
      const sent: { transport: string; body: string; held: number }[] = [];
      const capture = (transport: string, body: string) =>
        sent.push({ transport, body, held: pool.totalCount - pool.idleCount });
      const dispatcher = createRetailSyndicationDeliveryService({
        pool,
        clock: w.clock,
        keyring: keyringK1,
        syndicationFeed: createSyndicationFeedService({ pool, clock: w.clock }),
        getEntitlements: async () => plan,
        async getEntitlementsInTx() {
          // Commit on a separate connection while the dispatcher's plan check is pending.
          if (resolved && !changed) {
            await w.core.submitRevision(id, kept, { body: correction, rating: 1 });
            await w.decide(id, kept, { action: "publish" }, lead, "claim-correction");
            await w.core.eraseReview(id, gone);
            changed = true;
          }
          return plan;
        },
        async resolveHostIps() {
          resolved = true;
          return [PUBLIC_IP];
        },
        async transportImpl({ body }) {
          capture("https", body);
          return { status: 200 };
        },
        async sftpTransport({ body }) {
          capture("sftp", body);
        },
      });

      expect(await dispatcher.dispatchDueDeliveries(id)).toMatchObject({
        claimed: 1,
        delivered: 1,
      });
      expect(changed).toBe(true);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        transport: partner === "walmart" ? "sftp" : "https",
        held: 0,
      });
      const { body } = sent[0]!;
      expect(body).toContain(kept);
      expect(body).toContain(correction);
      if (partner === "powerreviews") expect(body).toContain('<rating min="1" max="5">1</rating>');
      else if (partner === "bazaarvoice") {
        expect(body).toContain(`<Review id="${kept}" removed="false">`);
        expect(body).toContain("<Rating>1</Rating>");
      } else {
        expect(JSON.parse(body)).toMatchObject({ reviews: [{ reviewId: kept, rating: 1 }] });
        if (partner === "google_seller_ratings")
          expect(JSON.parse(body).summary).toEqual({
            reviewCount: 1,
            averageRating: 1,
            ratingHistogram: { 1: 1, 2: 0, 3: 0, 4: 0, 5: 0 },
          });
      }
      expect(body).not.toContain("body claim-kept");
      expect(body).not.toContain(gone);
      expect(body).not.toContain("claim-gone");
      expect(await deliveryRow(queued.deliveryId)).toMatchObject({
        status: "delivered",
        attempts: 1,
        reviewCount: 1,
        payloadSha256: createHash("sha256").update(body).digest("hex"),
      });
      expect(await batchKeys(id)).toEqual([
        { batchKey: "claim", status: "delivered" },
        { batchKey: `erase:${gone}`, status: "pending" },
      ]);
      expect(await dispatcher.dispatchDueDeliveries(id)).toMatchObject({
        claimed: 1,
        delivered: 1,
      });
      expect(sent).toHaveLength(2);
      expect(sent[1]?.held).toBe(0);
      const removal = sent[1]!.body;
      expect(removal).toContain(correction);
      expect(removal).not.toContain("claim-gone");
      if (partner === "powerreviews") expect(removal).not.toContain(gone);
      else if (partner === "bazaarvoice") expect(removedIds(removal)).toEqual([gone]);
      else expect(JSON.parse(removal).removedReviewIds).toEqual([gone]);
      expect(await dispatcher.dispatchDueDeliveries(id)).toMatchObject({ claimed: 0 });
    },
  );

  it.each(["cancelled", "dns", "transaction", "unavailable"] as const)(
    "limits ID-based removals to markers when the plan changes at %s",
    async (stage) => {
      const { id } = await w.core.createTenant({
        host,
        shopKey: `markers-${host}-${stage}.example.org`,
      });
      const erasedStore = await publishedStoreReview(id, 1, "erased-store");
      const erasedProduct = await publishedProductReview(id, "111", 1, "erased-product");
      const setup = deliveryService(recorder());
      const partners = ["google_seller_ratings", "bazaarvoice", "walmart"] as const;
      for (const partner of partners) await pushTarget(setup, id, partner);
      await w.core.eraseReview(id, erasedProduct);
      await w.core.eraseReview(id, erasedStore);
      const store = await publishedStoreReview(id, 5, "later-store");
      const product = await publishedProductReview(id, "111", 5, "later-product");
      const active = resolveEntitlements({ planTier: "scale", status: "active" });
      const cancelled = resolveEntitlements({ planTier: "scale", status: "cancelled" });
      const sent: SyndicationHttpRequest[] = [];
      const errors: unknown[] = [];
      let resolved = false;
      const dispatcher = createRetailSyndicationDeliveryService({
        pool,
        clock: w.clock,
        keyring: keyringK1,
        syndicationFeed: createSyndicationFeedService({ pool, clock: w.clock }),
        getEntitlements: async () =>
          stage === "cancelled" || (stage === "dns" && resolved) ? cancelled : active,
        ...(stage === "transaction" || stage === "unavailable"
          ? {
              async getEntitlementsInTx(db: pg.PoolClient) {
                if (stage === "unavailable") await db.query("select 1/0");
                return cancelled;
              },
            }
          : {}),
        onEntitlementsError: (error) => errors.push(error),
        async resolveHostIps() {
          resolved = true;
          return [PUBLIC_IP];
        },
        async transportImpl(request) {
          sent.push(request);
          return { status: 200 };
        },
      });
      expect(await dispatcher.dispatchDueDeliveries(id)).toEqual({
        claimed: 3,
        delivered: 3,
        retried: 0,
        deadLettered: 0,
      });
      expect(sent).toHaveLength(3);
      for (const partner of partners) {
        const req = sent.find(
          (r) => r.url.hostname === partner.replaceAll("_", "-") + ".example.com",
        )!;
        const gone = partner === "google_seller_ratings" ? erasedStore : erasedProduct;
        expect(batchKeyOf(req)).toBe(`removal#erase:${gone}`);
        for (const excluded of [store, product, "erased-", "later-"])
          expect(req.body).not.toContain(excluded);
        if (partner === "bazaarvoice") {
          expect(removedIds(req.body)).toEqual([gone]);
          expect(req.body).not.toContain('removed="false"');
        } else
          expect(JSON.parse(req.body)).toMatchObject({ removedReviewIds: [gone], reviews: [] });
      }
      expect(errors).toHaveLength(stage === "unavailable" ? 3 : 0);
      expect(await leasedTargets(id)).toBe(0);
    },
  );

  it("excludes a second withdrawal during the final PowerReviews removal claim", async () => {
    const { id } = await w.core.createTenant({ host, shopKey: `removal-${host}.example.org` });
    const first = await publishedProductReview(id, "111", 3, "first-removed");
    const second = await publishedProductReview(id, "222", 5, "next-removed");
    const kept = await publishedProductReview(id, "333", 1, "still-published");
    const rec = recorder();
    const setup = deliveryService(rec);
    await pushTarget(setup, id, "powerreviews");
    await w.core.eraseReview(id, first);

    let catalogRead = false;
    let withdrawn = false;
    const dispatcher = createRetailSyndicationDeliveryService({
      // The feed has its own pool. Pause the dispatcher when it next acquires a client.
      pool: hookedPool(async () => {
        if (!catalogRead || withdrawn || rec.requests.length) return;
        await w.core.eraseReview(id, second);
        withdrawn = true;
      }),
      clock: w.clock,
      keyring: keyringK1,
      syndicationFeed: createSyndicationFeedService({
        pool,
        clock: w.clock,
        catalog: {
          async resolveProducts() {
            catalogRead = true;
            return new Map();
          },
        },
      }),
      resolveHostIps: async () => [PUBLIC_IP],
      async transportImpl(request) {
        rec.requests.push(request);
        return { status: 200 };
      },
    });
    expect(await dispatcher.dispatchDueDeliveries(id)).toMatchObject({ claimed: 1, delivered: 1 });
    expect(withdrawn).toBe(true);
    expect(rec.requests.map(batchKeyOf)).toEqual([`removal#erase:${first}`]);
    const body = rec.requests[0]!.body;
    expect(powerReviewsRows(body)).toHaveLength(1);
    expect(body).toContain(kept);
    for (const value of [first, second, "first-removed", "next-removed"])
      expect(body).not.toContain(value);
    expect(await setup.dispatchDueDeliveries(id)).toMatchObject({ claimed: 1, delivered: 1 });
    expect(batchKeyOf(rec.requests[1])).toBe(`removal#erase:${second}`);
  });
});

describe("retail delivery authorization across lookups", () => {
  it.each(["dns", "catalog"] as const)(
    "does not renew a lease that expired during %s without a competing worker",
    async (stage) => {
      const { id } = await w.tenant(`expired-${stage}.myshopify.com`);
      await publishedProductReview(id, "111", 1, "expired");
      const rec = recorder();
      const setup = deliveryService(rec);
      const target = await pushTarget(setup, id, "powerreviews");
      const queued = await setup.enqueueDelivery(id, target.id, { batchKey: "expired" });
      let expired = false;
      const { service, catalogErrors } = deliveryWithPlan(
        rec,
        () => "active",
        async (lookup) => {
          if (lookup === stage && !expired) {
            w.clock.advance(SYNDICATION_DISPATCH_LEASE_MS);
            expired = true;
          }
        },
      );

      expect(await service.dispatchDueDeliveries(id)).toEqual({
        claimed: 1,
        delivered: 0,
        retried: 0,
        deadLettered: 0,
      });
      expect(expired).toBe(true);
      expect(catalogErrors).toEqual([]);
      expect(rec.requests).toEqual([]);
      expect(await deliveryRow(queued.deliveryId)).toMatchObject({
        status: "pending",
        attempts: 0,
        lastError: null,
        nextAttemptAt: w.clock.now(),
      });
      expect(await leasedTargets(id)).toBe(0);
      expect(await setup.dispatchDueDeliveries(id)).toMatchObject({ claimed: 1, delivered: 1 });
      expect(rec.requests.map(batchKeyOf)).toEqual(["expired"]);
    },
  );

  it("does not queue a payload if the target changes during catalog resolution", async () => {
    const { id } = await w.tenant();
    await publishedProductReview(id, "prod-queued", 1, "queued");
    const rec = recorder();
    const setup = deliveryService(rec);
    const target = await pushTarget(setup, id, "powerreviews");
    const { service, catalogErrors } = deliveryWithPlan(
      rec,
      () => "active",
      async (stage) => {
        if (stage === "catalog")
          await setup.disableTarget(id, target.id, { expectedUpdatedAt: target.updatedAt });
      },
    );
    await expect(
      service.enqueueDelivery(id, target.id, { batchKey: "stale" }),
    ).rejects.toMatchObject({ code: "stale_revision" });
    expect(catalogErrors).toEqual([]);
    expect(await service.listDeliveries(id)).toEqual([]);
    expect(rec.requests).toEqual([]);
  });

  it("reads the corrected review after the target host resolves", async () => {
    const { id } = await w.tenant();
    const review = await publishedProductReview(id, "prod-dns", 5, "original-text");
    const rec = recorder();
    const svc = deliveryService(rec, {
      onResolve: async () => {
        await w.core.submitRevision(id, review, { body: "The handle chipped.", rating: 1 });
        await w.decide(id, review, { action: "publish" }, lead, "new-text");
      },
    });
    const target = await pushTarget(svc, id, "powerreviews");
    await svc.enqueueDelivery(id, target.id, { batchKey: "dns-correction" });
    expect(await svc.dispatchDueDeliveries(id)).toMatchObject({ delivered: 1 });
    expect(rec.requests[0]?.body).toContain("The handle chipped.");
    expect(rec.requests[0]?.body).not.toContain("Review body original-text");
  });

  it.each(["disabled", "edited", "plan at render", "plan at send"])(
    "leaves the snapshot pending and unsent if the target or plan changes (%s)",
    async (change) => {
      const { id } = await w.tenant();
      await publishedProductReview(id, "prod-hold", 1, "hold");
      const rec = recorder();
      const setup = deliveryService(rec);
      const target = await pushTarget(setup, id, "powerreviews");
      const queued = await setup.enqueueDelivery(id, target.id, { batchKey: "verify-at-send" });
      const plan = resolveEntitlements({ planTier: "scale", status: "active" });
      const unavailable = new Error("plan temporarily unavailable");
      const errors: unknown[] = [];
      let resolved = false;
      const shared = {
        pool: w.pool,
        clock: w.clock,
        getEntitlements: async () => plan,
        getEntitlementsInTx: async () => {
          if (change === "plan at send") throw unavailable;
          return plan;
        },
      };
      const service = createRetailSyndicationDeliveryService({
        ...shared,
        keyring: keyringK1,
        syndicationFeed: createSyndicationFeedService({
          ...shared,
          getEntitlementsInTx: async () => {
            if (change === "plan at render") throw unavailable;
            return plan;
          },
        }),
        onEntitlementsError: (error) => errors.push(error),
        async resolveHostIps() {
          if (change === "disabled")
            await setup.disableTarget(id, target.id, { expectedUpdatedAt: target.updatedAt });
          if (change === "edited")
            await setup.upsertTarget(id, {
              partner: "powerreviews",
              channel: "retail_syndication",
              transport: "https_push",
              endpointUrl: "https://powerreviews.example.com/changed",
              expectedUpdatedAt: target.updatedAt.toISOString(),
            });
          resolved = true;
          return [PUBLIC_IP];
        },
        async transportImpl(request) {
          rec.requests.push(request);
          return { status: 200 };
        },
      });
      expect(await service.dispatchDueDeliveries(id)).toEqual({
        claimed: 1,
        delivered: 0,
        retried: 0,
        deadLettered: 0,
      });
      expect(errors).toEqual(change.startsWith("plan") ? [unavailable] : []);
      expect(resolved).toBe(true);
      expect(rec.requests).toEqual([]);
      expect(await deliveryRow(queued.deliveryId)).toMatchObject({
        status: "pending",
        attempts: 0,
        nextAttemptAt: w.clock.now(),
        lastError: null,
      });
      expect(await leasedTargets(id)).toBe(0);
    },
  );

  it.each([
    ["reinstall", "catalog"],
    ["reinstall", "dns"],
    ["cancellation", "catalog"],
    ["cancellation", "dns"],
  ] as const)("defers a claimed snapshot on %s during %s lookup", async (change, stage) => {
    const { id } = await w.tenant(`hold-${change}-${stage}.myshopify.com`);
    await publishedProductReview(id, "prod-hold", 1, "hold");
    const rec = recorder();
    const setup = deliveryService(rec);
    const target = await pushTarget(setup, id, "powerreviews");
    const queued = await setup.enqueueDelivery(id, target.id, { batchKey: "hold" });
    expect(queued.reviewCount).toBe(1);
    let changed = false;
    let status: "active" | "cancelled" = "active";
    const { service, catalogErrors } = deliveryWithPlan(
      rec,
      () => status,
      async (lookup) => {
        if (lookup !== stage || changed) return;
        if (change === "reinstall") {
          await uninstall(id);
          await w.pool.query("update tenant set uninstalled_at = null where id = $1", [id]);
        } else {
          status = "cancelled";
        }
        changed = true;
      },
    );

    expect(await service.dispatchDueDeliveries(id)).toEqual({
      claimed: 1,
      delivered: 0,
      retried: 0,
      deadLettered: 0,
    });
    expect(changed).toBe(true);
    expect(catalogErrors).toEqual([]);
    expect(rec.requests).toEqual([]);
    expect(await deliveryRow(queued.deliveryId)).toMatchObject({
      status: "pending",
      attempts: 0,
      nextAttemptAt: w.clock.now(),
      lastError: null,
      reviewCount: 1,
      payloadSha256: queued.payloadSha256,
    });
    expect(await leasedTargets(id)).toBe(0);
  });

  it("preserves the surviving product's catalog identity on an entitled PowerReviews removal", async () => {
    const { id } = await w.tenant("pr-retained.myshopify.com");
    const removed = await publishedProductReview(id, "111", 5, "catalog-gone");
    const kept = await publishedProductReview(id, "222", 1, "catalog-kept");
    const rec = recorder();
    const lookups: string[][] = [];
    const { service, catalogErrors } = deliveryWithPlan(
      rec,
      () => "active",
      async (_stage, ids) => {
        if (ids) lookups.push([...ids]);
      },
      [catalogMug("111", "silver", "5901234123457"), catalogMug("222", "blue", "4006381333931")],
    );
    const target = await pushTarget(service, id, "powerreviews");
    await service.enqueueDelivery(id, target.id, { batchKey: "with-catalog" });
    expect(await service.dispatchDueDeliveries(id)).toMatchObject({ claimed: 1, delivered: 1 });
    const before = powerReviewsRows(rec.requests[0]!.body);
    expect(before).toHaveLength(2);
    expect(rec.requests[0]!.body).toContain(`<review id="${removed}">`);
    const retained = before.find((row) => row.startsWith(`<review id="${kept}">`));
    expect(retained).toContain("<sku>SKU-blue</sku>");
    expect(retained).toContain("<gtin>4006381333931</gtin>");
    expect(retained).toMatch(/<url>[^<]*\/products\/blue<\/url>/);

    const priorLookups = lookups.length;
    await w.core.eraseReview(id, removed);
    expect(await service.dispatchDueDeliveries(id)).toMatchObject({ claimed: 1, delivered: 1 });
    expect(rec.requests.map(batchKeyOf)).toEqual(["with-catalog", `removal#erase:${removed}`]);
    expect(catalogErrors).toEqual([]);
    expect(lookups.slice(priorLookups)).toEqual([["222"]]);
    const after = rec.requests[1]!.body;
    expect(powerReviewsRows(after)).toEqual([retained]);
    expect(after).not.toContain(removed);
    expect(after).not.toContain("catalog-gone");
    expect(after).not.toContain("SKU-silver");
  });

  it("retains other PowerReviews rows on a targeted removal after cancellation without a catalog lookup", async () => {
    const { id } = await w.tenant("pr-cancelled.myshopify.com");
    const removed = await publishedProductReview(id, "prod-cancel", 5, "cancel-gone");
    const kept = await publishedProductReview(id, "prod-cancel", 1, "cancel-kept");
    const rec = recorder();
    const setup = deliveryService(rec);
    const target = await pushTarget(setup, id, "powerreviews");
    const queued = await setup.enqueueDelivery(id, target.id, { batchKey: "before-cancel" });
    await w.core.eraseReview(id, removed);
    const lookups: string[] = [];
    const { service, catalogErrors } = deliveryWithPlan(
      rec,
      () => "cancelled",
      async (stage) => {
        lookups.push(stage);
      },
    );

    expect(await service.dispatchDueDeliveries(id)).toMatchObject({ claimed: 1, delivered: 1 });
    expect(await service.dispatchDueDeliveries(id)).toMatchObject({ claimed: 0 });
    expect(catalogErrors).toEqual([]);
    expect(lookups).toEqual(["dns"]);
    expect(rec.requests.map(batchKeyOf)).toEqual([`removal#erase:${removed}`]);
    expect(rec.requests[0]?.body).toContain(`<review id="${kept}">`);
    expect(rec.requests[0]?.body).not.toContain(removed);
    expect(rec.requests[0]?.body).not.toContain("cancel-gone");
    expect(await deliveryRow(queued.deliveryId)).toMatchObject({ status: "pending", attempts: 0 });
    expect(await leasedTargets(id)).toBe(0);
  });
});

describe("retail syndication erasure propagation", () => {
  it('queues erase:<reviewId> for every enabled target and sends removed="true" without the review\'s content', async () => {
    const { id: tenantId } = await w.tenant("erase-sync.myshopify.com");
    const erased = await publishedProductReview(tenantId, "prod-e", 2, "e-gone");
    const kept = await publishedProductReview(tenantId, "prod-e", 5, "e-kept");
    const { reviewId: neverPublished } = await w.core.submitReview(
      tenantId,
      reviewInput({ author: { customerId: "cust-e-draft" }, order: { orderId: "order-e-draft" } }),
    );
    const rec = recorder();
    const svc = deliveryService(rec);
    const target = await bazaarvoiceTarget(svc, tenantId);
    const disabled = await svc.upsertTarget(tenantId, {
      partner: "walmart",
      channel: "retail_syndication",
      transport: "https_push",
      endpointUrl: "https://walmart.example.com/ingest",
      enabled: false,
    });

    await w.core.eraseReview(tenantId, neverPublished);
    await w.core.eraseReview(tenantId, erased);
    const batchKey = `erase:${erased}`;
    expect(await batchKeys(tenantId)).toEqual([{ batchKey, status: "pending" }]);
    expect(await w.core.outbox(tenantId, { open: true })).not.toEqual([]);
    expect(await svc.enqueueRemovalForTargets(tenantId, { batchKey })).toBe(0);
    await expect(
      svc.enqueueRemovalForTargets(tenantId, { batchKey: "2026-12-18" }),
    ).rejects.toMatchObject({ code: "invalid_command" });
    for (const reserved of [`erase:${kept}`, `shop-redact:${tenantId}`, "removal#2026-12-18"]) {
      await expect(
        svc.enqueueDelivery(tenantId, target.id, { batchKey: reserved }),
      ).rejects.toMatchObject({ code: "invalid_command" });
    }

    expect(await svc.dispatchDueDeliveries(tenantId)).toMatchObject({ claimed: 1, delivered: 1 });
    const [request] = rec.requests;
    expect(request?.headers["x-archway-batch-key"]).toBe(REMOVAL_WIRE_PREFIX + batchKey);
    expect(request?.body).toContain(`<Review id="${erased}" removed="true" />`);
    expect(request?.body).toContain(`<Review id="${kept}" removed="false">`);
    expect(request?.body).not.toContain(neverPublished);
    expect(request?.body).not.toContain("Review body e-gone");
    expect(request?.body).not.toContain("Buyer e-gone");
    expect(await batchKeys(tenantId)).toEqual([{ batchKey, status: "delivered" }]);
    expect(await svc.listDeliveries(tenantId, { targetId: disabled.id })).toEqual([]);

    await settleOutbox(tenantId);
    expect((await w.core.finalizePendingErasures(tenantId)).toSorted()).toEqual(
      [erased, neverPublished].toSorted(),
    );
    expect(await batchKeys(tenantId)).toEqual([{ batchKey, status: "delivered" }]);
  });

  it("still sends an uninstalled tenant's removal batches, and holds its other batches", async () => {
    const { id: tenantId } = await w.tenant("erase-uninstalled.myshopify.com");
    const erased = await publishedProductReview(tenantId, "prod-u", 4, "u-gone");
    const live = await publishedProductReview(tenantId, "prod-u", 5, "u-live");
    const rec = recorder();
    const svc = deliveryService(rec);
    const target = await bazaarvoiceTarget(svc, tenantId);
    await svc.enqueueDelivery(tenantId, target.id, { batchKey: "2026-12-18" });
    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
      tenantId,
      w.clock.now(),
    ]);

    await w.core.eraseReview(tenantId, erased);
    await settleOutbox(tenantId);
    await w.core.finalizeErasure(tenantId, erased);
    expect(await svc.dispatchDueDeliveries(tenantId)).toMatchObject({ claimed: 1, delivered: 1 });
    expect(rec.requests.map((request) => request.headers["x-archway-batch-key"])).toEqual([
      `removal#erase:${erased}`,
    ]);
    expect(rec.requests[0]?.body).toContain(`<Review id="${erased}" removed="true" />`);
    expect(rec.requests[0]?.body).not.toContain(live);
    expect(rec.requests[0]?.body).not.toContain("Buyer u-live");
    expect(await batchKeys(tenantId)).toEqual([
      { batchKey: "2026-12-18", status: "pending" },
      { batchKey: `erase:${erased}`, status: "delivered" },
    ]);
  });

  it("sends a shop-redact batch naming every erased review before shop/redact deletes the targets", async () => {
    const { id: tenantId } = await w.tenant("redact-sync.myshopify.com");
    const first = await publishedProductReview(tenantId, "prod-r", 1, "r-1");
    const second = await publishedProductReview(tenantId, "prod-r", 5, "r-2");
    const rec = recorder(503);
    const svc = deliveryService(rec);
    await bazaarvoiceTarget(svc, tenantId);
    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
      tenantId,
      w.clock.now(),
    ]);
    expect(await w.core.requestTenantRedaction(tenantId)).toBe(true);
    const redact = (batches?: { maxBatches: number; batchSize: number }) =>
      w.core.processTenantRedaction(tenantId, {
        ...batches,
        drainCacheInvalidations: () => settleOutbox(tenantId),
        dispatchSyndicationRemovals: () => svc.dispatchDueDeliveries(tenantId),
      });

    expect(await redact({ maxBatches: 1, batchSize: 1 })).toMatchObject({ completed: false });
    expect(rec.requests).toEqual([]);
    const kept = await w.pool.query(
      "select 1 from retail_syndication_target where tenant_id = $1",
      [tenantId],
    );
    expect(kept.rowCount).toBe(1);

    expect(await redact()).toMatchObject({ completed: false, remainingSyndicationRemovals: 1 });
    const batchKey = `shop-redact:${tenantId}:0`;
    expect(await batchKeys(tenantId)).toEqual([{ batchKey, status: "failed" }]);
    expect(rec.requests).toHaveLength(1);

    rec.status = 200;
    w.clock.advance(SYNDICATION_RETRY_DELAYS_MS[0] ?? 0);
    expect(await redact()).toMatchObject({ completed: true, remainingSyndicationRemovals: 0 });
    const body = rec.requests[1]?.body ?? "";
    expect(body).toContain(`<Review id="${first}" removed="true" />`);
    expect(body).toContain(`<Review id="${second}" removed="true" />`);
    expect(body).not.toContain('removed="false"');
    expect(body).not.toContain("Review body r-1");
    expect(await batchKeys(tenantId)).toEqual([]);
    const targets = await w.pool.query(
      "select 1 from retail_syndication_target where tenant_id = $1",
      [tenantId],
    );
    expect(targets.rowCount).toBe(0);
  });

  it("pages shop-redact removals so every erased published review is named, and never names a draft", async () => {
    const { id: tenantId } = await w.tenant("redact-pages.myshopify.com");
    const published = [
      await publishedProductReview(tenantId, "prod-p", 1, "p-1"),
      await publishedProductReview(tenantId, "prod-p", 3, "p-2"),
      await publishedProductReview(tenantId, "prod-p", 5, "p-3"),
    ];
    const { reviewId: draft } = await w.core.submitReview(
      tenantId,
      reviewInput({ author: { customerId: "cust-p-draft" }, order: { orderId: "order-p-draft" } }),
    );
    const rec = recorder();
    const svc = deliveryService(rec, { removalPageSize: 2 });
    const core = createReviewCore({
      pool: w.pool,
      clock: w.clock,
      keyring: keyringK1,
      removalPageSize: 2,
    });
    await bazaarvoiceTarget(svc, tenantId);
    await svc.upsertTarget(tenantId, {
      partner: "powerreviews",
      channel: "retail_syndication",
      transport: "https_push",
      endpointUrl: "https://pr.example.com/ingest",
    });
    await uninstall(tenantId);
    expect(await core.requestTenantRedaction(tenantId)).toBe(true);
    const redact = () =>
      core.processTenantRedaction(tenantId, {
        drainCacheInvalidations: () => settleOutbox(tenantId),
        dispatchSyndicationRemovals: () => svc.dispatchDueDeliveries(tenantId),
      });

    expect(await redact()).toMatchObject({ completed: false, remainingSyndicationRemovals: 1 });
    const queued = await w.pool.query<{ partner: string; batchKey: string; kind: string }>(
      `select t.partner, d.batch_key as "batchKey", d.delivery_kind as kind
       from retail_syndication_delivery d
       join retail_syndication_target t on t.id = d.target_id
       where d.tenant_id = $1 order by t.partner, d.batch_key`,
      [tenantId],
    );
    expect(queued.rows).toEqual([
      { partner: "bazaarvoice", batchKey: `shop-redact:${tenantId}:0`, kind: "removal" },
      { partner: "bazaarvoice", batchKey: `shop-redact:${tenantId}:1`, kind: "removal" },
      { partner: "powerreviews", batchKey: `shop-redact:${tenantId}:0`, kind: "removal" },
    ]);
    expect(rec.requests).toHaveLength(2);
    expect(await targetCount(tenantId)).toBe(2);

    expect(await redact()).toMatchObject({ completed: true, remainingSyndicationRemovals: 0 });
    expect(rec.requests).toHaveLength(3);
    const bazaarvoice = rec.requests.filter((request) => request.url.hostname === "bv.example.com");
    const pages = new Map(bazaarvoice.map((request) => [batchKeyOf(request), request.body]));
    const pageZero = removedIds(pages.get(`removal#shop-redact:${tenantId}:0`) ?? "");
    const pageOne = removedIds(pages.get(`removal#shop-redact:${tenantId}:1`) ?? "");
    expect(pageZero).toHaveLength(2);
    expect(pageOne).toHaveLength(1);
    expect([...pageZero, ...pageOne].toSorted()).toEqual(published.toSorted());
    const powerReviews = rec.requests.filter(
      (request) => request.url.hostname === "pr.example.com",
    );
    expect(powerReviews.map(batchKeyOf)).toEqual([`removal#shop-redact:${tenantId}:0`]);
    expect(powerReviews[0]?.body).not.toContain("<review id=");
    for (const request of rec.requests) {
      expect(request.body).not.toContain(draft);
      expect(request.body).not.toContain("Review body p-");
    }
    expect(await targetCount(tenantId)).toBe(0);
  });

  it("queues no shop-redact removal for a shop that never published a review", async () => {
    const { id: tenantId } = await w.tenant("redact-drafts.myshopify.com");
    await w.core.submitReview(
      tenantId,
      reviewInput({ author: { customerId: "cust-dr" }, order: { orderId: "order-dr" } }),
    );
    const rec = recorder();
    const svc = deliveryService(rec);
    await bazaarvoiceTarget(svc, tenantId);
    await uninstall(tenantId);
    await w.core.requestTenantRedaction(tenantId);

    expect(
      await w.core.processTenantRedaction(tenantId, {
        drainCacheInvalidations: () => settleOutbox(tenantId),
        dispatchSyndicationRemovals: () => svc.dispatchDueDeliveries(tenantId),
      }),
    ).toMatchObject({ completed: true, remainingSyndicationRemovals: 0 });
    expect(rec.requests).toEqual([]);
  });

  it.each(["six failed attempts", "a disabled target"] as const)(
    "keeps shop/redact open while a removal is dead-lettered by %s, until it is requeued and delivered",
    async (cause) => {
      const { id: tenantId } = await w.tenant(`dead-${cause.replaceAll(" ", "-")}.myshopify.com`);
      const reviewId = await publishedProductReview(tenantId, "prod-dl", 2, `dl-${cause.length}`);
      const rec = recorder(503);
      const svc = deliveryService(rec);
      const target = await bazaarvoiceTarget(svc, tenantId);
      await uninstall(tenantId);
      await w.core.requestTenantRedaction(tenantId);
      const redact = () =>
        w.core.processTenantRedaction(tenantId, {
          drainCacheInvalidations: () => settleOutbox(tenantId),
        });

      expect(await redact()).toMatchObject({ completed: false, remainingSyndicationRemovals: 1 });
      if (cause === "a disabled target") {
        await svc.disableTarget(tenantId, target.id, { expectedUpdatedAt: target.updatedAt });
        expect(await svc.dispatchDueDeliveries(tenantId)).toMatchObject({ deadLettered: 1 });
      } else {
        for (const delay of [0, ...SYNDICATION_RETRY_DELAYS_MS]) {
          w.clock.advance(delay);
          expect(await svc.dispatchDueDeliveries(tenantId)).toMatchObject({ claimed: 1 });
        }
      }
      const batchKey = `shop-redact:${tenantId}:0`;
      expect(await batchKeys(tenantId)).toEqual([{ batchKey, status: "dead_letter" }]);

      expect(await redact()).toMatchObject({ completed: false, remainingSyndicationRemovals: 1 });
      expect(await batchKeys(tenantId)).toEqual([{ batchKey, status: "dead_letter" }]);
      expect(await targetCount(tenantId)).toBe(1);
      const tenant = await w.pool.query<{ redactedAt: Date | null }>(
        `select redacted_at as "redactedAt" from tenant where id = $1`,
        [tenantId],
      );
      expect(tenant.rows[0]?.redactedAt).toBeNull();

      const [deadLetter] = await svc.listDeliveries(tenantId, { status: "dead_letter" });
      const repair = () =>
        svc.requeueDeadLetterRemoval(tenantId, deadLetter?.id ?? "", {
          enableTargetForRemoval: true,
        });
      await w.pool.query(
        `update retail_syndication_target
         set dispatch_lease_until = $2, dispatch_lease_token = gen_random_uuid() where id = $1`,
        [target.id, new Date(w.clock.now().getTime() + 1000)],
      );
      expect(await repair()).toBe(false);
      expect(await batchKeys(tenantId)).toEqual([{ batchKey, status: "dead_letter" }]);
      w.clock.advance(1000);
      rec.status = 200;
      expect(await repair()).toBe(true);
      expect(await repair()).toBe(false);
      expect(await svc.listTargets(tenantId)).toMatchObject([{ id: target.id, enabled: true }]);
      expect(await batchKeys(tenantId)).toEqual([{ batchKey, status: "pending" }]);
      expect(await svc.dispatchDueDeliveries(tenantId)).toMatchObject({ claimed: 1, delivered: 1 });
      expect(removedIds(rec.requests.at(-1)?.body ?? "")).toEqual([reviewId]);
      expect(await redact()).toMatchObject({ completed: true, remainingSyndicationRemovals: 0 });
      expect(await targetCount(tenantId)).toBe(0);
    },
  );

  it("requeues only a dead-lettered removal, never a dead-lettered snapshot", async () => {
    const { id: tenantId } = await w.tenant("requeue-snapshot.myshopify.com");
    await publishedProductReview(tenantId, "prod-rq", 4, "rq-4");
    const svc = deliveryService(recorder());
    const target = await bazaarvoiceTarget(svc, tenantId);
    const { deliveryId } = await svc.enqueueDelivery(tenantId, target.id, { batchKey: "rq" });
    await svc.disableTarget(tenantId, target.id, { expectedUpdatedAt: target.updatedAt });
    expect(await svc.dispatchDueDeliveries(tenantId)).toMatchObject({ deadLettered: 1 });

    expect(await svc.requeueDeadLetterRemoval(tenantId, deliveryId)).toBe(false);
    expect(await svc.requeueDeadLetterRemoval(tenantId, "not-a-uuid")).toBe(false);
    expect(await deliveryRow(deliveryId)).toMatchObject({ status: "dead_letter" });
  });

  it("refuses to requeue a removal that is already pending, and leaves its disabled target disabled", async () => {
    const { id: tenantId } = await w.tenant("requeue-pending.myshopify.com");
    const reviewId = await publishedProductReview(tenantId, "prod-rp", 4, "rp-4");
    const svc = deliveryService(recorder());
    const target = await bazaarvoiceTarget(svc, tenantId);
    await w.core.eraseReview(tenantId, reviewId);
    await svc.disableTarget(tenantId, target.id, { expectedUpdatedAt: target.updatedAt });
    expect(await svc.dispatchDueDeliveries(tenantId)).toMatchObject({ deadLettered: 1 });
    const [deadLetter] = await svc.listDeliveries(tenantId, { status: "dead_letter" });
    const deliveryId = deadLetter?.id ?? "";

    const repair = () =>
      svc.requeueDeadLetterRemoval(tenantId, deliveryId, { enableTargetForRemoval: true });
    const earlier = await w.pool.connect();
    try {
      await earlier.query("begin");
      await earlier.query(
        "update retail_syndication_delivery set status = 'pending', attempts = 0 where id = $1",
        [deliveryId],
      );
      const racing = repair();
      await expect
        .poll(async () => {
          const waiting = await w.pool.query(
            `select 1 from pg_stat_activity
             where datname = current_database() and wait_event_type = 'Lock'`,
          );
          return waiting.rowCount;
        })
        .toBe(1);
      await earlier.query("commit");
      expect(await racing).toBe(false);
    } finally {
      await earlier.query("rollback");
      earlier.release();
    }
    expect(await repair()).toBe(false);
    expect(await svc.listTargets(tenantId)).toMatchObject([{ id: target.id, enabled: false }]);
    expect(await deliveryRow(deliveryId)).toMatchObject({ status: "pending", attempts: 0 });
  });

  it("refuses a shop-redact removal for a shop that is not being redacted, so redaction names every published review", async () => {
    const { id: tenantId } = await w.tenant("redact-prequeue.myshopify.com");
    const early = await publishedProductReview(tenantId, "prod-pq", 2, "pq-early");
    const rec = recorder();
    const svc = deliveryService(rec);
    await bazaarvoiceTarget(svc, tenantId);
    await w.core.eraseReview(tenantId, early);
    const shopRedact = () =>
      svc.enqueueRemovalForTargets(tenantId, { batchKey: `shop-redact:${tenantId}` });

    await expect(shopRedact()).rejects.toMatchObject({ code: "illegal_transition" });
    await uninstall(tenantId);
    await expect(shopRedact()).rejects.toMatchObject({ code: "illegal_transition" });
    expect(await batchKeys(tenantId)).toEqual([{ batchKey: `erase:${early}`, status: "pending" }]);

    await w.pool.query("update tenant set uninstalled_at = null where id = $1", [tenantId]);
    const late = await publishedProductReview(tenantId, "prod-pq", 5, "pq-late");
    await uninstall(tenantId);
    expect(await w.core.requestTenantRedaction(tenantId)).toBe(true);
    const redact = () =>
      w.core.processTenantRedaction(tenantId, {
        drainCacheInvalidations: () => settleOutbox(tenantId),
        dispatchSyndicationRemovals: () => svc.dispatchDueDeliveries(tenantId),
      });

    expect(await redact()).toMatchObject({ completed: false, remainingSyndicationRemovals: 1 });
    expect(await targetCount(tenantId)).toBe(1);
    expect(await redact()).toMatchObject({ completed: true, remainingSyndicationRemovals: 0 });
    // Both removals are due at the same clock tick. The queue breaks ties by delivery UUID.
    expect(rec.requests).toHaveLength(2);
    const batches = new Map(
      rec.requests.map((request) => [batchKeyOf(request), removedIds(request.body)]),
    );
    expect(batches.get(`removal#erase:${early}`)).toEqual([early]);
    expect(batches.get(`removal#shop-redact:${tenantId}:0`)?.toSorted()).toEqual(
      [early, late].toSorted(),
    );
    expect(await targetCount(tenantId)).toBe(0);
  });

  it("queues the shop-redact removal under the tenant lock when the last review is erased after the first check", async () => {
    const { id: tenantId } = await w.tenant("redact-race.myshopify.com");
    const reviewId = await publishedProductReview(tenantId, "prod-rc", 3, "rc-3");
    const rec = recorder();
    const svc = deliveryService(rec);
    await bazaarvoiceTarget(svc, tenantId);
    await uninstall(tenantId);
    await w.core.requestTenantRedaction(tenantId);

    expect(
      await w.core.processTenantRedaction(tenantId, {
        maxBatches: 0,
        dispatchSyndicationRemovals: async () => {
          expect(await batchKeys(tenantId)).toEqual([]);
          await w.core.eraseReview(tenantId, reviewId);
          await settleOutbox(tenantId);
          await w.core.finalizeErasure(tenantId, reviewId);
        },
      }),
    ).toMatchObject({ completed: false, remainingReviews: 0, remainingSyndicationRemovals: 1 });
    expect(await targetCount(tenantId)).toBe(1);
    expect(await batchKeys(tenantId)).toEqual([
      { batchKey: `shop-redact:${tenantId}:0`, status: "pending" },
    ]);

    expect(
      await w.core.processTenantRedaction(tenantId, {
        dispatchSyndicationRemovals: () => svc.dispatchDueDeliveries(tenantId),
      }),
    ).toMatchObject({ completed: true });
    expect(removedIds(rec.requests[0]?.body ?? "")).toEqual([reviewId]);
    expect(await targetCount(tenantId)).toBe(0);
  });

  it.each(["dns", "transport"] as const)(
    "keeps a removal ordered behind a snapshot paused in %s",
    async (stage) => {
      const { id: tenantId } = await w.tenant(`lease-order-${stage}.myshopify.com`);
      const reviewId = await publishedProductReview(tenantId, "prod-lo", 4, "lo-4");
      const rec = recorder();
      const waiting = deferred();
      const held = deferred();
      const pause = async () => {
        waiting.resolve();
        await held.promise;
      };
      const paused = deliveryService(
        rec,
        stage === "dns" ? { onResolve: pause } : { onSend: pause },
      );
      const other = deliveryService(rec);
      const target = await bazaarvoiceTarget(other, tenantId);
      await other.enqueueDelivery(tenantId, target.id, { batchKey: "2026-12-18" });

      const first = paused.dispatchDueDeliveries(tenantId);
      await waiting.promise;
      await w.core.eraseReview(tenantId, reviewId);
      expect(await batchKeys(tenantId)).toEqual([
        { batchKey: "2026-12-18", status: "pending" },
        { batchKey: `erase:${reviewId}`, status: "pending" },
      ]);
      expect(await other.dispatchDueDeliveries(tenantId)).toMatchObject({ claimed: 0 });
      expect(rec.requests).toHaveLength(stage === "dns" ? 0 : 1);
      expect(await leasedTargets(tenantId)).toBe(1);

      held.resolve();
      expect(await first).toMatchObject({ claimed: 1, delivered: 1 });
      expect(await leasedTargets(tenantId)).toBe(0);
      expect(await other.dispatchDueDeliveries(tenantId)).toMatchObject({
        claimed: 1,
        delivered: 1,
      });
      expect(rec.requests.map(batchKeyOf)).toEqual(["2026-12-18", `removal#erase:${reviewId}`]);
      // Bytes already handed to the transport cannot be recalled. During DNS there
      // is still time to exclude erased content from the first payload as well.
      if (stage === "transport") expect(rec.requests[0]?.body).toContain("Review body lo-4");
      else expect(rec.requests[0]?.body).not.toContain("Review body lo-4");
      expect(rec.requests[1]?.body).toContain(`<Review id="${reviewId}" removed="true" />`);
      expect(rec.requests[1]?.body).not.toContain("Review body lo-4");
    },
  );

  it("sends a target's removal before its older snapshot", async () => {
    const { id: tenantId } = await w.tenant("removal-first.myshopify.com");
    const reviewId = await publishedProductReview(tenantId, "prod-rf", 4, "rf-4");
    const rec = recorder();
    const svc = deliveryService(rec);
    const target = await bazaarvoiceTarget(svc, tenantId);
    await svc.enqueueDelivery(tenantId, target.id, { batchKey: "2026-12-18" });
    w.clock.advance(1000);
    await w.core.eraseReview(tenantId, reviewId);

    expect(await svc.dispatchDueDeliveries(tenantId)).toMatchObject({ claimed: 1, delivered: 1 });
    expect(await svc.dispatchDueDeliveries(tenantId)).toMatchObject({ claimed: 1, delivered: 1 });
    expect(rec.requests.map(batchKeyOf)).toEqual([`removal#erase:${reviewId}`, "2026-12-18"]);
  });

  it("drops only the erased review from an uninstalled tenant's PowerReviews snapshot, and empties it on shop/redact", async () => {
    const { id: tenantId } = await w.tenant("pr-uninstalled.myshopify.com");
    const erased = await publishedProductReview(tenantId, "prod-pr", 2, "pr-gone");
    const kept = await publishedProductReview(tenantId, "prod-pr", 5, "pr-kept");
    const rec = recorder();
    const svc = deliveryService(rec);
    await svc.upsertTarget(tenantId, {
      partner: "powerreviews",
      channel: "retail_syndication",
      transport: "https_push",
      endpointUrl: "https://pr.example.com/ingest",
    });
    await uninstall(tenantId);

    await w.core.eraseReview(tenantId, erased);
    expect(await svc.dispatchDueDeliveries(tenantId)).toMatchObject({ claimed: 1, delivered: 1 });
    expect(batchKeyOf(rec.requests[0])).toBe(`removal#erase:${erased}`);
    expect(rec.requests[0]?.body).toContain(`<review id="${kept}">`);
    expect(rec.requests[0]?.body).not.toContain(erased);

    await w.core.requestTenantRedaction(tenantId);
    expect(
      await w.core.processTenantRedaction(tenantId, {
        drainCacheInvalidations: () => settleOutbox(tenantId),
        dispatchSyndicationRemovals: () => svc.dispatchDueDeliveries(tenantId),
      }),
    ).toMatchObject({ completed: true });
    expect(batchKeyOf(rec.requests[1])).toBe(`removal#shop-redact:${tenantId}:0`);
    expect(rec.requests[1]?.body).not.toContain("<review id=");
    expect(rec.requests).toHaveLength(2);
  });

  it("queues and delivers the shop-redact removal beside a caller's snapshot that holds the same batch key", async () => {
    const { id: tenantId } = await w.tenant("legacy-key.myshopify.com");
    const reviewId = await publishedProductReview(tenantId, "prod-lk", 4, "lk-4");
    const rec = recorder();
    const svc = deliveryService(rec);
    const target = await bazaarvoiceTarget(svc, tenantId);
    const batchKey = `shop-redact:${tenantId}:0`;
    await w.pool.query(
      `insert into retail_syndication_delivery (id, tenant_id, target_id, delivery_kind, batch_key,
         status, payload_sha256, next_attempt_at, created_at)
       values (gen_random_uuid(), $1, $2, 'snapshot', $3, 'pending',
         encode(sha256(''::bytea), 'hex'), $4, $4)`,
      [tenantId, target.id, batchKey, w.clock.now()],
    );
    await uninstall(tenantId);
    await w.core.requestTenantRedaction(tenantId);
    const redact = () =>
      w.core.processTenantRedaction(tenantId, {
        drainCacheInvalidations: () => settleOutbox(tenantId),
        dispatchSyndicationRemovals: () => svc.dispatchDueDeliveries(tenantId),
      });

    expect(await redact()).toMatchObject({ completed: true, remainingSyndicationRemovals: 0 });
    expect(rec.requests.map(batchKeyOf)).toEqual([REMOVAL_WIRE_PREFIX + batchKey]);
    expect(removedIds(rec.requests[0]?.body ?? "")).toEqual([reviewId]);
    expect(await targetCount(tenantId)).toBe(0);
  });

  it("puts a removal on the wire under a batch key no snapshot can carry", async () => {
    const { id: tenantId } = await w.tenant("wire-key.myshopify.com");
    const reviewId = await publishedProductReview(tenantId, "prod-wk", 4, "wk-4");
    const rec = recorder();
    const svc = deliveryService(rec);
    const target = await svc.upsertTarget(tenantId, {
      partner: "walmart",
      channel: "retail_syndication",
      transport: "sftp_manifest",
      endpointUrl: "https://walmart.example.com/manifest",
    });
    const legacyKey = `removal:erase:${reviewId}`;
    const wireKey = `removal#erase:${reviewId}`;
    expect(isValidBatchKey(legacyKey)).toBe(true);
    expect(isValidBatchKey(wireKey)).toBe(false);
    await w.pool.query(
      `insert into retail_syndication_delivery (id, tenant_id, target_id, delivery_kind, batch_key,
         status, payload_sha256, next_attempt_at, created_at)
       values (gen_random_uuid(), $1, $2, 'snapshot', $3, 'pending',
         encode(sha256(''::bytea), 'hex'), $4, $4)`,
      [tenantId, target.id, legacyKey, w.clock.now()],
    );
    await w.core.eraseReview(tenantId, reviewId);

    expect(await svc.dispatchDueDeliveries(tenantId)).toMatchObject({ delivered: 1 });
    expect(await svc.dispatchDueDeliveries(tenantId)).toMatchObject({ delivered: 1 });
    expect(rec.requests.map(batchKeyOf)).toEqual([wireKey, legacyKey]);
    expect(rec.requests.map((request) => JSON.parse(request.body).batch_key)).toEqual([
      wireKey,
      legacyKey,
    ]);
  });

  it("reads an upper-case tenant id as the same tenant when it queues and dispatches", async () => {
    const { id: tenantId } = await w.tenant("upper-case.myshopify.com");
    const upper = tenantId.toUpperCase();
    const reviewId = await publishedProductReview(tenantId, "prod-uc", 4, "uc-4");
    const rec = recorder();
    const svc = deliveryService(rec);
    await bazaarvoiceTarget(svc, tenantId);
    await w.core.eraseReview(tenantId, reviewId);

    expect(
      await svc.enqueueRemovalForTargets(upper, { batchKey: `erase:${reviewId.toUpperCase()}` }),
    ).toBe(0);
    expect(await svc.dispatchDueDeliveries(upper)).toMatchObject({ claimed: 1, delivered: 1 });
    expect(rec.requests[0]?.headers["x-archway-signature"]).toBeDefined();
    expect(removedIds(rec.requests[0]?.body ?? "")).toEqual([reviewId]);

    await uninstall(tenantId);
    await w.core.requestTenantRedaction(tenantId);
    expect(await svc.enqueueRemovalForTargets(upper, { batchKey: `shop-redact:${upper}` })).toBe(1);
    expect(await removalRows(tenantId)).toEqual([
      { partner: "bazaarvoice", batchKey: `erase:${reviewId}`, removed: [reviewId] },
      { partner: "bazaarvoice", batchKey: `shop-redact:${tenantId}:0`, removed: [reviewId] },
    ]);
  });

  it("fails a removal that names no review closed, unsent, for a partner that takes ids", async () => {
    const { id: tenantId } = await w.tenant("empty-removal.myshopify.com");
    const rec = recorder();
    const svc = deliveryService(rec);
    const target = await bazaarvoiceTarget(svc, tenantId);
    const { rows } = await w.pool.query<{ id: string }>(
      `insert into retail_syndication_delivery (id, tenant_id, target_id, delivery_kind, batch_key,
         status, payload_sha256, next_attempt_at, created_at, removed_review_ids)
       values (gen_random_uuid(), $1, $2, 'removal', $3, 'pending',
         encode(sha256(''::bytea), 'hex'), $4, $4, '{}')
       returning id`,
      [tenantId, target.id, `shop-redact:${tenantId}:0`, w.clock.now()],
    );

    expect(await svc.dispatchDueDeliveries(tenantId)).toMatchObject({ claimed: 1, retried: 1 });
    expect(rec.requests).toEqual([]);
    expect(await deliveryRow(rows[0]?.id ?? "")).toMatchObject({
      status: "failed",
      attempts: 1,
      lastError: "empty_removal_payload",
    });
  });

  it("names the reviews a shop-redact page was queued with, whatever the dispatcher's page size", async () => {
    const { id: tenantId } = await w.tenant("redact-fixed-pages.myshopify.com");
    const published = [
      await publishedProductReview(tenantId, "prod-fp", 1, "fp-1"),
      await publishedProductReview(tenantId, "prod-fp", 3, "fp-2"),
      await publishedProductReview(tenantId, "prod-fp", 5, "fp-3"),
    ].toSorted();
    const rec = recorder();
    const svc = deliveryService(rec, { removalPageSize: 1 });
    const core = createReviewCore({
      pool: w.pool,
      clock: w.clock,
      keyring: keyringK1,
      removalPageSize: 2,
    });
    await bazaarvoiceTarget(svc, tenantId);
    await uninstall(tenantId);
    await core.requestTenantRedaction(tenantId);
    const redact = (dispatch: boolean) =>
      core.processTenantRedaction(tenantId, {
        drainCacheInvalidations: () => settleOutbox(tenantId),
        ...(dispatch
          ? { dispatchSyndicationRemovals: () => svc.dispatchDueDeliveries(tenantId) }
          : {}),
      });

    expect(await redact(false)).toMatchObject({ remainingSyndicationRemovals: 2 });
    expect(
      await svc.enqueueRemovalForTargets(tenantId, { batchKey: `shop-redact:${tenantId}` }),
    ).toBe(0);
    expect(await removalRows(tenantId)).toEqual([
      {
        partner: "bazaarvoice",
        batchKey: `shop-redact:${tenantId}:0`,
        removed: published.slice(0, 2),
      },
      {
        partner: "bazaarvoice",
        batchKey: `shop-redact:${tenantId}:1`,
        removed: published.slice(2),
      },
    ]);
    await w.pool.query("alter table review disable trigger user");
    await w.pool.query("update review set published_revision = null where id = $1", [published[0]]);
    await w.pool.query("alter table review enable trigger user");

    expect(await redact(true)).toMatchObject({ remainingSyndicationRemovals: 1 });
    expect(await redact(true)).toMatchObject({ completed: true });
    const pages = new Map(rec.requests.map((request) => [batchKeyOf(request), request.body]));
    expect(removedIds(pages.get(`removal#shop-redact:${tenantId}:0`) ?? "")).toEqual(
      published.slice(0, 2),
    );
    expect(removedIds(pages.get(`removal#shop-redact:${tenantId}:1`) ?? "")).toEqual(
      published.slice(2),
    );
  });

  it("queues no removal for a review that is not erased or was never published, and leaves its key free", async () => {
    const { id: tenantId } = await w.tenant("removal-scope.myshopify.com");
    const live = await publishedProductReview(tenantId, "prod-rs", 4, "rs-live");
    const { reviewId: draft } = await w.core.submitReview(
      tenantId,
      reviewInput({ author: { customerId: "cust-rs-draft" }, order: { orderId: "order-rs-d" } }),
    );
    const svc = deliveryService(recorder());
    await bazaarvoiceTarget(svc, tenantId);
    const queue = (reviewId: string) =>
      svc.enqueueRemovalForTargets(tenantId, { batchKey: `erase:${reviewId}` });

    expect(await queue(draft)).toBe(0);
    expect(await queue(live)).toBe(0);
    expect(await queue("0195f0c2-7b1e-7000-8000-000000000001")).toBe(0);
    await w.core.eraseReview(tenantId, draft);
    expect(await queue(draft)).toBe(0);
    expect(await batchKeys(tenantId)).toEqual([]);

    await w.core.eraseReview(tenantId, live);
    expect(await batchKeys(tenantId)).toEqual([{ batchKey: `erase:${live}`, status: "pending" }]);
  });

  it("queues a product review's removal for product partners and a store review's for Google Seller Ratings", async () => {
    const { id: tenantId } = await w.tenant("removal-subject.myshopify.com");
    const product = await publishedProductReview(tenantId, "prod-sk", 4, "sk-product");
    const store = await publishedStoreReview(tenantId, 5, "sk-store");
    const svc = deliveryService(recorder());
    await bazaarvoiceTarget(svc, tenantId);
    for (const partner of ["walmart", "powerreviews", "google_seller_ratings"] as const) {
      await pushTarget(svc, tenantId, partner);
    }

    await w.core.eraseReview(tenantId, product);
    const productRemovals = ["bazaarvoice", "powerreviews", "walmart"].map((partner) => ({
      partner,
      batchKey: `erase:${product}`,
      removed: [product],
    }));
    expect(await removalRows(tenantId)).toEqual(productRemovals);
    await w.core.eraseReview(tenantId, store);
    expect(await removalRows(tenantId)).toEqual([
      productRemovals[0],
      { partner: "google_seller_ratings", batchKey: `erase:${store}`, removed: [store] },
      ...productRemovals.slice(1),
    ]);

    await w.pool.query("delete from retail_syndication_delivery where tenant_id = $1", [tenantId]);
    await uninstall(tenantId);
    await w.core.requestTenantRedaction(tenantId);
    const batchKey = `shop-redact:${tenantId}:0`;
    expect(
      await svc.enqueueRemovalForTargets(tenantId, { batchKey: `shop-redact:${tenantId}` }),
    ).toBe(4);
    expect(await removalRows(tenantId)).toEqual([
      { partner: "bazaarvoice", batchKey, removed: [product] },
      { partner: "google_seller_ratings", batchKey, removed: [store] },
      { partner: "powerreviews", batchKey, removed: [] },
      { partner: "walmart", batchKey, removed: [product] },
    ]);
  });

  it("holds an ordinary snapshot back, unsent, when the tenant is uninstalled after the claim", async () => {
    const { id: tenantId } = await w.tenant("uninstall-mid-dispatch.myshopify.com");
    await publishedProductReview(tenantId, "prod-um", 4, "um-4");
    const rec = recorder();
    const setup = deliveryService(rec);
    const target = await pushTarget(setup, tenantId, "powerreviews");
    const { deliveryId } = await setup.enqueueDelivery(tenantId, target.id, { batchKey: "um" });
    let uninstalled = false;
    const dispatcher = deliveryService(rec, {
      pool: hookedPool(async () => {
        if (uninstalled || (await leasedTargets(tenantId)) !== 1) return;
        uninstalled = true;
        await uninstall(tenantId);
      }),
    });

    expect(await dispatcher.dispatchDueDeliveries(tenantId)).toEqual({
      claimed: 1,
      delivered: 0,
      retried: 0,
      deadLettered: 0,
    });
    expect(uninstalled).toBe(true);
    expect(rec.requests).toEqual([]);
    expect(await deliveryRow(deliveryId)).toMatchObject({
      status: "pending",
      attempts: 0,
      lastError: null,
      nextAttemptAt: w.clock.now(),
    });
    expect(await leasedTargets(tenantId)).toBe(0);
    await expect(
      setup.enqueueDelivery(tenantId, target.id, { batchKey: "um-2" }),
    ).rejects.toMatchObject({ code: "illegal_transition" });
  });

  it.each([
    ["sends within what is left of the lease", 5000, 1],
    ["does not send once the lease cannot cover a send", 500, 0],
  ] as const)("%s after a slow lease renewal", async (_name, leftMs, sent) => {
    const { id: tenantId } = await w.tenant(`slow-renewal-${leftMs}.myshopify.com`);
    await publishedProductReview(tenantId, "prod-sr", 4, `sr-${leftMs}`);
    const rec = recorder();
    const setup = deliveryService(rec);
    const target = await bazaarvoiceTarget(setup, tenantId);
    const { deliveryId } = await setup.enqueueDelivery(tenantId, target.id, { batchKey: "sr" });
    let renewing = false;
    const dispatcher = deliveryService(rec, {
      // Delay acquisition for the final lease renewal, before reading approved text.
      onPrepared: () => {
        renewing = true;
      },
      pool: hookedPool(async () => {
        if (!renewing) return;
        renewing = false;
        w.clock.advance(SYNDICATION_DISPATCH_LEASE_MS - leftMs);
      }),
    });

    expect(await dispatcher.dispatchDueDeliveries(tenantId)).toMatchObject({
      claimed: 1,
      delivered: sent,
    });
    expect(rec.requests.map((request) => request.timeoutMs)).toEqual(sent ? [leftMs] : []);
    expect(await deliveryRow(deliveryId)).toMatchObject(
      sent ? { status: "delivered", attempts: 1 } : { status: "pending", attempts: 0 },
    );
    expect(await leasedTargets(tenantId)).toBe(0);
  });

  it("does not record a result once its target lease has run out during the send", async () => {
    const { id: tenantId } = await w.tenant("lease-expired-send.myshopify.com");
    await publishedProductReview(tenantId, "prod-le", 4, "le-4");
    const rec = recorder();
    const setup = deliveryService(rec);
    const target = await bazaarvoiceTarget(setup, tenantId);
    const { deliveryId } = await setup.enqueueDelivery(tenantId, target.id, { batchKey: "le" });
    for (const status of [200, 503]) {
      rec.status = status;
      const stale = deliveryService(rec, {
        onSend: () => w.clock.advance(SYNDICATION_DISPATCH_LEASE_MS),
      });
      expect(await stale.dispatchDueDeliveries(tenantId)).toEqual({
        claimed: 1,
        delivered: 0,
        retried: 0,
        deadLettered: 0,
      });
      expect(await deliveryRow(deliveryId)).toMatchObject({
        status: "pending",
        attempts: 0,
        lastHttpStatus: null,
      });
    }
    expect(rec.requests[0]?.timeoutMs).toBe(DEFAULT_SYNDICATION_TIMEOUT_MS);

    rec.status = 200;
    expect(await setup.dispatchDueDeliveries(tenantId)).toMatchObject({ claimed: 1, delivered: 1 });
  });

  it("does not record a result when its target lease runs out while it waits for a connection", async () => {
    const { id: tenantId } = await w.tenant("lease-expired-connect.myshopify.com");
    await publishedProductReview(tenantId, "prod-lc", 4, "lc-4");
    const rec = recorder();
    const setup = deliveryService(rec);
    const target = await bazaarvoiceTarget(setup, tenantId);
    const { deliveryId } = await setup.enqueueDelivery(tenantId, target.id, { batchKey: "lc" });
    for (const status of [200, 503]) {
      rec.status = status;
      let sent = false;
      const stale = deliveryService(rec, {
        onSend: () => {
          sent = true;
        },
        pool: hookedPool(async () => {
          if (!sent) return;
          sent = false;
          w.clock.advance(SYNDICATION_DISPATCH_LEASE_MS);
        }),
      });
      expect(await stale.dispatchDueDeliveries(tenantId)).toEqual({
        claimed: 1,
        delivered: 0,
        retried: 0,
        deadLettered: 0,
      });
      expect(await deliveryRow(deliveryId)).toMatchObject({
        status: "pending",
        attempts: 0,
        lastHttpStatus: null,
      });
    }
    expect(rec.requests).toHaveLength(2);

    rec.status = 200;
    expect(await setup.dispatchDueDeliveries(tenantId)).toMatchObject({ claimed: 1, delivered: 1 });
  });
});

describe("Shop App sync", () => {
  const session = {
    graphqlEndpoint: "https://shopapp.myshopify.com/admin/api/{version}/graphql.json",
    accessToken: "shpat_test_token",
  };

  function shopApp(
    tenantResult: (body: {
      query: string;
      variables: Record<string, unknown>;
    }) => unknown | Promise<unknown>,
    calls: { query: string; variables: Record<string, unknown> }[],
    withSession = true,
    maxPayloadBytes?: number,
    overrides: Partial<ShopAppSyncServiceDeps> = {},
  ) {
    const importer = createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring: keyringK1,
      core: w.core,
      resolveProductId: ({ productId }) => productId,
    });
    return createShopAppSyncService({
      pool: w.pool,
      clock: w.clock,
      importer,
      resolveShopSession: async () => (withSession ? session : null),
      ...(maxPayloadBytes === undefined ? {} : { maxPayloadBytes }),
      ...overrides,
      fetchImpl: async (_url, init) => {
        if (typeof init?.body !== "string") throw new Error("expected a JSON request body");
        const body = JSON.parse(init.body) as {
          query: string;
          variables: Record<string, unknown>;
        };
        calls.push(body);
        return new Response(JSON.stringify(await tenantResult(body)), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
  }

  it("reads only the latest ten Shop batches in stable order as the app role without a host call", async () => {
    const { id } = await w.tenant();
    const other = await w.tenant();
    await installTestShop(w, id);
    await installTestShop(w, other.id);
    const startedAt = w.clock.now();
    const newest = new Date(startedAt.getTime() + 1000);
    const counts = {
      queuedForModeration: 0,
      merged: 1,
      tombstoneSkipped: 2,
      unmapped: 3,
      conflicts: 4,
    };
    // Reverse physical order and tie ten timestamps across the limit. The newest batch has the largest UUID.
    await w.pool.query(
      `insert into import_batch (id, tenant_id, source, file_hash, status, counts, unmapped, created_at, finished_at)
       select lpad(n::text, 32, '0')::uuid, $1, 'shop_app', 'private-hash-' || n, 'completed',
              $2::jsonb || jsonb_build_object('created',n,'rating',5,'note','private text'),
              '[{"email":"private@example.com"}]', case when n=11 then $4::timestamptz else $3::timestamptz end, $4
       from generate_series(11, 1, -1) n`,
      [id, counts, startedAt, newest],
    );
    await w.pool.query(
      `insert into import_batch (tenant_id, source, file_hash, status, created_at)
       values ($1, 'import_yotpo', 'other-source', 'running', $3),
              ($2, 'shop_app', 'other-store', 'running', $3)`,
      [id, other.id, new Date(newest.getTime() + 1000)],
    );
    const pool = await reviewsAppPool(w.pool, 1);
    try {
      const resolveShopSession = vi.fn(async () => null);
      const host = vi.fn();
      const svc = shopApp(host, [], true, undefined, { pool, resolveShopSession });
      const expected = {
        batches: [11, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((created) => ({
          startedAt: created === 11 ? newest : startedAt,
          finishedAt: newest,
          status: "completed",
          counts: { ...counts, created },
        })),
      };
      expect(await svc.shopIntake(id)).toStrictEqual(expected);
      expect((await svc.shopIntake(other.id)).batches).toHaveLength(1);
      expect(await svc.shopIntake(id)).toStrictEqual(expected);
      expect(resolveShopSession).not.toHaveBeenCalled();
      expect(host).not.toHaveBeenCalled();
    } finally {
      await pool.end();
    }
  });

  it("keeps Shop intake counts unknown for incomplete or malformed historical batches", async () => {
    const { id } = await w.tenant();
    await installTestShop(w, id);
    const valid = {
      created: 1000,
      queuedForModeration: 1000,
      merged: 0,
      tombstoneSkipped: 0,
      unmapped: 0,
      conflicts: 0,
    };
    const finishedAt = w.clock.now();
    const cases = [
      { status: "running", finishedAt: null, counts: valid },
      { status: "failed", finishedAt, counts: valid },
      { status: "completed", finishedAt: null, counts: valid },
      ...[
        { ...valid, created: 1001 },
        { ...valid, queuedForModeration: -1 },
        { ...valid, merged: 0.5 },
        { ...valid, tombstoneSkipped: "0" },
        { ...valid, unmapped: null },
        { ...valid, conflicts: undefined },
        valid,
      ].map((counts) => ({ status: "completed", finishedAt, counts })),
    ];
    const batches = [];
    for (const [index, row] of cases.entries()) {
      const startedAt = new Date(finishedAt.getTime() - index * 1000);
      await w.pool.query(
        `insert into import_batch (tenant_id, source, file_hash, status, counts, created_at, finished_at)
         values ($1, 'shop_app', $2, $3, $4, $5, $6)`,
        [id, String(index), row.status, row.counts, startedAt, row.finishedAt],
      );
      batches.push({
        startedAt,
        finishedAt: row.finishedAt,
        status: row.status,
        counts: index === cases.length - 1 ? valid : null,
      });
    }
    const svc = shopApp(() => ({}), []);
    expect(await svc.shopIntake(id)).toStrictEqual({ batches });
  });

  it("refuses Shop intake for a mismatched or inactive installation and a deactivated tenant", async () => {
    const domain = "shop-intake.myshopify.com";
    const { id } = await w.tenant(domain);
    const resolveShopSession = vi.fn(async () => session);
    const svc = shopApp(() => ({}), [], true, undefined, { resolveShopSession });
    await expect(svc.shopIntake(id)).rejects.toMatchObject({ code: "not_found" });
    await w.pool.query(
      `insert into host_install (tenant_id, host, shop_domain, installed_at, updated_at)
       values ($1, 'shopify', $2, $3, $3)`,
      [id, domain.toUpperCase(), w.clock.now()],
    );
    expect(await svc.shopIntake(id)).toEqual({ batches: [] });
    for (const [host, shop, state, removed] of [
      ["commerce", domain, "installed", null],
      ["shopify", "other.myshopify.com", "installed", null],
      ["shopify", domain, "uninstalled", null],
      ["shopify", domain, "installed", w.clock.now()],
    ] as const) {
      await w.pool.query(
        `update host_install set host=$2, shop_domain=$3, install_state=$4, uninstalled_at=$5
         where tenant_id=$1`,
        [id, host, shop, state, removed],
      );
      expect(await tenantInstall(w.pool, id)).toMatchObject({ connected: false });
      await expect(svc.shopIntake(id)).rejects.toMatchObject({ code: "not_found" });
      await expect(
        svc.syncProductReviewsToShopApp(id, "123", { manual: true }),
      ).rejects.toMatchObject({ code: "not_found" });
      expect(resolveShopSession).not.toHaveBeenCalled();
    }
    const uninstalled = await w.tenant();
    await w.pool.query("update tenant set uninstalled_at=$2 where id=$1", [
      uninstalled.id,
      w.clock.now(),
    ]);
    await expect(svc.shopIntake(uninstalled.id)).rejects.toMatchObject({ code: "not_found" });
  });

  it.each([true, false])(
    "rejects a replacement installation during session resolution (manual=%s)",
    async (manual) => {
      const shop = `shop-reinstalled-${manual}.myshopify.com`;
      const { id } = await w.tenant(shop);
      await installTestShop(w, id);
      const host = vi.fn(() => metafieldOk);
      const options = manual ? { manual: true as const } : {};
      const svc = shopApp(host, [], true, undefined, {
        async resolveShopSession() {
          await withTenantTransaction(w.pool, id, (db) =>
            markTenantUninstalled(db, id, w.clock.now()),
          );
          expect(await ensureManagedShopifyTenant(w.pool, shop, w.clock.now())).toBe(id);
          return session;
        },
      });
      await expect(svc.syncProductReviewsToShopApp(id, "123", options)).rejects.toMatchObject({
        code: "not_found",
      });
      expect(host).not.toHaveBeenCalled();
      expect(
        (await w.pool.query("select 1 from shop_app_sync_lease where tenant_id=$1", [id])).rows,
      ).toEqual([]);
      const fresh = shopApp(host, []);
      await fresh.syncProductReviewsToShopApp(id, "123", options);
      expect(host).toHaveBeenCalledOnce();
    },
  );

  it("writes every published rating and disclosure to the shop_app_sync metafield, failing closed", async () => {
    const { id: tenantId } = await w.tenant("shopapp.myshopify.com");
    await publishedProductReview(tenantId, "123456", 2, "sa-2");
    await publishedProductReview(tenantId, "123456", 5, "sa-5");
    const calls: { query: string; variables: Record<string, unknown> }[] = [];
    const ok = shopApp(
      () => ({ data: { metafieldsSet: { metafields: [], userErrors: [] } } }),
      calls,
    );
    expect(await ok.syncProductReviewsToShopApp(tenantId, "gid://shopify/Product/123456")).toEqual({
      productId: "123456",
      reviewCount: 2,
    });
    const metafield = (calls[0]!.variables.metafields as Record<string, string>[])[0]!;
    expect(metafield).toMatchObject({
      ownerId: "gid://shopify/Product/123456",
      namespace: "$app:archway_reviews",
      key: "shop_app_sync",
      type: "json",
    });
    const value = JSON.parse(metafield.value!) as {
      summary: { reviewCount: number; averageRating: number };
      reviews: { rating: number; disclosures: Record<string, unknown> }[];
    };
    expect(value.summary).toMatchObject({ reviewCount: 2, averageRating: 3.5 });
    expect(value.reviews.map((r) => r.rating).toSorted()).toEqual([2, 5]);
    expect(value.reviews[0]!.disclosures).toHaveProperty("insiderLabel");

    const userErrors = shopApp(
      () => ({
        data: { metafieldsSet: { metafields: [], userErrors: [{ message: "bad value" }] } },
      }),
      [],
    );
    await expect(userErrors.syncProductReviewsToShopApp(tenantId, "123456")).rejects.toMatchObject({
      code: "user_errors",
    });
    const gqlErrors = shopApp(() => ({ errors: [{ message: "throttled" }] }), []);
    await expect(gqlErrors.syncProductReviewsToShopApp(tenantId, "123456")).rejects.toMatchObject({
      code: "graphql_errors",
    });
    const noSession = shopApp(() => ({}), [], false);
    await expect(noSession.syncProductReviewsToShopApp(tenantId, "123456")).rejects.toMatchObject({
      code: "no_session",
    });
    await expect(ok.syncProductReviewsToShopApp(tenantId, "not a product")).rejects.toMatchObject({
      code: "invalid_command",
    });
  });

  it("ingests Shop App reviews idempotently, strips control characters and refuses tombstones", async () => {
    const { id: tenantId } = await w.tenant("shopapp-in.myshopify.com");
    const svc = shopApp(() => ({}), []);
    const nul = String.fromCharCode(0);
    const bell = String.fromCharCode(7);
    const createdAt = new Date(w.clock.now().getTime() - DAY).toISOString();
    const valid = [
      {
        id: "sa-review-1",
        productId: "gid://shopify/Product/777",
        rating: 1,
        title: "Disappointed",
        body: `Arrived broken${nul}${bell}, sadly.`,
        authorName: "Pat",
        createdAt,
        verifiedPurchase: true,
        orderId: "gid://shopify/Order/9001",
      },
      {
        id: "sa-review-2",
        productId: "777",
        rating: 5,
        body: "Love it, would buy again.",
        createdAt,
        verifiedPurchase: false,
      },
    ];
    const invalid = [
      { ...valid[1], id: "sa-bad-rating", rating: 6 },
      { ...valid[1], id: "sa-no-flag", verifiedPurchase: undefined },
      { ...valid[0], id: "sa-no-order", orderId: undefined },
      { ...valid[1], id: "sa-bad-product", productId: "../etc" },
      "not an object",
    ];

    expect(await svc.ingestShopAppReviews(tenantId, [...valid, ...invalid])).toEqual({
      imported: 2,
      skippedTombstoned: 0,
      skippedDuplicate: 0,
      invalid: 5,
    });
    const { rows } = await w.pool.query<{ source: string; sourceId: string; body: string }>(
      `select r.source::text as source, x.source_id as "sourceId", v.body
       from review r
       join review_external_ref x on x.review_id = r.id
       join review_revision v on v.review_id = r.id and v.n = r.current_revision
       where r.tenant_id = $1 order by x.source_id`,
      [tenantId],
    );
    expect(rows.map((r) => [r.source, r.sourceId])).toEqual([
      ["shop_app", "sa-review-1"],
      ["shop_app", "sa-review-2"],
    ]);
    expect(rows[0]!.body).toBe("Arrived broken, sadly.");

    w.clock.advance(1000);
    expect(await svc.ingestShopAppReviews(tenantId, valid)).toEqual({
      imported: 0,
      skippedTombstoned: 0,
      skippedDuplicate: 2,
      invalid: 0,
    });

    const { rows: erased } = await w.pool.query<{ id: string }>(
      `select review_id as id from review_external_ref
       where tenant_id = $1 and source = 'shop_app' and source_id = 'sa-review-1'`,
      [tenantId],
    );
    await w.core.eraseReview(tenantId, erased[0]!.id);
    await w.core.markOutboxDone(
      tenantId,
      (await w.core.outbox(tenantId)).map((j) => j.id),
    );
    await w.core.finalizeErasure(tenantId, erased[0]!.id);
    w.clock.advance(1000);
    expect(await svc.ingestShopAppReviews(tenantId, [valid[0]])).toEqual({
      imported: 0,
      skippedTombstoned: 1,
      skippedDuplicate: 0,
      invalid: 0,
    });

    await expect(svc.ingestShopAppReviews(tenantId, { not: "an array" })).rejects.toMatchObject({
      code: "invalid_command",
    });
  });
  type GraphqlCall = { query: string; variables: Record<string, unknown> };
  const metafieldOk = { data: { metafieldsSet: { metafields: [], userErrors: [] } } };

  function writtenValue(call: GraphqlCall) {
    const metafield = (call.variables.metafields as Record<string, string>[])[0]!;
    return JSON.parse(metafield.value!) as {
      summary: {
        reviewCount: number;
        averageRating: number | null;
        ratingHistogram: Record<string, number>;
      };
      reviews: { id: string; rating: number; submittedAt: string }[];
    };
  }

  it("serializes syncs of one product in a process and holds no transaction across the host write", async () => {
    const { id: tenantId } = await w.tenant("shopapp-race.myshopify.com");
    const reviewId = await publishedProductReview(tenantId, "424242", 4, "race-4");

    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => (releaseFirst = resolve));
    let inFlight = 0;
    let maxInFlight = 0;
    const calls: GraphqlCall[] = [];
    const respond = async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (calls.length === 1) await firstHeld;
      inFlight -= 1;
      return metafieldOk;
    };
    const a = shopApp(respond, calls);

    const first = a.syncProductReviewsToShopApp(tenantId, "424242");
    await expect.poll(() => calls.length).toBe(1);
    const open = await w.pool.query<{ n: number }>(
      `select count(*)::int as n from pg_stat_activity
       where datname = current_database() and state like 'idle in transaction%'`,
    );
    expect(open.rows[0]!.n).toBe(0);
    await w.core.eraseReview(tenantId, reviewId);
    const second = a.syncProductReviewsToShopApp(tenantId, "424242");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls).toHaveLength(1);
    releaseFirst();

    expect(await first).toEqual({ productId: "424242", reviewCount: 1 });
    expect(await second).toEqual({ productId: "424242", reviewCount: 0 });
    expect(maxInFlight).toBe(1);
    expect(calls.map((c) => writtenValue(c).summary.reviewCount)).toEqual([1, 0]);
    expect(writtenValue(calls[1]!).reviews).toEqual([]);

    const sameProcess = await Promise.all([
      a.syncProductReviewsToShopApp(tenantId, "424242"),
      a.syncProductReviewsToShopApp(tenantId, "gid://shopify/Product/424242"),
    ]);
    expect(sameProcess.map((r) => r.reviewCount)).toEqual([0, 0]);
    expect(maxInFlight).toBe(1);
  });

  it("orders one product's writes across separate workers and holds no connection during the host write", async () => {
    const { id: tenantId } = await w.tenant("shopapp-workers.myshopify.com");
    await publishedProductReview(tenantId, "434343", 4, "workers-1");
    const syncPool = new pg.Pool({ connectionString: w.pool.options.connectionString, max: 4 });
    try {
      let releaseFirst!: () => void;
      const firstHeld = new Promise<void>((resolve) => (releaseFirst = resolve));
      const calls: GraphqlCall[] = [];
      const completed: number[] = [];
      const respond = async (body: GraphqlCall) => {
        if (calls.length === 1) await firstHeld;
        completed.push(writtenValue(body).summary.reviewCount);
        return metafieldOk;
      };
      const a = shopApp(respond, calls, true, undefined, { pool: syncPool });
      const b = shopApp(respond, calls, true, undefined, { pool: syncPool });

      const first = a.syncProductReviewsToShopApp(tenantId, "434343");
      await expect.poll(() => calls.length).toBe(1);
      expect(syncPool.totalCount - syncPool.idleCount).toBe(0);

      await publishedProductReview(tenantId, "434343", 5, "workers-2");
      const second = b.syncProductReviewsToShopApp(tenantId, "434343");
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(calls).toHaveLength(1);
      releaseFirst();

      expect(await first).toEqual({ productId: "434343", reviewCount: 1 });
      expect(await second).toEqual({ productId: "434343", reviewCount: 2 });
      expect(completed).toEqual([1, 2]);
    } finally {
      await syncPool.end();
    }
  });

  it("releases the product lease when the host write fails", async () => {
    const { id: tenantId } = await w.tenant("shopapp-lease-error.myshopify.com");
    await publishedProductReview(tenantId, "454545", 3, "lease-error");
    const failing = shopApp(() => ({ errors: [{ message: "throttled" }] }), []);
    await expect(failing.syncProductReviewsToShopApp(tenantId, "454545")).rejects.toMatchObject({
      code: "graphql_errors",
    });
    const calls: GraphqlCall[] = [];
    const next = shopApp(() => metafieldOk, calls, true, undefined, { leaseWaitMs: 50 });
    expect(await next.syncProductReviewsToShopApp(tenantId, "454545")).toEqual({
      productId: "454545",
      reviewCount: 1,
    });
    expect(calls).toHaveLength(1);
  });

  it("stops the old manual sync before resolving a session after a reinstall during lease contention", async () => {
    const shop = "shop-lease-reinstall.myshopify.com";
    const { id } = await w.tenant(shop);
    await installTestShop(w, id);
    await w.pool.query(
      `insert into shop_app_sync_lease (tenant_id, product_id, lease_token, leased_until)
       values ($1,'464646',gen_random_uuid(),clock_timestamp()+ interval '1 minute')`,
      [id],
    );
    let attempts = 0;
    const pool = hookedPool(async () => {
      if (++attempts !== 2) return;
      await withTenantTransaction(w.pool, id, (db) => markTenantUninstalled(db, id, w.clock.now()));
      expect(await ensureManagedShopifyTenant(w.pool, shop, w.clock.now())).toBe(id);
      await w.pool.query(
        "update shop_app_sync_lease set leased_until=clock_timestamp() where tenant_id=$1",
        [id],
      );
    });
    const resolveShopSession = vi.fn(async () => session);
    const host = vi.fn(() => metafieldOk);
    const svc = shopApp(host, [], true, undefined, { pool, resolveShopSession });
    await expect(
      svc.syncProductReviewsToShopApp(id, "464646", { manual: true }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(attempts).toBe(2);
    expect(resolveShopSession).not.toHaveBeenCalled();
    expect(host).not.toHaveBeenCalled();
    await svc.syncProductReviewsToShopApp(id, "464646", { manual: true });
    expect(host).toHaveBeenCalledOnce();
  });

  it("waits out another worker's live lease and reclaims it once it expires", async () => {
    const { id: tenantId } = await w.tenant("shopapp-lease-expiry.myshopify.com");
    await publishedProductReview(tenantId, "464646", 5, "lease-expiry");
    await w.pool.query(
      `insert into shop_app_sync_lease (tenant_id, product_id, lease_token, leased_until)
       values ($1, '464646', gen_random_uuid(), now() + interval '1 minute')`,
      [tenantId],
    );
    const calls: GraphqlCall[] = [];
    const svc = shopApp(() => metafieldOk, calls, true, undefined, { leaseWaitMs: 50 });
    await expect(svc.syncProductReviewsToShopApp(tenantId, "464646")).rejects.toMatchObject({
      code: "lease_busy",
    });
    expect(calls).toEqual([]);

    await w.pool.query(
      `update shop_app_sync_lease set leased_until = now() - interval '1 second'
       where tenant_id = $1`,
      [tenantId],
    );
    expect(await svc.syncProductReviewsToShopApp(tenantId, "464646")).toEqual({
      productId: "464646",
      reviewCount: 1,
    });
    expect(calls).toHaveLength(1);
    const lease = await w.pool.query(
      "select lease_token, leased_until from shop_app_sync_lease where tenant_id = $1",
      [tenantId],
    );
    expect(lease.rows).toEqual([]);
  });

  it.each([
    [
      "a held row lock",
      "select 1 from shop_app_sync_lease where tenant_id = $1 and product_id = '474747' for update",
    ],
    [
      "an uncommitted delete",
      "delete from shop_app_sync_lease where tenant_id = $1 and product_id = '474747'",
    ],
  ])(
    "starts a fresh lease once a claim delayed by %s gets the row, and still writes in order",
    async (_, hold) => {
      const leaseMs = 3000;
      const { id: tenantId } = await w.tenant();
      await publishedProductReview(tenantId, "474747", 4, "delay-1");
      await w.pool.query(
        `insert into shop_app_sync_lease (tenant_id, product_id, lease_token, leased_until)
       values ($1, '474747', gen_random_uuid(), now() - interval '1 second')`,
        [tenantId],
      );
      const leaseLeftMs = async () =>
        (
          await w.pool.query<{ ms: number }>(
            `select (extract(epoch from (leased_until - clock_timestamp())) * 1000)::float8 as ms
           from shop_app_sync_lease where tenant_id = $1 and product_id = '474747'`,
            [tenantId],
          )
        ).rows[0]!.ms;
      const poolA = await reviewsAppPool(w.pool, 1);
      const poolB = await reviewsAppPool(w.pool, 1);
      const holder = await w.pool.connect();
      try {
        let releaseFirst!: () => void;
        const firstHeld = new Promise<void>((resolve) => (releaseFirst = resolve));
        const calls: GraphqlCall[] = [];
        const completed: number[] = [];
        const leftAtClaim: number[] = [];
        const leftAtHost: number[] = [];
        const respond = async (body: GraphqlCall) => {
          if (calls.length === 1) {
            leftAtHost.push(await leaseLeftMs());
            expect(poolA.totalCount - poolA.idleCount).toBe(0);
            await firstHeld;
          }
          completed.push(writtenValue(body).summary.reviewCount);
          return metafieldOk;
        };
        const timing = { leaseMs, hostDeadlineMs: 2000 };
        const a = shopApp(respond, calls, true, undefined, {
          ...timing,
          pool: poolA,
          resolveShopSession: async () => {
            leftAtClaim.push(await leaseLeftMs());
            return session;
          },
        });
        const b = shopApp(respond, calls, true, undefined, { ...timing, pool: poolB });

        await holder.query("begin");
        await holder.query(hold, [tenantId]);
        const first = a.syncProductReviewsToShopApp(tenantId, "474747");
        await expect
          .poll(async () => {
            const { rows } = await w.pool.query<{ n: number }>(
              `select count(*)::int as n from pg_stat_activity
             where datname = current_database() and wait_event_type = 'Lock'`,
            );
            return rows[0]!.n;
          })
          .toBe(1);
        await new Promise((resolve) => setTimeout(resolve, 2500));
        await holder.query("commit");

        await expect.poll(() => leftAtHost.length).toBe(1);
        expect(leftAtClaim[0]).toBeGreaterThan(leaseMs - 500);
        expect(leftAtHost[0]).toBeGreaterThan(leaseMs - 500);

        await publishedProductReview(tenantId, "474747", 5, "delay-2");
        const second = b.syncProductReviewsToShopApp(tenantId, "474747");
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(calls).toHaveLength(1);
        releaseFirst();

        expect(await first).toEqual({ productId: "474747", reviewCount: 1 });
        expect(await second).toEqual({ productId: "474747", reviewCount: 2 });
        expect(completed).toEqual([1, 2]);
      } finally {
        await holder.query("rollback").catch(() => {});
        holder.release();
        await poolA.end();
        await poolB.end();
      }
    },
  );

  it("refuses the host write when the lease is lost or cannot cover the host deadline", async () => {
    const { id: tenantId } = await w.tenant("shopapp-lease-short.myshopify.com");
    await publishedProductReview(tenantId, "484848", 4, "short-1");
    const calls: GraphqlCall[] = [];
    const short = shopApp(() => metafieldOk, calls, true, undefined, { leaseMs: 900 });
    await expect(short.syncProductReviewsToShopApp(tenantId, "484848")).rejects.toMatchObject({
      code: "timeout",
    });
    const lost = shopApp(() => metafieldOk, calls, true, undefined, {
      resolveShopSession: async () => {
        await w.pool.query("delete from shop_app_sync_lease where tenant_id = $1", [tenantId]);
        return session;
      },
    });
    await expect(lost.syncProductReviewsToShopApp(tenantId, "484848")).rejects.toMatchObject({
      code: "lease_lost",
    });
    expect(calls).toEqual([]);
  });

  it("refuses to write a metafield payload over the byte cap and sends nothing", async () => {
    const { id: tenantId } = await w.tenant("shopapp-cap.myshopify.com");
    await publishedProductReview(tenantId, "616161", 5, "sa-cap");
    const calls: GraphqlCall[] = [];
    const svc = shopApp(() => metafieldOk, calls, true, 200);
    await expect(svc.syncProductReviewsToShopApp(tenantId, "616161")).rejects.toMatchObject({
      code: "payload_too_large",
    });
    expect(calls).toEqual([]);
    expect(
      await shopApp(() => metafieldOk, calls).syncProductReviewsToShopApp(tenantId, "616161"),
    ).toEqual({ productId: "616161", reviewCount: 1 });
    expect(calls).toHaveLength(1);
  });

  it("sends nothing to the shop_app_sync metafield when confirmSend refuses the write", async () => {
    const { id: tenantId } = await w.tenant("shopapp-confirm.myshopify.com");
    await publishedProductReview(tenantId, "515151", 5, "sa-confirm");
    const calls: GraphqlCall[] = [];
    const svc = shopApp(() => metafieldOk, calls);

    expect(
      await svc.syncProductReviewsToShopApp(tenantId, "515151", {
        confirmSend: () => Promise.resolve(false),
      }),
    ).toEqual({ productId: "515151", reviewCount: 1, skipped: true });
    expect(calls).toEqual([]);

    expect(
      await svc.syncProductReviewsToShopApp(tenantId, "515151", {
        confirmSend: () => Promise.resolve(true),
      }),
    ).toEqual({ productId: "515151", reviewCount: 1 });
    expect(calls).toHaveLength(1);
  });

  it("summarizes every published review in SQL but writes only the newest 100", async () => {
    const { id: tenantId } = await w.tenant("shopapp-many.myshopify.com");
    const importer = createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring: keyringK1,
      core: w.core,
      resolveProductId: ({ productId }) => productId,
    });
    const base = w.clock.now().getTime() - 200 * DAY;
    const total = SHOP_APP_SYNC_MAX_REVIEWS + 5;
    const report = await importer.importNormalizedRows(tenantId, {
      source: "import_judgeme",
      fileHash: `shopapp-many-${tenantId}`,
      rows: Array.from({ length: total }, (_, i) => ({
        source: "import_judgeme" as const,
        sourceId: `jm-many-${i}`,
        subjectKind: "product" as const,
        productId: "555",
        productHandle: null,
        sku: null,
        title: `Title ${i}`,
        body: `Distinct published body number ${i} for the volume check.`,
        rating: (i % 5) + 1,
        submittedAt: new Date(base + i * DAY),
        authorName: `Author ${i}`,
        authorEmail: `many-${i}@example.com`,
        sourceStatus: "published" as const,
        replyBody: null,
        replyDate: null,
        replyIsPublic: false,
        imageUrls: [],
        vendorVerifiedClaim: false,
      })),
    });
    expect(report.counts.publishedOnImport).toBe(total);

    const calls: GraphqlCall[] = [];
    const svc = shopApp(() => metafieldOk, calls);
    expect(await svc.syncProductReviewsToShopApp(tenantId, "555")).toEqual({
      productId: "555",
      reviewCount: total,
    });
    const value = writtenValue(calls[0]!);
    expect(value.summary).toEqual({
      reviewCount: total,
      averageRating: 3,
      ratingHistogram: { "1": 21, "2": 21, "3": 21, "4": 21, "5": 21 },
    });
    expect(value.reviews).toHaveLength(SHOP_APP_SYNC_MAX_REVIEWS);
    expect(value.reviews[0]!.submittedAt).toBe(new Date(base + (total - 1) * DAY).toISOString());
    expect(value.reviews.at(-1)!.submittedAt).toBe(new Date(base + 5 * DAY).toISOString());
  });

  it("treats an identical delivery in the same millisecond as a duplicate, not a batch conflict", async () => {
    const { id: tenantId } = await w.tenant("shopapp-same-ms.myshopify.com");
    const svc = shopApp(() => ({}), []);
    const rows = [shopAppRow("sa-ms-1", "888"), shopAppRow("sa-ms-2", "888")];
    expect(await svc.ingestShopAppReviews(tenantId, rows)).toMatchObject({ imported: 2 });
    expect(await svc.ingestShopAppReviews(tenantId, rows)).toEqual({
      imported: 0,
      skippedTombstoned: 0,
      skippedDuplicate: 2,
      invalid: 0,
    });
  });

  it("replays a published Shop App review without reopening moderation, and still honors tombstones", async () => {
    const { id: tenantId } = await w.tenant("shopapp-replay.myshopify.com");
    const svc = shopApp(() => ({}), []);
    const kept = shopAppRow("sa-replay-kept", "999");
    const erasedRow = shopAppRow("sa-replay-erased", "999");
    expect(await svc.ingestShopAppReviews(tenantId, [kept, erasedRow])).toMatchObject({
      imported: 2,
    });
    const refs = await w.pool.query<{ sourceId: string; reviewId: string }>(
      `select source_id as "sourceId", review_id as "reviewId" from review_external_ref
       where tenant_id = $1 and source = 'shop_app'`,
      [tenantId],
    );
    const idOf = (sourceId: string) => refs.rows.find((r) => r.sourceId === sourceId)!.reviewId;
    await w.decide(tenantId, idOf(kept.id), { action: "publish" }, lead, "pub-sa-replay");

    expect(await svc.ingestShopAppReviews(tenantId, [kept])).toEqual({
      imported: 0,
      skippedTombstoned: 0,
      skippedDuplicate: 1,
      invalid: 0,
    });
    const remoderation = await w.pool.query<{ n: number }>(
      `select count(*)::int as n from remoderation_item where tenant_id = $1`,
      [tenantId],
    );
    expect(remoderation.rows[0]!.n).toBe(0);
    const state = await w.pool.query<{ state: string }>(`select state from review where id = $1`, [
      idOf(kept.id),
    ]);
    expect(state.rows[0]!.state).toBe("published");

    await w.core.eraseReview(tenantId, idOf(erasedRow.id));
    await w.core.markOutboxDone(
      tenantId,
      (await w.core.outbox(tenantId)).map((j) => j.id),
    );
    await w.core.finalizeErasure(tenantId, idOf(erasedRow.id));
    expect(await svc.ingestShopAppReviews(tenantId, [erasedRow])).toEqual({
      imported: 0,
      skippedTombstoned: 1,
      skippedDuplicate: 0,
      invalid: 0,
    });
  });
});
