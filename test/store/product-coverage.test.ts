import { strict as assert } from "node:assert";
import { it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { backend } from "../support/pg-backend.ts";
import { createQueryCounter } from "../support/query-counter.ts";
import { createWorld } from "../support/world.ts";

const profile = process.env.REVIEWS_PRODUCT_COVERAGE_PROFILE;
const diagnostic = profile === "aliases-plan";
const aliasesFirst = profile === "aliases" || diagnostic;
it.runIf((profile === "1" || aliasesFirst) && !process.env.TEST_DATABASE_URL)(
  "profiles coverage and the distinct ordinary picker workload over 100,001 known keys",
  async () => {
    const w = await createWorld();
    const app = await reviewsAppPool(w.pool, 1);
    try {
      const { rows } = await app.query(
        `select current_user as role, current_setting('server_version_num')::int as version,
          current_setting('work_mem') as work_mem, current_database() as db, pg_backend_pid() as pid`,
      );
      const { role, version, work_mem, db, pid } = rows[0];
      assert.equal(role, "reviews_app");
      assert.equal(Math.floor(version / 10000), 18);
      assert.match(db, /^t_[0-9a-f]{12}$/);
      // A pathological plan should stop after one read, before the timed batches.
      await app.query("set statement_timeout = '5s'");
      const { id } = await w.tenant();
      // Each ten IDs include a name alone, a zero summary, an old Okendo
      // key and an unnamed key. The aliases workload puts the legacy IDs first
      // among ties so all 20 rows exercise the plain-name fallback.
      await w.pool.query(
        `insert into product_name (tenant_id, product_id, name, named_at)
         select $1, case when $3 and n % 10 = 0 then 'z' else '' end || lpad(n::text,6,'0'), 'Product ' || lpad(n::text,6,'0'), $2
         from generate_series(1,100001) n where n % 10 <> 3`,
        [id, w.clock.now(), aliasesFirst],
      );
      await w.pool.query(
        `insert into product_rating_summary
           (tenant_id, product_id, published_count, rating_sum, histogram)
         select $1, case when n % 10 = $2 then 'shopify-' else '' end || lpad(n::text,6,'0'),
           reviews, 5 * reviews, array[0,0,0,0,reviews]
         from generate_series(1,100001) n
         cross join lateral (select n % 10 - 1 as reviews) r where n % 10 <> 0`,
        [id, aliasesFirst ? 1 : 2],
      );
      await w.pool.query("analyze product_name");
      await w.pool.query("analyze product_rating_summary");
      const counter = createQueryCounter(app);
      const core = createReviewCore({
        pool: counter.pool,
        clock: w.clock,
        keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      });
      const cases = [
        { name: "picker", options: { limit: 20 }, args: [id, 20] },
        { name: "coverage", options: { below: 5, limit: 20 }, args: [id, 5, 20] },
      ].map((test) => ({
        ...test,
        times: [] as number[],
        clientCpuMs: 0,
        postgresCpuMs: 0,
        backendRssKiB: 0,
        statement: "",
        bytes: 0,
        statements: 0,
      }));
      for (let batch = 0; batch <= (diagnostic ? 0 : 10); batch++) {
        for (const test of batch % 2 ? cases.toReversed() : cases) {
          const before = process.platform === "darwin" && batch > 0 ? backend(pid) : null;
          for (let i = 0; i < (batch === 0 ? 2 : 10); i++) {
            counter.reset();
            const cpu = process.cpuUsage();
            const start = performance.now();
            const report = await core.listProducts(id, test.options);
            const body = JSON.stringify(report);
            const ms = performance.now() - start;
            const cost = process.cpuUsage(cpu);
            assert.equal(counter.sqlCount(), 1);
            assert.equal(counter.statements.length, 4);
            if (batch > 0) {
              test.times.push(ms);
              test.clientCpuMs += (cost.user + cost.system) / 1000;
              test.statements += counter.statements.length;
            }
            test.bytes = Buffer.byteLength(body);
            test.statement = counter.statements[2]!;
            const coverage = test.name === "coverage";
            assert.deepEqual(
              report.coverage,
              coverage
                ? { below: 5, known: 100001, zero: 20001, belowThreshold: 60001 }
                : undefined,
            );
            assert.equal(report.items.length, 20);
            for (const [index, item] of report.items.entries()) {
              const zeroKey = aliasesFirst
                ? index * 10 + 1
                : Math.floor((index + 1) / 2) * 10 + 1 - (index % 2);
              const n = coverage ? zeroKey : index * 10 + 9;
              const productId = String(n).padStart(6, "0");
              assert.deepEqual(item, {
                productId: coverage && aliasesFirst ? "shopify-" + productId : productId,
                name: "Product " + productId,
                reviewCount: coverage ? 0 : 8,
              });
            }
          }
          if (before && process.platform === "darwin") {
            const after = backend(pid);
            test.postgresCpuMs += after.cpuMs - before.cpuMs;
            test.backendRssKiB = after.rssKiB;
          }
        }
      }
      assert.equal((await app.query("select pg_backend_pid() as pid")).rows[0].pid, pid);
      for (const test of cases) {
        const { rows: plans } = await withTenantTransaction(app, id, (connection) =>
          connection.query(
            "explain (analyze, buffers, timing off, format json) " + test.statement,
            test.args,
          ),
        );
        const [{ Plan: plan, "Execution Time": executionMs }] = plans[0]["QUERY PLAN"];
        const sorted = test.times.toSorted((a, b) => a - b);
        assert.equal(sorted.length, diagnostic ? 0 : 100);
        console.info(
          JSON.stringify({
            profile: diagnostic ? "product-coverage-plan" : "product-coverage",
            workload: test.name,
            aliasesFirst,
            role,
            version,
            workMem: work_mem,
            known: 100001,
            summaries: 90001,
            names: 90001,
            warmups: 2,
            samples: sorted.length,
            p50: sorted[49],
            p95: sorted[94],
            p99: sorted[98],
            times: test.times,
            readsPerSecond: diagnostic
              ? null
              : (sorted.length * 1000) / sorted.reduce((sum, t) => sum + t, 0),
            statements: test.statements,
            responseBytes: test.bytes,
            clientCpuMs: test.clientCpuMs,
            clientPeakRssKiB: process.resourceUsage().maxRSS,
            ...(process.platform === "darwin"
              ? { postgresCpuMs: test.postgresCpuMs, backendRssKiB: test.backendRssKiB }
              : {}),
            executionMs,
            hits: plan["Shared Hit Blocks"],
            reads: plan["Shared Read Blocks"],
            tempRead: plan["Temp Read Blocks"],
            tempWritten: plan["Temp Written Blocks"],
            plan,
          }),
        );
      }
    } finally {
      await app.end();
      await w.close();
    }
  },
  180000,
);
