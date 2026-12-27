import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { withRepeatableReadTenantTransaction } from "../../src/store/db.ts";
import { readShopIntake } from "../../src/store/shop-intake.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, installTestShop } from "../support/world.ts";

it("reads the latest ten local Shop receipts with one query despite other tenants and imports", async () => {
  const w = await createWorld();
  const pool = await reviewsAppPool(w.pool, 1);
  const profile = process.env.REVIEWS_SHOP_INTAKE_PROFILE === "1" && !process.env.TEST_DATABASE_URL;
  try {
    const { id } = await w.tenant();
    await installTestShop(w, id);
    const other = await w.tenant();
    const n = profile ? 100001 : 501;
    const now = w.clock.now();
    await w.pool.query(
      `insert into import_batch (tenant_id,source,file_hash,status,created_at)
       select case when i%3=2 then $2::uuid else $1::uuid end,
              case when i%3=1 then 'import_yotpo' else 'shop_app' end,
              md5(i::text), 'running', $3::timestamptz - i * interval '1 second'
       from generate_series(0,$4::int-1) i`,
      [id, other.id, now, n],
    );
    await w.pool.query("analyze import_batch");
    const expected = Array.from({ length: 10 }, (_, i) => ({
      startedAt: new Date(now.getTime() - i * 3000),
      finishedAt: null,
      status: "running",
      counts: null,
    }));
    const samples: number[][] = [];
    const statement: { sql: string; values: unknown[] }[] = [];
    for (let round = 0; round < (profile ? 102 : 1); round++) {
      let queries = 0;
      const cpu = process.cpuUsage();
      const start = performance.now();
      const receipt = await withRepeatableReadTenantTransaction(pool, id, async (db) =>
        readShopIntake(
          {
            async query(sql: string, values: unknown[]) {
              if (!round) statement.push({ sql, values });
              queries++;
              return db.query(sql, values);
            },
          } as Parameters<typeof readShopIntake>[0],
          id,
        ),
      );
      const elapsed = performance.now() - start;
      const used = process.cpuUsage(cpu);
      if (round) samples.push([elapsed, (used.user + used.system) / 1000]);
      expect(queries).toBe(1);
      expect(receipt).toStrictEqual({ batches: expected });
    }
    if (!profile) return;
    const { sql, values } = statement[0]!;
    const { rows } = await withRepeatableReadTenantTransaction(pool, id, (db) =>
      db.query("explain (analyze, buffers, timing off, format json) " + sql, values),
    );
    const [{ Plan: plan, "Execution Time": dbMs }] = rows[0]["QUERY PLAN"];
    interface PlanNode {
      "Index Name"?: string;
      "Actual Rows": number;
      Plans?: PlanNode[];
    }
    function usesRecentIndex(node: PlanNode): boolean {
      return (
        (node["Index Name"] === "shop_intake_recent" && node["Actual Rows"] === 10) ||
        Boolean(node.Plans?.some(usesRecentIndex))
      );
    }
    expect(usesRecentIndex(plan)).toBe(true);
    expect(plan["Temp Written Blocks"]).toBe(0);
    const size = await w.pool.query(
      "select coalesce(pg_relation_size(to_regclass('public.shop_intake_recent')),0)::int as bytes",
    );
    console.info(
      JSON.stringify({
        n,
        samples,
        dbMs,
        indexBytes: size.rows[0].bytes,
        maxRssKiB: process.resourceUsage().maxRSS,
        hits: plan["Shared Hit Blocks"],
        reads: plan["Shared Read Blocks"],
        tempWrites: plan["Temp Written Blocks"],
        tempReads: plan["Temp Read Blocks"],
        rows: plan["Actual Rows"],
        plan,
      }),
    );
  } finally {
    await pool.end();
    await w.close();
  }
}, 120000);

it.each([
  ["wrong source", "(tenant_id, created_at desc, id) where source='import_yotpo'"],
  ["wrong tie order", "(tenant_id, created_at desc, id desc) where source='shop_app'"],
  ["all sources", "(tenant_id, created_at desc, id)"],
] as const)("recognizes the bounded Shop prebuild and refuses %s", async (_error, definition) => {
  const w = await createWorld();
  const db = await w.pool.connect();
  try {
    const migration = readFileSync(
      new URL("../../migrations/0067_shop_intake_recent.sql", import.meta.url),
      "utf8",
    );
    await db.query("begin");
    await db.query(migration);
    await db.query("alter index shop_intake_recent rename to original_shop_intake");
    await db.query(`create index shop_intake_recent on import_batch ${definition}`);
    await expect(db.query(migration)).rejects.toThrow(
      "shop_intake_recent is incomplete or incompatible",
    );
  } finally {
    await db.query("rollback");
    db.release();
    await w.close();
  }
});
