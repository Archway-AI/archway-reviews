import { expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createImportService, csvImportHashes } from "../../src/service/importers.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld } from "../support/world.ts";

const header =
  "Review ID,Product ID,Review Score,Rating,Review Content,Published,Comment Content,Comment Public,Variant ID,Reviewer Email,Review Creation Date";

const row = (
  id: string,
  product: string,
  reply: string,
  kind: "public" | "private" | "score_conflict" = "public",
  variant = "21",
) =>
  [
    id,
    product,
    5,
    kind === "score_conflict" ? 1 : 5,
    "Original " + product,
    true,
    reply,
    kind === "public",
    variant,
    "test@example.org",
    "2025-01-01",
  ].join(",");

it.each([
  { host: "shopify", mode: "whole" },
  { host: "commerce", mode: "whole" },
  { host: "shopify", mode: "multipart" },
  { host: "commerce", mode: "multipart" },
] as const)(
  "$host $mode keeps a later private score conflict off both public readers when the second write fails",
  async ({ host, mode }) => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool);
    try {
      const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
      const core = createReviewCore({ pool, keyring, clock: w.clock });
      const importer = createImportService({
        pool,
        keyring,
        core,
        clock: w.clock,
        resolveProductId: ({ productId }) => productId,
      });
      const reads = createPublicReads(pool);
      const { id } = await core.createTenant({ host, shopKey: "score-private.example.org" });
      const first = [
        row("same", "50", "Thanks"),
        row("open", "52", "Thanks"),
        row("product", "51", "Thanks"),
        row("variant", "53", "Thanks"),
        row("text", "54", "Thanks"),
        // Only a matching reply can supply a variant on an unscoped parent.
        row("sibling", "56", "", "public", ""),
        row("sibling", "56", "Thanks", "public", "23"),
        row("known", "57", "", "public", "23"),
        row("known", "57", "Thanks", "public", "23"),
        row("different", "58", "", "public", ""),
        row("different", "58", "Thanks", "public", "23"),
      ];
      const batchSize = mode === "whole" ? 500 : 16;
      const offset = mode === "whole" ? 0 : 2000;
      const lines = [
        ...first,
        ...Array<string>(batchSize - first.length).fill(row("filler", "60", "")),
        row("same", "50", "Thanks", "score_conflict"),
        row("linked", "52", "Thanks", "score_conflict"),
        row("linked", "52", ""),
        row("product", "55", "Thanks", "score_conflict"),
        row("variant", "53", "Thanks", "score_conflict", "22"),
        row("text", "54", "Other", "score_conflict"),
        row("sibling", "56", "Thanks", "private", "22"),
        row("sibling", "56", "Thanks", "score_conflict", "22"),
        row("known", "57", "Thanks", "private", "22"),
        row("known", "57", "Thanks", "score_conflict", "22"),
        row("different", "58", "Other", "private", "22"),
        row("different", "58", "Thanks", "score_conflict", "22"),
        row("fault", "43", ""),
      ];
      const csv = [header, ...lines].join("\n");
      const preview = await importer.previewCsv!(id, "yotpo_csv", csv, offset);
      expect
        .soft(preview.rows.slice(0, first.length).map((r) => r.privateReply))
        .toEqual([true, true, false, false, false, false, true, false, false, false, false]);
      expect(preview.rows[batchSize]).toMatchObject({
        row: offset + batchSize + 1,
        action: "reject",
        reason: "score_conflict",
        privateReply: true,
      });
      expect(preview.rows[batchSize + 6]).toMatchObject({
        action: "merge",
        privateReply: true,
        sourceVariantId: "22",
      });
      const upload = () =>
        mode === "whole"
          ? importer.importYotpoCsv(id, csv)
          : importer.importCsvStream(id, {
              source: "yotpo_csv",
              chunks: [csv],
              ...csvImportHashes("yotpo_csv", csv),
              batchSize,
              part: { offset, rows: lines.length, of: offset + lines.length },
            });
      const verify = async (stage: string) => {
        for (const product of ["50", "52", "51", "53", "54", "56", "57", "58"]) {
          const page = await reads.productPage(id, product, {});
          expect(page.reviews).toHaveLength(1);
          const review = page.reviews[0]!;
          // Once product 58's variant actually links, the stored, unscoped
          // reply is withdrawn. A different body cannot forecast that link.
          const hidden =
            ["50", "52", "56"].includes(product) || (product === "58" && stage === "retried");
          const expected = hidden ? [] : ["Thanks"];
          expect
            .soft(
              review.replies.map((r) => r.body),
              stage + " page " + product,
            )
            .toEqual(expected);
          expect
            .soft(
              (await reads.review(id, review.id))?.replies.map((r) => r.body),
              stage + " detail " + product,
            )
            .toEqual(expected);
        }
      };
      await w.pool.query(
        "alter table outbox add constraint synthetic_fault check (product_id <> '43')",
      );
      await expect(upload()).rejects.toMatchObject({
        code: "23514",
        constraint: "synthetic_fault",
      });
      // Forecasting a veto must neither send a reply nor create a second
      // durable restriction under the public copy's own reference.
      const persisted = async () => {
        const result = await w.pool.query(
          `select count(*)::int as restrictions,
             (select count(*)::int from reply where tenant_id=$1 and emailed) as emailed
           from import_reply_restriction where tenant_id=$1`,
          [id],
        );
        return result.rows[0];
      };
      expect(await persisted()).toEqual({ restrictions: 0, emailed: 0 });
      await verify("interrupted");
      await w.pool.query("alter table outbox drop constraint synthetic_fault");
      await upload();
      await verify("retried");
      expect(await persisted()).toEqual({ restrictions: 5, emailed: 0 });
    } finally {
      await pool.end();
      await w.close();
    }
  },
);
