import { expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createImportService, csvImportHashes } from "../../src/service/importers.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, DAY } from "../support/world.ts";

const header =
  "Review ID,Product ID,Review Score,Review Title,Review Content,Review Creation Date,Review Status";
const baseline = [
  header,
  "edit,42,5,Original,The lid seals tightly.,2026-11-29,published",
  "delete,42,1,Handle,The handle broke.,2026-11-29,published",
  "remove,42,4,Weight,Light to carry.,2026-11-29,published",
  "hide,42,2,Colour,The paint chipped.,2026-11-29,published",
  "omit,42,3,Size,It fits my shelf.,2026-11-29,published",
  "held,42,5,Shape,Easy to hold.,2026-11-29,hidden",
].join("\n");

// A partial export. Missing rows have no implied visibility or deletion status.
const delta = [
  header,
  "held,42,5,Shape,Easy to hold.,2026-11-29,published",
  "edit,42,1,Correction,The lid leaks now.,2026-11-29,published",
  "hide,42,2,Colour,The paint chipped.,2026-11-29,hidden",
  "remove,42,4,Weight,Light to carry.,2026-11-29,removed",
  "delete,42,1,Handle,The handle broke.,2026-11-29,deleted",
].join("\n");

it.each(["shopify", "commerce"] as const)(
  "preserves revisions and decisions on a Yotpo overlap and queues every disagreement on %s",
  async (host) => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool);
    try {
      const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
      const core = createReviewCore({ pool, clock: w.clock, keyring });
      const { id } = await core.createTenant({ host, shopKey: "synthetic.example.com" });
      const importer = createImportService({
        pool,
        core,
        clock: w.clock,
        keyring,
        resolveProductId: ({ productId }) => productId,
      });
      const receive = (csv: string) =>
        importer.importCsvStream(id, {
          source: "yotpo_csv",
          ...csvImportHashes("yotpo_csv", csv),
          chunks: [csv],
        });
      const reads = createPublicReads(pool);
      // Include all revisions and decisions so an extra pending edit cannot escape the comparison.
      const history = () =>
        withTenantTransaction(pool, id, async (db) => {
          const { rows } = await db.query<{ reference: string | null; id: string }>(
            `select f.source_id as reference, r.id, r.state, r.current_revision, r.published_revision,
                    r.held_back_as, r.erased_at, v.n, v.title, v.body, v.rating,
                    d.id as decision_id, d.command_id as command, d.action, d.actor_kind, d.revision_n
             from review r
             left join review_external_ref f on f.tenant_id=r.tenant_id and f.review_id=r.id
               and f.source='import_yotpo'
             left join review_revision v on v.tenant_id=r.tenant_id and v.review_id=r.id
             left join decision d on d.tenant_id=r.tenant_id and d.review_id=r.id
             where r.tenant_id=$1 order by f.source_id`,
            [id],
          );
          return rows;
        });
      const first = await receive(baseline);
      expect(first.counts).toMatchObject({
        created: 6,
        publishedOnImport: 5,
        queuedForModeration: 1,
      });
      const original = await history();
      expect(original.map((row) => row.reference)).toEqual([
        "delete",
        "edit",
        "held",
        "hide",
        "omit",
        "remove",
      ]);
      for (const row of original) {
        const held = row.reference === "held";
        expect(row).toMatchObject({
          state: held ? "pending" : "published",
          n: 1,
          current_revision: 1,
          published_revision: held ? null : 1,
          held_back_as: held ? "hidden" : null,
          erased_at: null,
          actor_kind: held ? null : "import",
          action: held ? null : "publish",
          revision_n: held ? null : 1,
          command: held ? null : `import:${first.batchId}:${row.id}`,
        });
      }
      const publicPage = () => reads.productPage(id, "42", {});
      const before = await publicPage();
      expect(before.reviews).toHaveLength(5);
      const jobs = await core.outbox(id);

      w.clock.advance(DAY);
      const overlap = await receive(delta);
      expect(overlap.counts).toMatchObject({
        total: 5,
        created: 0,
        merged: 5,
        publishedOnImport: 0,
        queuedForModeration: 0,
        // Four visibility changes, and the edited rating and text, which a person reviews too.
        remoderationOpened: 5,
        unmapped: 0,
        tombstoneSkipped: 0,
      });
      await expect(receive(delta)).rejects.toMatchObject({ code: "command_conflict" });

      // An explicit delete or removal label normalizes to hidden. Neither is an erasure request.
      const queue = await withTenantTransaction(pool, id, async (db) => {
        const { rows } = await db.query(
          `select f.source_id, m.conflict_kind, m.source_status_before, m.source_status_after,
                  m.import_batch_id, m.resolved_at
           from remoderation_item m join review_external_ref f
             on f.tenant_id=m.tenant_id and f.review_id=m.review_id and f.source='import_yotpo'
           where m.tenant_id=$1 order by f.source_id`,
          [id],
        );
        return rows;
      });
      expect(queue).toEqual(
        ["delete", "edit", "held", "hide", "remove"].map((reference) => ({
          source_id: reference,
          conflict_kind: reference === "edit" ? "multiple" : "status",
          source_status_before: reference === "held" ? "pending" : "published",
          source_status_after: ["edit", "held"].includes(reference) ? "published" : "hidden",
          import_batch_id: overlap.batchId,
          resolved_at: null,
        })),
      );
      expect(await history()).toEqual(original);
      expect(await publicPage()).toEqual(before);
      w.clock.advance(20 * DAY);
      expect(await core.sweepDeadlines(id)).toEqual([]);
      expect(await history()).toEqual(original);
      expect(await core.outbox(id)).toEqual(jobs);
      for (const row of original) {
        const review = await reads.review(id, row.id);
        if (row.reference === "held") expect(review).toBeNull();
        else if (row.reference === "edit")
          expect(review).toMatchObject({
            title: "Original",
            body: "The lid seals tightly.",
            rating: 5,
          });
        else expect(review?.id).toBe(row.id);
      }
    } finally {
      await pool.end();
      await w.close();
    }
  },
);
