import { expect, it } from "vitest";
import { createPublicReadHandler } from "../../src/api/public-read.ts";
import { createPublicReads, type PublicSelection } from "../../src/service/public-reads.ts";
import { withRepeatableReadTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createQueryCounter } from "../support/query-counter.ts";
import { createWorld } from "../support/world.ts";

it.runIf(process.env.REVIEWS_FEATURE_PUBLIC_PROFILE === "1" && !process.env.TEST_DATABASE_URL)(
  "measures empty and sparse merchant selections among 100,001 published reviews",
  async () => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool, 1);
    try {
      const info = await pool.query(
        "select current_user as role, current_setting('server_version_num')::int as version",
      );
      const { role, version } = info.rows[0];
      expect(role).toBe("reviews_app");
      expect(Math.floor(version / 10000)).toBe(18);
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
        const times: number[] = [];
        let bytes = 0;
        let sql = "";
        const rssStart = process.memoryUsage().rss;
        const cpuStart = process.cpuUsage();
        for (let i = 0; i < 105; i++) {
          counter.reset();
          const start = performance.now();
          const response = await handle(request);
          const body = await response.text();
          const elapsed = performance.now() - start;
          expect(response.status).toBe(200);
          const selection = JSON.parse(body) as PublicSelection;
          expect(selection.reviews.map((r) => r.id)).toEqual(ids);
          if (i < 4) continue;
          times.push(elapsed);
          expect(counter.statements).toHaveLength(5);
          sql = counter.statements[2]!;
          bytes = Buffer.byteLength(body);
        }
        const cpu = process.cpuUsage(cpuStart);
        const rssEnd = process.memoryUsage().rss;
        const sorted = times.toSorted((a, b) => a - b);
        const percentile = (p: number) => sorted[Math.ceil(p * times.length) - 1];
        // Inspect the actual read as the application role, outside the timed samples.
        const { rows } = await withRepeatableReadTenantTransaction(pool, shop.id, (db) =>
          db.query("explain (analyze,buffers,timing off,format json) " + sql, [
            shop.id,
            shop.publicKey,
          ]),
        );
        const plan = rows[0]["QUERY PLAN"][0].Plan;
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
            role,
            version,
            largePublished: 100001,
            neighborPublished: 17,
            cards: ids.length,
            bytes,
            statements: counter.statements.length,
            warmups: 4,
            clientCpuUs: cpu.user + cpu.system,
            rssStart,
            rssEnd,
            p50: percentile(0.5),
            p95: percentile(0.95),
            p99: percentile(0.99),
            times,
            scans,
            sharedHits: plan["Shared Hit Blocks"],
            sharedReads: plan["Shared Read Blocks"],
          }),
        );
        if (name === "sparse")
          expect(scans.some((s) => s.index === "review_feature_recent")).toBe(true);
      }
    } finally {
      await pool.end();
      await w.close();
    }
  },
  120000,
);
