import { expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { reconcileRatings } from "../../src/domain/migration-reconciliation.ts";
import { createImportService, csvImportHashes } from "../../src/service/importers.ts";
import { createProductGroupService } from "../../src/service/product-groups.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import {
  createRatingSyncService,
  type HostMetafieldWritePayload,
} from "../../src/service/rating-sync.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, DAY, lead, type World } from "../support/world.ts";

const sources = [
  {
    source: "yotpo_csv",
    header:
      "Review ID,Product ID,Review Score,Review Content,Review Creation Date,Published,Comment Content,Comment Public",
    visible: "true",
    hidden: "false",
    product: "42",
    store: "yotpo_site_reviews",
  },
  {
    source: "judgeme_csv",
    header: "id,product_id,rating,body,review_date,curated,reply,reply_is_public",
    visible: "ok",
    hidden: "hidden",
    product: "42",
    store: "",
  },
  {
    source: "okendo_csv",
    header: "reviewId,productId,rating,body,dateCreated,status,reply,replyIsPublic",
    visible: "approved",
    hidden: "hidden",
    product: "shopify-42",
    store: "",
  },
] as const;
const site = { scope: "store", id: "site", stars: [0, 0, 1, 0, 0] };
const ratingOnly = { scope: "product", id: "43", stars: [0, 1, 0, 0, 0] };
const before = [site, ratingOnly, { scope: "product", id: "42", stars: [1, 0, 0, 0, 1] }];
const after = [site, ratingOnly, { scope: "product", id: "42", stars: [1, 0, 0, 1, 0] }];

const cases = sources.flatMap((vendor) =>
  (["shopify", "commerce"] as const).map((host) => ({ host, ...vendor })),
);

function importFixture(pool: World["pool"], clock: World["clock"]) {
  const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
  const core = createReviewCore({ pool, clock, keyring });
  const svc = createImportService({
    pool,
    core,
    clock,
    keyring,
    resolveProductId: ({ productId }) => productId,
  });
  return { core, svc };
}

it.each(cases)(
  "retains structured disclosures from $source without publishing them on $host",
  async ({ host, source, product, header, visible }) => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool);
    try {
      const { core, svc } = importFixture(pool, w.clock);
      const { id } = await core.createTenant({ host, shopKey: "disclosures.example.com" });
      const csv = [
        header + ",Affiliation,Incentive Kind",
        `a,${product},1,Too narrow,2026-11-01,${visible},,,employee,none`,
        `b,${product},5,Comfortable,2026-11-02,${visible},,,affiliated,free_product`,
        `c,${product},1,Broken,2026-11-03,${visible},,,none,coupon`,
        `d,${product},5,Useful,2026-11-04,${visible},,,unsure,`,
        `e,${product},4,Fits,2026-11-05,${visible},,,none,none`,
        `f,${product},2,Short,2026-11-06,${visible},,,none,points`,
        `g,${product},4,Good,2026-11-07,${visible},,,none,product`,
      ].join("\r\n");
      const preview = await svc.previewCsv!(id, source, csv);
      expect(preview.rows.map((r) => r.action)).toEqual([
        "hold",
        "hold",
        "hold",
        "hold",
        "create",
        "hold",
        "hold",
      ]);
      expect(preview.rows.filter((r) => r.reason === "disclosure")).toHaveLength(6);
      const result = await svc.importCsvStream(id, {
        source,
        ...csvImportHashes(source, csv),
        chunks: [csv.slice(0, 10), csv.slice(10)],
        batchSize: 2,
      });
      expect(result.counts).toMatchObject({ created: 7, publishedOnImport: 1 });
      w.clock.advance(20 * DAY);
      expect(await core.sweepDeadlines(id)).toEqual([]);
      const { rows } = await w.pool.query(
        `select f.source_id, r.affiliation, r.incentive, r.held_back_as from review r
          join review_external_ref f on f.tenant_id=r.tenant_id and f.review_id=r.id
          where r.tenant_id=$1 order by f.source_id`,
        [id],
      );
      expect(rows.map((r) => [r.source_id, r.affiliation, r.incentive, r.held_back_as])).toEqual([
        ["a", "employee", { kind: "none", disclosed: false }, "hidden"],
        ["b", "affiliated", { kind: "free_product", disclosed: true }, "hidden"],
        ["c", "none", { kind: "coupon", disclosed: true }, "hidden"],
        ["d", "none", { kind: "none", disclosed: false }, "hidden"],
        ["e", "none", { kind: "none", disclosed: false }, null],
        ["f", "none", { kind: "points", disclosed: true }, "hidden"],
        ["g", "none", { kind: "product", disclosed: true }, "hidden"],
      ]);
      expect(await core.exportReviewRatings(id, { state: "published" })).toMatchObject([
        { id: "42", scope: "product", stars: [0, 0, 0, 1, 0] },
      ]);
    } finally {
      await pool.end();
      await w.close();
    }
  },
);

it.each(cases)(
  "previews, imports and blocks repeat Spanish $source files on $host with private holds",
  async ({ host, source, product }) => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool);
    try {
      const { core, svc } = importFixture(pool, w.clock);
      const { id } = await core.createTenant({ host, shopKey: "synthetic.example.com" });
      const header =
        "ID de la reseña,ID del producto,Puntuación de la reseña,Contenido de la reseña,Fecha de la reseña,Estado de la reseña,Respuesta del comercio,Respuesta pública,Reseña incentivada";
      const rows = [
        `a,${product},1,"No,\nno",2026-11-29T00:30:00+02:00,published,Gracias,false,no`,
        `b,${product},5,Bien,2026-11-29,publicada,,,no`,
        `c,${product},4,Regalo,2026-11-29,published,,,sí`,
      ];
      const csv = [header, ...rows].join("\r\n");
      const ambiguous = [header + ",Estado de la reseña", rows[0] + ",published"].join("\r\n");
      await expect(svc.previewCsv!(id, source, ambiguous)).rejects.toMatchObject({
        detail: { reason: "csv_duplicate_columns" },
      });
      const preview = await svc.previewCsv!(id, source, csv);
      expect(preview.rows).toMatchObject([
        { action: "create", rating: 1, productId: "42", privateReply: true },
        { action: "hold", reason: "unconfirmed_visibility" },
        { action: "hold", reason: "disclosure" },
      ]);
      expect(await svc.listImports(id)).toEqual([]);
      const receive = () =>
        svc.importCsvStream(id, {
          source,
          ...csvImportHashes(source, csv),
          chunks: [csv.slice(0, 10), csv.slice(10)],
          batchSize: 1,
        });
      const batch = await receive();
      expect(batch.counts).toMatchObject({ created: 3, publishedOnImport: 1 });
      await expect(receive()).rejects.toMatchObject({
        code: "command_conflict",
        detail: { reason: "import_batch_already_completed" },
      });
      expect(await svc.listImports(id)).toMatchObject([{ batchId: batch.batchId }]);
      w.clock.advance(20 * DAY);
      expect(await core.sweepDeadlines(id)).toEqual([]);
      expect(await core.exportReviewRatings(id, { state: "published" })).toMatchObject([
        { id: "42", scope: "product", stars: [1, 0, 0, 0, 0] },
      ]);
      const replies = await w.pool.query(
        "select shown_on_site,emailed from reply where tenant_id=$1",
        [id],
      );
      expect(replies.rows).toEqual([{ shown_on_site: false, emailed: false }]);
    } finally {
      await pool.end();
      await w.close();
    }
  },
);

it.each(cases)(
  "withdraws only the restricted $source reply while both reviews stay published on $host",
  async ({ host, source, header, visible, product }) => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool);
    try {
      const { core, svc } = importFixture(pool, w.clock);
      const { id } = await core.createTenant({ host, shopKey: "synthetic.example.com" });
      const reads = createPublicReads(pool);
      // Identical reply text on another review must remain visible.
      const receive = (showReply: boolean) => {
        const csv = [
          header,
          `a,${product},1,Too narrow,2026-11-29T06:00:00Z,${visible},Thanks,${showReply}`,
          `b,${product},5,Fits well,2026-11-29T10:00:00Z,${visible},Thanks,true`,
        ].join("\n");
        return svc.importCsvStream(id, { source, ...csvImportHashes(source, csv), chunks: [csv] });
      };
      const baseline = await receive(true);
      expect(baseline.counts).toMatchObject({ created: 2, publishedOnImport: 2 });
      const replies = async () =>
        (
          await w.pool.query<{
            source_id: string;
            review_id: string;
            reply_id: string;
            body: string;
            shown_on_site: boolean;
            emailed: boolean;
          }>(
            `select f.source_id, f.review_id, p.id as reply_id, p.body, p.shown_on_site, p.emailed
             from review_external_ref f join reply p
               on p.tenant_id=f.tenant_id and p.review_id=f.review_id
             where f.tenant_id=$1 and f.source=$2 order by f.source_id`,
            [id, baseline.source],
          )
        ).rows;
      const original = await replies();
      expect(original).toMatchObject([
        { source_id: "a", shown_on_site: true, emailed: false },
        { source_id: "b", shown_on_site: true, emailed: false },
      ]);
      const target = original[0]!;
      const control = original[1]!;
      const checkPublic = async (showReply: boolean) => {
        const page = await reads.productPage(id, "42", {});
        const expected = [
          {
            id: target.review_id,
            body: "Too narrow",
            rating: 1,
            replies: showReply ? [{ body: "Thanks" }] : [],
          },
          { id: control.review_id, body: "Fits well", rating: 5, replies: [{ body: "Thanks" }] },
        ];
        expect(page.summary.count).toBe(2);
        expect(page.reviews.toSorted((a, b) => a.rating - b.rating)).toMatchObject(expected);
        for (const review of expected)
          expect(await reads.review(id, review.id)).toMatchObject(review);
      };
      await checkPublic(true);
      w.clock.advance(DAY);
      const delta = await receive(false);
      expect(delta.counts).toMatchObject({
        created: 0,
        merged: 2,
        unmapped: 0,
        remoderationOpened: 0,
      });
      await expect(receive(false)).rejects.toMatchObject({ code: "command_conflict" });
      expect(await replies()).toEqual([{ ...target, shown_on_site: false }, control]);
      await checkPublic(false);
      expect(await svc.listImports(id)).toMatchObject(
        [delta, baseline].map((report) => ({
          batchId: report.batchId,
          source: report.source,
          counts: report.counts,
          status: "completed",
        })),
      );
      const sends = await w.pool.query(
        `select 1 from reply_command where tenant_id=$1
         union all select 1 from mail_send_idempotency where tenant_id=$1`,
        [id],
      );
      expect(sends.rowCount).toBe(0);
      const jobs = (await core.outbox(id)).filter((job) => job.cause === "publish_revision");
      expect(jobs.map((job) => job.kind).toSorted()).toEqual([
        "purge_cdn",
        "revalidate_storefront",
        "rewrite_widget_metafield",
      ]);
      for (const job of jobs)
        expect(job).toMatchObject({ reviewId: target.review_id, productId: "42" });
    } finally {
      await pool.end();
      await w.close();
    }
  },
);

it.each(cases)(
  "reconciles the $source delta and rolls back the $host profile without losing history",
  async ({ host, source, header, visible, hidden, product, store }) => {
    const initial = `a,${product},5,This is about a different item,2026-11-29T06:00:00Z,${visible},Thanks,true`;
    const unchanged = `b,${product},1,Not for me,2026-11-29T10:00:00Z,${visible},Private response,false`;
    const baseline = [
      header,
      initial,
      unchanged,
      `site,${store},3,Quick service,2026-11-29T09:00:00Z,${visible},,`,
      `stars,43,2,,2026-11-29T11:00:00Z,${visible},,`,
    ].join("\n");
    const overlap = [
      header,
      `a,${product},5,This is about a different item,2026-11-29T06:00:00Z,${hidden},Thanks,false`,
      unchanged,
      `c,${product},4,Works well,2026-11-30T12:00:00Z,${visible},,`,
    ].join("\n");
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool);
    try {
      const { core, svc } = importFixture(pool, w.clock);
      const { id } = await core.createTenant({ host, shopKey: "synthetic.example.com" });
      const receive = (csv: string) =>
        svc.importCsvStream(id, {
          source,
          ...csvImportHashes(source, csv),
          chunks: [csv],
        });
      const exported = () => core.exportReviewRatings(id, { state: "published" });
      const original = (await core.exportProfile(id)).profile;
      // A new tenant starts in migration mode, so `paused` equals the original profile.
      const paused = { ...original, widgets: { ...original.widgets, metafieldSyncEnabled: false } };
      const live = { ...original, widgets: { ...original.widgets, metafieldSyncEnabled: true } };
      const apply = async (profile: typeof original) => {
        const plan = await core.planProfile(id, profile);
        await core.applyProfile(id, profile, plan, lead);
        expect((await core.planProfile(id, profile)).changes).toEqual([]);
        expect((await core.exportProfile(id)).profile.requestPolicy).toMatchObject({
          enabled: false,
          senderAdapter: "capture",
        });
      };
      await apply(paused);
      const writes: HostMetafieldWritePayload[] = [];
      const sync = createRatingSyncService({
        pool,
        core,
        clock: w.clock,
        ...(host === "shopify"
          ? {
              writeHostMetafields: async (payload: HostMetafieldWritePayload) => {
                writes.push(payload);
              },
            }
          : {}),
      });
      const hasRatingJob = async () =>
        (await core.outbox(id, { open: true })).some((job) => job.kind === "sync_rating");
      const preview = await svc.previewCsv!(id, source, baseline);
      expect(preview.rows).toMatchObject([
        { action: "create", privateReply: false },
        { action: "create", privateReply: true },
        { action: "create" },
        { action: "create", reason: "rating_only" },
      ]);
      expect((await receive(baseline)).counts).toMatchObject({
        created: 4,
        merged: 0,
        unmapped: 0,
      });
      expect(reconcileRatings(before, await exported()).matched).toBe(true);
      const groups = createProductGroupService({ pool, clock: w.clock });
      await groups.createGroup(id, { groupKey: "tee", scope: "sku_family", title: "Tee" }, [
        { productId: "42" },
        { productId: "43" },
      ]);
      expect((await groups.rollup(id, "42")).histogram).toEqual({ 1: 1, 2: 1, 3: 0, 4: 0, 5: 1 });
      const replies = async () =>
        (
          await w.pool.query(
            "select shown_on_site,emailed from reply where tenant_id=$1 order by shown_on_site",
            [id],
          )
        ).rows;
      expect(await replies()).toEqual([
        { shown_on_site: false, emailed: false },
        { shown_on_site: true, emailed: false },
      ]);
      await sync.drainOutbox(id);
      expect(writes).toHaveLength(0);
      // A new tenant is in migration mode: no sync_rating job is queued at all.
      expect(await hasRatingJob()).toBe(false);

      w.clock.advance(DAY);
      const delta = await receive(overlap);
      expect(delta.counts).toMatchObject({
        created: 1,
        merged: 2,
        unmapped: 0,
        remoderationOpened: 1,
      });
      await expect(receive(overlap)).rejects.toMatchObject({ code: "command_conflict" });
      const discrepancy = reconcileRatings(after, await exported());
      expect(discrepancy).toEqual({
        matched: false,
        subjects: 3,
        differences: [{ subject: "product/42", reason: "rating_delta", byStar: [0, 0, 0, 0, 1] }],
      });
      expect(await replies()).toEqual([
        { shown_on_site: false, emailed: false },
        { shown_on_site: false, emailed: false },
      ]);

      // CSV overlap reports the mismatch. Only the lead decides to remove the unrelated review.
      const { rows } = await w.pool.query<{ id: string }>(
        `select m.review_id as id from remoderation_item m
       join review_external_ref f on f.tenant_id=m.tenant_id and f.review_id=m.review_id
       where m.tenant_id=$1 and m.import_batch_id=$2 and m.source_status_after='hidden'
         and f.source=$3 and f.source_id='a'`,
        [id, delta.batchId, delta.source],
      );
      expect(rows).toHaveLength(1);
      await core.decide(
        id,
        rows[0]!.id,
        {
          action: "unpublish",
          revision: 1,
          reason: "unrelated",
          evidence: { kind: "span", quote: "a different item" },
        },
        lead,
        "synthetic-unpublish",
      );
      expect(reconcileRatings(after, await exported()).matched).toBe(true);
      expect((await groups.rollup(id, "43")).histogram).toEqual({ 1: 1, 2: 1, 3: 0, 4: 1, 5: 0 });
      // Turning sync on queues one job per reviewed product.
      await apply(live);
      await sync.drainOutbox(id);
      expect(await hasRatingJob()).toBe(host === "commerce");
      if (host === "shopify") {
        expect(writes).toHaveLength(2);
        expect(writes.find((write) => write.productId === "42")).toMatchObject({
          tenantId: id,
          productId: "42",
          ratingCount: 2,
          ratingJson: JSON.stringify({ value: "2.5", scale_min: "1.0", scale_max: "5.0" }),
        });
        expect(writes.find((write) => write.productId === "43")).toMatchObject({
          tenantId: id,
          ratingCount: 1,
          ratingJson: JSON.stringify({ value: "2.0", scale_min: "1.0", scale_max: "5.0" }),
        });
      } else expect(writes).toHaveLength(0);

      await apply(paused);
      expect((await core.exportProfile(id)).profile).toEqual(paused);
      expect(reconcileRatings(after, await exported()).matched).toBe(true);
      // A stale export during the purge must not restore the erased review.
      await core.eraseReview(id, rows[0]!.id);
      const stale = [
        header,
        initial,
        `d,${product},2,Another review,2026-12-01T11:00:00Z,${visible},,`,
      ].join("\n");
      const retry = await svc.previewCsv!(id, source, stale);
      expect(retry.rows).toMatchObject([
        { action: "skip", reason: "erased", rating: null, productId: null },
        { action: "create" },
      ]);
      expect((await receive(stale)).counts).toMatchObject({
        created: 1,
        merged: 0,
        tombstoneSkipped: 1,
      });
      expect((await groups.rollup(id, "43")).histogram).toEqual({ 1: 1, 2: 2, 3: 0, 4: 1, 5: 0 });
      await sync.drainOutbox(id);
      expect(writes).toHaveLength(host === "shopify" ? 2 : 0);
      // Paused again: the erase and the import queued nothing. Commerce keeps its earlier open jobs.
      expect(await hasRatingJob()).toBe(host === "commerce");
      expect(await svc.listImports(id)).toHaveLength(3);
    } finally {
      await pool.end();
      await w.close();
    }
  },
);
