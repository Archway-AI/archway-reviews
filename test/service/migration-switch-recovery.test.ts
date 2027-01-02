import type pg from "pg";
import { expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { reconcileRatings } from "../../src/domain/migration-reconciliation.ts";
import { createImportService, csvImportHashes } from "../../src/service/importers.ts";
import { createProductGroupService } from "../../src/service/product-groups.ts";
import {
  createRatingSyncService,
  type HostMetafieldWritePayload,
  type RatingSyncServiceDeps,
} from "../../src/service/rating-sync.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { withRepeatableReadTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createQueryCounter } from "../support/query-counter.ts";
import { createWorld, DAY, lead } from "../support/world.ts";

const skipDbMutation =
  Boolean(process.env.TEST_DATABASE_URL) && process.env.REVIEWS_ALLOW_DISPOSABLE_TEST_DB !== "1";

// Unset TEST_DATABASE_URL and run with REVIEWS_SWITCH_REHEARSAL=1, --maxWorkers=1
// and --silent=false for 100,001 identities per vendor and host and per-phase measurements.
// This tests a local pause. Real prior-provider restoration remains unverified.
const large = process.env.REVIEWS_SWITCH_REHEARSAL === "1";
const unit = large ? 1000 : 1;
const baseline = 90 * unit;
const start = 85 * unit;
const committed = 95 * unit;
const size = 100 * unit + 1;
const fault = committed + 1;
const vendors = [
  {
    source: "yotpo_csv",
    expectedSource: "import_yotpo",
    header: "Review ID,Product ID,Review Score,Review Content,Review Creation Date,Published",
    date: "2026-01-02",
    published: "true",
    hidden: "false",
  },
  {
    source: "judgeme_csv",
    expectedSource: "import_judgeme",
    header: "id,product_id,rating,body,review_date,curated",
    date: "2026-01-02 00:00:00 UTC",
    published: "ok",
    hidden: "spam",
  },
  {
    source: "okendo_csv",
    expectedSource: "import_okendo",
    header: "reviewId,productId,rating,body,dateCreated,status",
    date: "2026-01-02T00:00:00Z",
    published: "approved",
    hidden: "unpublished",
  },
] as const;
type Vendor = (typeof vendors)[number];
const scenarios = (["shopify", "commerce"] as const).flatMap((host) =>
  vendors.map((vendor) => ({ host, ...vendor })),
);
const held = (i: number) => i % 17 === 0;

function input(vendor: Vendor, from: number, until: number) {
  const { source } = vendor;
  const file: string[] = [vendor.header];
  for (let i = from; i < until; i++) {
    const product = i === fault ? 99 : (i % 7) + 1;
    const key = source === "okendo_csv" ? `shopify-${product}` : product;
    const status = held(i) ? vendor.hidden : vendor.published;
    file.push(`r${i},${key},${(i % 5) + 1},Switch review ${i},${vendor.date},${status}`);
  }
  const csv = file.join("\n");
  return {
    source,
    ...csvImportHashes(source, csv),
    chunks: [csv],
    batchSize: large ? 500 : 5,
  } as const;
}

// Build an independent expectation for each prefix without reading normalized imports.
function reference(count: number) {
  const buckets = new Map<string, number[]>();
  const group = [0, 0, 0, 0, 0];
  for (let i = 0; i < count; i++) {
    if (i % 17 === 0) continue;
    const id = i === fault ? "99" : String(1 + (i % 7));
    const stars = buckets.get(id) ?? [0, 0, 0, 0, 0];
    stars[i % 5] = stars[i % 5]! + 1;
    buckets.set(id, stars);
    group[i % 5] = group[i % 5]! + 1;
  }
  return {
    group: Object.fromEntries(group.map((n, i) => [i + 1, n])),
    published: group.reduce((a, b) => a + b),
    products: Array.from(buckets, ([id, stars]) => ({ scope: "product", id, stars })).toSorted(
      (a, b) => Number(a.id) - Number(b.id),
    ),
  };
}

async function inspect(
  pool: pg.Pool,
  tenant: string,
  count: number,
  published: number,
  expectedSource: Vendor["expectedSource"],
  ratingJobs = 0,
) {
  return withRepeatableReadTenantTransaction(pool, tenant, async (db) => {
    const { rows } = await db.query<{ baseline: Buffer; prefix: Buffer }>(
      `select count(*)::int as linked, count(distinct r.id)::int as identities,
        count(*) filter (where r.source::text=$5
          and r.product_id=case when i=$3 then '99' else (i%7+1)::text end
          and r.submitted_at=timestamptz '2026-01-02 00:00:00Z'
          and v.rating=i%5+1 and v.body='Switch review '||i
          and r.current_revision=1
          and case when i%17=0 then
            r.state='pending' and r.held_back_as='hidden' and r.published_rating is null
            and r.published_revision is null and d.id is null
          else r.state='published' and r.published_revision=1 and r.published_rating=v.rating
            and r.held_back_as is null and d.action='publish' and d.actor_kind='import'
            and d.revision_n=1 and d.state_after='published' end)::int as matched,
        sha256(convert_to(string_agg(r.id::text||coalesce(d.id::text,''),',' order by i)
          filter(where i<$6),'UTF8')) as baseline,
        sha256(convert_to(string_agg(r.id::text||coalesce(d.id::text,''),',' order by i)
          filter(where i<$4),'UTF8')) as prefix
       from generate_series(0,$2::int-1) g(i)
       join review_external_ref f on f.tenant_id=$1 and f.source=$5 and f.source_id='r'||i
       join review r on r.tenant_id=f.tenant_id and r.id=f.review_id
       join review_revision v on v.tenant_id=r.tenant_id and v.review_id=r.id and v.n=1
       left join decision d on d.tenant_id=r.tenant_id and d.review_id=r.id`,
      [tenant, count, fault, committed, expectedSource, baseline],
    );
    expect(rows[0]).toMatchObject({ linked: count, identities: count, matched: count });
    const state = await db.query(
      `select (select count(*)::int from review where tenant_id=$1) as reviews,
         (select count(*)::int from review_revision where tenant_id=$1) as revisions,
         (select count(*)::int from review_external_ref where tenant_id=$1) as refs,
         (select count(*)::int from decision where tenant_id=$1) as decisions,
         (select count(*)::int from remoderation_item where tenant_id=$1) as reopened,
         (select count(*)::int from request where tenant_id=$1) as requests,
         (select count(*)::int from mail_send_idempotency where tenant_id=$1) as emails,
         (select count(*)::int from sms_send_idempotency where tenant_id=$1) as sms,
         (select count(*)::int from reply where tenant_id=$1) as replies,
         (select count(*)::int from reply_command where tenant_id=$1) as reply_commands,
         count(*)::int as jobs,
         count(*) filter (where j.cause='publish' and j.done_at is null
            and j.kind in ('sync_rating','rewrite_widget_metafield','purge_cdn','revalidate_storefront')
            and j.payload->>'decisionId'=d.id::text)::int as open,
         count(distinct (j.review_id,j.kind))::int as unique_jobs
       from outbox j left join decision d on d.tenant_id=j.tenant_id and d.review_id=j.review_id
       where j.tenant_id=$1`,
      [tenant],
    );
    expect(state.rows).toEqual([
      {
        reviews: count,
        revisions: count,
        refs: count,
        decisions: published,
        reopened: 0,
        requests: 0,
        emails: 0,
        sms: 0,
        replies: 0,
        reply_commands: 0,
        // Migration mode queues no sync_rating job: three jobs per published review.
        // `ratingJobs` counts the per-product jobs a later sync switch-on queued.
        jobs: 3 * published + ratingJobs,
        open: 3 * published,
        unique_jobs: 3 * published + ratingJobs,
      },
    ]);
    const { baseline: baselineHash, prefix } = rows[0]!;
    expect(Buffer.isBuffer(baselineHash)).toBe(true);
    expect(Buffer.isBuffer(prefix)).toBe(true);
    return { baseline: baselineHash, prefix };
  });
}

// This fault alters a fixture table, so an external server requires explicit opt-in.
it.skipIf(skipDbMutation).each(scenarios)(
  "recovers a $source overlap and pauses rating writes again on $host",
  async (scenario) => {
    const { host, source, expectedSource } = scenario;
    const w = await createWorld();
    const app = await reviewsAppPool(w.pool);
    const counter = createQueryCounter(app);
    const owner = createQueryCounter(w.pool);
    const { pool } = counter;
    async function measure<T>(phase: string, work: () => Promise<T>) {
      counter.reset();
      owner.reset();
      const cpu = process.cpuUsage(),
        began = performance.now();
      const result = await work();
      const used = process.cpuUsage(cpu);
      if (large)
        console.info(
          JSON.stringify({
            host,
            source,
            phase,
            size,
            wallMs: Math.round(performance.now() - began),
            sql: counter.statements.length,
            ownerSql: owner.statements.length,
            nodeCpuMs: Math.round((used.user + used.system) / 1000),
            nodePeakKiB: process.resourceUsage().maxRSS,
          }),
        );
      return result;
    }
    // A fresh cluster can finish the import before automatic analysis. Time
    // the fixture owner's work separately. All checks still use reviews_app.
    async function refreshStatistics(phase: string) {
      if (!large) return;
      await measure(phase, () =>
        owner.pool.query(
          `analyze review, review_revision, review_external_ref, import_batch, decision, outbox,
            remoderation_item, request, mail_send_idempotency, sms_send_idempotency, reply, reply_command`,
        ),
      );
    }
    try {
      expect(
        (
          await app.query(
            "select current_user as role, current_setting('server_version_num')::int/10000 as major",
          )
        ).rows,
      ).toEqual([{ role: "reviews_app", major: 18 }]);
      const deps = {
        pool,
        clock: w.clock,
        keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      };
      const core = createReviewCore(deps);
      const svc = createImportService({
        ...deps,
        core,
        resolveProductId: ({ productId }) => productId,
      });
      const { id } = await core.createTenant({ host, shopKey: "switch.example.org" });
      const original = (await core.exportProfile(id)).profile;
      expect(original.requestPolicy).toMatchObject({ enabled: false, senderAdapter: "capture" });
      // A new tenant starts in migration mode, so the first `apply(false)` changes nothing.
      expect(original.widgets.metafieldSyncEnabled).toBe(false);
      const apply = async (enabled: boolean) => {
        const profile = {
          ...original,
          widgets: { ...original.widgets, metafieldSyncEnabled: enabled },
        };
        await core.applyProfile(id, profile, await core.planProfile(id, profile), lead);
        expect((await core.exportProfile(id)).profile).toEqual(profile);
      };
      await apply(false);
      const first = input(scenario, 0, baseline);
      const delta = input(scenario, start, size);
      const before = reference(baseline),
        partial = reference(committed),
        after = reference(size);
      const initial = await measure("baseline", () => svc.importCsvStream(id, first));
      expect(initial.source).toBe(expectedSource);
      expect(initial.counts).toMatchObject({
        total: baseline,
        created: baseline,
        merged: 0,
        publishedOnImport: before.published,
        queuedForModeration: baseline - before.published,
      });
      const verify = async (
        count: number,
        expected: ReturnType<typeof reference>,
        ratingJobs = 0,
      ) => {
        const hashes = await inspect(
          pool,
          id,
          count,
          expected.published,
          expectedSource,
          ratingJobs,
        );
        expect(
          reconcileRatings(
            expected.products,
            await core.exportReviewRatings(id, { state: "published" }),
          ).differences,
        ).toEqual([]);
        return hashes;
      };
      await refreshStatistics("analyze-baseline");
      const originalIds = await measure("check-baseline", () => verify(baseline, before));
      w.clock.advance(DAY);
      await w.pool.query(
        "alter table outbox add constraint switch_fault check (product_id <> '99') not valid",
      );
      await measure("interrupted-delta", () =>
        expect(svc.importCsvStream(id, delta)).rejects.toMatchObject({
          code: "23514",
          constraint: "switch_fault",
        }),
      );
      await w.pool.query("alter table outbox drop constraint switch_fault");
      await refreshStatistics("analyze-committed-prefix");
      expect(await svc.listImports(id)).toMatchObject([
        { source: expectedSource, status: "failed", counts: null },
        { source: expectedSource, status: "completed" },
      ]);
      const committedIds = await measure("check-committed-prefix", () =>
        verify(committed, partial),
      );
      expect(committedIds.baseline).toEqual(originalIds.baseline);
      await measure("retry-preview", async () => {
        const preview = await svc.previewCsv!(id, source, delta.chunks[0]!);
        expect(preview.rows).toHaveLength(size - start);
        expect(
          preview.rows.every((row, k) => {
            const i = start + k;
            return (
              row.row === k + 1 &&
              row.action === (i < committed ? "merge" : held(i) ? "hold" : "create")
            );
          }),
        ).toBe(true);
      });
      w.clock.advance(DAY);
      const done = await measure("resume", () => svc.importCsvStream(id, delta));
      await refreshStatistics("analyze-recovered");
      const created = size - committed;
      const released = after.published - partial.published;
      expect(done.source).toBe(expectedSource);
      expect(done.counts).toMatchObject({
        total: size - start,
        created,
        merged: committed - start,
        publishedOnImport: released,
        queuedForModeration: created - released,
        remoderationOpened: 0,
        unmapped: 0,
        tombstoneSkipped: 0,
        conflicts: 0,
      });
      for (const file of [first, delta])
        await expect(svc.importCsvStream(id, file)).rejects.toMatchObject({
          code: "command_conflict",
          detail: { reason: "import_batch_already_completed" },
        });
      const groups = createProductGroupService(deps);
      await groups.createGroup(
        id,
        { groupKey: "switch", scope: "sku_family", title: "Switch" },
        after.products.map((p) => ({ productId: p.id })),
      );
      const reconcile = async (ratingJobs = 0) => {
        expect(await verify(size, after, ratingJobs)).toEqual(committedIds);
        expect((await groups.rollup(id, "1")).histogram).toEqual(after.group);
        expect(await svc.listImports(id)).toMatchObject([
          { source: expectedSource, batchId: done.batchId, status: "completed" },
          { source: expectedSource, status: "failed", counts: null },
          { source: expectedSource, batchId: initial.batchId, status: "completed" },
        ]);
      };
      await measure("check-recovered", reconcile);

      // A staged writer waits on a profile change before its second send. Nothing
      // leaves the process. The subsequent recovery resumes only unsent products.
      const writes: HostMetafieldWritePayload[] = [];
      let interrupt = true;
      const capture: NonNullable<RatingSyncServiceDeps["writeHostMetafields"]> = async (
        payload,
        options,
      ) => {
        if (interrupt && writes.length === 1) {
          interrupt = false;
          await apply(false);
        }
        if (!(await options!.confirmSend!())) return false;
        writes.push(payload);
        return true;
      };
      const sync = createRatingSyncService({
        ...deps,
        core,
        ...(host === "shopify" ? { writeHostMetafields: capture } : {}),
      });
      const receipts = async () =>
        withRepeatableReadTenantTransaction(
          pool,
          id,
          async (db) =>
            (
              await db.query(
                "select product_id,rating_count,rating_json from rating_sync_log where tenant_id=$1 order by product_id",
                [id],
              )
            ).rows,
        );
      await measure("pause-and-resume-writer", async () => {
        expect(await sync.drainOutbox(id)).toBe(0);
        expect(writes).toHaveLength(0);
        await apply(true);
        await sync.syncProductRating(id, "1");
        await sync.syncProductRating(id, "2");
        if (host === "commerce") await apply(false);
        else expect(interrupt).toBe(false);
        expect(writes).toHaveLength(host === "shopify" ? 1 : 0);
        expect(await sync.drainOutbox(id)).toBe(0);
        expect(await receipts()).toHaveLength(host === "shopify" ? 1 : 0);
        await apply(true);
        for (const product of after.products)
          if (product.id !== "1") await sync.syncProductRating(id, product.id);
        await apply(false);
        expect(await sync.drainOutbox(id)).toBe(0);
        const expected =
          host === "shopify"
            ? after.products.map(({ id: product_id, stars }) => {
                const rating_count = stars.reduce((a, b) => a + b);
                const sum = stars.reduce((n, c, i) => n + c * (i + 1), 0);
                const value = (Math.round((sum * 100) / rating_count) / 100).toFixed(1);
                return {
                  product_id,
                  rating_count,
                  rating_json: JSON.stringify({ value, scale_min: "1.0", scale_max: "5.0" }),
                };
              })
            : [];
        expect(
          writes.map((write) => ({
            product_id: write.productId,
            rating_count: write.ratingCount,
            rating_json: write.ratingJson,
          })),
        ).toEqual(expected);
        expect(await receipts()).toEqual(expected);
      });
      await measure("check-paused", async () => {
        w.clock.advance(20 * DAY);
        expect(await core.sweepDeadlines(id)).toEqual([]);
        // Switching sync on queued one sync_rating job per reviewed product.
        await reconcile(after.products.length);
      });
      if (large)
        console.info(
          JSON.stringify({
            host,
            source,
            size,
            published: after.published,
            held: size - after.published,
            committed,
            merged: committed - start,
            writes: writes.length,
            liveSwitchBackVerified: false,
          }),
        );
    } finally {
      await app.end();
      await w.close();
    }
  },
  600_000,
);
