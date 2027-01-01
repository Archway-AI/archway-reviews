// Round 5, lane A, on PostgreSQL 18. Customer erasure leaves no re-moderation copy of the buyer's
// text. Re-moderation items never change: later exports supersede them. Accepting an export's
// version follows one table per source status, never shows a reply the export did not make
// public, never overwrites a person's reply, and adds disclosures without removing any.
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdminModerationHandler } from "../../src/api/admin-moderation.ts";
import { createAdminRemoderationHandler } from "../../src/api/admin-remoderation.ts";
import { previewCsvExport, type CsvPreviewFormat } from "../../src/domain/csv-preview-shared.ts";
import type { NormalizedImportRow } from "../../src/domain/csv-vendors.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createRemoderationService } from "../../src/service/remoderation.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { publishedReviewWithExtras } from "../../src/store/public.ts";
import { saveReplyRestrictions } from "../../src/store/import-reply-restrictions.ts";
import { setupCounts } from "../../src/store/setup-status.ts";
import { createWorld, lead, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

/** One Judge.me row. Blank cells say nothing. */
interface Row {
  readonly id: string;
  readonly rating?: number;
  readonly body?: string;
  readonly status?: string;
  readonly reply?: string;
  /** The `reply_is_public` cell. */
  readonly replyPublic?: string;
  readonly affiliation?: string;
  readonly incentive?: string;
}

const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;

function judgeme(rows: readonly Row[], eol = "\n"): string {
  return [
    "id,product_id,rating,title,body,review_date,status,reply,reply_is_public,affiliation,incentive_kind",
    ...rows.map((r) =>
      [
        `jm-${r.id}`,
        "101",
        r.rating ?? 5,
        quote(`Title ${r.id}`),
        quote(r.body ?? `Body of ${r.id}.`),
        "2026-01-05 08:12:00 UTC",
        r.status ?? "published",
        quote(r.reply ?? ""),
        r.replyPublic ?? "",
        r.affiliation ?? "",
        r.incentive ?? "",
      ].join(","),
    ),
  ].join(eol);
}

const row = (id: string, over: Partial<NormalizedImportRow> = {}): NormalizedImportRow => ({
  source: "import_judgeme",
  sourceId: `jm-${id}`,
  subjectKind: "product",
  productId: "101",
  productHandle: null,
  sku: null,
  title: `Title ${id}`,
  body: `Body of ${id}.`,
  rating: 5,
  submittedAt: new Date("2026-01-05T08:12:00.000Z"),
  authorName: "Ana",
  authorEmail: null,
  sourceStatus: "published",
  replyBody: null,
  replyDate: null,
  replyIsPublic: undefined,
  imageUrls: [],
  vendorVerifiedClaim: false,
  ...over,
});

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

describe("R5-A erasure and re-moderation", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  const importer = () =>
    createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      resolveProductId: () => "101",
      verifyOrderMatch: async () => false,
    });
  const remoderation = () => createRemoderationService({ pool: w.pool, clock: w.clock });
  // Each run gets its own file hash, so a repeated export is not refused as the same file, and
  // its own second, so the items it opens sort after earlier ones.
  let runs = 0;
  const run = (tenantId: string, csv: string) => {
    w.clock.advance(1000);
    return importer().importCsvStream(tenantId, {
      source: "judgeme_csv",
      chunks: [csv],
      fileHash: sha256(`${csv}\n#${(runs += 1)}`),
    });
  };

  async function reviewId(tenantId: string, ref: string): Promise<string> {
    const { rows } = await w.pool.query<{ id: string }>(
      `select review_id as id from review_external_ref where tenant_id = $1 and source_id = $2`,
      [tenantId, `jm-${ref}`],
    );
    return rows[0]!.id;
  }

  async function review(tenantId: string, id: string) {
    const { rows } = await w.pool.query<{
      state: string;
      currentRevision: number;
      publishedRevision: number | null;
      publishedRating: number | null;
      heldBackAs: string | null;
      incentive: { kind: string; disclosed: boolean };
      affiliation: string;
      submittedAt: Date;
    }>(
      `select r.state::text as state, r.current_revision as "currentRevision",
         r.published_revision as "publishedRevision", r.published_rating as "publishedRating",
         r.held_back_as as "heldBackAs", r.incentive, r.affiliation::text as affiliation,
         v.submitted_at as "submittedAt"
       from review r join review_revision v on v.review_id = r.id and v.n = r.current_revision
       where r.tenant_id = $1 and r.id = $2`,
      [tenantId, id],
    );
    return rows[0]!;
  }

  async function replies(tenantId: string, id: string) {
    const { rows } = await w.pool.query<{
      id: string;
      body: string;
      shown: boolean;
      author: string;
    }>(
      `select id, body, shown_on_site as shown, author_id as author from reply
       where tenant_id = $1 and review_id = $2 order by posted_at, id`,
      [tenantId, id],
    );
    return rows;
  }

  const items = async (tenantId: string, id: string) =>
    (
      await w.pool.query<{
        id: string;
        resolved: boolean;
        superseded: boolean;
        supersededBy: string | null;
      }>(
        `select id, resolved_at is not null as resolved, superseded_at is not null as superseded,
           superseded_by as "supersededBy"
         from remoderation_item where tenant_id = $1 and review_id = $2 order by created_at, id`,
        [tenantId, id],
      )
    ).rows;

  const openCounts = async (tenantId: string) => ({
    listed: (await remoderation().listOpen(tenantId)).length,
    counted: await remoderation().countOpen!(tenantId),
    setup: (await withTenantTransaction(w.pool, tenantId, (db) => setupCounts(db, tenantId)))
      .openRemoderationItems,
  });

  const settleOutbox = async (tenantId: string) =>
    w.core.markOutboxDone(
      tenantId,
      (await w.core.outbox(tenantId, { open: true })).map((job) => job.id),
    );

  const only = async (tenantId: string) => {
    const open = await remoderation().listOpen(tenantId);
    expect(open).toHaveLength(1);
    return open[0]!;
  };

  async function statusConflict(status: string) {
    const { id: tenantId } = await w.liveTenant();
    await run(
      tenantId,
      judgeme([
        { id: "a", rating: 4 },
        { id: "b", rating: 2 },
      ]),
    );
    await settleOutbox(tenantId);
    await run(
      tenantId,
      judgeme([
        { id: "a", rating: 4, status },
        { id: "b", rating: 2 },
      ]),
    );
    const item = await only(tenantId);
    expect(item).toMatchObject({ conflictKind: "status", sourceStatusAfter: status });
    return { tenantId, item, a: await reviewId(tenantId, "a") };
  }

  const summary = async (tenantId: string) =>
    (
      await w.pool.query<{ count: number; sum: number }>(
        `select published_count as count, rating_sum as sum from product_rating_summary
         where tenant_id = $1 and product_id = '101'`,
        [tenantId],
      )
    ).rows[0];

  describe("customer erasure", () => {
    it("deletes every item of the erased review, open, resolved and superseded", async () => {
      const { id: tenantId } = await w.liveTenant();
      await run(tenantId, judgeme([{ id: "a" }, { id: "b" }]));
      await run(
        tenantId,
        judgeme([
          { id: "a", rating: 2 },
          { id: "b", body: "Changed." },
        ]),
      );
      await run(
        tenantId,
        judgeme([
          { id: "a", rating: 1 },
          { id: "b", body: "Changed." },
        ]),
      );
      const a = await reviewId(tenantId, "a");
      const current = (await remoderation().listOpen(tenantId)).find((i) => i.reviewId === a)!;
      await remoderation().resolve(tenantId, current.id, "keep_existing", lead);
      await run(
        tenantId,
        judgeme([
          { id: "a", rating: 3 },
          { id: "b", body: "Changed." },
        ]),
      );
      expect(
        (await items(tenantId, a)).map(({ resolved, superseded }) => [resolved, superseded]),
      ).toEqual([
        [false, true],
        [true, false],
        [false, false],
      ]);
      expect(await openCounts(tenantId)).toEqual({ listed: 2, counted: 2, setup: 2 });

      await settleOutbox(tenantId);
      await w.core.eraseReview(tenantId, a);
      // Erased but not yet scrubbed: no count shows it.
      expect(await openCounts(tenantId)).toEqual({ listed: 1, counted: 1, setup: 1 });

      await settleOutbox(tenantId);
      await w.core.finalizeErasure(tenantId, a);
      expect(await items(tenantId, a)).toEqual([]);
      const { rows } = await w.pool.query<{ n: number }>(
        `select count(*)::int as n from remoderation_item
         where tenant_id = $1 and (incoming_body = 'Body of a.' or review_id = $2)`,
        [tenantId, a],
      );
      expect(rows[0]!.n).toBe(0);
      expect(await items(tenantId, await reviewId(tenantId, "b"))).toHaveLength(1);
      expect(await openCounts(tenantId)).toEqual({ listed: 1, counted: 1, setup: 1 });
    });

    it("shop/redact deletes the store's widget refresh jobs and Shopify Flow deliveries", async () => {
      const gone = await w.tenant();
      const kept = await w.tenant();
      for (const { id } of [gone, kept]) {
        await w.pool.query(
          `insert into widget_refresh_job (tenant_id, profile_version, reason) values ($1, 1, 'profile')`,
          [id],
        );
        await w.pool.query(
          `insert into shopify_flow_delivery (tenant_id, event_id, handle, payload_json)
           values ($1, 'evt-1', 'review-published', '{"reviewId":"x"}')`,
          [id],
        );
      }
      await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
        gone.id,
        w.clock.now(),
      ]);
      expect(await w.core.requestTenantRedaction(gone.id)).toBe(true);
      let result = await w.core.processTenantRedaction(gone.id);
      for (let pass = 0; pass < 3 && !result.completed; pass++)
        result = await w.core.processTenantRedaction(gone.id);
      expect(result.completed).toBe(true);

      const count = async (table: string, tenantId: string) =>
        (
          await w.pool.query<{ n: number }>(
            `select count(*)::int as n from ${table} where tenant_id = $1`,
            [tenantId],
          )
        ).rows[0]!.n;
      for (const table of ["widget_refresh_job", "shopify_flow_delivery"]) {
        expect(await count(table, gone.id)).toBe(0);
        expect(await count(table, kept.id)).toBe(1);
      }
    });
  });

  describe("immutable items", () => {
    it("supersedes the open item when an export matches the review again (A, B, A)", async () => {
      const { id: tenantId } = await w.tenant();
      await run(tenantId, judgeme([{ id: "a" }]));
      expect(
        (await run(tenantId, judgeme([{ id: "a", rating: 2 }]))).counts.remoderationOpened,
      ).toBe(1);
      const first = await only(tenantId);

      const back = await run(tenantId, judgeme([{ id: "a" }], "\r\n"));
      expect(back.counts.remoderationOpened).toBe(0);
      expect(await openCounts(tenantId)).toEqual({ listed: 0, counted: 0, setup: 0 });
      const a = await reviewId(tenantId, "a");
      expect(await items(tenantId, a)).toEqual([
        { id: first.id, resolved: false, superseded: true, supersededBy: null },
      ]);
      await expect(
        remoderation().resolve(tenantId, first.id, "keep_existing", lead),
      ).rejects.toMatchObject({
        code: "command_conflict",
        detail: { reason: "remoderation_superseded" },
      });

      // B again is a new conflict, not the superseded one.
      expect(
        (await run(tenantId, judgeme([{ id: "a", rating: 2 }]))).counts.remoderationOpened,
      ).toBe(1);
      expect((await only(tenantId)).id).not.toBe(first.id);
    });

    it("keeps the open item as it is when the same difference comes again", async () => {
      const { id: tenantId } = await w.tenant();
      await run(tenantId, judgeme([{ id: "a" }]));
      await run(tenantId, judgeme([{ id: "a", body: "Changed." }]));
      const first = await only(tenantId);
      expect((await run(tenantId, judgeme([{ id: "a", body: "Changed." }]))).counts).toMatchObject({
        remoderationOpened: 0,
      });
      expect(await only(tenantId)).toEqual(first);
      expect(await items(tenantId, first.reviewId)).toHaveLength(1);
    });

    it("refuses to resolve against a revision the review has moved past", async () => {
      const { id: tenantId } = await w.tenant();
      await run(tenantId, judgeme([{ id: "a" }, { id: "b" }]));
      await run(
        tenantId,
        judgeme([
          { id: "a", body: "Export text." },
          { id: "b", rating: 1 },
        ]),
      );
      const open = await remoderation().listOpen(tenantId);
      const a = await reviewId(tenantId, "a");
      const itemA = open.find((i) => i.reviewId === a)!;
      const itemB = open.find((i) => i.reviewId !== a)!;
      expect(itemA.expectedReviewRevision).toBe(1);

      // The person looked at revision 1, and says so.
      await expect(
        remoderation().resolve(tenantId, itemA.id, "accept_incoming", lead, {
          expectedReviewRevision: 2,
        }),
      ).rejects.toMatchObject({ code: "stale_revision" });
      await expect(
        remoderation().bulkResolve(tenantId, [itemA.id, itemB.id], "keep_existing", lead, {
          expectedReviewRevisions: { [itemA.id]: 1, [itemB.id]: 7 },
        }),
      ).rejects.toMatchObject({ code: "stale_revision" });
      await expect(
        remoderation().bulkResolve(tenantId, [itemA.id], "keep_existing", lead, {
          expectedReviewRevisions: { [itemB.id]: 1 },
        }),
      ).rejects.toMatchObject({ code: "invalid_command" });
      expect(await remoderation().listOpen(tenantId)).toHaveLength(2);

      // The buyer edits the review after the item opened.
      await w.pool.query(
        `insert into review_revision (tenant_id, review_id, n, title, body, rating, body_hash, submitted_at)
         select tenant_id, review_id, 2, title, 'Buyer edit.', rating, $3, $4 from review_revision
         where tenant_id = $1 and review_id = $2 and n = 1`,
        [tenantId, a, sha256("Buyer edit."), w.clock.now()],
      );
      await w.pool.query(
        "update review set current_revision = 2 where tenant_id = $1 and id = $2",
        [tenantId, a],
      );
      await expect(
        remoderation().resolve(tenantId, itemA.id, "accept_incoming", lead),
      ).rejects.toMatchObject({ code: "stale_revision" });
      // A person who read the new revision still cannot accept text opened against the old one.
      await expect(
        remoderation().resolve(tenantId, itemA.id, "accept_incoming", lead, {
          expectedReviewRevision: 2,
        }),
      ).rejects.toMatchObject({ code: "stale_revision" });
      expect((await review(tenantId, a)).currentRevision).toBe(2);
      // Keeping what is live overwrites nothing, so a stale item can still be closed.
      await expect(
        remoderation().resolve(tenantId, itemA.id, "keep_existing", lead),
      ).resolves.toMatchObject({ resolution: "keep_existing" });
    });
  });

  describe("replies", () => {
    const FIRST: readonly Row[] = [
      { id: "d", reply: "Thanks for the kind words.", replyPublic: "true" },
    ];

    async function replyConflict(tenantId: string, incoming: Row) {
      await run(tenantId, judgeme(FIRST));
      const id = await reviewId(tenantId, "d");
      const [original] = await replies(tenantId, id);
      expect(original).toMatchObject({ shown: true, author: "import" });
      await run(tenantId, judgeme([incoming]));
      return { id, original: original!, item: await only(tenantId) };
    }

    it("never shows an export reply whose visibility the export leaves unsaid", async () => {
      const { id: tenantId } = await w.tenant();
      const { id, original, item } = await replyConflict(tenantId, {
        id: "d",
        reply: "A new lid is on its way.",
      });
      expect(item.incoming.reply).toMatchObject({ public: false, permission: "unspecified" });
      await remoderation().resolve(tenantId, item.id, "accept_incoming", lead);
      // The import's own reply takes the text, and leaves the storefront.
      expect(await replies(tenantId, id)).toEqual([
        { ...original, body: "A new lid is on its way.", shown: false },
      ]);
    });

    it("shows an export reply the export made public, in place of the import's reply", async () => {
      const { id: tenantId } = await w.tenant();
      const { id, original, item } = await replyConflict(tenantId, {
        id: "d",
        reply: "A new lid is on its way.",
        replyPublic: "true",
      });
      expect(item.incoming.reply).toMatchObject({ public: true, permission: "public" });
      await remoderation().resolve(tenantId, item.id, "accept_incoming", lead);
      expect(await replies(tenantId, id)).toEqual([
        { ...original, body: "A new lid is on its way.", shown: true },
      ]);
    });

    it("rechecks saved private restrictions before showing an export reply", async () => {
      const { id: tenantId } = await w.tenant();
      const text = "A new lid is on its way.";
      const { id, item } = await replyConflict(tenantId, {
        id: "d",
        reply: text,
        replyPublic: "true",
      });
      await withTenantTransaction(w.pool, tenantId, (db) =>
        saveReplyRestrictions(db, tenantId, [
          {
            source: "import_judgeme",
            sourceId: "jm-d",
            productId: "101",
            variantId: null,
            digest: sha256(text),
          },
        ]),
      );
      expect((await only(tenantId)).incoming.reply).toMatchObject({
        public: false,
        permission: "public",
      });
      await remoderation().resolve(tenantId, item.id, "accept_incoming", lead);
      expect(await replies(tenantId, id)).toEqual([
        expect.objectContaining({ body: text, shown: false }),
      ]);
    });

    it("never shows again an import reply a person hid", async () => {
      const { id: tenantId } = await w.tenant();
      const { id, item } = await replyConflict(tenantId, {
        id: "d",
        reply: "A new lid is on its way.",
        replyPublic: "true",
      });
      expect(item.incoming.reply).toMatchObject({ public: true, permission: "public" });
      await w.pool.query(
        "update reply set shown_on_site = false where tenant_id = $1 and review_id = $2",
        [tenantId, id],
      );
      // Public at the source, but accepting keeps it off the storefront, and the listing says so.
      expect((await only(tenantId)).incoming.reply).toMatchObject({
        public: false,
        permission: "public",
      });
      await remoderation().resolve(tenantId, item.id, "accept_incoming", lead);
      expect(await replies(tenantId, id)).toEqual([
        expect.objectContaining({ body: "A new lid is on its way.", shown: false }),
      ]);
    });

    it.each([
      ["edited", "update reply set body = 'We sent a new lid today.', edited_at = $3"],
      ["emailed", "update reply set emailed = true"],
    ])(
      "keeps a reply a person %s after the item opened, and adds the export's beside it",
      async (_how, change) => {
        const { id: tenantId } = await w.tenant();
        const { id, item } = await replyConflict(tenantId, {
          id: "d",
          reply: "A new lid is on its way.",
          replyPublic: "true",
        });
        await w.pool.query(`${change} where tenant_id = $1 and review_id = $2`, [
          tenantId,
          id,
          ...(change.includes("$3") ? [w.clock.now()] : []),
        ]);
        expect((await only(tenantId)).incoming.reply).toMatchObject({
          public: false,
          permission: "public",
        });
        const before = await replies(tenantId, id);
        const result = await remoderation().resolve(tenantId, item.id, "accept_incoming", lead);
        expect(result.replyPreserved).toBe(true);
        const after = await replies(tenantId, id);
        expect(after).toHaveLength(2);
        expect(after).toContainEqual(before[0]);
        expect(after).toContainEqual(
          expect.objectContaining({ body: "A new lid is on its way.", shown: false }),
        );
      },
    );
  });

  describe("export status transitions", () => {
    it("takes a published review back to timed moderation when the export says pending", async () => {
      const { tenantId, item, a } = await statusConflict("pending");
      expect(await summary(tenantId)).toEqual({ count: 2, sum: 6 });
      w.clock.advance(60_000);
      const result = await remoderation().resolve(tenantId, item.id, "accept_incoming", lead);
      const stored = await review(tenantId, a);
      expect(result.reviewState).toBe("pending");
      expect(stored).toMatchObject({
        state: "pending",
        publishedRevision: null,
        publishedRating: null,
        heldBackAs: null,
        currentRevision: 2,
      });
      // A fresh revision: the deadline counts from the resolution, not from the old import.
      expect(stored.submittedAt).toEqual(w.clock.now());
      expect(await summary(tenantId)).toEqual({ count: 1, sum: 2 });
      const { rows: screened } = await w.pool.query<{ n: number }>(
        "select count(*)::int as n from screening_result where review_id = $1 and revision_n = 2",
        [a],
      );
      expect(screened[0]!.n).toBe(1);
      const jobs = (await w.core.outbox(tenantId, { open: true })).filter((j) => j.reviewId === a);
      expect(new Set(jobs.map((j) => `${j.cause}:${j.kind}`))).toEqual(
        new Set([
          "unpublish:sync_rating",
          "unpublish:rewrite_widget_metafield",
          "unpublish:purge_cdn",
          "unpublish:revalidate_storefront",
        ]),
      );
    });

    it("never starts the deadline on a review the import held back", async () => {
      const { id: tenantId } = await w.tenant();
      await run(tenantId, judgeme([{ id: "a", status: "hidden" }]));
      const a = await reviewId(tenantId, "a");
      expect(await review(tenantId, a)).toMatchObject({ state: "pending", heldBackAs: "hidden" });
      await run(tenantId, judgeme([{ id: "a", status: "pending", body: "New text." }]));
      const item = await only(tenantId);
      const result = await remoderation().resolve(tenantId, item.id, "accept_incoming", lead);
      expect(result.reviewState).toBe("pending");
      expect(await review(tenantId, a)).toMatchObject({
        state: "pending",
        heldBackAs: "hidden",
        currentRevision: 2,
      });
    });

    it("holds a published review offline when the export says hidden", async () => {
      const { tenantId, item, a } = await statusConflict("hidden");
      const result = await remoderation().resolve(tenantId, item.id, "accept_incoming", lead);
      expect(result.reviewState).toBe("unpublished");
      expect(await review(tenantId, a)).toMatchObject({
        state: "unpublished",
        publishedRating: null,
        heldBackAs: "hidden",
      });
      expect(await summary(tenantId)).toEqual({ count: 1, sum: 2 });
    });
  });

  describe("disclosures", () => {
    it("shows a disclosure the export adds and applies it on accept", async () => {
      const { id: tenantId } = await w.tenant();
      await run(tenantId, judgeme([{ id: "a" }]));
      await run(tenantId, judgeme([{ id: "a", affiliation: "employee", incentive: "coupon" }]));
      const item = await only(tenantId);
      // The disclosure column holds the row offline, so its status changed too.
      expect(item).toMatchObject({
        conflictKind: "multiple",
        sourceStatusAfter: "hidden",
        review: { incentiveDisclosed: false, affiliation: "none" },
        incoming: {
          disclosure: {
            incentiveDisclosed: true,
            incentiveKind: "coupon",
            affiliation: "employee",
          },
        },
      });
      const result = await remoderation().resolve(tenantId, item.id, "accept_incoming", lead);
      const a = await reviewId(tenantId, "a");
      expect(await review(tenantId, a)).toMatchObject({
        state: "unpublished",
        incentive: { kind: "coupon", disclosed: true },
        affiliation: "employee",
      });
      expect(result.reviewState).toBe("unpublished");
      const { rows } = await w.pool.query<{ before: string; after: string; actor: string }>(
        `select affiliation_before::text as before, affiliation_after::text as after,
           actor_id as actor from review_affiliation_change where review_id = $1`,
        [a],
      );
      expect(rows).toEqual([{ before: "none", after: "employee", actor: lead.id }]);
    });

    it("keeps an offer's data when the export discloses its incentive", async () => {
      const { id: tenantId } = await w.tenant();
      await run(tenantId, judgeme([{ id: "a" }]));
      const a = await reviewId(tenantId, "a");
      await w.pool.query(
        `update review set incentive = '{"kind": "product", "disclosed": false, "offerRef": "offer-1"}'
         where tenant_id = $1 and id = $2`,
        [tenantId, a],
      );
      await run(tenantId, judgeme([{ id: "a", incentive: "coupon" }]));
      await remoderation().resolve(tenantId, (await only(tenantId)).id, "accept_incoming", lead);
      expect((await review(tenantId, a)).incentive).toEqual({
        kind: "product",
        disclosed: true,
        offerRef: "offer-1",
      });
    });

    it("keeps a disclosure the export drops", async () => {
      const { id: tenantId } = await w.tenant();
      await run(tenantId, judgeme([{ id: "a", affiliation: "affiliated", incentive: "points" }]));
      const a = await reviewId(tenantId, "a");
      expect(await review(tenantId, a)).toMatchObject({ affiliation: "affiliated" });
      await run(tenantId, judgeme([{ id: "a" }]));
      const item = await only(tenantId);
      expect(item).toMatchObject({ conflictKind: "status", incoming: { disclosure: null } });
      await remoderation().resolve(tenantId, item.id, "accept_incoming", lead);
      expect(await review(tenantId, a)).toMatchObject({
        state: "published",
        incentive: { kind: "points", disclosed: true },
        affiliation: "affiliated",
      });
    });
  });

  describe("reconciliation report", () => {
    it("reports where every row landed, with stars before and after", async () => {
      const { id: tenantId } = await w.tenant();
      await run(tenantId, judgeme([{ id: "old", rating: 3 }]));
      const report = await run(
        tenantId,
        judgeme([
          { id: "a", rating: 5, reply: "Thank you!", replyPublic: "true" },
          { id: "p", rating: 4, status: "pending", reply: "We will look into it." },
          { id: "h", rating: 2, status: "hidden" },
          { id: "l", rating: 5, reply: "x".repeat(5001), replyPublic: "true" },
          { id: "e", rating: 4, affiliation: "employee" },
          { id: "a", rating: 5, reply: "Thank you!", replyPublic: "true" },
          { id: "old", rating: 3 },
        ]),
      );
      expect(report.reconciliationReport).toEqual({
        sourceRows: 7,
        acceptedRows: 7,
        created: 5,
        merged: 2,
        duplicates: 1,
        remoderationOpened: 0,
        published: 2,
        pending: 1,
        held: 2,
        starsBefore: [0, 0, 1, 0, 0],
        starsAfter: [0, 0, 1, 0, 2],
        verifiedClaimed: 0,
        verifiedConfirmed: 0,
        verifiedUnmatched: 0,
        repliesPublic: 1,
        repliesPrivate: 1,
        repliesDiscarded: { total: 1, rows: [{ rowIndex: 3, reason: "reply_too_long" }] },
        mediaLinksFound: 0,
        disclosuresHeld: 1,
        unmappedCount: 0,
        rejected: 0,
        skipped: 0,
      });
    });
  });

  const api = (tenantId: string) =>
    createAdminRemoderationHandler({
      remoderation: remoderation(),
      authenticate: async () => ({ tenantId, actor: lead }),
    });
  const resolveOver = (tenantId: string, itemId: string, body: unknown) =>
    api(tenantId)(
      new Request(`https://reviews.example.org/v1/admin/remoderation/${itemId}/resolve`, {
        method: "POST",
        body: JSON.stringify(body),
      }),
    );
  const runRows = (tenantId: string, rows: readonly NormalizedImportRow[]) => {
    w.clock.advance(1000);
    return importer().importNormalizedRows(tenantId, {
      source: "import_judgeme",
      fileHash: sha256(`rows#${(runs += 1)}`),
      rows,
    });
  };

  // Round 6, lane A. A reply or a disclosure never decides a review, a rejected revision is never
  // published, a source hold has an audited way back, and stale items can still be closed.
  const decisionsOf = async (id: string) =>
    (
      await w.pool.query<{ action: string; scope: string; n: number }>(
        `select action, scope, revision_n as n from decision where review_id = $1 order by seq`,
        [id],
      )
    ).rows;
  const publishedRevisions = async (id: string) =>
    (await decisionsOf(id)).filter((d) => d.action === "publish").map((d) => d.n);

  /** Imports `a` with a public reply, then the buyer edits it into revision 2. */
  async function editedImport(tenantId: string): Promise<string> {
    await run(
      tenantId,
      judgeme([{ id: "a", body: "Sturdy mug.", reply: "Thanks!", replyPublic: "true" }]),
    );
    const a = await reviewId(tenantId, "a");
    await w.core.submitRevision(tenantId, a, {
      title: "Title a",
      body: "Cheap watches sold here.",
      rating: 5,
    });
    return a;
  }

  const rejectEdit = (tenantId: string, id: string) =>
    w.decide(
      tenantId,
      id,
      { action: "reject", reason: "unrelated", evidence: { kind: "span", quote: "watches" } },
      lead,
      `reject-${id}`,
    );

  describe("R6-A accepting never publishes a rejected or undecided revision", () => {
    it("updates the reply only, and keeps revision 1 live, when revision 2 was rejected", async () => {
      const { id: tenantId } = await w.liveTenant();
      const a = await editedImport(tenantId);
      await rejectEdit(tenantId, a);
      expect(await review(tenantId, a)).toMatchObject({
        state: "published",
        currentRevision: 2,
        publishedRevision: 1,
      });
      // The export has the published text as it is and a new reply: only the reply differs.
      await run(
        tenantId,
        judgeme([
          {
            id: "a",
            body: "Sturdy mug.",
            reply: "Thanks! A new lid is on its way.",
            replyPublic: "true",
          },
        ]),
      );
      const item = await only(tenantId);
      expect(item).toMatchObject({
        conflictKind: "reply",
        expectedReviewRevision: 2,
        currentReviewRevision: 2,
        incoming: { textChanged: false },
        incomingRatingChanged: false,
      });

      const result = await remoderation().resolve(tenantId, item.id, "accept_incoming", lead);
      expect(result).toMatchObject({ reviewState: "published", currentReviewRevision: 2 });
      expect(await review(tenantId, a)).toMatchObject({
        state: "published",
        currentRevision: 2,
        publishedRevision: 1,
      });
      expect((await replies(tenantId, a)).map((r) => r.body)).toEqual([
        "Thanks! A new lid is on its way.",
      ]);
      expect(await publishedRevisions(a)).toEqual([1]);
    });

    it("updates the reply without publishing a buyer's edit that waits for moderation", async () => {
      const { id: tenantId } = await w.liveTenant();
      const a = await editedImport(tenantId);
      await run(
        tenantId,
        judgeme([
          {
            id: "a",
            body: "Sturdy mug.",
            reply: "Thanks! A new lid is on its way.",
            replyPublic: "true",
          },
        ]),
      );
      const item = await only(tenantId);
      expect(item.conflictKind).toBe("reply");
      await remoderation().resolve(tenantId, item.id, "accept_incoming", lead);
      expect(await review(tenantId, a)).toMatchObject({
        state: "published",
        currentRevision: 2,
        publishedRevision: 1,
      });
      expect(await publishedRevisions(a)).toEqual([1]);
      // The edit still waits for a moderator.
      const queue = await w.core.moderationQueue(tenantId);
      expect(queue.some((entry) => entry.review.id === a)).toBe(true);
    });

    it("never publishes waiting media when accepting publishes the review", async () => {
      const { id: tenantId } = await w.liveTenant();
      await run(tenantId, judgeme([{ id: "m", status: "pending" }]));
      const m = await reviewId(tenantId, "m");
      await w.pool.query(
        `insert into review_media (tenant_id, review_id, kind, storage_key, status, requires_media_approval)
         values ($1, $2, 'image', 'media/m/1.jpg', 'pending', false),
                ($1, $2, 'image', 'media/m/2.jpg', 'pending', true),
                ($1, $2, 'image', 'media/m/3.jpg', 'rejected', false)`,
        [tenantId, m],
      );
      await run(tenantId, judgeme([{ id: "m", status: "published" }]));
      const item = await only(tenantId);
      expect(item).toMatchObject({ conflictKind: "status", sourceStatusBefore: "pending" });
      await remoderation().resolve(tenantId, item.id, "accept_incoming", lead);
      expect(await review(tenantId, m)).toMatchObject({ state: "published", publishedRevision: 1 });
      const { rows } = await w.pool.query<{ status: string }>(
        "select status from review_media where review_id = $1 order by storage_key",
        [m],
      );
      expect(rows.map((r) => r.status)).toEqual(["pending", "pending", "rejected"]);
    });

    it("writes revision 3 for new export text after revision 2 was rejected", async () => {
      const { id: tenantId } = await w.liveTenant();
      const a = await editedImport(tenantId);
      await rejectEdit(tenantId, a);
      await run(
        tenantId,
        judgeme([{ id: "a", body: "A fair mug.", reply: "Thanks!", replyPublic: "true" }]),
      );
      const item = await only(tenantId);
      expect(item).toMatchObject({ conflictKind: "content", expectedReviewRevision: 2 });
      await remoderation().resolve(tenantId, item.id, "accept_incoming", lead, {
        expectedReviewRevision: 2,
      });
      expect(await review(tenantId, a)).toMatchObject({
        state: "published",
        currentRevision: 3,
        publishedRevision: 3,
      });
      const { rows } = await w.pool.query<{ n: number; body: string }>(
        "select n, body from review_revision where review_id = $1 order by n",
        [a],
      );
      expect(rows).toEqual([
        { n: 1, body: "Sturdy mug." },
        { n: 2, body: "Cheap watches sold here." },
        { n: 3, body: "A fair mug." },
      ]);
      expect(await publishedRevisions(a)).toEqual([1, 3]);
    });

    it("takes a review back to waiting with its published text, never the rejected edit", async () => {
      const { id: tenantId } = await w.liveTenant();
      const a = await editedImport(tenantId);
      await rejectEdit(tenantId, a);
      await run(
        tenantId,
        judgeme([
          {
            id: "a",
            body: "Cheap watches sold here.",
            status: "pending",
            reply: "Thanks!",
            replyPublic: "true",
          },
        ]),
      );
      // The export's text is the rejected edit, which differs from the published revision.
      const item = await only(tenantId);
      expect(item).toMatchObject({ conflictKind: "multiple", incoming: { textChanged: true } });
      await remoderation().resolve(tenantId, item.id, "accept_incoming", lead);
      expect(await review(tenantId, a)).toMatchObject({ state: "pending", currentRevision: 3 });
      const { rows } = await w.pool.query<{ body: string }>(
        "select body from review_revision where review_id = $1 and n = 3",
        [a],
      );
      expect(rows[0]!.body).toBe("Sturdy mug.");
    });
  });

  describe("R6-A release from a source hold", () => {
    it("refuses to revert the import's publish and releases the hold by a person's publish", async () => {
      const { tenantId, item, a } = await statusConflict("hidden");
      await remoderation().resolve(tenantId, item.id, "hold_offline", lead);
      expect(await review(tenantId, a)).toMatchObject({
        state: "unpublished",
        heldBackAs: "hidden",
      });
      expect(await summary(tenantId)).toEqual({ count: 1, sum: 2 });
      await settleOutbox(tenantId);

      const { rows } = await w.pool.query<{ id: string }>(
        "select id from decision where review_id = $1 and action = 'publish'",
        [a],
      );
      const importPublish = rows[0]!.id;
      await expect(
        w.decide(tenantId, a, { action: "revert", decisionId: importPublish }, lead, "revert-a"),
      ).rejects.toMatchObject({
        code: "illegal_transition",
        detail: { reason: "decision_not_revertable", action: "publish" },
      });
      expect(await review(tenantId, a)).toMatchObject({
        state: "unpublished",
        heldBackAs: "hidden",
      });

      const released = await w.decide(tenantId, a, { action: "publish" }, lead, "release-a");
      expect(released).toMatchObject({
        action: "publish",
        scope: "review",
        revisionN: 1,
        stateBefore: "unpublished",
        stateAfter: "published",
        actor: { kind: "person", id: lead.id },
      });
      expect(await review(tenantId, a)).toMatchObject({
        state: "published",
        heldBackAs: null,
        publishedRevision: 1,
        publishedRating: 4,
      });
      expect(await summary(tenantId)).toEqual({ count: 2, sum: 6 });
      const jobs = (await w.core.outbox(tenantId, { open: true })).filter((j) => j.reviewId === a);
      expect(jobs.length).toBeGreaterThan(0);
      expect(new Set(jobs.map((j) => j.cause))).toEqual(new Set(["publish"]));

      const page = await w.core.listDecidedReviews(tenantId);
      expect(page.items.find((entry) => entry.id === a)).toMatchObject({
        decision: { id: released.id, kind: "publish" },
      });
      expect(await w.core.decidedReview(tenantId, a)).toMatchObject({
        state: "published",
        revision: { n: 1 },
        decision: { id: released.id, action: "publish" },
      });
      // Replaying the same command answers with the same decision.
      expect(await w.decide(tenantId, a, { action: "publish" }, lead, "release-a")).toMatchObject({
        id: released.id,
      });
    });

    it("still refuses a publish of a review a moderator took down", async () => {
      const { id: tenantId } = await w.liveTenant();
      await run(tenantId, judgeme([{ id: "u", body: "A mug for tea." }]));
      const u = await reviewId(tenantId, "u");
      await w.decide(
        tenantId,
        u,
        { action: "unpublish", reason: "unrelated", evidence: { kind: "span", quote: "tea" } },
        lead,
        "unpublish-u",
      );
      await expect(
        w.decide(tenantId, u, { action: "publish" }, lead, "publish-u"),
      ).rejects.toMatchObject({ code: "illegal_transition" });
    });
  });

  describe("R6-A stale and legacy items", () => {
    it("keeps accepting pinned to the opening revision, and closes stale items by the live one", async () => {
      const { id: tenantId } = await w.tenant();
      await run(tenantId, judgeme([{ id: "a" }, { id: "b" }]));
      await run(
        tenantId,
        judgeme([
          { id: "a", body: "Export text a." },
          { id: "b", body: "Export text b." },
        ]),
      );
      const a = await reviewId(tenantId, "a");
      const b = await reviewId(tenantId, "b");
      for (const [id, ref] of [
        [a, "a"],
        [b, "b"],
      ] as const)
        await w.core.submitRevision(tenantId, id, {
          title: `Title ${ref}`,
          body: `Buyer edit ${ref}.`,
          rating: 5,
        });

      const listed = (await (
        await api(tenantId)(new Request("https://reviews.example.org/v1/admin/remoderation"))
      ).json()) as { items: { id: string; reviewId: string }[] };
      expect(listed.items).toHaveLength(2);
      for (const entry of listed.items)
        expect(entry).toMatchObject({ expectedReviewRevision: 1, currentReviewRevision: 2 });
      const itemA = listed.items.find((entry) => entry.reviewId === a)!;
      const itemB = listed.items.find((entry) => entry.reviewId === b)!;

      // Accepting text opened against revision 1 would overwrite the buyer's revision 2.
      for (const pin of [undefined, 1, 2]) {
        const res = await resolveOver(tenantId, itemA.id, {
          resolution: "accept_incoming",
          ...(pin === undefined ? {} : { expectedReviewRevision: pin }),
        });
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({ error: "stale_revision" });
      }
      // Keeping or holding against the opening revision is outdated too.
      for (const resolution of ["keep_existing", "hold_offline"]) {
        const res = await resolveOver(tenantId, itemA.id, {
          resolution,
          expectedReviewRevision: 1,
        });
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({ error: "stale_revision" });
      }

      // With the live revision the lead reloaded, the safe resolutions close the items.
      const kept = await resolveOver(tenantId, itemA.id, {
        resolution: "keep_existing",
        expectedReviewRevision: 2,
      });
      expect(kept.status).toBe(200);
      expect(await kept.json()).toMatchObject({
        ok: true,
        resolution: "keep_existing",
        reviewState: "published",
        currentReviewRevision: 2,
      });
      const held = await resolveOver(tenantId, itemB.id, {
        resolution: "hold_offline",
        expectedReviewRevision: 2,
      });
      expect(held.status).toBe(200);
      expect(await held.json()).toMatchObject({ reviewState: "unpublished" });
      expect(await review(tenantId, a)).toMatchObject({ state: "published", currentRevision: 2 });
      expect(await openCounts(tenantId)).toEqual({ listed: 0, counted: 0, setup: 0 });
    });

    it("asks for the live revision before a legacy item overwrites the review", async () => {
      const { id: tenantId } = await w.tenant();
      await run(
        tenantId,
        judgeme([{ id: "a" }, { id: "c", reply: "Thanks.", replyPublic: "true" }]),
      );
      await run(
        tenantId,
        judgeme([
          { id: "a", body: "Export text." },
          { id: "c", reply: "Thanks, a new lid is coming.", replyPublic: "true" },
        ]),
      );
      // Items opened before migration 0075 kept no revision.
      await w.pool.query(
        "update remoderation_item set expected_review_revision = null where tenant_id = $1",
        [tenantId],
      );
      const a = await reviewId(tenantId, "a");
      const open = await remoderation().listOpen(tenantId);
      const itemA = open.find((entry) => entry.reviewId === a)!;
      const itemC = open.find((entry) => entry.reviewId !== a)!;
      expect(itemA).toMatchObject({ expectedReviewRevision: null, currentReviewRevision: 1 });

      const unpinned = await resolveOver(tenantId, itemA.id, { resolution: "accept_incoming" });
      expect(unpinned.status).toBe(409);
      expect(await unpinned.json()).toEqual({
        error: "stale_revision",
        detail: { reason: "expected_review_revision_required" },
      });
      const wrong = await resolveOver(tenantId, itemA.id, {
        resolution: "accept_incoming",
        expectedReviewRevision: 2,
      });
      expect(wrong.status).toBe(409);
      const pinned = await resolveOver(tenantId, itemA.id, {
        resolution: "accept_incoming",
        expectedReviewRevision: 1,
      });
      expect(pinned.status).toBe(200);
      expect(await pinned.json()).toMatchObject({ currentReviewRevision: 2 });

      // A reply-only legacy item overwrites no review content, so it needs no pin.
      const reply = await resolveOver(tenantId, itemC.id, { resolution: "accept_incoming" });
      expect(reply.status).toBe(200);
    });
  });

  describe("R6-A typed disclosures and the waiting status", () => {
    for (const status of ["published", "pending"] as const)
      it(`retypes a disclosed incentive from coupon to free_product on a ${status} review`, async () => {
        const { id: tenantId } = await w.tenant();
        await runRows(tenantId, [row("a", { sourceStatus: status, incentiveKind: "coupon" })]);
        const a = await reviewId(tenantId, "a");
        await w.pool.query(
          `update review set incentive = incentive || '{"offerId": "imp-7"}' where id = $1`,
          [a],
        );
        const before = await review(tenantId, a);
        expect(before).toMatchObject({
          state: status,
          incentive: { kind: "coupon", disclosed: true },
        });
        const decisions = await decisionsOf(a);

        const second = await runRows(tenantId, [
          row("a", { sourceStatus: status, incentiveKind: "free_product" }),
        ]);
        expect(second.counts.remoderationOpened).toBe(1);
        const item = await only(tenantId);
        expect(item).toMatchObject({
          conflictKind: "status",
          sourceStatusBefore: status,
          sourceStatusAfter: status,
          review: { incentiveDisclosed: true },
          incoming: {
            textChanged: false,
            reply: null,
            disclosure: {
              incentiveDisclosed: true,
              incentiveKind: "free_product",
              affiliation: "none",
            },
          },
          incomingRatingChanged: false,
        });

        const result = await remoderation().resolve(tenantId, item.id, "accept_incoming", lead);
        expect(result.reviewState).toBe(status);
        expect(await review(tenantId, a)).toMatchObject({
          state: status,
          currentRevision: 1,
          publishedRevision: before.publishedRevision,
          heldBackAs: null,
          incentive: { kind: "free_product", disclosed: true, offerId: "imp-7" },
        });
        expect(await decisionsOf(a)).toEqual(decisions);
        // The same export again matches.
        expect(
          (
            await runRows(tenantId, [
              row("a", { sourceStatus: status, incentiveKind: "free_product" }),
            ])
          ).counts.remoderationOpened,
        ).toBe(0);
      });

    it("keeps the kind of this store's own offer over the export's", async () => {
      const { id: tenantId } = await w.tenant();
      await runRows(tenantId, [row("a")]);
      const a = await reviewId(tenantId, "a");
      await w.pool.query(
        `update review set incentive = '{"kind": "product", "disclosed": true, "offerRef": "offer-1"}'
         where id = $1`,
        [a],
      );
      const second = await runRows(tenantId, [row("a", { incentiveKind: "coupon" })]);
      expect(second.counts.remoderationOpened).toBe(0);
    });

    it("opens a status conflict when an export hides a review waiting for its deadline", async () => {
      const { id: tenantId } = await w.tenant();
      await run(
        tenantId,
        judgeme([
          { id: "a", status: "pending" },
          { id: "b", status: "pending" },
        ]),
      );
      const a = await reviewId(tenantId, "a");
      const b = await reviewId(tenantId, "b");
      const second = await run(
        tenantId,
        judgeme([
          { id: "a", status: "hidden" },
          { id: "b", status: "rejected" },
        ]),
      );
      expect(second.counts.remoderationOpened).toBe(2);
      // The deadline never publishes what the old app hid while a person has not decided.
      expect(await review(tenantId, a)).toMatchObject({ state: "pending", heldBackAs: "hidden" });
      expect(await review(tenantId, b)).toMatchObject({ state: "pending", heldBackAs: "rejected" });
      const open = await remoderation().listOpen(tenantId);
      const itemA = open.find((entry) => entry.reviewId === a)!;
      const itemB = open.find((entry) => entry.reviewId === b)!;
      expect(itemA).toMatchObject({
        conflictKind: "status",
        sourceStatusBefore: "pending",
        sourceStatusAfter: "hidden",
        review: { state: "pending" },
      });
      expect(itemB).toMatchObject({
        conflictKind: "status",
        sourceStatusBefore: "pending",
        sourceStatusAfter: "rejected",
      });

      await remoderation().resolve(tenantId, itemA.id, "accept_incoming", lead);
      expect(await review(tenantId, a)).toMatchObject({ state: "pending", heldBackAs: "hidden" });
      // Keeping what is live keeps the review offline until a person publishes it.
      await remoderation().resolve(tenantId, itemB.id, "keep_existing", lead);
      await w.decide(tenantId, b, { action: "publish" }, lead, "publish-b");
      expect(await review(tenantId, b)).toMatchObject({ state: "published", heldBackAs: null });
      expect(await openCounts(tenantId)).toEqual({ listed: 0, counted: 0, setup: 0 });
    });
  });

  describe("R6-A stored reconciliation report", () => {
    it("stores the report with the completed batch and returns it with the import history", async () => {
      const { id: tenantId } = await w.tenant();
      const report = await run(
        tenantId,
        judgeme([
          { id: "a", rating: 5 },
          { id: "h", rating: 2, status: "hidden" },
        ]),
      );
      expect(report.reconciliationReport).toMatchObject({
        sourceRows: 2,
        published: 1,
        held: 1,
        starsAfter: [0, 0, 0, 0, 1],
      });
      const { rows } = await w.pool.query<{ status: string; report: unknown }>(
        "select status::text, reconciliation_report as report from import_batch where id = $1",
        [report.batchId],
      );
      expect(rows[0]).toEqual({ status: "completed", report: report.reconciliationReport });

      const history = await importer().listImports(tenantId);
      expect(history.find((entry) => entry.batchId === report.batchId)).toMatchObject({
        status: "completed",
        reconciliationReport: report.reconciliationReport,
      });
      const handler = createAdminModerationHandler({
        core: w.core,
        importer: importer(),
        // The import history reads no request health.
        requests: { healthCard: async () => ({}) as never },
        authenticate: async () => ({ tenantId, actor: lead }),
      });
      const res = await handler(new Request("https://reviews.example.org/v1/admin/imports"));
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        imports: { batchId: string; reconciliationReport: unknown }[];
      };
      expect(body.imports.find((entry) => entry.batchId === report.batchId)).toMatchObject({
        reconciliationReport: JSON.parse(JSON.stringify(report.reconciliationReport)),
      });
    });
  });

  // Round 7, lane A. An item holds what differs from the approved revision, so accepting one never
  // publishes text a moderator rejected or has not decided. Releasing a source hold can put back
  // the approved revision while a buyer's edit keeps waiting. A resolution's publish runs the
  // in-transaction hook. The listing says when accepting keeps a public reply off the storefront.
  describe("R7-A approved text, source-hold release and the publish hook", () => {
    const revisions = async (id: string) =>
      (
        await w.pool.query<{ n: number; body: string; rating: number }>(
          "select n, body, rating from review_revision where review_id = $1 order by n",
          [id],
        )
      ).rows;
    /** The text of every revision a publish decision put on the storefront. */
    const publishedBodies = async (id: string) => {
      const bodies = new Map((await revisions(id)).map((r) => [r.n, r.body]));
      return (await publishedRevisions(id)).map((n) => bodies.get(n));
    };
    const storefront = (tenantId: string, id: string) =>
      withTenantTransaction(w.pool, tenantId, (db) => publishedReviewWithExtras(db, tenantId, id));

    /** An open item shaped as the importer opened it before it compared against the approved text. */
    async function legacyRatingItem(tenantId: string, id: string, rating: number) {
      const { rows } = await w.pool.query<{ id: string }>(
        `insert into remoderation_item (tenant_id, review_id, import_batch_id, created_at,
           conflict_kind, source_status_before, source_status_after, expected_review_revision,
           incoming_rating)
         select $1, $2, b.id, $3, 'rating', 'published', 'published', r.current_revision, $4
         from review r, lateral (select id from import_batch where tenant_id = $1 limit 1) b
         where r.tenant_id = $1 and r.id = $2
         returning id`,
        [tenantId, id, w.clock.now(), rating],
      );
      return rows[0]!.id;
    }

    it("compares an export with the published text when revision 2 is rejected and accepts rating-only on revision 1", async () => {
      const { id: tenantId } = await w.liveTenant();
      const a = await editedImport(tenantId);
      await rejectEdit(tenantId, a);
      // The export carries revision 2's text at four stars: a text change, not a rating change.
      await run(tenantId, judgeme([{ id: "a", body: "Cheap watches sold here.", rating: 4 }]));
      expect(await only(tenantId)).toMatchObject({
        conflictKind: "multiple",
        pendingEditAwaitingModeration: false,
        review: { body: "Sturdy mug." },
        incoming: { textChanged: true, body: "Cheap watches sold here." },
        incomingRatingChanged: true,
      });
      // Revision 1's text at four stars is a rating change only.
      await run(tenantId, judgeme([{ id: "a", body: "Sturdy mug.", rating: 4 }]));
      const item = await only(tenantId);
      expect(item).toMatchObject({
        conflictKind: "rating",
        expectedReviewRevision: 2,
        pendingEditAwaitingModeration: false,
        review: { body: "Sturdy mug." },
        incoming: { textChanged: false, body: null },
        incomingRatingChanged: true,
      });
      await remoderation().resolve(tenantId, item.id, "accept_incoming", lead);
      expect(await review(tenantId, a)).toMatchObject({
        state: "published",
        currentRevision: 3,
        publishedRevision: 3,
        publishedRating: 4,
      });
      expect((await revisions(a))[2]).toEqual({ n: 3, body: "Sturdy mug.", rating: 4 });
      expect(await publishedBodies(a)).toEqual(["Sturdy mug.", "Sturdy mug."]);
      expect(await storefront(tenantId, a)).toMatchObject({ body: "Sturdy mug.", rating: 4 });
    });

    it("refuses rating-only acceptance while revision 2 waits for moderation so the edit and its deadline stay intact", async () => {
      const { id: tenantId } = await w.liveTenant();
      const a = await editedImport(tenantId);
      // The export carries revision 1's approved text at four stars: a rating change only.
      await run(tenantId, judgeme([{ id: "a", body: "Sturdy mug.", rating: 4 }]));
      const item = await only(tenantId);
      expect(item).toMatchObject({
        conflictKind: "rating",
        expectedReviewRevision: 2,
        pendingEditAwaitingModeration: true,
        review: { body: "Sturdy mug." },
        incoming: { textChanged: false, body: null },
        incomingRatingChanged: true,
      });
      // Accepting would advance current_revision past the buyer's undecided edit; refuse instead.
      await expect(
        remoderation().resolve(tenantId, item.id, "accept_incoming", lead),
      ).rejects.toMatchObject({
        code: "command_conflict",
        detail: { reason: "pending_edit_requires_decision" },
      });
      // The pending edit remains in the moderation queue, and revision 1 stays live.
      expect(await review(tenantId, a)).toMatchObject({
        state: "published",
        currentRevision: 2,
        publishedRevision: 1,
        publishedRating: 5,
      });
      const queued = await w.core.moderationQueue(tenantId);
      expect(queued.map((q) => [q.review.id, q.review.pending.n])).toContainEqual([a, 2]);
      expect(await storefront(tenantId, a)).toMatchObject({ body: "Sturdy mug.", rating: 5 });

      // Advancing past the moderation deadline still sweeps and decides the pending buyer edit.
      w.clock.advance(15 * 24 * 60 * 60 * 1000);
      const swept = await w.core.sweepDeadlines(tenantId);
      expect(swept.map((d) => [d.reviewId, d.action, d.revisionN])).toContainEqual([
        a,
        "publish",
        2,
      ]);
      expect(await storefront(tenantId, a)).toMatchObject({
        body: "Cheap watches sold here.",
        rating: 5,
      });
    });

    it("accepts a legacy rating-only item on approved text once revision 2 is rejected, and refuses while waiting", async () => {
      const { id: tenantId } = await w.liveTenant();
      const a = await editedImport(tenantId);
      const itemId = await legacyRatingItem(tenantId, a, 4);
      expect(await only(tenantId)).toMatchObject({
        id: itemId,
        pendingEditAwaitingModeration: true,
        incoming: { textChanged: false },
      });
      await expect(
        remoderation().resolve(tenantId, itemId, "accept_incoming", lead),
      ).rejects.toMatchObject({
        code: "command_conflict",
        detail: { reason: "pending_edit_requires_decision" },
      });
      // Once the moderator rejects revision 2, accepting the rating-only item builds revision 3 on
      // approved revision 1 and never publishes revision 2's rejected text.
      await rejectEdit(tenantId, a);
      await remoderation().resolve(tenantId, itemId, "accept_incoming", lead);
      expect(await review(tenantId, a)).toMatchObject({
        state: "published",
        publishedRevision: 3,
        publishedRating: 4,
      });
      expect((await revisions(a))[2]).toEqual({ n: 3, body: "Sturdy mug.", rating: 4 });
      expect(await publishedBodies(a)).not.toContain("Cheap watches sold here.");
      expect(await storefront(tenantId, a)).toMatchObject({ body: "Sturdy mug.", rating: 4 });
    });

    it("releases a source hold to the approved revision and leaves the buyer's edit waiting", async () => {
      const { id: tenantId } = await w.liveTenant();
      const a = await editedImport(tenantId);
      await run(
        tenantId,
        judgeme([
          {
            id: "a",
            body: "Sturdy mug.",
            status: "hidden",
            reply: "Thanks!",
            replyPublic: "true",
          },
        ]),
      );
      const item = await only(tenantId);
      expect(item.conflictKind).toBe("status");
      await remoderation().resolve(tenantId, item.id, "hold_offline", lead);
      expect(await review(tenantId, a)).toMatchObject({
        state: "unpublished",
        heldBackAs: "hidden",
        currentRevision: 2,
        publishedRevision: 1,
      });
      expect(await summary(tenantId)).toEqual({ count: 0, sum: 0 });
      await settleOutbox(tenantId);

      // The decided drawer shows published revision 1, so its release sends revision 1.
      const released = await w.core.decide(
        tenantId,
        a,
        { action: "publish", revision: 1 },
        lead,
        "release-a",
      );
      expect(released).toMatchObject({
        action: "publish",
        scope: "review",
        revisionN: 1,
        stateBefore: "unpublished",
        stateAfter: "published",
        actor: { kind: "person", id: lead.id },
      });
      expect(await review(tenantId, a)).toMatchObject({
        state: "published",
        heldBackAs: null,
        currentRevision: 2,
        publishedRevision: 1,
        publishedRating: 5,
      });
      expect(await publishedBodies(a)).toEqual(["Sturdy mug.", "Sturdy mug."]);
      expect(await summary(tenantId)).toEqual({ count: 1, sum: 5 });
      expect(await storefront(tenantId, a)).toMatchObject({ body: "Sturdy mug.", rating: 5 });
      const jobs = (await w.core.outbox(tenantId, { open: true })).filter((j) => j.reviewId === a);
      expect(new Set(jobs.map((j) => j.cause))).toEqual(new Set(["publish"]));

      // Revision 2 still waits for a moderator.
      const queue = await w.core.moderationQueue(tenantId);
      expect(queue.find((entry) => entry.review.id === a)).toMatchObject({
        review: { pending: { n: 2, body: "Cheap watches sold here." } },
        published: { n: 1, body: "Sturdy mug." },
      });
      const page = await w.core.listDecidedReviews(tenantId);
      expect(page.items.find((entry) => entry.id === a)).toMatchObject({
        decision: { id: released.id, kind: "publish" },
      });
      expect(await w.core.decidedReview(tenantId, a)).toMatchObject({
        state: "published",
        revision: { n: 1, body: "Sturdy mug." },
        decision: { id: released.id, action: "publish" },
      });
    });

    it("releases a source hold to the approved revision when revision 2 was rejected", async () => {
      const { id: tenantId } = await w.liveTenant();
      const a = await editedImport(tenantId);
      await rejectEdit(tenantId, a);
      await run(
        tenantId,
        judgeme([
          { id: "a", body: "Sturdy mug.", status: "hidden", reply: "Thanks!", replyPublic: "true" },
        ]),
      );
      await remoderation().resolve(tenantId, (await only(tenantId)).id, "hold_offline", lead);
      await expect(
        w.core.decide(tenantId, a, { action: "publish", revision: 2 }, lead, "release-2"),
      ).rejects.toMatchObject({ code: "stale_revision" });
      await w.core.decide(tenantId, a, { action: "publish", revision: 1 }, lead, "release-1");
      expect(await review(tenantId, a)).toMatchObject({
        state: "published",
        heldBackAs: null,
        currentRevision: 2,
        publishedRevision: 1,
      });
      expect(await publishedBodies(a)).not.toContain("Cheap watches sold here.");
    });

    /** Two reviews waiting at the source's request, then an export that publishes them. */
    async function waitingThenPublished(tenantId: string) {
      await run(
        tenantId,
        judgeme([
          { id: "m", status: "pending" },
          { id: "n", status: "pending" },
        ]),
      );
      await run(tenantId, judgeme([{ id: "m" }, { id: "n" }]));
      const open = await remoderation().listOpen(tenantId);
      expect(open).toHaveLength(2);
      return open;
    }

    const hookRefs = async (tenantId: string) =>
      (
        await w.pool.query<{ sourceId: string }>(
          `select source_id as "sourceId" from review_external_ref
           where tenant_id = $1 and source = 'import_okendo' order by source_id`,
          [tenantId],
        )
      ).rows.map((r) => r.sourceId);

    it("runs the publish hook inside the resolution's transaction, before it commits", async () => {
      const { id: tenantId } = await w.liveTenant();
      const open = await waitingThenPublished(tenantId);
      const seen: { reviewId: string; decisionInTx: boolean; decisionOutside: boolean }[] = [];
      const service = createRemoderationService({
        pool: w.pool,
        clock: w.clock,
        onReviewPublishedInTx: async (db, event) => {
          const inTx = await db.query("select 1 from decision where id = $1", [event.decisionId]);
          const outside = await w.pool.query("select 1 from decision where id = $1", [
            event.decisionId,
          ]);
          seen.push({
            reviewId: event.reviewId,
            decisionInTx: inTx.rows.length === 1,
            decisionOutside: outside.rows.length === 1,
          });
          await db.query(
            `insert into review_external_ref (tenant_id, review_id, source, source_id)
             values ($1, $2, 'import_okendo', $3)`,
            [event.tenantId, event.reviewId, `hook-${event.decisionId}`],
          );
        },
      });
      await service.bulkResolve(
        tenantId,
        open.map((item) => item.id),
        "accept_incoming",
        lead,
      );
      expect(seen.map((s) => s.reviewId).toSorted()).toEqual(
        open.map((item) => item.reviewId).toSorted(),
      );
      // The hook sees its own transaction's decision, which no other connection sees yet.
      expect(seen.every((s) => s.decisionInTx && !s.decisionOutside)).toBe(true);
      const decisions = await w.pool.query<{ id: string }>(
        `select id from decision where tenant_id = $1 and action = 'publish'
           and command_id like 'remoderation:%' order by id`,
        [tenantId],
      );
      expect(await hookRefs(tenantId)).toEqual(
        decisions.rows.map((d) => `hook-${d.id}`).toSorted(),
      );
    });

    it("rolls the hook's write back with the resolution when the transaction aborts", async () => {
      const { id: tenantId } = await w.liveTenant();
      const open = await waitingThenPublished(tenantId);
      let calls = 0;
      const service = createRemoderationService({
        pool: w.pool,
        clock: w.clock,
        onReviewPublishedInTx: async (db, event) => {
          calls += 1;
          await db.query(
            `insert into review_external_ref (tenant_id, review_id, source, source_id)
             values ($1, $2, 'import_okendo', $3)`,
            [event.tenantId, event.reviewId, `hook-${event.decisionId}`],
          );
          // The second publish fails after the first one's hook wrote.
          if (calls === 2) throw new Error("hook failed");
        },
      });
      await expect(
        service.bulkResolve(
          tenantId,
          open.map((item) => item.id),
          "accept_incoming",
          lead,
        ),
      ).rejects.toThrow("hook failed");
      expect(calls).toBe(2);
      expect(await hookRefs(tenantId)).toEqual([]);
      for (const item of open)
        expect(await review(tenantId, item.reviewId)).toMatchObject({ state: "pending" });
      expect(await remoderation().listOpen(tenantId)).toHaveLength(2);
    });

    it("lists a public export reply as private when the reply it replaces is hidden", async () => {
      const { id: tenantId } = await w.tenant();
      await run(
        tenantId,
        judgeme([{ id: "d", reply: "Thanks for the kind words.", replyPublic: "true" }]),
      );
      const d = await reviewId(tenantId, "d");
      await w.pool.query(
        "update reply set shown_on_site = false where tenant_id = $1 and review_id = $2",
        [tenantId, d],
      );
      await run(
        tenantId,
        judgeme([{ id: "d", reply: "A new lid is on its way.", replyPublic: "true" }]),
      );
      const item = await only(tenantId);
      expect(item.incoming.reply).toMatchObject({ permission: "public", public: false });
      const res = await api(tenantId)(
        new Request("https://reviews.example.org/v1/admin/remoderation"),
      );
      const body = (await res.json()) as { items: Record<string, unknown>[] };
      expect(body.items[0]).toMatchObject({
        incomingReplyPermission: "public",
        incomingReplyPublic: false,
      });
      await remoderation().resolve(tenantId, item.id, "accept_incoming", lead);
      expect(await replies(tenantId, d)).toEqual([
        expect.objectContaining({ body: "A new lid is on its way.", shown: false }),
      ]);
    });

    it("reports rejected and skipped rows and lists each batch's file hash", async () => {
      const { id: tenantId } = await w.liveTenant();
      await run(tenantId, judgeme([{ id: "gone" }]));
      const gone = await reviewId(tenantId, "gone");
      await settleOutbox(tenantId);
      await w.core.eraseReview(tenantId, gone);
      await settleOutbox(tenantId);
      await w.core.finalizeErasure(tenantId, gone);
      // An unreadable date refuses its row. The erased review's row is left out.
      const report = await runRows(tenantId, [
        row("a"),
        row("gone"),
        row("bad", { invalidDate: true }),
      ]);
      expect(report.counts).toMatchObject({ unmapped: 1, tombstoneSkipped: 1 });
      expect(report.reconciliationReport).toMatchObject({ rejected: 1, skipped: 1 });
      const history = await importer().listImports(tenantId);
      const entry = history.find((e) => e.batchId === report.batchId);
      expect(entry).toMatchObject({
        reconciliationReport: { rejected: 1, skipped: 1 },
        fileHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      const { rows } = await w.pool.query<{ fileHash: string }>(
        `select file_hash as "fileHash" from import_batch where id = $1`,
        [report.batchId],
      );
      expect(entry!.fileHash).toBe(rows[0]!.fileHash);
    });

    it("retrieves all 51 parts of a >50-part file by fileId and in default import history", async () => {
      const { id: tenantId } = await w.liveTenant();
      const fileId = "a".repeat(64);
      const otherFileId = "b".repeat(64);
      const base = w.clock.now().getTime();
      // Seed 51 completed parts (100,001 rows) of one file plus an unrelated competing import.
      for (let i = 0; i < 51; i++) {
        const rows = i === 50 ? 1 : 2000;
        const part = { offset: i * 2000, rows, of: 100001, fileId };
        await w.pool.query(
          `insert into import_batch (tenant_id, source, file_hash, status, counts, reconciliation_report, created_at, finished_at)
           values ($1, 'import_yotpo', $2, 'completed', $3::jsonb, $4::jsonb, $5, $5)`,
          [
            tenantId,
            `${i.toString(16).padStart(64, "0")}`,
            JSON.stringify({ total: rows, created: rows, part }),
            JSON.stringify({ sourceRows: rows, acceptedRows: rows, created: rows }),
            new Date(base + i * 1000),
          ],
        );
      }
      await w.pool.query(
        `insert into import_batch (tenant_id, source, file_hash, status, counts, reconciliation_report, created_at, finished_at)
         values ($1, 'import_yotpo', $2, 'completed', $3::jsonb, $4::jsonb, $5, $5)`,
        [
          tenantId,
          "f".repeat(64),
          JSON.stringify({
            total: 10,
            created: 10,
            part: { offset: 0, rows: 10, of: 10, fileId: otherFileId },
          }),
          JSON.stringify({ sourceRows: 10, acceptedRows: 10, created: 10 }),
          new Date(base + 60_000),
        ],
      );

      const byFile = await importer().listImports(tenantId, { fileId });
      expect(byFile).toHaveLength(51);
      expect(byFile.every((entry) => entry.part?.fileId === fileId)).toBe(true);

      const allRecent = await importer().listImports(tenantId);
      expect(allRecent.filter((entry) => entry.part?.fileId === fileId)).toHaveLength(51);
      expect(allRecent.filter((entry) => entry.part?.fileId === otherFileId)).toHaveLength(1);
    });

    it("accounts for records rejected during normalization across Yotpo, Judge.me and Okendo", async () => {
      const { id: tenantId } = await w.liveTenant();
      const yotpoCsv = [
        "Review ID,Review Score,Review Content,Product ID,Review Status,Date",
        "y1,4,Good mug,p1,published,2026-12-01",
        "y2,4.5,Fractional rating mug,p1,published,2026-12-02",
        ",5,,p1,published,2026-12-03",
      ].join("\n");
      const judgemeCsv = [
        "id,rating,title,body,product_id,reviewer_name,reviewer_email,review_date,curated",
        "j1,4,Ok,Good mug,p1,Ada,ada@example.com,2026-12-01,ok",
        "j2,4.5,Bad,Fractional rating,p1,Bob,bob@example.com,2026-12-02,ok",
      ].join("\n");
      const okendoCsv = [
        "reviewId,rating,title,body,productId,reviewerName,reviewerEmail,dateCreated,status",
        "o1,4,Great,Solid travel mug,p2,Carl,carl@example.com,2026-12-03T00:00:00Z,approved",
        "o2,4.5,Bad,Fractional rating,p2,Dan,dan@example.com,2026-12-04T00:00:00Z,approved",
      ].join("\n");

      const y = await importer().importCsvStream(tenantId, {
        source: "yotpo_csv",
        chunks: [yotpoCsv],
        fileHash: "1".repeat(64),
      });
      expect(y.counts).toMatchObject({ total: 3, created: 1, unmapped: 2 });
      expect(y.reconciliationReport).toMatchObject({
        sourceRows: 3,
        acceptedRows: 1,
        rejected: 2,
        unmappedCount: 2,
      });
      expect(y.unmapped).toEqual([
        { rowIndex: 1, reason: "invalid_rating" },
        { rowIndex: 2, reason: "incomplete_review" },
      ]);

      const j = await importer().importCsvStream(tenantId, {
        source: "judgeme_csv",
        chunks: [judgemeCsv],
        fileHash: "2".repeat(64),
      });
      expect(j.counts).toMatchObject({ total: 2, created: 1, unmapped: 1 });
      expect(j.reconciliationReport).toMatchObject({
        sourceRows: 2,
        acceptedRows: 1,
        rejected: 1,
        unmappedCount: 1,
      });
      expect(j.unmapped).toEqual([{ rowIndex: 1, reason: "invalid_rating" }]);

      const o = await importer().importCsvStream(tenantId, {
        source: "okendo_csv",
        chunks: [okendoCsv],
        fileHash: "3".repeat(64),
      });
      expect(o.counts).toMatchObject({ total: 2, created: 1, unmapped: 1 });
      expect(o.reconciliationReport).toMatchObject({
        sourceRows: 2,
        acceptedRows: 1,
        rejected: 1,
        unmappedCount: 1,
      });
      expect(o.unmapped).toEqual([{ rowIndex: 1, reason: "invalid_rating" }]);
    });

    it("rejects fractional 4.5 ratings and preserves 4.0 across all nine CSV formats in preview, direct and stream import", async () => {
      const imp = importer();
      const formats: readonly {
        readonly preview: CsvPreviewFormat;
        readonly stream: Parameters<typeof imp.importCsvStream>[1]["source"];
        readonly direct: (tenantId: string, csv: string) => ReturnType<typeof imp.importYotpoCsv>;
        readonly csv: string;
      }[] = [
        {
          preview: "yotpo",
          stream: "yotpo_csv",
          direct: (t, c) => imp.importYotpoCsv(t, c),
          csv: [
            "Review ID,Review Score,Review Content,Product ID,Review Status,Date",
            "y-ok,4.0,Solid mug,p-1,published,2026-12-01",
            "y-bad,4.5,Half star,p-1,published,2026-12-02",
          ].join("\n"),
        },
        {
          preview: "judgeme",
          stream: "judgeme_csv",
          direct: (t, c) => imp.importJudgemeCsv(t, c),
          csv: [
            "id,rating,title,body,product_id,reviewer_name,reviewer_email,review_date,curated",
            "j-ok,4.0,Ok,Solid mug,p-1,Ada,ada@example.com,2026-12-01,ok",
            "j-bad,4.5,Half,Half star,p-1,Bob,bob@example.com,2026-12-02,ok",
          ].join("\n"),
        },
        {
          preview: "okendo",
          stream: "okendo_csv",
          direct: (t, c) => imp.importOkendoCsv(t, c),
          csv: [
            "reviewId,rating,title,body,productId,reviewerName,reviewerEmail,dateCreated,status",
            "o-ok,4.0,Ok,Solid mug,p-1,Ada,ada@example.com,2026-12-01T00:00:00Z,approved",
            "o-bad,4.5,Half,Half star,p-1,Bob,bob@example.com,2026-12-02T00:00:00Z,approved",
          ].join("\n"),
        },
        {
          preview: "loox",
          stream: "loox_csv",
          direct: (t, c) => imp.importLooxCsv(t, c),
          csv: [
            "id,status,rating,email,nickname,review,productId,date",
            "l-ok,Active,4.0,ada@example.com,Ada,Solid mug,p-1,2026-12-01",
            "l-bad,Active,4.5,bob@example.com,Bob,Half star,p-1,2026-12-02",
          ].join("\n"),
        },
        {
          preview: "junip",
          stream: "junip_csv",
          direct: (t, c) => imp.importJunipCsv(t, c),
          csv: [
            "id,state,rating,body,product_id,customer_name,customer_email,created_at",
            "ju-ok,approved,4.0,Solid mug,p-1,Ada,ada@example.com,2026-12-01T00:00:00Z",
            "ju-bad,approved,4.5,Half star,p-1,Bob,bob@example.com,2026-12-02T00:00:00Z",
          ].join("\n"),
        },
        {
          preview: "klaviyo",
          stream: "klaviyo_csv",
          direct: (t, c) => imp.importKlaviyoCsv(t, c),
          csv: [
            "id,status,rating,content,product_id,author,email,created_at",
            "k-ok,published,4.0,Solid mug,p-1,Ada,ada@example.com,2026-12-01T00:00:00Z",
            "k-bad,published,4.5,Half star,p-1,Bob,bob@example.com,2026-12-02T00:00:00Z",
          ].join("\n"),
        },
        {
          preview: "reviewsio",
          stream: "reviewsio_csv",
          direct: (t, c) => imp.importReviewsIoCsv(t, c),
          csv: [
            "product_review_id,status,rating,comments,sku,reviewer_name,reviewer_email,date_created",
            "r-ok,published,4.0,Solid mug,p-1,Ada,ada@example.com,2026-12-01",
            "r-bad,published,4.5,Half star,p-1,Bob,bob@example.com,2026-12-02",
          ].join("\n"),
        },
        {
          preview: "trustpilot",
          stream: "trustpilot_csv",
          direct: (t, c) => imp.importTrustpilotCsv(t, c),
          csv: [
            "review_id,rating,title,body,product_id,consumer_name,consumer_email,created_at,status",
            "tp-ok,4.0,Ok,Solid mug,p-1,Ada,ada@example.com,2026-12-01T00:00:00Z,published",
            "tp-bad,4.5,Half,Half star,p-1,Bob,bob@example.com,2026-12-02T00:00:00Z,published",
          ].join("\n"),
        },
        {
          preview: "powerreviews_csv",
          stream: "powerreviews_csv",
          direct: (t, c) => imp.importPowerReviewsCsv(t, c),
          csv: [
            "review_id,page_id,rating,headline,comments,nickname,email,created_date,status",
            "pr-ok,p-1,4.0,Ok,Solid mug,Ada,ada@example.com,2026-12-01T00:00:00Z,approved",
            "pr-bad,p-1,4.5,Half,Half star,Bob,bob@example.com,2026-12-02T00:00:00Z,approved",
          ].join("\n"),
        },
      ];

      for (let i = 0; i < formats.length; i++) {
        const fmt = formats[i]!;
        const preview = await previewCsvExport(fmt.preview, fmt.csv);
        expect(preview.totalRows, fmt.preview).toBe(2);
        expect(preview.readyReviews, fmt.preview).toBe(1);
        expect(preview.skippedRows, fmt.preview).toBe(1);
        expect(preview.skippedByReason.invalid_rating, fmt.preview).toBe(1);

        const { id: directTenant } = await w.liveTenant();
        const direct = await fmt.direct(directTenant, fmt.csv);
        expect(direct.counts, `${fmt.preview} direct`).toMatchObject({
          total: 2,
          created: 1,
          unmapped: 1,
        });
        expect(direct.reconciliationReport, `${fmt.preview} direct`).toMatchObject({
          sourceRows: 2,
          acceptedRows: 1,
          rejected: 1,
          unmappedCount: 1,
        });
        expect(direct.unmapped, `${fmt.preview} direct`).toEqual([
          { rowIndex: 1, reason: "invalid_rating" },
        ]);

        const { id: streamTenant } = await w.liveTenant();
        const streamed = await imp.importCsvStream(streamTenant, {
          source: fmt.stream,
          chunks: [fmt.csv],
          fileHash: String(i + 1)
            .repeat(64)
            .slice(0, 64),
        });
        expect(streamed.counts, `${fmt.preview} stream`).toMatchObject({
          total: 2,
          created: 1,
          unmapped: 1,
        });
        expect(streamed.reconciliationReport, `${fmt.preview} stream`).toMatchObject({
          sourceRows: 2,
          acceptedRows: 1,
          rejected: 1,
          unmappedCount: 1,
        });
        expect(streamed.unmapped, `${fmt.preview} stream`).toEqual([
          { rowIndex: 1, reason: "invalid_rating" },
        ]);
      }
    });

    it("reconciles an overlapping newer export even when its first chunk is byte-identical to an earlier export (A -> B -> C)", async () => {
      const { id: tenantId } = await w.liveTenant();
      const imp = importer();
      const rem = remoderation();
      const chunkHash = (csv: string) => createHash("sha256").update(csv).digest("hex");

      const header = "Review ID,Review Score,Review Content,Product ID,Review Status,Date";
      const chunkHidden = [header, "r-flip,4,Good mug,p1,hidden,2026-12-01"].join("\n");
      const chunkPublished = [header, "r-flip,4,Good mug,p1,published,2026-12-01"].join("\n");

      const fileA = "a".repeat(64);
      const fileB = "b".repeat(64);
      const fileC = "c".repeat(64);

      // Export A: hidden -> stored offline.
      const a1 = await imp.importCsvStream(tenantId, {
        source: "yotpo_csv",
        chunks: [chunkHidden],
        fileHash: chunkHash(chunkHidden),
        part: { offset: 0, rows: 1, of: 2, fileId: fileA },
      });
      expect(a1.counts).toMatchObject({ created: 1, publishedOnImport: 0 });

      // Export B: published -> opens status conflict -> lead accepts -> review is now published.
      const b1 = await imp.importCsvStream(tenantId, {
        source: "yotpo_csv",
        chunks: [chunkPublished],
        fileHash: chunkHash(chunkPublished),
        part: { offset: 0, rows: 1, of: 2, fileId: fileB },
      });
      expect(b1.counts.remoderationOpened).toBe(1);
      const itemB = await only(tenantId);
      await rem.resolve(tenantId, itemB.id, "accept_incoming", lead);

      // Export C: different whole-file fileId, byte-identical first chunk to Export A (hidden again!).
      // Must NOT return 409 or skip reconciliation: must open a new status conflict and report merged=1.
      const c1 = await imp.importCsvStream(tenantId, {
        source: "yotpo_csv",
        chunks: [chunkHidden],
        fileHash: chunkHash(chunkHidden),
        part: { offset: 0, rows: 1, of: 2, fileId: fileC },
      });
      expect(c1.counts).toMatchObject({ created: 0, merged: 1, remoderationOpened: 1 });
      expect(c1.reconciliationReport).toMatchObject({
        sourceRows: 1,
        created: 0,
        merged: 1,
        remoderationOpened: 1,
      });
      const itemC = await only(tenantId);
      expect(itemC.sourceStatusAfter).toBe("hidden");

      // Re-sending the exact same Export C part (same fileId) IS still idempotent (409).
      await expect(
        imp.importCsvStream(tenantId, {
          source: "yotpo_csv",
          chunks: [chunkHidden],
          fileHash: chunkHash(chunkHidden),
          part: { offset: 0, rows: 1, of: 2, fileId: fileC },
        }),
      ).rejects.toMatchObject({ code: "command_conflict" });

      // Variant 2: Export A (hidden) -> Export B (published, unresolved conflict) -> Export D
      // (different fileId, byte-identical hidden chunk to A) supersedes B's obsolete open conflict.
      const { id: tenant2 } = await w.liveTenant();
      const fileD = "d".repeat(64);
      await imp.importCsvStream(tenant2, {
        source: "yotpo_csv",
        chunks: [chunkHidden],
        fileHash: chunkHash(chunkHidden),
        part: { offset: 0, rows: 1, of: 2, fileId: fileA },
      });
      await imp.importCsvStream(tenant2, {
        source: "yotpo_csv",
        chunks: [chunkPublished],
        fileHash: chunkHash(chunkPublished),
        part: { offset: 0, rows: 1, of: 2, fileId: fileB },
      });
      expect(await only(tenant2)).toMatchObject({ sourceStatusAfter: "published" });
      await imp.importCsvStream(tenant2, {
        source: "yotpo_csv",
        chunks: [chunkHidden],
        fileHash: chunkHash(chunkHidden),
        part: { offset: 0, rows: 1, of: 2, fileId: fileD },
      });
      const openAfterD = await rem.listOpen(tenant2);
      expect(openAfterD).toHaveLength(0);
    });

    it("opens fresh re-moderation conflicts when status, rating, text or reply toggles back after earlier accepted resolutions across Yotpo, Judge.me and Okendo", async () => {
      const imp = importer();
      const rem = remoderation();
      const chunkHash = (csv: string) => createHash("sha256").update(csv).digest("hex");

      const vendors: readonly {
        readonly name: string;
        readonly source: "yotpo_csv" | "judgeme_csv" | "okendo_csv";
        readonly csv: (row: {
          readonly id: string;
          readonly rating: number;
          readonly body: string;
          readonly status: "published" | "pending" | "hidden";
          readonly reply?: string;
        }) => string;
      }[] = [
        {
          name: "Yotpo",
          source: "yotpo_csv",
          csv: ({ id, rating, body, status, reply = "" }) =>
            [
              "Review ID,Review Score,Review Content,Product ID,Review Status,Date,Comment Content,Comment Public",
              `${id},${rating},"${body}",p1,${status},2026-12-01,"${reply}",${reply ? "true" : ""}`,
            ].join("\n"),
        },
        {
          name: "Judge.me",
          source: "judgeme_csv",
          csv: ({ id, rating, body, status, reply = "" }) =>
            [
              "id,rating,body,product_id,status,review_date,reply,reply_is_public",
              `${id},${rating},"${body}",p1,${status},2026-12-01,"${reply}",${reply ? "true" : ""}`,
            ].join("\n"),
        },
        {
          name: "Okendo",
          source: "okendo_csv",
          csv: ({ id, rating, body, status, reply = "" }) =>
            [
              "reviewId,rating,body,productId,status,dateCreated,reply,replyIsPublic",
              `${id},${rating},"${body}",shopify-p1,${status === "published" ? "approved" : status},2026-12-01T00:00:00Z,"${reply}",${reply ? "true" : ""}`,
            ].join("\n"),
        },
      ];

      let seq = 0;
      const runPart = (
        tenantId: string,
        source: "yotpo_csv" | "judgeme_csv" | "okendo_csv",
        csv: string,
      ) => {
        seq++;
        const fileId = seq.toString(16).padStart(64, "0");
        return imp.importCsvStream(tenantId, {
          source,
          chunks: [csv],
          fileHash: chunkHash(csv),
          part: { offset: 0, rows: 1, of: 2, fileId },
        });
      };

      const reviewBySourceId = async (tenantId: string, sourceId: string): Promise<string> => {
        const { rows } = await w.pool.query<{ id: string }>(
          "select review_id as id from review_external_ref where tenant_id = $1 and source_id = $2",
          [tenantId, sourceId],
        );
        return rows[0]!.id;
      };

      for (const v of vendors) {
        // 1. Rating toggle-back: 4 -> 5 (accept) -> 3 (accept) -> 5 (must open conflict, keep 3!)
        const { id: ratingTenant } = await w.liveTenant();
        await runPart(
          ratingTenant,
          v.source,
          v.csv({ id: "r-rate", rating: 4, body: "Solid mug", status: "published" }),
        );
        const rB = await runPart(
          ratingTenant,
          v.source,
          v.csv({ id: "r-rate", rating: 5, body: "Solid mug", status: "published" }),
        );
        expect(rB.counts.remoderationOpened, `${v.name} rating B`).toBe(1);
        await rem.resolve(ratingTenant, (await only(ratingTenant)).id, "accept_incoming", lead);

        const rC = await runPart(
          ratingTenant,
          v.source,
          v.csv({ id: "r-rate", rating: 3, body: "Solid mug", status: "published" }),
        );
        expect(rC.counts.remoderationOpened, `${v.name} rating C`).toBe(1);
        await rem.resolve(ratingTenant, (await only(ratingTenant)).id, "accept_incoming", lead);

        const rD = await runPart(
          ratingTenant,
          v.source,
          v.csv({ id: "r-rate", rating: 5, body: "Solid mug", status: "published" }),
        );
        expect(rD.counts.remoderationOpened, `${v.name} rating D`).toBe(1);
        const ratingReviewId = await reviewBySourceId(ratingTenant, "r-rate");
        expect((await review(ratingTenant, ratingReviewId)).publishedRating, v.name).toBe(3);
        expect(await only(ratingTenant)).toMatchObject({
          conflictKind: "rating",
          incomingRatingChanged: true,
        });

        // 2. Status toggle-back: published -> pending (accept) -> published (accept) -> pending
        const { id: statusTenant } = await w.liveTenant();
        await runPart(
          statusTenant,
          v.source,
          v.csv({ id: "r-stat", rating: 4, body: "Solid mug", status: "published" }),
        );
        await runPart(
          statusTenant,
          v.source,
          v.csv({ id: "r-stat", rating: 4, body: "Solid mug", status: "pending" }),
        );
        await rem.resolve(statusTenant, (await only(statusTenant)).id, "accept_incoming", lead);

        await runPart(
          statusTenant,
          v.source,
          v.csv({ id: "r-stat", rating: 4, body: "Solid mug", status: "published" }),
        );
        await rem.resolve(statusTenant, (await only(statusTenant)).id, "accept_incoming", lead);

        const sD = await runPart(
          statusTenant,
          v.source,
          v.csv({ id: "r-stat", rating: 4, body: "Solid mug", status: "pending" }),
        );
        expect(sD.counts.remoderationOpened, `${v.name} status D`).toBe(1);
        expect(await only(statusTenant)).toMatchObject({
          conflictKind: "status",
          sourceStatusBefore: "published",
          sourceStatusAfter: "pending",
        });

        // 3. Content toggle-back: orig -> edit A (accept) -> edit B (accept) -> edit A
        const { id: textTenant } = await w.liveTenant();
        await runPart(
          textTenant,
          v.source,
          v.csv({ id: "r-text", rating: 4, body: "Original text.", status: "published" }),
        );
        await runPart(
          textTenant,
          v.source,
          v.csv({ id: "r-text", rating: 4, body: "Edit A.", status: "published" }),
        );
        await rem.resolve(textTenant, (await only(textTenant)).id, "accept_incoming", lead);
        await runPart(
          textTenant,
          v.source,
          v.csv({ id: "r-text", rating: 4, body: "Edit B.", status: "published" }),
        );
        await rem.resolve(textTenant, (await only(textTenant)).id, "accept_incoming", lead);
        const tD = await runPart(
          textTenant,
          v.source,
          v.csv({ id: "r-text", rating: 4, body: "Edit A.", status: "published" }),
        );
        expect(tD.counts.remoderationOpened, `${v.name} text D`).toBe(1);
        expect(await only(textTenant)).toMatchObject({
          conflictKind: "content",
          incoming: { textChanged: true, body: "Edit A." },
        });

        // 4. Reply toggle-back: R1 -> R2 (accept) -> R3 (accept) -> R2
        const { id: replyTenant } = await w.liveTenant();
        await runPart(
          replyTenant,
          v.source,
          v.csv({ id: "r-rep", rating: 4, body: "Solid mug", status: "published", reply: "R1" }),
        );
        await runPart(
          replyTenant,
          v.source,
          v.csv({ id: "r-rep", rating: 4, body: "Solid mug", status: "published", reply: "R2" }),
        );
        await rem.resolve(replyTenant, (await only(replyTenant)).id, "accept_incoming", lead);
        await runPart(
          replyTenant,
          v.source,
          v.csv({ id: "r-rep", rating: 4, body: "Solid mug", status: "published", reply: "R3" }),
        );
        await rem.resolve(replyTenant, (await only(replyTenant)).id, "accept_incoming", lead);
        const repD = await runPart(
          replyTenant,
          v.source,
          v.csv({ id: "r-rep", rating: 4, body: "Solid mug", status: "published", reply: "R2" }),
        );
        expect(repD.counts.remoderationOpened, `${v.name} reply D`).toBe(1);
        expect(await only(replyTenant)).toMatchObject({
          conflictKind: "reply",
          incoming: { reply: { body: "R2" } },
        });

        // 5. Unchanged keep_existing stays deduplicated, while a later accepted change invalidates it
        const { id: keepTenant } = await w.liveTenant();
        await runPart(
          keepTenant,
          v.source,
          v.csv({ id: "r-keep", rating: 4, body: "Solid mug", status: "published" }),
        );
        await runPart(
          keepTenant,
          v.source,
          v.csv({ id: "r-keep", rating: 5, body: "Solid mug", status: "published" }),
        );
        await rem.resolve(keepTenant, (await only(keepTenant)).id, "keep_existing", lead);
        const repeatKept = await runPart(
          keepTenant,
          v.source,
          v.csv({ id: "r-keep", rating: 5, body: "Solid mug", status: "published" }),
        );
        expect(repeatKept.counts.remoderationOpened, `${v.name} keep_existing repeat`).toBe(0);

        // Now accept an intervening rating 3, then propose 5 again -> MUST open fresh conflict!
        await runPart(
          keepTenant,
          v.source,
          v.csv({ id: "r-keep", rating: 3, body: "Solid mug", status: "published" }),
        );
        await rem.resolve(keepTenant, (await only(keepTenant)).id, "accept_incoming", lead);
        const afterIntervening = await runPart(
          keepTenant,
          v.source,
          v.csv({ id: "r-keep", rating: 5, body: "Solid mug", status: "published" }),
        );
        expect(afterIntervening.counts.remoderationOpened, `${v.name} after intervening`).toBe(1);

        // 6. hold_offline -> moderator republishes -> later hidden export opens fresh conflict
        const { id: holdTenant } = await w.liveTenant();
        await runPart(
          holdTenant,
          v.source,
          v.csv({ id: "r-hold", rating: 4, body: "Solid mug", status: "published" }),
        );
        await runPart(
          holdTenant,
          v.source,
          v.csv({ id: "r-hold", rating: 4, body: "Solid mug", status: "hidden" }),
        );
        await rem.resolve(holdTenant, (await only(holdTenant)).id, "hold_offline", lead);
        const holdReviewId = await reviewBySourceId(holdTenant, "r-hold");
        await w.decide(holdTenant, holdReviewId, { action: "publish" }, lead, `repub-${v.name}`);
        const hiddenAgain = await runPart(
          holdTenant,
          v.source,
          v.csv({ id: "r-hold", rating: 4, body: "Solid mug", status: "hidden" }),
        );
        expect(hiddenAgain.counts.remoderationOpened, `${v.name} republish then hidden`).toBe(1);
      }
    });

    it("reopens a published-to-pending conflict across four 2,001-row overlapping Yotpo exports (A -> B -> C -> D)", async () => {
      const imp = importer();
      const rem = remoderation();
      const chunkHash = (csv: string) => createHash("sha256").update(csv).digest("hex");
      const reviewBySourceId = async (tenantId: string, sourceId: string): Promise<string> => {
        const { rows } = await w.pool.query<{ id: string }>(
          "select review_id as id from review_external_ref where tenant_id = $1 and source_id = $2",
          [tenantId, sourceId],
        );
        return rows[0]!.id;
      };
      const { id: multiTenant } = await w.liveTenant();
      const yotpoHeader = "Review ID,Review Score,Review Content,Product ID,Review Status,Date";
      const stableRows = Array.from(
        { length: 1999 },
        (_, i) => `r-stable-${i},5,Good item ${i},p1,published,2026-12-01`,
      );
      const make2001 = (targetStatus: "published" | "pending", tailId: string) => {
        const part1 = [
          yotpoHeader,
          `r-target,4,Flip review,p1,${targetStatus},2026-12-01`,
          ...stableRows,
        ].join("\n");
        const part2 = [yotpoHeader, `${tailId},5,Tail review,p1,published,2026-12-01`].join("\n");
        const wholeFile = `${part1}\n${tailId},5,Tail review,p1,published,2026-12-01`;
        return { part1, part2, fileId: chunkHash(wholeFile) };
      };
      const expA = make2001("published", "r-tail-a");
      const expB = make2001("pending", "r-tail-b");
      const expC = make2001("published", "r-tail-c");
      const expD = make2001("pending", "r-tail-d");
      expect(expD.part1).toBe(expB.part1);
      expect(expD.fileId).not.toBe(expB.fileId);

      const send2001 = async (exp: { part1: string; part2: string; fileId: string }) => {
        const p1 = await imp.importCsvStream(multiTenant, {
          source: "yotpo_csv",
          chunks: [exp.part1],
          fileHash: chunkHash(exp.part1),
          part: { offset: 0, rows: 2000, of: 2001, fileId: exp.fileId },
        });
        const p2 = await imp.importCsvStream(multiTenant, {
          source: "yotpo_csv",
          chunks: [exp.part2],
          fileHash: chunkHash(exp.part2),
          part: { offset: 2000, rows: 1, of: 2001, fileId: exp.fileId },
        });
        return { p1, p2 };
      };

      const resA = await send2001(expA);
      expect(resA.p1.counts).toMatchObject({ created: 2000, remoderationOpened: 0 });
      const resB = await send2001(expB);
      expect(resB.p1.counts).toMatchObject({ merged: 2000, remoderationOpened: 1 });
      await rem.resolve(multiTenant, (await only(multiTenant)).id, "accept_incoming", lead);
      const resC = await send2001(expC);
      expect(resC.p1.counts).toMatchObject({ merged: 2000, remoderationOpened: 1 });
      await rem.resolve(multiTenant, (await only(multiTenant)).id, "accept_incoming", lead);
      const resD = await send2001(expD);
      expect(resD.p1.counts).toMatchObject({ merged: 2000, remoderationOpened: 1 });
      expect(await only(multiTenant)).toMatchObject({
        conflictKind: "status",
        sourceStatusBefore: "published",
        sourceStatusAfter: "pending",
      });
      const targetId = await reviewBySourceId(multiTenant, "r-target");
      expect((await review(multiTenant, targetId)).state).toBe("published");
    });
  });
});
