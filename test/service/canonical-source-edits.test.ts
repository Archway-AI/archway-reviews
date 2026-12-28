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
import { createWorld, DAY, lead, type World } from "../support/world.ts";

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

const softDelete = {
  ...ambiguous,
  is_deleted: true,
  status: "deleted",
  body: null,
  title: null,
  rating: null,
};

const hosts = ["shopify", "commerce"] as const;

async function fixture(w: World, pool: World["pool"], host: (typeof hosts)[number]) {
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
      const { rows } = await db.query<{
        id: string;
        source_id: string | null;
        n: number | null;
      }>(
        `select r.id, f.source, f.source_id, r.import_key, r.product_id, r.author_display_name,
                r.author_email_hmac, r.held_back_as, r.source_deleted_at::text,
                r.state, r.current_revision, r.published_revision, r.published_rating,
                r.updated_at::text, r.source_updated_at::text, v.n, v.title, v.body, v.rating,
                d.id as decision_id, d.action, d.actor_kind
         from review r
         left join review_external_ref f on f.tenant_id=r.tenant_id and f.review_id=r.id
         left join review_revision v on v.tenant_id=r.tenant_id and v.review_id=r.id
         left join decision d
           on d.tenant_id=r.tenant_id and d.review_id=r.id and d.revision_n=v.n
         where r.tenant_id=$1 order by f.source_id, v.n, d.seq`,
        [id],
      );
      const names = await db.query("select name from product_name where tenant_id=$1", [id]);
      return { rows, names: names.rows };
    });
  const state = async () => ({
    history: await snapshot(),
    visible: await page(),
    jobs: await core.outbox(id),
  });
  async function expectNoChange(value: CanonicalReviewRecord, outcome: "conflict" | "stale") {
    const before = await state();
    const conflict = outcome === "conflict";
    for (const dryRun of [true, false]) {
      const result = await canonical.importCanonicalItems(id, {
        items: [{ index: 3, line: 6, ok: true, value }],
        dryRun,
      });
      expect(result).toEqual({
        accepted: conflict ? 0 : 1,
        created: 0,
        updated: 0,
        skippedStale: conflict ? 0 : 1,
        skippedDecided: 0,
        rejected: conflict ? 1 : 0,
        errors: conflict
          ? [
              {
                index: 3,
                line: 6,
                code: "shared_source_review",
                field: "external_id",
                message: "Reconcile conflicting source identities before applying this record.",
              },
            ]
          : [],
      });
      expect(await state()).toEqual(before);
    }
  }
  return { id, core, importer, canonical, page, snapshot, state, expectNoChange };
}

it.each(hosts)(
  "applies an Okendo correction once and rejects an edit to a shared source review on %s",
  async (host) => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool);
    try {
      const { id, core, importer, canonical, page, snapshot } = await fixture(w, pool, host);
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
      // A single batch naming both aliases cannot choose a winner by input order.
      const both = await canonical.importCanonicalItems(id, {
        items: [
          { index: 0, ok: true, value: ambiguous },
          { index: 1, ok: true, value: { ...softDelete, external_id: "alias-a" } },
        ],
      });
      expect(both).toEqual({
        ...preview,
        accepted: 0,
        updated: 0,
        rejected: 2,
        errors: [0, 1].map((index) => ({ ...replay.errors[0], index })),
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

it.each(hosts)(
  "holds offline reviews on disputed Okendo restrictions even without a newer timestamp on %s",
  async (host) => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool);
    try {
      const { id, core, importer, canonical, state } = await fixture(w, pool, host);
      const stale = "2026-11-01T00:00:00Z";
      const equal = w.clock.now().toISOString();
      const spam = { ...ambiguous, status: "spam" };
      const rejected = { ...ambiguous, status: "rejected" };
      // The same three withdrawals cover older, equal and absent watermarks.
      // Existing holds survive. A public review awaits explicit resolution.
      const cases = [
        ["pending", softDelete, stale, "hidden"],
        ["pending", softDelete, equal, "hidden"],
        ["pending", softDelete, null, "hidden"],
        ["pending", spam, stale, "hidden"],
        ["pending", spam, equal, "hidden"],
        ["pending", spam, null, "hidden"],
        ["pending", rejected, stale, "rejected"],
        ["pending", rejected, equal, "rejected"],
        ["pending", rejected, null, "rejected"],
        ["archived", softDelete, equal, "archived"],
        ["rejected", spam, null, "rejected"],
        ["locally rejected", softDelete, stale, "hidden"],
        ["locally unpublished", rejected, null, "rejected"],
        ["published", softDelete, stale, null],
        ["published", spam, equal, null],
        ["published", rejected, null, null],
      ] as const;
      const lines = ["reviewId,productId,rating,body,status,dateCreated,name"];
      const holds = new Map<string, string | null>();
      const records = cases.map(([initial, input, source_updated_at, hold], i) => {
        const status =
          initial === "locally rejected"
            ? "pending"
            : initial === "locally unpublished"
              ? "published"
              : initial;
        for (const ref of [`a-${i}`, `b-${i}`]) {
          lines.push(`${ref},17,${(i % 5) + 1},Original text ${i}.,${status},2026-01-01,Anonymous`);
          holds.set(ref, hold);
        }
        return { ...input, external_id: `b-${i}`, source_updated_at };
      });
      const first = await importer.importOkendoCsv(id, lines.join("\n"));
      expect(first.counts).toMatchObject({
        created: cases.length,
        merged: cases.length,
        conflicts: cases.length,
      });
      const seeded = await state();
      expect(seeded.history.rows).toHaveLength(holds.size);
      for (const [i, [initial]] of cases.entries()) {
        const pair = seeded.history.rows.filter(
          (r) => r.source_id === `a-${i}` || r.source_id === `b-${i}`,
        );
        expect(pair).toHaveLength(2);
        expect(pair[0]!.id).toBe(pair[1]!.id);
        if (initial === "locally rejected" || initial === "locally unpublished") {
          await w.decide(
            id,
            pair[0]!.id,
            {
              action: initial === "locally rejected" ? "reject" : "unpublish",
              reason: "unrelated",
              evidence: { kind: "span", quote: `Original text ${i}.` },
            },
            lead,
            `local-decision-${i}`,
          );
          continue;
        }
        expect(pair[0]).toMatchObject({
          state: initial === "published" ? "published" : "pending",
          held_back_as: initial === "archived" || initial === "rejected" ? initial : null,
        });
      }
      const before = await state();
      expect(before.visible.summary.count).toBe(3);
      const ndjson = records.map((record) => JSON.stringify(record)).join("\n");
      const preview = await canonical.importCanonicalNdjson(id, { ndjson, dryRun: true });
      expect(preview).toEqual({
        accepted: 0,
        created: 0,
        updated: 0,
        skippedStale: 0,
        skippedDecided: 0,
        rejected: records.length,
        errors: records.map((_, index) => ({
          index,
          line: index + 1,
          code: "shared_source_review",
          field: "external_id",
          message: "Reconcile conflicting source identities before applying this record.",
        })),
      });
      expect(await state()).toEqual(before);
      const held = {
        ...before,
        history: {
          ...before.history,
          rows: before.history.rows.map((r) => ({ ...r, held_back_as: holds.get(r.source_id!) })),
        },
      };
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(await canonical.importCanonicalNdjson(id, { ndjson })).toEqual(preview);
        expect(await state()).toEqual(held);
      }
      w.clock.advance(13 * DAY);
      expect(await core.sweepModerationAlerts(id)).toEqual([]);
      w.clock.advance(7 * DAY);
      expect(await core.sweepDeadlines(id)).toEqual([]);
      expect(await state()).toEqual(held);
    } finally {
      await pool.end();
      await w.close();
    }
  },
);

it.each(hosts)(
  "holds a waiting edit on a disputed withdrawal without reopening a rejected edit on %s",
  async (host) => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool);
    try {
      const { id, core, importer, canonical, snapshot, state } = await fixture(w, pool, host);
      const first = await importer.importOkendoCsv(
        id,
        csv + "\nsingle-d,17,1,Sturdy mug.,published,2026-01-01T12:00:00Z,Buyer",
      );
      expect(first.counts).toMatchObject({ created: 2, merged: 2, conflicts: 2 });
      const { rows } = await snapshot();
      const waiting = rows[0]!.id;
      const decided = rows[2]!.id;
      expect(waiting).not.toBe(decided);
      expect(rows.map((r) => [r.source_id, r.id])).toEqual([
        ["alias-a", waiting],
        ["alias-b", waiting],
        ["single-c", decided],
        ["single-d", decided],
      ]);
      const historical = w.clock.now().toISOString();
      w.clock.advance(DAY);
      const edit = { body: "The replacement handle fits.", rating: 5 };
      await core.submitRevision(id, waiting, edit);
      await core.submitRevision(id, decided, { body: "About a different mug.", rating: 1 });
      await core.decide(
        id,
        decided,
        {
          action: "reject",
          revision: 2,
          reason: "unrelated",
          evidence: { kind: "span", quote: "a different mug" },
        },
        lead,
        "reject-second-edit",
      );
      const queue = async () =>
        (await core.moderationQueue(id)).map(({ review, published }) => ({
          body: review.pending.body,
          held: review.heldBackAs ?? null,
          live: published?.body,
        }));
      const before = await state();
      expect(before.visible.reviews.map((r) => r.body).toSorted()).toEqual([
        "Sturdy mug.",
        "Thin handle.",
      ]);
      expect(before.history.rows.find((r) => r.id === decided && r.n === 2)).toMatchObject({
        action: "reject",
        held_back_as: null,
        published_revision: 1,
      });
      expect(await queue()).toEqual([{ body: edit.body, held: null, live: "Thin handle." }]);
      const items = [
        { ...softDelete, ...edit, source_updated_at: w.clock.now().toISOString() },
        { ...softDelete, external_id: "single-d", source_updated_at: historical },
      ].map((value, index) => ({ index, ok: true as const, value }));
      const preview = await canonical.importCanonicalItems(id, { items, dryRun: true });
      expect(preview).toMatchObject({
        accepted: 0,
        skippedStale: 0,
        rejected: 2,
        errors: [0, 1].map((index) => ({ index, code: "shared_source_review" })),
      });
      expect(await state()).toEqual(before);
      expect(await canonical.importCanonicalItems(id, { items })).toEqual(preview);
      const expected = {
        ...before,
        history: {
          ...before.history,
          rows: before.history.rows.map((r) =>
            r.id === waiting ? { ...r, held_back_as: "hidden" } : r,
          ),
        },
      };
      expect(await state()).toEqual(expected);
      w.clock.advance(13 * DAY);
      expect(await core.sweepModerationAlerts(id)).toEqual([]);
      w.clock.advance(7 * DAY);
      expect(await core.sweepDeadlines(id)).toEqual([]);
      expect(await queue()).toEqual([{ body: edit.body, held: "hidden", live: "Thin handle." }]);
      expect(await state()).toEqual(expected);
    } finally {
      await pool.end();
      await w.close();
    }
  },
);

const links = hosts.flatMap((host) => [
  { host, first: "yotpo_csv", second: "okendo_csv" } as const,
  { host, first: "okendo_csv", second: "judgeme_csv" } as const,
]);

it.each(links)(
  "protects a review linked from $first and $second against Okendo edits and deletes on $host",
  async ({ host, first, second }) => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool);
    try {
      const { id, importer, snapshot, expectNoChange } = await fixture(w, pool, host);
      const headers = {
        yotpo_csv:
          "Review ID,Product ID,Review Score,Review Content,Review Status,Review Creation Date,Reviewer Display Name",
        okendo_csv: "reviewId,productId,rating,body,status,dateCreated,name",
        judgeme_csv: "id,product_id,rating,body,curated,review_date,reviewer_name",
      };
      for (const source of [first, second]) {
        const ref = source === "okendo_csv" ? ambiguous.external_id : "other-ref";
        const row = `${ref},17,1,Thin handle.,published,2026-01-01T12:00:00Z,Anonymous`;
        const body = `${headers[source]}\n${row}`;
        const result = await importer.importCsvStream(id, {
          source,
          ...csvImportHashes(source, body),
          chunks: [body],
        });
        expect(result.counts).toMatchObject(
          source === first ? { created: 1, merged: 0 } : { created: 0, merged: 1 },
        );
      }
      const { rows } = await snapshot();
      expect(rows.map((r) => r.source_id)).toEqual(["alias-b", "other-ref"]);
      expect(rows[0]!.id).toBe(rows[1]!.id);
      const equal = { ...ambiguous, source_updated_at: w.clock.now().toISOString() };
      w.clock.advance(2 * DAY);
      await expectNoChange(equal, "stale");
      await expectNoChange(ambiguous, "conflict");
      await expectNoChange(softDelete, "conflict");
    } finally {
      await pool.end();
      await w.close();
    }
  },
);

it.each(hosts)(
  "refuses split Okendo identities and honors erasure before and after the scrub on %s",
  async (host) => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool);
    try {
      const { id, core, importer, canonical, snapshot, expectNoChange } = await fixture(
        w,
        pool,
        host,
      );
      const original = {
        ...correction,
        external_id: ambiguous.external_id,
        source_updated_at: "2026-11-01T00:00:00Z",
      };
      const first = await canonical.importCanonicalItems(id, {
        items: [{ index: 0, ok: true, value: original }],
      });
      expect(first).toMatchObject({ created: 1, rejected: 0 });
      const second = await importer.importOkendoCsv(
        id,
        "productId,rating,body,status,dateCreated,name\n17,1,Thin handle.,published,2026-01-01,Anonymous",
      );
      expect(second.counts).toMatchObject({ created: 1, merged: 0 });
      const { rows } = await snapshot();
      expect(rows.map((r) => r.source_id)).toEqual(["alias-b", null]);
      const keyed = rows[0]!.id;
      const linked = rows[1]!.id;
      expect(keyed).not.toBe(linked);
      // Model a historical split. Each review alone looks unambiguous. The canonical
      // import key still names the first review but the only reference names the second.
      const moved = await w.pool.query(
        `update review_external_ref set review_id=$3
         where tenant_id=$1 and review_id=$2 and source='import_okendo' and source_id=$4`,
        [id, keyed, linked, ambiguous.external_id],
      );
      expect(moved.rowCount).toBe(1);
      expect((await snapshot()).rows).toMatchObject([
        { id: linked, source_id: "alias-b" },
        { id: keyed, source_id: null, import_key: "okendo:alias-b" },
      ]);
      w.clock.advance(2 * DAY);
      await expectNoChange(ambiguous, "conflict");
      await expectNoChange(softDelete, "conflict");

      const refs = [{ source: "import_okendo", sourceId: ambiguous.external_id }];
      await core.eraseReview(id, linked);
      expect((await core.tombstoneHits(id, { refs })).refs).toEqual([]);
      const later = { ...ambiguous, source_updated_at: "2026-12-04T00:00:00Z" };
      w.clock.advance(DAY);
      await expectNoChange(later, "stale");
      await expectNoChange(softDelete, "stale");
      const jobs = await core.outbox(id);
      await core.markOutboxDone(
        id,
        jobs.map((job) => job.id),
      );
      await core.finalizeErasure(id, linked);
      expect((await core.tombstoneHits(id, { refs })).refs).toEqual(refs);
      expect((await snapshot()).rows.every((r) => r.source_id === null)).toBe(true);
      await expectNoChange(later, "stale");
      await expectNoChange(softDelete, "stale");
    } finally {
      await pool.end();
      await w.close();
    }
  },
);
