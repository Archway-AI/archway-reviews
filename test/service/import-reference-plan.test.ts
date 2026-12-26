import { expect, it, vi } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createImportService } from "../../src/service/importers.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld } from "../support/world.ts";

it.each([1500, 15000])(
  "bounds external reference reads before ANALYZE at %i imported rows",
  async (count) => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool, 1);
    try {
      const { id } = await w.tenant();
      // A new tenant's initial load can be much larger than the planner's last estimate.
      await w.pool.query(
        `with seed as (
          insert into review (tenant_id,subject_kind,product_id,author_display_name,source,collection_method,
            app_verification_status,verification_method,state,current_revision,submitted_at,created_at,updated_at)
          select $1,'product','7','Ava','import_judgeme','unsolicited','unverified','none','pending',1,now(),now(),now()
          from generate_series(1,$2::int) returning tenant_id,id
       )
       insert into review_external_ref(tenant_id,review_id,source,source_id)
       select tenant_id,id,'import_judgeme','old-'||row_number() over () from seed`,
        [id, count],
      );
      const service = createImportService({
        pool,
        core: w.core,
        clock: w.clock,
        keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
        resolveProductId: ({ productId }) => productId,
      });
      const csv = [
        "id,product_id,rating,body,review_date,reviewer_name,curated",
        ...Array.from({ length: 500 }, (_, i) => `new-${i},7,4,Review ${i},2026-04-01,Ava,ok`),
      ].join("\n");
      const db = await pool.connect();
      const spy = vi.spyOn(db, "query");
      db.release();
      const preview = await service.previewCsv!(id, "judgeme_csv", csv);
      expect(preview.rows.filter((r) => r.action === "create")).toHaveLength(500);
      const statement = spy.mock.calls.find(
        ([text]) => typeof text === "string" && text.includes("from review_external_ref"),
      );
      spy.mockRestore();
      if (!statement || typeof statement[0] !== "string" || !Array.isArray(statement[1]))
        throw new Error("Missing reference lookup");
      const [text, values] = statement;
      for (const prefix of ["new", "old"]) {
        const ids = Array.from({ length: 500 }, (_, i) => `${prefix}-${count - i}`);
        const result = await withTenantTransaction(pool, id, (client) =>
          client.query<{
            "QUERY PLAN": [
              {
                Plan: {
                  "Shared Hit Blocks": number;
                  "Shared Read Blocks": number;
                  "Actual Rows": number;
                };
              },
            ];
          }>(`explain (analyze, buffers, timing off, format json) ${text}`, [
            values[0],
            values[1],
            ids,
          ]),
        );
        const { Plan } = result.rows[0]!["QUERY PLAN"][0];
        expect(Plan["Actual Rows"]).toBe(prefix === "new" ? 0 : 500);
        const blocks = Plan["Shared Hit Blocks"] + Plan["Shared Read Blocks"];
        if (process.env.REVIEWS_LARGE_REHEARSAL === "1")
          console.info(JSON.stringify({ count, prefix, blocks }));
        // Allow 20 page visits per requested ID plus one page per seeded review.
        expect(blocks).toBeLessThan(20 * 500 + count);
      }
    } finally {
      await pool.end();
      await w.close();
    }
  },
);
