import { expect, it } from "vitest";
import {
  CANONICAL_MIGRATION_CONTRACT_VERSION,
  type CanonicalReviewRecord,
} from "../../src/domain/canonical-migration.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createCanonicalImportService } from "../../src/service/canonical-import.ts";
import { createImportService, csvImportHashes } from "../../src/service/importers.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, DAY } from "../support/world.ts";

const csv = [
  "reviewId,productId,rating,body,status,dateCreated,name",
  "alias-a,17,1,Thin handle.,published,2026-01-01T12:00:00Z,Anonymous",
  "alias-b,17,5,Thin handle.,published,2026-01-01T12:00:00Z,Anonymous",
  "single-c,17,5,Sturdy mug.,published,2026-01-01T12:00:00Z,Buyer",
].join("\n");

const correction: CanonicalReviewRecord = {
  contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
  entity_type: "review",
  source_system: "okendo",
  external_id: "single-c",
  source_created_at: "2026-01-01T12:00:00Z",
  source_updated_at: "2026-12-02T12:00:00.000001Z",
  is_deleted: false,
  product_external_id: "shopify-17",
  product_name: null,
  reviewer_display_name: "Buyer",
  reviewer_email: null,
  rating: 2,
  title: "After a month",
  body: "The glaze cracked.",
  status: "approved",
  sentiment: null,
  verified_buyer: false,
  tags_json: null,
  payload_json: null,
};

const ambiguous = {
  ...correction,
  external_id: "alias-b",
  product_name: "Unapproved mug name",
  reviewer_display_name: "Private Reviewer",
  reviewer_email: "private@example.org",
  rating: 4,
  title: "Private title",
  body: "Private correction.",
};

it.each(["shopify", "commerce"] as const)(
  "applies an Okendo correction once and rejects an edit to a shared source review on %s",
  async (host) => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool);
    try {
      const deps = {
        pool,
        clock: w.clock,
        keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      };
      const core = createReviewCore(deps);
      const { id } = await core.createTenant({ host, shopKey: "edits.example.org" });
      const importer = createImportService({
        ...deps,
        core,
        resolveProductId: ({ productId }) => productId,
      });
      const canonical = createCanonicalImportService(deps);
      const page = () => createPublicReads(pool).productPage(id, "17", {});
      const snapshot = () =>
        withTenantTransaction(pool, id, async (db) => {
          const { rows } = await db.query<{ id: string; source_id: string; n: number }>(
            `select r.id, f.source_id, r.product_id, r.author_display_name, r.author_email_hmac,
                    r.state, r.current_revision, r.published_revision, r.published_rating,
                    r.updated_at::text, r.source_updated_at::text, v.n, v.title, v.body, v.rating,
                    d.id as decision_id, d.action, d.actor_kind
             from review r
             left join review_external_ref f on f.tenant_id=r.tenant_id and f.review_id=r.id
             left join review_revision v on v.tenant_id=r.tenant_id and v.review_id=r.id
             left join decision d
               on d.tenant_id=r.tenant_id and d.review_id=r.id and d.revision_n=v.n
             where r.tenant_id=$1 order by f.source_id, v.n`,
            [id],
          );
          const names = await db.query("select name from product_name where tenant_id=$1", [id]);
          return { rows, names: names.rows };
        });

      const first = await importer.importCsvStream(id, {
        source: "okendo_csv",
        ...csvImportHashes("okendo_csv", csv),
        chunks: [csv],
      });
      expect(first.counts).toMatchObject({ created: 2, merged: 1, conflicts: 1 });
      expect(first.conflicts).toEqual([{ rowIndex: 1, reason: "shared_source_review" }]);
      const before = await snapshot();
      expect(before.rows.map((r) => r.source_id)).toEqual(["alias-a", "alias-b", "single-c"]);
      const shared = before.rows[0]!.id;
      const single = before.rows[2]!.id;
      expect(before.rows[1]!.id).toBe(shared);
      expect(single).not.toBe(shared);
      expect(before.names).toEqual([]);
      const jobs = await core.outbox(id);
      expect((await page()).summary).toMatchObject({ count: 2, average: 3 });

      w.clock.advance(2 * DAY);
      // Physical line numbers include blank lines. Only one of the two aliases is in this delta.
      const ndjson = `\n${JSON.stringify(correction)}\n\n${JSON.stringify(ambiguous)}\n`;
      const preview = await canonical.importCanonicalNdjson(id, { ndjson, dryRun: true });
      expect(preview).toEqual({
        accepted: 1,
        created: 0,
        updated: 1,
        skippedStale: 0,
        skippedDecided: 0,
        rejected: 1,
        errors: [
          {
            index: 1,
            line: 4,
            code: "shared_source_review",
            field: "external_id",
            message: expect.stringMatching(/\S/),
          },
        ],
      });
      for (const value of [
        id,
        shared,
        single,
        "alias-a",
        ambiguous.external_id,
        ambiguous.product_name,
        ambiguous.reviewer_display_name,
        ambiguous.reviewer_email,
        ambiguous.title,
        ambiguous.body,
      ]) {
        expect(preview.errors[0]!.message).not.toContain(value);
      }
      expect(await snapshot()).toEqual(before);
      expect(await core.outbox(id)).toEqual(jobs);
      expect(await canonical.importCanonicalNdjson(id, { ndjson })).toEqual(preview);

      const after = await snapshot();
      expect(after.names).toEqual([]);
      expect(after.rows.slice(0, 2)).toEqual(before.rows.slice(0, 2));
      expect(after.rows.slice(2)).toMatchObject([
        { id: single, source_id: "single-c", n: 1, body: "Sturdy mug.", rating: 5 },
        {
          id: single,
          source_id: "single-c",
          n: 2,
          current_revision: 2,
          published_revision: 2,
          published_rating: 2,
          title: correction.title,
          body: correction.body,
          rating: 2,
          actor_kind: "import",
          action: "publish",
        },
      ]);
      const visible = await page();
      expect(visible.summary).toMatchObject({ count: 2, average: 1.5 });
      expect(visible.reviews.find((r) => r.id === shared)).toMatchObject({
        body: "Thin handle.",
        rating: 1,
      });
      expect(visible.reviews.find((r) => r.id === single)).toMatchObject({
        body: correction.body,
        rating: 2,
      });

      expect(await canonical.importCanonicalNdjson(id, { ndjson })).toEqual({
        ...preview,
        updated: 0,
        skippedStale: 1,
      });
      const older = {
        ...correction,
        source_updated_at: "2026-12-02T12:00:00Z",
        body: "One microsecond earlier.",
      };
      const replay = await canonical.importCanonicalItems(id, {
        items: [
          { index: 3, ok: true, value: older },
          { index: 7, ok: true, value: { ...ambiguous, external_id: "alias-a" } },
        ],
      });
      expect(replay).toStrictEqual({
        ...preview,
        updated: 0,
        skippedStale: 1,
        errors: [
          {
            index: 7,
            code: "shared_source_review",
            field: "external_id",
            message: preview.errors[0]!.message,
          },
        ],
      });
      expect(await snapshot()).toEqual(after);
      expect(await page()).toEqual(visible);
      expect(await core.outbox(id)).toEqual(jobs);
    } finally {
      await pool.end();
      await w.close();
    }
  },
);
