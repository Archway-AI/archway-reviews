import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NormalizedImportRow } from "../../src/domain/import-key.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createGoogleFeedService } from "../../src/service/google-feed.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createSyndicationFeedService } from "../../src/service/syndication-feed.ts";
import { createWorld, DAY, lead, reviewInput, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

function importerFor(w: World) {
  return createImportService({
    pool: w.pool,
    clock: w.clock,
    keyring,
    core: w.core,
    resolveProductId: ({ productId, handle, sku }) => {
      if (productId === "PAGE-1" || handle === "cozy-mug" || sku === "MUG-1") return "prod-mug";
      if (productId === "PAGE-2") return "prod-lamp";
      return null;
    },
    verifyOrderMatch: async ({ email, claims }) =>
      claims.map(({ productId }) => email === "dana@example.com" && productId === "prod-mug"),
  });
}

function streamRow(n: number): NormalizedImportRow {
  return {
    source: "import_powerreviews",
    sourceId: `stream-${n}`,
    subjectKind: "product",
    productId: "PAGE-2",
    productHandle: null,
    sku: null,
    title: `Stream ${n}`,
    body: `Streamed review number ${n}`,
    rating: (n % 5) + 1,
    submittedAt: new Date(Date.UTC(2026, 10, 1 + n)),
    authorName: `Streamer ${n}`,
    authorEmail: `streamer${n}@example.com`,
    sourceStatus: "published",
    replyBody: null,
    replyDate: null,
    replyIsPublic: true,
    imageUrls: [],
    vendorVerifiedClaim: true,
  };
}

describe("R6 service: PowerReviews/Yotpo importers, streaming seam, and syndication feeds", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  it("imports PowerReviews CSV/XML and Yotpo CSV idempotently, rejects SSRF media, re-verifies buyers, and honors tombstones", async () => {
    const { id: tenantId } = await w.tenant("powerreviews.example.com");
    const importer = importerFor(w);

    const prCsv = [
      "review_id,page_id,rating,headline,comments,nickname,email,created_date,is_verified_buyer,status,merchant_response,merchant_response_date,media_urls",
      'pr-1,PAGE-1,1,Broke,"Handle snapped on day one",Dana,dana@example.com,2026-11-30T23:50:00Z,true,approved,"Sorry Dana",2026-12-01T09:00:00Z,"https://cdn.example.com/ok.jpg http://169.254.169.254/latest/meta-data/"',
      "pr-2,PAGE-1,5,Love,Great mug,Eli,eli@example.com,2026-11-29T10:00:00Z,true,approved,,,https://10.0.0.8/x.png",
      "pr-3,PAGE-404,4,Orphan,Unknown product,Fay,fay@example.com,2026-11-29T10:00:00Z,,approved,,,",
    ].join("\n");

    const first = await importer.importPowerReviewsCsv(tenantId, prCsv);
    expect(first.source).toBe("import_powerreviews");
    expect(first.counts).toMatchObject({ total: 3, created: 2, publishedOnImport: 2, unmapped: 1 });
    expect(first.rejectedMediaUrls).toEqual([
      "http://169.254.169.254/latest/meta-data/",
      "https://10.0.0.8/x.png",
    ]);
    await expect(importer.importPowerReviewsCsv(tenantId, prCsv)).rejects.toMatchObject({
      code: "command_conflict",
    });

    // Low-star review is published, not filtered; vendor "verified" claim is not trusted on its own.
    const imported = await w.pool.query<{ source: string; rating: number; status: string }>(
      `select r.source::text as source, v.rating, r.app_verification_status::text as status
       from review r join review_revision v on v.review_id = r.id and v.n = 1
       where r.tenant_id = $1 order by v.rating`,
      [tenantId],
    );
    expect(imported.rows).toEqual([
      { source: "import_powerreviews", rating: 1, status: "verified_buyer" },
      { source: "import_powerreviews", rating: 5, status: "unverified" },
    ]);

    // The same review from the XML export, one UTC day later, merges instead of duplicating.
    const xml = `<?xml version="1.0"?>
<reviews>
  <review>
    <pr_review_id>pr-1-xml</pr_review_id>
    <page_id>PAGE-1</page_id>
    <rating>1</rating>
    <headline>Broke</headline>
    <comments><![CDATA[Handle snapped on day one]]></comments>
    <nickname>Dana</nickname>
    <email>dana@example.com</email>
    <created_date>2026-12-01T00:10:00Z</created_date>
    <status>approved</status>
  </review>
  <review>
    <review_id>prx-new</review_id>
    <page_id>PAGE-2</page_id>
    <rating>2</rating>
    <comments>Dim &amp; flickers</comments>
    <nickname>Gus</nickname>
    <created_date>2026-11-20T10:00:00Z</created_date>
    <status>pending</status>
  </review>
</reviews>`;
    const xmlRun = await importer.importPowerReviewsXml(tenantId, xml);
    expect(xmlRun.counts).toMatchObject({
      total: 2,
      created: 1,
      merged: 1,
      queuedForModeration: 1,
    });
    await expect(
      importer.importPowerReviewsXml(
        tenantId,
        `<!DOCTYPE r [<!ENTITY x SYSTEM "file:///etc/passwd">]><reviews/>`,
      ),
    ).rejects.toMatchObject({ code: "invalid_content" });

    const yotpoCsv = [
      "review_id,product_id,product_handle,sku,review_score,review_title,review_content,display_name,email,date,published,verified_buyer,comment_content,comment_created_at,published_image_url",
      "y-1,9001,cozy-mug,MUG-1,2,Chipped,Chip on the rim,Hal,hal@example.com,2026-11-15,true,true,,,http://cdn.example.com/plain-http.jpg",
      "y-2,yotpo_site_reviews,,,5,Great shop,Fast delivery,Ivy,ivy@example.com,2026-11-16,true,false,Thanks Ivy,2026-11-17,",
    ].join("\n");
    const yotpo = await importer.importYotpoCsv(tenantId, yotpoCsv);
    expect(yotpo.source).toBe("import_yotpo");
    expect(yotpo.counts).toMatchObject({ total: 2, created: 2, publishedOnImport: 2 });
    expect(yotpo.rejectedMediaUrls).toEqual(["http://cdn.example.com/plain-http.jpg"]);
    await expect(importer.importYotpoCsv(tenantId, yotpoCsv)).rejects.toMatchObject({
      code: "command_conflict",
    });

    // A file that held no readable reviews still accounts for its source rows and can be run again.
    const unreadable = "Stars,Words\n5,Great";
    expect((await importer.importYotpoCsv(tenantId, unreadable)).counts).toMatchObject({
      total: 1,
      created: 0,
      unmapped: 1,
    });
    expect((await importer.importYotpoCsv(tenantId, unreadable)).counts).toMatchObject({
      total: 1,
      created: 0,
      unmapped: 1,
    });

    // Erase Hal's Yotpo review; the tombstone blocks a re-import via the other vendor's export.
    const hal = await w.pool.query<{ id: string }>(
      "select id from review where tenant_id = $1 and author_display_name = 'Hal'",
      [tenantId],
    );
    const halId = hal.rows[0]!.id;
    await w.core.eraseReview(tenantId, halId);
    const jobs = await w.core.outbox(tenantId, { open: true });
    await w.core.markOutboxDone(
      tenantId,
      jobs.map((j) => j.id),
    );
    await w.core.finalizeErasure(tenantId, halId);

    const reimport = await importer.importPowerReviewsCsv(
      tenantId,
      [
        "review_id,page_id,rating,headline,comments,nickname,email,created_date,status",
        "pr-hal,PAGE-1,2,Chipped,Chip on the rim,Hal,hal@example.com,2026-11-15T12:00:00Z,approved",
      ].join("\n"),
    );
    expect(reimport.counts).toMatchObject({ created: 0, tombstoneSkipped: 1 });
  });

  it("importNormalizedStream consumes chunks lazily through the same idempotent pipeline", async () => {
    const { id: tenantId } = await w.tenant("stream.example.com");
    const importer = importerFor(w);
    const seenBeforeChunk: number[] = [];

    async function* chunks(): AsyncGenerator<readonly NormalizedImportRow[]> {
      for (let c = 0; c < 3; c++) {
        const { rows } = await w.pool.query<{ n: number }>(
          "select count(*)::int as n from review where tenant_id = $1",
          [tenantId],
        );
        seenBeforeChunk.push(rows[0]!.n);
        yield [1, 2, 3].map((k) => streamRow(c * 3 + k));
      }
    }

    const report = await importer.importNormalizedStream(tenantId, {
      source: "import_powerreviews",
      fileHash: "stream-file-1",
      chunks: chunks(),
    });
    expect(report.counts).toMatchObject({ total: 9, created: 9, publishedOnImport: 9 });
    // Each chunk is pulled only after the previous one is written: nothing is buffered ahead.
    expect(seenBeforeChunk).toEqual([0, 3, 6]);

    // A replay under a new file hash (sync iterable this time) merges every row.
    const replay = await importer.importNormalizedStream(tenantId, {
      source: "import_powerreviews",
      fileHash: "stream-file-2",
      chunks: [[streamRow(1), streamRow(2)], [], [streamRow(9)]],
    });
    expect(replay.counts).toMatchObject({ total: 3, created: 0, merged: 3 });
    await expect(
      importer.importNormalizedStream(tenantId, {
        source: "import_powerreviews",
        fileHash: "stream-file-1",
        chunks: [[streamRow(1)]],
      }),
    ).rejects.toMatchObject({ code: "command_conflict" });
  });

  it("serves per-channel rotating syndication feeds, logs receipts, streams in pages, and isolates tenants under FORCE RLS", async () => {
    const { id: tenantId } = await w.tenant("syndicate.example.com");
    const { id: otherTenantId } = await w.tenant("other-syndicate.example.com");
    const reviewIds: string[] = [];
    for (const [i, rating] of [1, 5, 3].entries()) {
      const { reviewId } = await w.core.submitReview(
        tenantId,
        reviewInput({
          subject: { kind: "product", productId: `prod-syn-${i}` },
          content: { title: `Title ${i}`, body: `Body <${i}> & more`, rating },
        }),
      );
      await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-syn-${i}`);
      reviewIds.push(reviewId);
      w.clock.advance(1000);
    }
    const [lowStarId, spamId] = [reviewIds[0]!, reviewIds[1]!];

    const feeds = createSyndicationFeedService({ pool: w.pool, clock: w.clock });
    const { token: googleToken } = await feeds.rotateChannelToken(tenantId, "google_v2_4");
    const { token: retailToken1 } = await feeds.rotateChannelToken(tenantId, "retail_syndication");
    const { token: metaToken } = await feeds.rotateChannelToken(tenantId, "meta_commerce");
    const { token: tiktokToken } = await feeds.rotateChannelToken(tenantId, "tiktok_shop");
    await expect(feeds.rotateChannelToken(tenantId, "myspace" as never)).rejects.toMatchObject({
      code: "invalid_command",
    });

    const google = await feeds.generateFeedForToken(googleToken);
    expect(google).toMatchObject({
      channel: "google_v2_4",
      contentType: "application/xml; charset=utf-8",
    });
    expect(google!.body).toContain('<overall min="1" max="5">1</overall>');
    expect(google!.body).toContain("Body &lt;0&gt; &amp; more");

    // Machine 3: the Google export moved every entry to `sent`, so spam removal is reported.
    await w.decide(
      tenantId,
      spamId,
      {
        action: "unpublish",
        reason: "fake",
        evidence: { kind: "note", text: "Confirmed duplicate test account submission." },
      },
      lead,
      "unpub-syn-spam",
    );

    const googleAfterSpam = await feeds.generateFeedForToken(googleToken);
    expect(googleAfterSpam!.body).toContain("<is_spam>true</is_spam>");

    const retail = await feeds.generateFeedForToken(retailToken1);
    expect(retail!.channel).toBe("retail_syndication");
    expect(retail!.body).toContain('<syndication_feed version="1.0">');
    expect(retail!.body).toContain(`<review id="${lowStarId}">`);
    expect(retail!.body).toContain('<rating min="1" max="5">1</rating>');
    expect(retail!.body).not.toContain(spamId);

    const meta = await feeds.generateFeedForToken(metaToken);
    expect(meta!.contentType).toBe("application/json; charset=utf-8");
    const metaJson = JSON.parse(meta!.body) as { reviews: Array<{ rating: number }> };
    expect(metaJson.reviews.map((r) => r.rating)).toEqual([1, 3]);
    const tiktok = await feeds.generateFeedForToken(tiktokToken);
    const tiktokJson = JSON.parse(tiktok!.body) as { reviews: Array<{ review_id: string }> };
    expect(tiktokJson.reviews.map((r) => r.review_id)).toEqual([lowStarId, reviewIds[2]]);

    expect(await feeds.generateFeedForToken("sfeed_not-a-real-token")).toBeNull();

    // Rotating retail gives only the old retail token a 7-day grace; Google stays active.
    const { token: retailToken2 } = await feeds.rotateChannelToken(tenantId, "retail_syndication");
    w.clock.advance(6 * DAY);
    expect(await feeds.generateFeedForToken(retailToken1)).not.toBeNull();
    w.clock.advance(2 * DAY);
    expect(await feeds.generateFeedForToken(retailToken1)).toBeNull();
    expect((await feeds.generateFeedForToken(retailToken2))!.channel).toBe("retail_syndication");
    expect((await feeds.generateFeedForToken(googleToken))!.channel).toBe("google_v2_4");
    expect(await feeds.generateFeedForToken(metaToken)).not.toBeNull();

    const tokens = await w.pool.query<{ channel: string; active: boolean }>(
      `select channel, (expires_at is null) as active from feed_token
       where tenant_id = $1 order by created_at, channel`,
      [tenantId],
    );
    expect(
      tokens.rows
        .filter((t) => t.active)
        .map((t) => t.channel)
        .toSorted(),
    ).toEqual(["google_v2_4", "meta_commerce", "retail_syndication", "tiktok_shop"]);

    const receipts = await w.pool.query<{ channel: string; review_count: number }>(
      `select channel, review_count from syndication_export_log
       where tenant_id = $1 order by exported_at, id`,
      [tenantId],
    );
    expect(receipts.rows.length).toBe(9);
    expect(
      receipts.rows.filter((r) => r.channel === "google_v2_4").map((r) => r.review_count),
    ).toEqual([3, 3, 3]);
    expect(receipts.rows.find((r) => r.channel === "retail_syndication")!.review_count).toBe(2);

    // Streaming cursor seam: page size 1 still yields every review once, in order.
    const streamed: string[] = [];
    for await (const rec of feeds.streamPublishedReviews(tenantId, "google_v2_4", 1)) {
      streamed.push(`${rec.reviewId}:${rec.isSpam}`);
    }
    expect(streamed).toEqual([`${lowStarId}:false`, `${spamId}:true`, `${reviewIds[2]}:false`]);
    const streamedRetail: number[] = [];
    for await (const rec of feeds.streamPublishedReviews(tenantId, "retail_syndication", 2)) {
      streamedRetail.push(rec.rating);
    }
    expect(streamedRetail).toEqual([1, 3]);

    // Non-superuser role under FORCE ROW LEVEL SECURITY sees and writes only its own tenant.
    const client = await w.pool.connect();
    try {
      await client.query(`
        do $$
        begin
          if not exists (select 1 from pg_roles where rolname = 'reviews_syndication_rls_tester') then
            create role reviews_syndication_rls_tester nosuperuser nocreatedb nocreaterole nobypassrls;
          end if;
        end $$;
      `);
      await client.query("grant usage on schema public to reviews_syndication_rls_tester");
      await client.query(
        "grant select, insert, update, delete on syndication_export_log, feed_token to reviews_syndication_rls_tester",
      );
      await client.query("begin");
      await client.query("set local role reviews_syndication_rls_tester");
      await client.query("select set_config('app.workspace_id', $1, true)", [otherTenantId]);
      expect((await client.query("select * from syndication_export_log")).rows).toEqual([]);
      expect((await client.query("select * from feed_token")).rows).toEqual([]);
      await expect(
        client.query(
          `insert into syndication_export_log (tenant_id, channel, review_count, exported_at)
           values ($1, 'meta_commerce', 1, now())`,
          [tenantId],
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await client.query("rollback");

      await client.query("begin");
      await client.query("set local role reviews_syndication_rls_tester");
      await client.query("select set_config('app.workspace_id', $1, true)", [tenantId]);
      const own = await client.query<{ n: number }>(
        "select count(*)::int as n from syndication_export_log",
      );
      expect(own.rows[0]!.n).toBe(9);
      await client.query("rollback");
    } finally {
      client.release();
    }

    // Legacy Google feed service scopes rotation & lookup strictly to channel = 'google_v2_4'.
    const googleService = createGoogleFeedService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
    });
    expect(await googleService.generateFeedForToken(metaToken)).toBeNull();
    expect(await googleService.generateFeedForToken(retailToken2)).toBeNull();
    const { token: gLegacyToken } = await googleService.rotateToken(tenantId);
    expect(await googleService.generateFeedForToken(gLegacyToken)).toContain(
      "<version>2.4</version>",
    );
    w.clock.advance(8 * DAY);
    // Rotating via GoogleFeedService must NOT expire Meta or Retail tokens.
    expect(await feeds.generateFeedForToken(metaToken)).not.toBeNull();
    expect(await feeds.generateFeedForToken(retailToken2)).not.toBeNull();
  });
});
