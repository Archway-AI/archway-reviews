import { createReviewsAdminClient } from "../../apps/admin/src/client.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { parseReviewContent } from "../../src/domain/content.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createImportService, csvImportHashes } from "../../src/service/importers.ts";
import { replyTemplates } from "../../src/service/reply-templates.ts";
import { reviewWorkspace } from "../../src/service/review-workspace.ts";
import { createWorld, lead, moderator, agent, type World } from "../support/world.ts";
import {
  createAdminModerationHandler,
  parseDecidedReviewQuery,
} from "../../src/api/admin-moderation.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { decidedReviewPage } from "../../src/store/decided-reviews.ts";
const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const aliasCsvRow = (ref: string, product: string, reply: string, reject = false) =>
  [
    ref,
    product,
    4,
    reject ? 1 : 4,
    "Original",
    true,
    reply,
    !reject,
    "buyer@example.org",
    "2025-01-01",
  ].join(",");

const okendoRow = (visibility: string, variant: string) =>
  "ReviewId,ProductId,VariantId,Rating,Body,Reply,ReplyIsPublic,Status,DateCreated\n" +
  "r1,shopify-511," +
  variant +
  ",5,Great,Thank you," +
  visibility +
  ",approved,2025-01-01";

describe("Review migrations and operator views", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());
  it.each(["shopify", "commerce"] as const)(
    "repairs earlier template libraries without offering newly flagged text on %s",
    async (host) => {
      const { id } = await w.core.createTenant({ host, shopKey: "templates.example.org" });
      const app = await reviewsAppPool(w.pool);
      const clean = { name: "Thanks", channel: "public" as const, body: "Gracias." };
      const earlier = [
        { ...clean, name: "Follow-up", body: "Te demandaremos." },
        clean,
        { name: "Private", channel: "private" as const, body: "Eres un mentiroso." },
      ];
      const clientFor = (actor: typeof lead) => {
        const handler = createAdminModerationHandler({
          core: w.core,
          pool: app,
          requests: { healthCard: vi.fn() },
          authenticate: async () => ({ tenantId: id, actor }),
        });
        return createReviewsAdminClient({
          baseUrl: "https://reviews.example.org",
          fetchImpl: async (input, init) => handler(new Request(String(input), init)),
        });
      };
      const owner = clientFor(lead);
      const staff = clientFor(moderator);
      try {
        // Simulate a library stored before Spanish reply checks were introduced.
        await w.pool.query(
          "insert into reply_templates (tenant_id, templates, updated_by, version) values ($1,$2,$3,7)",
          [id, JSON.stringify(earlier), lead.id],
        );
        expect(await owner.getReplyTemplates()).toEqual({
          version: 7,
          canManage: true,
          templates: earlier,
        });
        const available = { version: 7, canManage: false, templates: [clean] };
        expect(await replyTemplates(app, id, moderator)).toEqual(available);
        expect(await staff.getReplyTemplates()).toEqual(available);
        const repaired = earlier.map((t) => ({ ...t, body: "Gracias." }));
        await expect(
          staff.setReplyTemplates({ version: 7, templates: repaired }),
        ).rejects.toMatchObject({ status: 403 });
        await expect(
          owner.setReplyTemplates({ version: 7, templates: earlier }),
        ).rejects.toMatchObject({ status: 400 });
        expect(await owner.setReplyTemplates({ version: 7, templates: repaired })).toEqual({
          version: 8,
          canManage: true,
          templates: repaired,
        });
        await expect(owner.setReplyTemplates({ version: 7, templates: [] })).rejects.toMatchObject({
          status: 409,
        });
        expect(await staff.getReplyTemplates()).toEqual({
          version: 8,
          canManage: false,
          templates: repaired,
        });
        expect((await w.pool.query("select 1 from reply where tenant_id=$1", [id])).rows).toEqual(
          [],
        );
      } finally {
        await app.end();
      }
    },
  );
  it("isolates team templates, checks roles and version and clears them on store redaction", async () => {
    const { id } = await w.tenant();
    const other = await w.tenant();
    const app = await reviewsAppPool(w.pool);
    try {
      const t = {
        name: "Check shipping",
        channel: "private",
        body: "Please tell us more about delivery.",
      };
      const save = (templates: unknown[], version = 0) =>
        replyTemplates(app, id, lead, { version, templates });
      for (const item of [
        null,
        { ...t, channel: "both" },
        { ...t, recipient: "shopper" },
        { ...t, body: "You are lying" },
        { ...t, body: "Hi {{email}}" },
        { ...t, name: "a@b.test" },
      ]) {
        await expect(save([item])).rejects.toMatchObject({ code: "invalid_command" });
      }
      await expect(save([t, { ...t, name: t.name.toUpperCase() }])).rejects.toMatchObject({
        code: "invalid_command",
      });
      await expect(replyTemplates(app, id, agent)).rejects.toMatchObject({
        code: "actor_not_allowed",
      });
      await expect(
        replyTemplates(app, id, moderator, { templates: [], version: 0 }),
      ).rejects.toMatchObject({ code: "actor_not_allowed" });
      const writes = await Promise.allSettled([save([t]), save([t])]);
      expect(writes.filter((x) => x.status === "fulfilled")).toHaveLength(1);
      expect(await replyTemplates(app, id, moderator)).toEqual({
        version: 1,
        templates: [t],
        canManage: false,
      });
      expect((await replyTemplates(app, other.id, lead)).templates).toEqual([]);
      expect((await save([], 1)).version).toBe(2);
      await expect(save([t], 1)).rejects.toMatchObject({ code: "command_conflict" });
      await save([t], 2);
      await w.pool.query("update tenant set uninstalled_at=$2 where id=$1", [id, w.clock.now()]);
      const core = createReviewCore({ pool: app, clock: w.clock, keyring });
      await core.requestTenantRedaction(id);
      await core.processTenantRedaction(id);
      expect(
        (await w.pool.query("select 1 from reply_templates where tenant_id=$1", [id])).rowCount,
      ).toBe(0);
    } finally {
      await app.end();
    }
  });
  const verifyOrderMatch = vi.fn(
    async (_input: { claims: readonly { productId: string }[] }) => false,
  );
  const importer = () =>
    createImportService({
      pool: w.pool,
      core: w.core,
      clock: w.clock,
      keyring,
      resolveProductId: ({ productId }) => productId,
      verifyOrderMatch,
    });
  const file = [
    "Review ID,Product ID,Review Score,Review Content,Review Creation Date,Published,Comment Content,Reviewer Email,Gifted,Variant ID",
    "a,101,5,Good fit,2025-01-01,true,Private note,a@example.org,false,22",
    "a,101,5,Good fit,2025-01-01,true,,a@example.org,false,22",
    "b,102,1,Not my size,2025-01-01,true,,b@example.org,true,23",
    "c,103,2,,2025-01-01,true,,,false,",
    "a,104,3,Other product,2025-01-01,true,,,false,",
  ].join("\n");
  it.each(["shopify", "commerce"] as const)(
    "keeps conflicting Yotpo scores out of %s reviews and counts each refusal",
    async (host) => {
      const { id } = await w.core.createTenant({ host, shopKey: "score.example.org" });
      const text = [
        "Review ID,Product ID,Review Score,Rating,Review Content,Published",
        "bad,8,5,1,Positive,true",
        "inverse,8,1,5,Negative,true",
        "alias,8,2,2x,Invalid,true",
        "valid,8,3.0,3,Equal,true",
      ].join("\n");
      const svc = importer();
      const preview = await svc.previewCsv!(id, "yotpo_csv", text);
      expect(preview.rows).toMatchObject([
        ...[1, 2, 3].map((row) => ({
          row,
          action: "reject",
          reason: "score_conflict",
          rating: null,
        })),
        { row: 4, action: "create", rating: 3 },
      ]);
      const run = await svc.importYotpoCsv(id, text);
      expect(run.counts).toMatchObject({ total: 4, created: 1, publishedOnImport: 1, unmapped: 3 });
      expect(run.unmapped.map((x) => x.reason)).toEqual(Array(3).fill("score_conflict"));
      expect(
        (await w.pool.query("select published_rating from review where tenant_id=$1", [id])).rows,
      ).toEqual([{ published_rating: 3 }]);
    },
  );
  it("accounts for every source record without writing reviews, contacting buyers or storing their text", async () => {
    const { id } = await w.tenant();
    const svc = importer();
    const res = await svc.previewCsv!(id, "yotpo_csv", file);
    expect(res.rows.map((r) => r.action)).toEqual(["create", "merge", "hold", "create", "reject"]);
    expect(res.rows.map((r) => r.reason)).toEqual([
      "published",
      "external_id",
      "disclosure",
      "rating_only",
      "product_conflict",
    ]);
    expect(res.rows[0]).toMatchObject({
      row: 1,
      privateReply: true,
      productId: "101",
      sourceVariantId: "22",
    });
    expect(verifyOrderMatch).not.toHaveBeenCalled();
    expect(await svc.listImports(id)).toHaveLength(0);
    expect(await svc.readPreview!(id, res.id)).toEqual(res);
    expect(await svc.readPreview!((await w.tenant()).id, res.id)).toBeNull();
    expect(JSON.stringify(res)).not.toMatch(/Private note|example.org|Good fit/);
    expect(
      (await w.pool.query("select id from review where tenant_id=$1", [id])).rows,
    ).toHaveLength(0);
    const run = await svc.importYotpoCsv(id, file);
    expect(run.counts).toMatchObject({ created: 3, merged: 1, unmapped: 1, publishedOnImport: 2 });
    expect(
      (await w.pool.query("select shown_on_site,emailed from reply where tenant_id=$1", [id])).rows,
    ).toEqual([{ shown_on_site: false, emailed: false }]);
    const repeat = await svc.previewCsv!(id, "yotpo_csv", file);
    expect(repeat.rows.map((r) => r.action)).toEqual([
      "merge",
      "merge",
      "merge",
      "merge",
      "reject",
    ]);
    const options = parseDecidedReviewQuery(
      new URLSearchParams(
        "products=101,103&from=2025-01-01&through=2025-01-01&media=without&source=import_yotpo",
      ),
    );
    const page = await withTenantTransaction(w.pool, id, (db) =>
      decidedReviewPage(db, id, { ...options, limit: 20, offset: 0 }),
    );
    expect(page.total).toBe(2);
    expect(page.items).toHaveLength(2);
  });
  it("preserves explicit variants, prevents reassignment and withdraws a restricted reply on overlap", async () => {
    const { id } = await w.tenant();
    const svc = importer();
    await svc.importOkendoCsv(id, okendoRow("true", "shopify-41"));
    const check = async () =>
      (
        await w.pool.query(
          "select variant_id,shown_on_site from review r join reply p on p.review_id=r.id where r.tenant_id=$1",
          [id],
        )
      ).rows;
    expect(await check()).toEqual([{ variant_id: "41", shown_on_site: true }]);
    expect(
      (await svc.previewCsv!(id, "okendo_csv", okendoRow("true", "42"))).rows[0],
    ).toMatchObject({
      action: "reject",
      reason: "variant_conflict",
    });
    expect((await svc.importOkendoCsv(id, okendoRow("true", "42"))).counts.unmapped).toBe(1);
    await svc.importOkendoCsv(id, okendoRow("false", "41"));
    expect(await check()).toEqual([{ variant_id: "41", shown_on_site: false }]);
    await svc.importOkendoCsv(id, okendoRow("yes", "41"));
    expect(await check()).toEqual([{ variant_id: "41", shown_on_site: false }]);
    const conflict =
      "ReviewId,ProductId,VariantId,Variant ID,Rating,Body,Status\nr2,511,41,42,4,Fine,approved";
    expect((await svc.previewCsv!(id, "okendo_csv", conflict)).rows[0]).toMatchObject({
      action: "reject",
      reason: "variant_conflict",
    });
  });
  it.each(["earlier", "later", "separate"] as const)(
    "honors a private %s score-conflicted copy without accepting its review",
    async (order) => {
      const { id } = await w.tenant();
      const svc = importer();
      const header =
        "Review ID,Product ID,Review Score,Rating,Review Content,Published,Comment Content,Comment Public,Reviewer Email";
      const published = "copy,42,4,4,Original,true,Thanks,true,";
      const withheld = "copy,42,1,5,Wrong,false,Thanks,false,no-check@example.org";
      const importRows = (...rows: string[]) =>
        svc.importYotpoCsv(id, [header, ...rows].join("\n"));
      const replies = async () =>
        (
          await w.pool.query(
            "select r.published_rating,p.shown_on_site,p.emailed from review r join reply p on r.id=p.review_id where r.tenant_id=$1",
            [id],
          )
        ).rows;
      verifyOrderMatch.mockClear();
      if (order === "separate") {
        await importRows(published);
        await svc.importYotpoCsv(id, header + ",Variant ID\n" + withheld + ",123");
        await importRows(
          withheld.replace("copy,42", "other,42"),
          withheld.replace("copy,42", "copy,43"),
          withheld.replace("Thanks", "Different"),
        );
        expect(await replies()).toEqual([
          { published_rating: 4, shown_on_site: true, emailed: false },
        ]);
      }
      const result = await importRows(
        ...(order === "separate"
          ? [withheld]
          : order === "earlier"
            ? [withheld, published]
            : [published, withheld]),
      );
      expect(result.counts).toMatchObject({
        created: order === "separate" ? 0 : 1,
        unmapped: 1,
        merged: 0,
      });
      expect(verifyOrderMatch).not.toHaveBeenCalled();
      expect(await replies()).toEqual([
        { published_rating: 4, shown_on_site: false, emailed: false },
      ]);
      expect(
        (
          await w.pool.query(
            "select count(*)::int as n from remoderation_item where tenant_id=$1",
            [id],
          )
        ).rows[0].n,
      ).toBe(0);
    },
  );
  it.each(["shopify", "commerce"] as const)(
    "does not release a withheld reply across transaction boundaries on %s",
    async (host) => {
      const { id } = await w.core.createTenant({ host, shopKey: "stream-permissions.example.org" });
      const app = await reviewsAppPool(w.pool);
      try {
        const service = createImportService({
          pool: app,
          core: w.core,
          clock: w.clock,
          keyring,
          resolveProductId: ({ productId }) => productId,
        });
        const csv = [
          "Review ID,Product ID,Review Score,Rating,Review Content,Published,Comment Content,Comment Public,Variant ID",
          "create,42,1,5,Wrong,false,Thanks,false,22",
          "merge,43,5,1,Wrong,false,Thanks,false,",
          "variant,44,1,5,Wrong,false,Thanks,false,22",
          "body,45,1,5,Wrong,false,Private,false,",
          "product,46,1,5,Wrong,false,Thanks,false,",
          "other,48,1,5,Wrong,false,Thanks,false,",
          "create,42,4,4,Original,true,Thanks,true,22",
          "merge,43,1,1,No answer yet,true,,,23",
          "merge,43,1,1,No answer yet,true,Thanks,true,23",
          "variant,44,3,3,Variant,true,Thanks,true,23",
          "body,45,4,4,Body,true,Thanks,true,",
          "product,47,4,4,Product,true,Thanks,true,",
          "reference,48,4,4,Reference,true,Thanks,true,",
        ].join("\n");
        const result = await service.importCsvStream(id, {
          source: "yotpo_csv",
          ...csvImportHashes("yotpo_csv", csv),
          chunks: [csv],
          batchSize: 1,
        });
        expect(result.counts).toMatchObject({
          total: 13,
          created: 6,
          merged: 1,
          unmapped: 6,
          publishedOnImport: 6,
        });
        const replies = await withTenantTransaction(
          app,
          id,
          async (db) =>
            (
              await db.query(
                `select r.product_id,p.shown_on_site,p.emailed from review r join reply p
            on r.tenant_id=p.tenant_id and r.id=p.review_id where r.tenant_id=$1 order by r.product_id`,
                [id],
              )
            ).rows,
        );
        expect(replies).toEqual(
          ["42", "43", "44", "45", "47", "48"].map((product_id) => ({
            product_id,
            shown_on_site: product_id !== "42" && product_id !== "43",
            emailed: false,
          })),
        );
      } finally {
        await app.end();
      }
    },
  );
  it.each([1, 500])(
    "withdraws a restricted copy on a newly matched reference with batch size %i",
    async (batchSize) => {
      const { id } = await w.tenant();
      const svc = importer();
      const header =
        "Review ID,Product ID,Review Score,Rating,Review Content,Published,Comment Content,Comment Public,Reviewer Email,Review Creation Date";
      const products = ["41", "42", "43", "44", "45"];
      await svc.importYotpoCsv(
        id,
        [
          header,
          ...products.map((product) => aliasCsvRow("old" + product, product, "Thanks")),
        ].join("\n"),
      );
      await w.pool.query(
        "update reply set edited_at=now() where tenant_id=$1 and review_id in (select id from review where tenant_id=$1 and product_id='44')",
        [id],
      );
      const csv = [
        header,
        ...products.map((product) =>
          aliasCsvRow("new" + product, product, product === "45" ? "Different" : "Thanks", true),
        ),
        ...products.map((product) =>
          aliasCsvRow(
            "new" + product,
            product,
            product === "42" ? "" : product === "43" ? "Other" : "Thanks",
          ),
        ),
      ].join("\n");
      const result = await svc.importCsvStream(id, {
        source: "yotpo_csv",
        ...csvImportHashes("yotpo_csv", csv),
        chunks: [csv],
        batchSize,
      });
      expect(result.counts).toMatchObject({ created: 0, merged: 5, unmapped: 5 });
      const { rows } = await w.pool.query(
        `select product_id,shown_on_site,emailed from review r join reply p on r.tenant_id=p.tenant_id and r.id=p.review_id where r.tenant_id=$1 order by product_id`,
        [id],
      );
      expect(rows).toEqual(
        products.map((product_id) => ({
          product_id,
          shown_on_site: product_id === "44" || product_id === "45",
          emailed: false,
        })),
      );
      const refresh = (await w.core.outbox(id, { open: true })).filter(
        (job) => job.cause === "publish_revision",
      );
      expect(new Set(refresh.map((job) => job.productId))).toEqual(new Set(["41", "42", "43"]));
    },
  );
  it("shares verification within a slice and honors a later private reply before commit", async () => {
    const { id } = await w.tenant();
    const svc = importer();
    verifyOrderMatch.mockClear();
    const header =
      "Review ID,Product ID,Review Score,Review Content,Review Creation Date,Published,Comment Content,Comment Public,Reviewer Email";
    const csv = [
      header,
      "1,42,5,Great,2025-01-01,true,,,buyer@example.org",
      "1,42,5,Great,2025-01-01,true,Thanks,true,BUYER@example.org",
      "1,42,5,Great,2025-01-01,true,Thanks,false,buyer@example.org",
      "2,43,4,Good,2025-01-02,true,Hello,true,buyer@example.org",
    ].join("\n");
    const result = await svc.importYotpoCsv(id, csv);
    expect(result.counts).toMatchObject({ created: 2, merged: 2 });
    // One lookup for the address, answering each product's claim.
    expect(verifyOrderMatch).toHaveBeenCalledTimes(1);
    expect(
      new Set(verifyOrderMatch.mock.calls[0]![0].claims.map((claim) => claim.productId)),
    ).toEqual(new Set(["42", "43"]));
    const replies = await w.pool.query(
      "select body,shown_on_site from reply where tenant_id=$1 order by body",
      [id],
    );
    expect(replies.rows).toEqual([
      { body: "Hello", shown_on_site: true },
      { body: "Thanks", shown_on_site: false },
    ]);
    expect(
      (await w.core.outbox(id, { open: true })).filter((job) => job.cause === "publish_revision"),
    ).toEqual([]);
  });
  it.each([
    [
      "yotpo_csv",
      "Review ID,Product ID,Review Score,Review Content,Review Creation Date,Review Status,Reviewer Email",
    ],
    ["judgeme_csv", "id,product_id,rating,body,review_date,curated,reviewer_email"],
    ["okendo_csv", "ReviewId,ProductId,Rating,Body,DateCreated,Status,Email"],
  ] as const)(
    "keeps distinct identified star-only %s rows without manufacturing text",
    async (source, header) => {
      const { id } = await w.tenant();
      const svc = importer();
      const csv = [
        header,
        "one,17,1,,2026-05-05,published,b@shop.example",
        "two,17,5,,2026-05-05,published,b@shop.example",
        "three,17,3,,2026-05-05,hidden,b@shop.example",
        ",17,4,,2026-05-05,published,b@shop.example",
        "four,17,4.5,Excellent,2026-05-05,published,b@shop.example",
      ].join("\n");
      expect((await svc.previewCsv!(id, source, csv)).rows.map((r) => r.action)).toEqual([
        "create",
        "create",
        "hold",
        "reject",
        "reject",
      ]);
      const run = await svc.importCsvStream(id, {
        source,
        chunks: [csv],
        fileHash: "a".repeat(64),
      });
      expect(run.counts).toMatchObject({
        created: 3,
        publishedOnImport: 2,
        queuedForModeration: 1,
      });
      const reads = createPublicReads(w.pool);
      const page = await reads.productPage(id, "17", {});
      expect(page.summary).toMatchObject({ count: 2, average: 3 });
      expect(page.reviews.map((r) => r.body)).toEqual(["", ""]);
      expect(parseReviewContent({ rating: 5, body: "" }).ok).toBe(false);
      await w.core.eraseReview(id, page.reviews[0]!.id);
      const recheck = await svc.previewCsv!(id, source, csv);
      expect(recheck.rows.filter((row) => row.action === "skip")).toMatchObject([
        { reason: "erased", productId: null, rating: null },
      ]);
      const replay = await svc.importCsvStream(id, {
        source,
        chunks: [csv + "\n"],
        fileHash: "b".repeat(64),
      });
      expect(replay.counts).toMatchObject({ created: 0, merged: 2, tombstoneSkipped: 1 });
      expect((await reads.productPage(id, "17", {})).summary.count).toBe(1);
    },
  );
  it.each(["shopify", "commerce"] as const)(
    "separates unanswered, private-only and mixed replies in %s lists and exports",
    async (host) => {
      const { id } = await w.core.createTenant({ host, shopKey: "reply-filter.example.org" });
      await importer().importYotpoCsv(
        id,
        [
          "review_id,product_id,rating,body,status,comment_content,comment_public,date",
          "a,111,1,Unanswered,published,,,2025-02-01",
          "b,112,5,Private,published,Hidden response,false,2025-02-01",
          "c,113,1,Visible,published,Visible response,true,2025-02-01",
          "d,114,5,Mixed,published,Visible reply,true,2025-02-01",
        ].join("\n"),
      );
      await w.pool.query(
        `insert into reply (tenant_id,review_id,shown_on_site,emailed,body,author_id,posted_at)
      select tenant_id,id,false,false,'Hidden follow-up','staff',now()
        from review where tenant_id=$1 and product_id='114'`,
        [id],
      );
      const handler = createAdminModerationHandler({
        core: w.core,
        requests: { healthCard: vi.fn() },
        authenticate: async () => ({ tenantId: id, actor: lead }),
      });
      const client = createReviewsAdminClient({
        baseUrl: "https://reviews.example.org",
        fetchImpl: async (input, init) => handler(new Request(String(input), init)),
      });
      for (const [replied, expected] of [
        [false, ["111"]],
        ["private", ["112"]],
        ["site", ["113", "114"]],
        [true, ["112", "113", "114"]],
      ] as const) {
        const options = { state: "published", replied } as const;
        const listed = [];
        for (let offset = 0; offset < expected.length; offset++) {
          const page = await client.listDecidedReviews({ ...options, limit: 1, offset });
          expect(page).toMatchObject({ total: expected.length, limit: 1, offset });
          expect(page.items).toHaveLength(1);
          listed.push(page.items[0]!.productId);
        }
        expect(listed.toSorted()).toEqual(expected);
        const rows = await client.exportReviewRows(options);
        expect(rows.map((r) => r.productId).toSorted()).toEqual(expected);
        expect(JSON.stringify(rows)).not.toContain("Hidden");
        const ratings = await client.exportReviewRatings(options);
        expect(ratings.map((r) => r.id).toSorted()).toEqual(expected);
      }
    },
  );
  it.each([
    "source=oops",
    "replied=emailed",
    "replied=private&replied=false",
    "buyer=anyone",
    "buyer=verified&buyer=other",
    "from=2025-02-29",
    "media=private",
    "through=2025-01-01&from=2025-01-02",
    "products=a,b&productId=a",
    "products=a,,b",
  ])("rejects invalid filter %s", (query) => {
    expect(() => parseDecidedReviewQuery(new URLSearchParams(query))).toThrow();
  });
  it("exports matching star buckets beyond page one for leads only, without text or private replies", async () => {
    const { id } = await w.tenant();
    const rows = Array.from(
      { length: 31 },
      (_, i) =>
        `${i},555,${(i % 5) + 1},Fit review ${i},published,Staff response,2025-02-01,Some buyer`,
    );
    const csv = [
      "review_id,product_id,rating,body,status,comment_content,date,author_name",
      ...rows,
      "x,yotpo_site_reviews,3,Service,published,,2025-02-01,Ada",
      "y,555,1,Pending,pending,,2025-02-01,Ada",
    ].join("\n");
    await importer().importYotpoCsv(id, csv);
    await w.pool.query(
      `insert into review_media(tenant_id,review_id,kind,storage_key)
      select tenant_id,review_id,'image','image' from review_external_ref where tenant_id=$1 and source_id='0'`,
      [id],
    );
    const get = (actor: typeof lead | typeof agent, query: string, tenantId = id) =>
      createAdminModerationHandler({
        core: w.core,
        requests: {} as never,
        authenticate: async () => ({ tenantId, actor }),
      })(new Request("https://localhost/v1/admin/reviews?" + query));
    const filters =
      "buyer=other&state=published&source=import_yotpo&products=555,556&search=Fit&from=2025-02-01&through=2025-02-01";
    const paged = await get(lead, filters + "&limit=1&offset=30");
    expect(await paged.json()).toMatchObject({
      total: 31,
      offset: 30,
      items: [{ productId: "555" }],
    });
    const indexQuery = "export=rows&" + filters;
    const responseRows = await get(lead, indexQuery);
    expect(responseRows.status).toBe(200);
    const exported = await responseRows.json();
    if (!Array.isArray(exported)) throw new Error("Expected an array of decided reviews");
    expect(exported).toHaveLength(31);
    const ids = exported.map((row: unknown) => {
      if (!row || typeof row !== "object" || !("id" in row) || typeof row.id !== "string")
        throw new Error("Expected a review ID on each row");
      expect(Object.keys(row).toSorted()).toEqual([
        "id",
        "productId",
        "rating",
        "revisionN",
        "state",
        "subjectKind",
        "submittedAt",
      ]);
      return row.id;
    });
    expect(new Set(ids).size).toBe(31);
    const list = await w.core.listDecidedReviews(id, {
      ...parseDecidedReviewQuery(new URLSearchParams(filters)),
      limit: 50,
    });
    expect(exported).toEqual(
      list.items.map(
        ({ id: reviewId, productId, rating, revisionN, state, subjectKind, submittedAt }) => ({
          id: reviewId,
          productId,
          rating,
          revisionN,
          state,
          subjectKind,
          submittedAt: submittedAt.toISOString(),
        }),
      ),
    );
    expect(JSON.stringify(exported)).not.toMatch(/Fit review|Staff response|Some buyer|Pending/);
    expect(await (await get(lead, "export=rows&subject=store")).json()).toMatchObject([
      { productId: null, subjectKind: "store", rating: 3 },
    ]);
    expect(await (await get(lead, indexQuery, (await w.tenant()).id)).json()).toEqual([]);
    for (const extra of ["&offset=0", "&limit=2", "&export=ratings", "&operatorId=lead"])
      expect((await get(lead, indexQuery + extra)).status).toBe(400);
    for (const actor of [moderator, agent]) expect((await get(actor, indexQuery)).status).toBe(403);
    const report = "export=ratings&" + filters;
    const response = await get(lead, report);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      { scope: "product", id: "555", stars: [7, 6, 6, 6, 6] },
    ]);
    expect(await (await get(lead, report + "&media=image")).json()).toEqual([
      { scope: "product", id: "555", stars: [1, 0, 0, 0, 0] },
    ]);
    expect(await (await get(lead, report + "&media=video")).json()).toEqual([]);
    expect(await (await get(lead, report.replace("other", "verified"))).json()).toEqual([]);
    expect(await (await get(lead, "export=ratings&subject=store")).json()).toEqual([
      { scope: "store", id: "site", stars: [0, 0, 1, 0, 0] },
    ]);
    expect(await (await get(lead, report, (await w.tenant()).id)).json()).toEqual([]);
    for (const invalid of ["&offset=0", "&limit=1", "&bogus=3", "&export=ratings"])
      expect((await get(lead, report + invalid)).status).toBe(400);
    for (const actor of [moderator, agent]) expect((await get(actor, report)).status).toBe(403);
  });
  it("keeps saved views per person and store, rejects stale writes and never persists search strings", async () => {
    const { id } = await w.tenant();
    const one = {
      name: "Mine",
      shared: false,
      pinned: true,
      layout: "table",
      filters: {
        rating: 5,
        reply: "without",
        subject: "all",
        state: "published",
        productId: "",
        source: "import_yotpo",
      },
    };
    const two = {
      ...one,
      name: "Team",
      shared: true,
      filters: {
        ...one.filters,
        reply: "private",
        assignment: "mine",
        tag: "fit",
        escalation: "open",
      },
    };
    await expect(
      reviewWorkspace(w.pool, id, lead, {
        version: 0,
        views: [one, two].map((v) => ({ ...v, defaultView: true })),
      }),
    ).rejects.toMatchObject({ code: "invalid_command" });
    const change = { version: 0, views: [one, { ...two, defaultView: true }] };
    const saved = await reviewWorkspace(w.pool, id, lead, change);
    expect(saved).toEqual({ version: 1, views: change.views, shared: [] });
    expect(await reviewWorkspace(w.pool, id, lead)).toEqual(saved);
    expect(
      await reviewWorkspace(w.pool, id, { kind: "person", id: "second", role: "moderator" }),
    ).toEqual({ version: 0, views: [], shared: [two] });
    expect(await reviewWorkspace(w.pool, (await w.tenant()).id, lead)).toEqual({
      version: 0,
      views: [],
      shared: [],
    });
    await expect(reviewWorkspace(w.pool, id, lead, change)).rejects.toThrow();
    await expect(
      reviewWorkspace(w.pool, id, lead, {
        version: 1,
        views: [{ ...one, filters: { ...one.filters, search: "buyer" } }],
      }),
    ).rejects.toThrow();
    expect(await reviewWorkspace(w.pool, id, lead, { version: 1, views: [] })).toEqual({
      version: 2,
      views: [],
      shared: [],
    });
  });
});
