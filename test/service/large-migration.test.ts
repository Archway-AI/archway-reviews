import { it, expect } from "vitest";
import { createImportService, csvImportHashes } from "../../src/service/importers.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createWorld } from "../support/world.ts";

// Opt in on a disposable Postgres instance. No customer file or provider calls.
it.runIf(process.env.REVIEWS_LARGE_REHEARSAL === "1")(
  "reconciles 100,001 Judge.me records across two overlapping exports",
  async () => {
    const w = await createWorld();
    try {
      const { id } = await w.tenant();
      const svc = createImportService({
        pool: w.pool,
        core: w.core,
        clock: w.clock,
        keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
        resolveProductId: ({ productId }) => productId,
      });
      const expected = new Map<string, number>();
      const makeFile = (start: number, count: number) => {
        const rows = ["id,product_id,rating,body,review_date,reviewer_name,curated"];
        for (let i = start; i < start + count; i++)
          rows.push(
            `j${i},${(i % 7) + 1},${(i % 5) + 1},Test review number ${i},2026-01-02,Ava,ok`,
          );
        return rows.join("\n");
      };
      for (let i = 0; i < 100001; i++) {
        const key = [(i % 7) + 1, (i % 5) + 1].join("/");
        expected.set(key, (expected.get(key) ?? 0) + 1);
      }
      for (const [start, count, overlap] of [
        [0, 50001, 0],
        [50000, 50001, 1],
      ] as const) {
        const exportText = makeFile(start, count);
        const input = {
          source: "judgeme_csv" as const,
          ...csvImportHashes("judgeme_csv", exportText),
          chunks: [exportText],
        };
        const preview = await svc.previewCsv!(id, input.source, exportText);
        expect(preview.rows.length).toBe(count);
        expect(preview.rows.filter((r) => r.action === "merge").length).toBe(overlap);
        const run = await svc.importCsvStream(id, input);
        expect(run.counts).toMatchObject({
          created: count - overlap,
          merged: overlap,
          unmapped: 0,
        });
        await expect(svc.importCsvStream(id, input)).rejects.toMatchObject({
          code: "command_conflict",
        });
      }
      // The final window can contain thousands of rows already present. A
      // differently sized export must merge them all without changing totals.
      const overlap = makeFile(80000, 10000);
      const replay = await svc.importCsvStream(id, {
        source: "judgeme_csv",
        ...csvImportHashes("judgeme_csv", overlap),
        chunks: [overlap],
      });
      expect(replay.counts).toMatchObject({
        created: 0,
        merged: 10000,
        unmapped: 0,
        remoderationOpened: 0,
      });
      const actual = await w.pool.query<{ key: string; n: number }>(
        "select product_id||'/'||published_rating as key,count(*)::int n from review where tenant_id=$1 and state='published' group by 1",
        [id],
      );
      expect(new Map(actual.rows.map((x) => [x.key, x.n]))).toEqual(expected);

      // Reconcile the merchant-facing output as well as the raw publication state.
      const snapshot = await w.core.exportReviewRatings(id, { state: "published" });
      expect(snapshot).toHaveLength(7);
      const exported = new Map<string, number>();
      for (const row of snapshot!) {
        expect(row.scope).toBe("product");
        row.stars.forEach((n, i) => exported.set([row.id, i + 1].join("/"), n));
      }
      expect(exported).toEqual(expected);
    } finally {
      await w.close();
    }
  },
  600_000,
);
