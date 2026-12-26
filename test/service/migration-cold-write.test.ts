import { setTimeout as pause } from "node:timers/promises";
import { expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createImportService, csvImportHashes } from "../../src/service/importers.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { createWorld } from "../support/world.ts";
import { reviewsAppPool } from "../support/db.ts";

interface InsertPlan {
  "Execution Time": number;
  Plan: {
    "Shared Hit Blocks": number;
    "Shared Read Blocks": number;
    "WAL Bytes": number;
  };
  Triggers: { "Constraint Name": string; Calls: number; Time: number }[];
}

// Disposable local database only. Aggregate plan counters, never query text or payloads.
it.runIf(process.env.REVIEWS_COLD_WRITE_PROFILE === "1" && !process.env.TEST_DATABASE_URL)(
  "observes cold batch writes before and after fresh table statistics",
  async () => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool, 1);
    const observer = new AbortController();
    const timings = new Map<string, number[]>();
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
    const core = createReviewCore({ pool, clock: w.clock, keyring });
    const svc = createImportService({
      pool,
      core,
      keyring,
      clock: w.clock,
      resolveProductId: ({ productId }) => productId,
    });
    const csv = [
      "Review ID,Product ID,Review Score,Review Content,Review Creation Date,Reviewer Display Name,Published",
      ...Array.from(
        { length: 15001 },
        (_, i) => `j${i},${(i % 7) + 1},${(i % 5) + 1},Test review number ${i},2026-01-02,Ava,true`,
      ),
    ].join("\n");
    const started = performance.now();
    const elapsed = () => Math.floor(performance.now() - started);
    let batch = 0;
    const snapshot = async (label: string) => {
      const { rows } = await w.pool.query(`
     select seq_scan,seq_tup_read,idx_scan,idx_tup_fetch,n_live_tup,autoanalyze_count,analyze_count,
       wal_bytes,wal_buffers_full,num_timed,num_requested,c.buffers_written as checkpoint_buffers
     from pg_stat_user_tables,pg_stat_wal,pg_stat_checkpointer c where schemaname='public' and relname='review'`);
      console.info(JSON.stringify({ label, batch, atMs: elapsed(), ...rows[0] }));
    };
    const counts: Record<string, number> = {};
    async function observe(pid: number) {
      while (!observer.signal.aborted) {
        const { rows } = await w.pool.query<{ state: string; kind: string; name: string }>(
          `
      select state,coalesce(wait_event_type,'no_wait') as kind,coalesce(wait_event,'none') as name
      from pg_stat_activity where datname=current_database() and pid=$1`,
          [pid],
        );
        for (const row of rows) {
          const k =
            (batch > 12 ? "after " : "before ") + row.state + " " + row.kind + " " + row.name;
          counts[k] = (counts[k] ?? 0) + 1;
        }
        await pause(100);
      }
    }
    pool.on("connect", (client) => {
      const query = client.query.bind(client);
      client.query = (async (sql: string, params?: unknown[]) => {
        if (/insert into review\s*\(/i.test(sql)) {
          batch++;
          if (batch === 13) {
            await snapshot("before-analyze");
            // Statistics maintenance belongs only to the temporary database owner.
            await w.pool.query("analyze public.review");
            await snapshot("after-analyze");
          }
        }
        const name = sql.match(/insert into (review_revision|outbox)\s*\(/i)?.[1];
        if (!name) return query(sql, params);
        // EXPLAIN ANALYZE executes the statement. Only profile inserts with no returned data.
        if (/\breturning\b/i.test(sql)) throw new Error("Unexpected result-bearing insert");
        const { rows } = await query<{ "QUERY PLAN": [InsertPlan] }>(
          "explain (analyze,buffers,wal,timing,format json) " + sql,
          params,
        );
        const doc = rows[0]!["QUERY PLAN"][0];
        const fk = doc.Triggers.find(
          (t) => t["Constraint Name"] === name + "_tenant_id_review_id_fkey",
        );
        if (!fk) throw new Error("Missing foreign key timing");
        if (batch <= 30) {
          for (const [metric, value] of [
            ["exec", doc["Execution Time"]],
            ["fk", fk.Time],
          ] as const) {
            const key = [name, batch <= 12 ? "before" : "after", metric].join("/");
            const samples = timings.get(key) ?? [];
            samples.push(value);
            timings.set(key, samples);
          }
        }
        console.info(
          JSON.stringify({
            name,
            batch,
            atMs: elapsed(),
            execMs: doc["Execution Time"],
            hits: doc.Plan["Shared Hit Blocks"],
            reads: doc.Plan["Shared Read Blocks"],
            walBytes: doc.Plan["WAL Bytes"],
            calls: fk.Calls,
            fkMs: fk.Time,
          }),
        );
        return { rows: [], rowCount: fk.Calls };
      }) as typeof client.query;
    });
    let observing: Promise<void> | undefined;
    let observationError: unknown;
    try {
      const { id } = await w.tenant();
      const db = await pool.connect();
      const pid = await db
        .query<{ pid: number }>("select pg_backend_pid() as pid")
        .finally(() => db.release());
      observing = observe(pid.rows[0]!.pid).catch((error: unknown) => {
        observationError = error;
      });
      await snapshot("initial");
      const result = await svc.importCsvStream(id, {
        source: "yotpo_csv",
        ...csvImportHashes("yotpo_csv", csv),
        chunks: [csv],
      });
      expect(result.counts.created).toBe(15001);
      const tally = await w.pool.query(
        `select
       (select count(*)::int from review where tenant_id=$1) as reviews,
       (select count(*)::int from outbox where tenant_id=$1) as jobs`,
        [id],
      );
      expect(tally.rows).toEqual([{ reviews: 15001, jobs: 60004 }]);
      expect(batch).toBe(31);
      expect(timings.size).toBe(8);
      for (const [metric, samples] of timings) {
        expect(samples).toHaveLength(metric.includes("/before/") ? 12 : 18);
        const sorted = samples.toSorted((a, b) => a - b);
        console.info(
          JSON.stringify({
            metric,
            n: samples.length,
            p50Ms: sorted[Math.ceil(samples.length / 2) - 1],
          }),
        );
      }
      await snapshot("final");
    } finally {
      observer.abort();
      await observing;
      console.info(JSON.stringify(counts));
      await pool.end();
      await w.close();
    }
    if (observationError) throw observationError;
  },
  360000,
);
