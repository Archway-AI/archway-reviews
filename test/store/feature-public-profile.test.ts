import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { createPublicReadHandler } from "../../src/api/public-read.ts";
import { createPublicReads, type PublicSelection } from "../../src/service/public-reads.ts";
import { withRepeatableReadTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createQueryCounter } from "../support/query-counter.ts";
import { createWorld } from "../support/world.ts";

// The local Mac backend reports cumulative CPU in 10 ms ticks and RSS in KiB.
function backend(pid: number) {
  assert(Number.isSafeInteger(pid) && pid > 1);
  const output = execFileSync("/bin/ps", ["-p", String(pid), "-o", "time=", "-o", "rss="], {
    encoding: "utf8",
  }).trim();
  const match = /^(\d+):(\d+\.\d+)\s+(\d+)$/.exec(output);
  assert(match);
  return {
    cpuMs: Math.round((Number(match[1]) * 60 + Number(match[2])) * 1000),
    rssKiB: Number(match[3]),
  };
}

it.runIf(process.env.REVIEWS_FEATURE_PUBLIC_PROFILE === "1" && !process.env.TEST_DATABASE_URL)(
  "compares empty and sparse merchant selections with and without the selection index",
  async () => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool, 1);
    try {
      const info = await pool.query(
        "select current_user as role, current_setting('server_version_num')::int as version, current_database() as db",
      );
      const { role, version, db } = info.rows[0];
      expect(role).toBe("reviews_app");
      expect(Math.floor(version / 10000)).toBe(18);
      // Both connections must belong to the disposable createWorld clone.
      expect(db).toMatch(/^t_[0-9a-f]{12}$/);
      const original = await w.pool.query<{ db: string; ddl: string }>(
        `select current_database() as db, pg_get_indexdef(indexrelid) as ddl
         from pg_index where indexrelid = 'public.review_feature_recent'::regclass
           and indrelid = 'public.review'::regclass and indisvalid and indisready`,
      );
      expect(original.rows[0]?.db).toBe(db);
      const { ddl } = original.rows[0]!;
      const baselineFirst = process.env.REVIEWS_FEATURE_BASELINE_FIRST === "1";
      const order = baselineFirst ? ["baseline", "indexed"] : ["indexed", "baseline"];
      const large = await w.tenant();
      const neighbor = await w.core.createTenant({ host: "commerce", shopKey: "neighbor.example" });
      for (const [tenant, count] of [
        [large, 100001],
        [neighbor, 17],
      ] as const) {
        const seeded = await w.pool.query(
          `with items as (
             select n, $2::timestamptz + n * interval '1 second' as at
             from generate_series(1, $3::int) n
           ), inserted as (
             insert into review (tenant_id, subject_kind, product_id, source, collection_method,
               app_verification_status, verification_method, state, current_revision, published_revision,
               published_rating, submitted_at, published_at, created_at, updated_at)
             select $1, 'product', 'mug-' || (n % 100), 'api', 'unsolicited', 'unverified', 'none',
               'published', 1, 1, 1 + n % 5, at, at, at, at
             from items
             returning tenant_id, id, published_rating, submitted_at
           )
           insert into review_revision (tenant_id, review_id, n, body, rating, body_hash, submitted_at)
           select tenant_id, id, 1, 'Mug review ' || id, published_rating, md5(id::text), submitted_at
           from inserted`,
          [tenant.id, w.clock.now(), count],
        );
        expect(seeded.rowCount).toBe(count);
      }

      // The oldest picks force a scan through the entire shop if a recent-feed index is used.
      async function pickOldest(tenantId: string, count: number) {
        const oldest = await w.pool.query<{ id: string }>(
          "select id from review where tenant_id = $1 order by submitted_at, id limit $2",
          [tenantId, count],
        );
        const ids = oldest.rows.map((r) => r.id);
        const picked = await w.pool.query(
          `update review set featured_revision = published_revision,
             featured_generation = (select lifecycle_generation from tenant where id = review.tenant_id),
             featured_by = 'test-lead', featured_at = now()
           where tenant_id = $1 and id = any($2::uuid[])`,
          [tenantId, ids],
        );
        expect(picked.rowCount).toBe(count);
        return ids.toReversed().slice(0, 12);
      }

      const counter = createQueryCounter(pool);
      const handle = createPublicReadHandler({
        pool: counter.pool,
        reads: createPublicReads(counter.pool, { now: () => w.clock.now().getTime() }),
      });
      const neighborIds = await pickOldest(neighbor.id, 1);
      for (const name of ["empty", "sparse", "neighbor"] as const) {
        const shop = name === "neighbor" ? neighbor : large;
        const ids =
          name === "empty" ? [] : name === "sparse" ? await pickOldest(large.id, 13) : neighborIds;
        if (name !== "neighbor") await w.pool.query("analyze review, review_revision");
        const request = new Request(
          `https://reviews.example/v1/${shop.publicKey}/featured-reviews`,
        );
        let expectedBody: string | undefined;
        for (const variant of order) {
          if (variant === "baseline") await w.pool.query("drop index public.review_feature_recent");
          const size = await w.pool.query(
            "select coalesce(pg_relation_size(to_regclass('public.review_feature_recent')), 0)::int as bytes",
          );
          const indexBytes = size.rows[0].bytes;
          expect(indexBytes > 0).toBe(variant === "indexed");
          const times: number[] = [];
          let clientCpuUs = 0;

          async function read(measure: boolean) {
            counter.reset();
            const cpuStart = process.cpuUsage();
            const start = performance.now();
            const response = await handle(request);
            const body = await response.text();
            const elapsed = performance.now() - start;
            const cpu = process.cpuUsage(cpuStart);
            expect(response.status).toBe(200);
            const selection = JSON.parse(body) as PublicSelection;
            expect(selection.selection).toBe("merchant");
            expect(selection.reviews.map((r) => r.id)).toEqual(ids);
            expectedBody ??= body;
            expect(body).toBe(expectedBody);
            if (!measure) return;
            times.push(elapsed);
            clientCpuUs += cpu.user + cpu.system;
            expect(counter.statements).toHaveLength(5);
          }

          for (let i = 0; i < 4; i++) await read(false);
          const pid = (await pool.query("select pg_backend_pid() as pid")).rows[0].pid;
          const before = process.platform === "darwin" ? backend(pid) : null;
          const rssStart = process.memoryUsage().rss;
          for (let i = 0; i < 101; i++) await read(true);
          const rssEnd = process.memoryUsage().rss;
          const after = before && backend(pid);
          expect((await pool.query("select pg_backend_pid() as pid")).rows[0].pid).toBe(pid);
          const sorted = times.toSorted((a, b) => a - b);
          const percentile = (p: number) => sorted[Math.ceil(p * times.length) - 1];
          // Inspect the actual read as the application role, outside the timed samples.
          const sql = counter.statements[2]!;
          const { rows } = await withRepeatableReadTenantTransaction(pool, shop.id, (db) =>
            db.query("explain (analyze,buffers,timing off,format json) " + sql, [
              shop.id,
              shop.publicKey,
            ]),
          );
          const explanation = rows[0]["QUERY PLAN"][0];
          const plan = explanation.Plan;
          const scans = [];
          const nodes = [plan];
          for (const node of nodes) {
            nodes.push(...(node.Plans ?? []));
            if (
              node["Relation Name"] === "review" ||
              node["Index Name"] === "review_feature_recent"
            ) {
              scans.push({
                index: node["Index Name"] ?? null,
                type: node["Node Type"],
                rows: node["Actual Rows"],
                loops: node["Actual Loops"],
                filtered: node["Rows Removed by Filter"] ?? 0,
                hits: node["Shared Hit Blocks"],
                reads: node["Shared Read Blocks"],
              });
            }
          }
          console.log(
            JSON.stringify({
              profile: "feature-public",
              name,
              variant,
              baselineFirst,
              ddl,
              indexBytes,
              role,
              version,
              largePublished: 100001,
              neighborPublished: 17,
              cards: ids.length,
              bytes: Buffer.byteLength(expectedBody!),
              statements: counter.statements.length,
              warmups: 4,
              clientCpuUs,
              ...(before && after
                ? { postgresCpuMs: after.cpuMs - before.cpuMs, backendRssKiB: after.rssKiB }
                : {}),
              rssStart,
              rssEnd,
              readsPerSecond: (times.length * 1000) / times.reduce((total, ms) => total + ms, 0),
              p50: percentile(0.5),
              p95: percentile(0.95),
              p99: percentile(0.99),
              times,
              scans,
              executionMs: explanation["Execution Time"],
              sharedHits: plan["Shared Hit Blocks"],
              sharedReads: plan["Shared Read Blocks"],
              tempReads: plan["Temp Read Blocks"],
              tempWrites: plan["Temp Written Blocks"],
            }),
          );
          if (name === "sparse")
            expect(scans.some((s) => s.index === "review_feature_recent")).toBe(
              variant === "indexed",
            );
          if (variant === "baseline") await w.pool.query(ddl);
        }
      }
      const restored = await w.pool.query(
        "select pg_get_indexdef('public.review_feature_recent'::regclass) as ddl",
      );
      expect(restored.rows[0].ddl).toBe(ddl);
    } finally {
      await pool.end();
      await w.close();
    }
  },
  120000,
);
