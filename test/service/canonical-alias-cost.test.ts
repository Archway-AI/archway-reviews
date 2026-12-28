import type pg from "pg";
import { expect, it } from "vitest";
import {
  CANONICAL_MIGRATION_CONTRACT_VERSION,
  type CanonicalReviewRecord,
} from "../../src/domain/canonical-migration.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createCanonicalImportService } from "../../src/service/canonical-import.ts";
import { createImportService, csvImportHashes } from "../../src/service/importers.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, DAY } from "../support/world.ts";

const warmups = 8;
const samples = 101;
const many = 5000;
const batch = 100;
const sourceId = (i: number) => `original-${String(i).padStart(3, "0")}`;

function correction(i: number): CanonicalReviewRecord {
  return {
    contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
    entity_type: "review",
    source_system: "okendo",
    external_id: sourceId(i),
    source_created_at: "2026-01-01T12:00:00Z",
    source_updated_at: "2026-12-02T12:00:00Z",
    is_deleted: false,
    product_external_id: String(1000 + i),
    product_name: null,
    reviewer_display_name: "Reviewer",
    reviewer_email: null,
    rating: 4,
    title: null,
    body: "Corrected synthetic review.",
    status: "approved",
    sentiment: null,
    verified_buyer: false,
    tags_json: null,
    payload_json: null,
  };
}

// Observe returned rows in a separate untimed call. Count client statements including
// BEGIN, tenant setup and COMMIT, without recording SQL, parameters or review content.
function observe(pool: pg.Pool) {
  const trace = { statements: 0, dataStatements: 0, referenceQueryRows: [] as number[] };
  const observed = new Proxy(pool, {
    get(target, prop) {
      if (prop !== "connect") return Reflect.get(target, prop, target);
      return async () => {
        const db = await target.connect();
        return {
          release: db.release.bind(db),
          async query(sql: string, values?: unknown[]) {
            const result = await db.query(sql, values);
            trace.statements++;
            if (!/^\s*(begin\b|commit\b|select set_config\()/i.test(sql)) trace.dataStatements++;
            if (sql.includes("review_external_ref")) {
              trace.referenceQueryRows.push(result.rows.length);
            }
            return result;
          },
        };
      };
    },
  });
  return { pool: observed, trace };
}

const enabled = process.env.REVIEWS_CANONICAL_ALIAS_BENCH === "1" && !process.env.TEST_DATABASE_URL;

it.runIf(enabled).each(["shopify", "commerce"] as const)(
  "measures canonical Okendo dry runs with fixed input and varying stored references on %s",
  async (host) => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool, 1);
    try {
      const environment = await pool.query(
        `select current_user as role, current_setting('server_version_num')::int / 10000 as major,
                row_security_active('review') and row_security_active('review_external_ref') as rls`,
      );
      expect(environment.rows).toEqual([{ role: "reviews_app", major: 18, rls: true }]);
      const deps = {
        pool,
        clock: w.clock,
        keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      };
      const core = createReviewCore(deps);
      const { id } = await core.createTenant({ host, shopKey: "canonical-alias.example.org" });
      const csv = [
        "reviewId,productId,rating,body,status,dateCreated,name",
        ...Array.from(
          { length: batch + 2 },
          (_, i) =>
            `${sourceId(i)},${1000 + i},3,Original review ${i}.,published,2026-01-01T12:00:00Z,Reviewer`,
        ),
      ].join("\n");
      const importer = createImportService({
        ...deps,
        core,
        resolveProductId: ({ productId }) => productId,
      });
      const seed = await importer.importCsvStream(id, {
        source: "okendo_csv",
        ...csvImportHashes("okendo_csv", csv),
        chunks: [csv],
      });
      expect(seed.counts.created).toBe(batch + 2);
      await withTenantTransaction(pool, id, async (db) => {
        const attached = await db.query(
          `insert into review_external_ref (tenant_id, review_id, source, source_id)
           select f.tenant_id, f.review_id, f.source, 'extra-' || n
           from review_external_ref f cross join generate_series(2, $3::int) as n
           where f.tenant_id=$1 and f.source='import_okendo' and f.source_id=$2`,
          [id, sourceId(1), many],
        );
        expect(attached.rowCount).toBe(many - 1);
      });
      const distribution = () =>
        withTenantTransaction(pool, id, async (db) => {
          const { rows } = await db.query<{ refs: number }>(
            `select count(*)::int as refs from review_external_ref
             where tenant_id=$1 and source='import_okendo' group by review_id order by refs`,
            [id],
          );
          return rows.map((row) => row.refs);
        });
      const before = await distribution();
      expect(before).toEqual([...Array<number>(batch + 1).fill(1), many]);
      const outbox = await core.outbox(id);
      w.clock.advance(2 * DAY);
      const canonical = createCanonicalImportService(deps);
      for (const [first, records, refsPerReview] of [
        [0, 1, 1],
        [1, 1, many],
        [2, batch, 1],
      ] as const) {
        const input = {
          dryRun: true,
          ndjson: Array.from({ length: records }, (_, i) =>
            JSON.stringify(correction(first + i)),
          ).join("\n"),
        };
        const probe = observe(pool);
        const result = await createCanonicalImportService({
          ...deps,
          pool: probe.pool,
        }).importCanonicalNdjson(id, input);
        expect(probe.trace.referenceQueryRows.length).toBeGreaterThan(0);
        // The same harness runs on the historical importer and on the guarded implementation.
        // Separate correctness tests require the rejection on the guarded implementation.
        const rejected = refsPerReview === many && result.rejected === 1;
        const updated = rejected ? 0 : records;
        expect(result).toMatchObject({
          accepted: updated,
          created: 0,
          updated,
          skippedStale: 0,
          skippedDecided: 0,
          rejected: rejected ? 1 : 0,
          errors: rejected ? [{ index: 0, line: 1, code: "shared_source_review" }] : [],
        });
        for (let i = 0; i < warmups; i++) {
          expect(await canonical.importCanonicalNdjson(id, input)).toEqual(result);
        }
        const rawMs: number[] = [];
        const receipts = [];
        const rssBeforeBytes = process.memoryUsage.rss();
        const cpu = process.cpuUsage();
        const start = performance.now();
        for (let i = 0; i < samples; i++) {
          const then = performance.now();
          receipts.push(await canonical.importCanonicalNdjson(id, input));
          rawMs.push(performance.now() - then);
        }
        const elapsedMs = performance.now() - start;
        const { user, system } = process.cpuUsage(cpu);
        const rssAfterBytes = process.memoryUsage.rss();
        for (const receipt of receipts) expect(receipt).toEqual(result);
        const sorted = rawMs.toSorted((a, b) => a - b);
        const percentile = (p: number) => sorted[Math.ceil(p * sorted.length) - 1];
        console.info(
          JSON.stringify({
            operation: "canonical-alias-dry-run",
            host,
            ...environment.rows[0],
            records,
            refsPerReview,
            inputBytes: Buffer.byteLength(input.ndjson),
            outcome: rejected ? "shared_source_review" : "updated",
            ...probe.trace,
            warmups,
            samples,
            elapsedMs,
            p50Ms: percentile(0.5),
            p95Ms: percentile(0.95),
            p99Ms: percentile(0.99),
            requestsPerSecond: (1000 * samples) / elapsedMs,
            recordsPerSecond: (1000 * samples * records) / elapsedMs,
            nodeUserMs: user / 1000,
            nodeSystemMs: system / 1000,
            rssBeforeBytes,
            rssAfterBytes,
            rawMs,
          }),
        );
      }
      expect(await distribution()).toEqual(before);
      expect(await core.outbox(id)).toEqual(outbox);
    } finally {
      await pool.end();
      await w.close();
    }
  },
  120_000,
);
