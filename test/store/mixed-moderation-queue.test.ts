import { loadavg } from "node:os";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdminModerationHandler } from "../../src/api/admin-moderation.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { type Db, withTenantTransaction } from "../../src/store/db.ts";
import { queueRows } from "../../src/store/reads.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, moderator, type World } from "../support/world.ts";

interface PlanNode {
  "Actual Rows": number;
  "Actual Loops": number;
  "Rows Removed by Filter"?: number;
  "Rows Removed by Join Filter"?: number;
  Plans?: PlanNode[];
}

// Include rejected pairs. A cold nested loop can return a small page after
// testing every attachment against every blob.
function visits(node: PlanNode): number {
  const work =
    node["Actual Rows"] +
    (node["Rows Removed by Filter"] ?? 0) +
    (node["Rows Removed by Join Filter"] ?? 0);
  return (
    work * node["Actual Loops"] + (node.Plans ?? []).reduce((sum, child) => sum + visits(child), 0)
  );
}

describe("mixed moderation queue", () => {
  let w: World;
  let app: Awaited<ReturnType<typeof reviewsAppPool>>;
  let core: ReturnType<typeof createReviewCore>;
  beforeAll(async () => {
    w = await createWorld();
    app = await reviewsAppPool(w.pool);
    core = createReviewCore({
      pool: app,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
    });
  });
  afterAll(async () => {
    await app.end();
    await w.close();
  });

  // Historical photos arrive in the opposite order to their review dates.
  async function seed(text: number, media: number, { history = 0, olderText = false } = {}) {
    const { id } = await w.tenant();
    await w.pool.query(
      `with created as (
         insert into review (tenant_id, subject_kind, product_id, source, collection_method,
           app_verification_status, verification_method, state, current_revision, published_revision, published_rating,
           submitted_at, created_at, updated_at)
         select $1, 'product', n::text, 'onsite', 'unsolicited', 'unverified', 'none',
           case when n > $3 then 'published' else 'pending' end::publication_state, 1,
           case when n > $3 then 1 end, case when n > $3 then 1 + n % 5 end,
           $2::timestamptz - (n + case when n <= $3 then $6::int else 0 end) * interval '1 minute', $2, $2
         from generate_series(1, $3::int + $4::int + $5::int) n
         returning tenant_id, id, product_id, submitted_at
       ), revisions as (
         insert into review_revision (tenant_id, review_id, n, body, body_hash, rating, submitted_at)
         select tenant_id, id, 1, 'Review ' || product_id, 'hash', 1 + product_id::int % 5, submitted_at
         from created
       ), photos as (
         insert into review_media (tenant_id, review_id, kind, storage_key, status, requires_media_approval)
         select tenant_id, id, 'image', id::text, 'pending', true
         from created where product_id::int between $3 + 1 and $3 + $4
         returning id, tenant_id, review_id, storage_key
       )
       insert into review_media_blob (tenant_id, media_id, storage_key, mime_type, byte_length, sha256, created_at)
       select p.tenant_id, p.id, p.storage_key, 'image/jpeg', 20, repeat('a', 64),
         $2::timestamptz - (1 + $3 + $4 - c.product_id::int) * interval '1 millisecond'
       from photos p join created c on p.review_id = c.id`,
      [id, w.clock.now(), text, media, history, olderText ? text + media : 0],
    );
    return id;
  }

  it("keeps newer text and the longest waiting media reachable among 201 reviews", async () => {
    const id = await seed(1, 200);
    const other = await seed(1, 1);
    const page = await core.moderationQueue(id, 200, true);
    expect(page).toHaveLength(200);
    expect(page[0]?.review.productId).toBe("1");
    expect(page[0]?.escalation).toEqual({ version: 0, escalated: false });
    expect(page[1]?.review.productId).toBe("2");
    expect(page[1]?.review.media?.[0]?.status).toBe("pending");
    expect(page.at(-1)?.review.productId).toBe("200");
    expect(JSON.stringify(page)).not.toMatch(/"rating"|storageKey|sha256/);
    expect(await core.moderationQueue(id, 2, true)).toEqual(page.slice(0, 2));
    const foreign = await core.moderationQueue(other);
    expect(foreign).toHaveLength(2);
    expect(foreign.every((item) => page.every((p) => p.review.id !== item.review.id))).toBe(true);

    // The queue uses a bounded fresh read, not an offset. Removing one item
    // brings the omitted photo into scope without skipping the next one.
    const photo = page[1]!.review;
    await core.moderateMedia(id, photo.id, photo.media![0]!.id, { action: "reject" }, moderator);
    const next = await core.moderationQueue(id);
    expect(next).toHaveLength(200);
    expect(next[0]?.review.id).toBe(page[0]?.review.id);
    expect(next[1]?.review.id).toBe(page[2]?.review.id);
    expect(next.at(-1)?.review.productId).toBe("201");
    expect(next.some((item) => item.review.id === photo.id)).toBe(false);
  });

  it("keeps photos reachable behind a full text backlog", async () => {
    const id = await seed(200, 2, { olderText: true });
    const page = await core.moderationQueue(id);
    expect(page.map((x) => x.review.productId).slice(0, 4)).toEqual(["200", "201", "199", "202"]);
  });

  it("shows a pending edit with media once, in text order", async () => {
    const id = await seed(0, 2);
    const edited = (await core.moderationQueue(id))[0]!.review.id;
    await core.submitRevision(id, edited, { rating: 2, body: "Updated words" });
    const mixed = await core.moderationQueue(id);
    expect(mixed.filter((item) => item.review.id === edited)).toHaveLength(1);
    expect(mixed.find((item) => item.review.id === edited)?.review.pending.body).toBe(
      "Updated words",
    );
    expect(mixed[1]?.review.productId).toBe("2");
  });

  it("bounds the work before and after updating planner statistics", async () => {
    const tenantId = await seed(500, 1500, { history: 8000 });
    for (const analyzed of [false, true]) {
      if (analyzed)
        await w.pool.query("analyze review, review_revision, review_media, review_media_blob");
      await withTenantTransaction(app, tenantId, async (db) => {
        const measured = {
          async query(sql: string, values: unknown[]) {
            const plan = await db.query(
              "explain (analyze, buffers, timing off, format json) " + sql,
              values,
            );
            const result = plan.rows[0]["QUERY PLAN"][0];
            const work = visits(result.Plan);
            console.info(
              JSON.stringify({
                analyzed,
                subjects: 10000,
                waiting: 2000,
                visits: work,
                executionMs: result["Execution Time"],
                sharedBuffers: result.Plan["Shared Hit Blocks"] + result.Plan["Shared Read Blocks"],
                tempWritten: result.Plan["Temp Written Blocks"],
              }),
            );
            // Leave room for scans and joins across all 10k reviews, but catch
            // the millions of row visits from repeated full attachment scans.
            expect(work).toBeLessThan(10000 * 40);
            return db.query(sql, values);
          },
        } as Pick<Db, "query">;
        const page = await queueRows(measured, tenantId, 200, true);
        expect(page).toHaveLength(200);
        expect(page.filter((x) => x.state === "pending")).toHaveLength(100);
        expect(new Set(page.map((x) => x.id)).size).toBe(200);
      });
    }
  });

  it.runIf(process.env.REVIEWS_MIXED_QUEUE_BENCHMARK === "1")(
    "times the team queue from authenticated request to parsed response",
    async () => {
      for (const subjects of [20, 1000, 10000]) {
        const text = subjects / 20;
        const tenantId = await seed(text, 3 * text, { history: subjects - 4 * text });
        await w.pool.query("analyze review, review_revision, review_media, review_media_blob");
        const handler = createAdminModerationHandler({
          pool: app,
          core,
          authenticate: async () => ({ tenantId, actor: moderator }),
          requests: { healthCard: () => Promise.reject(new Error("unused")) },
        });
        const expected = (await core.moderationQueue(tenantId, 200, true)).map(
          ({ review }) => review.id,
        );
        expect(expected.length).toBe(Math.min(200, 4 * text));
        const times: number[] = [];
        let cpuMs = 0;
        for (let i = -2; i < 100; i++) {
          const before = process.cpuUsage();
          const start = performance.now();
          const response = await handler(
            new Request("https://reviews.example.org/v1/admin/moderation/queue"),
          );
          const items = await response.json();
          const elapsed = performance.now() - start;
          const cpu = process.cpuUsage(before);
          expect(response.status).toBe(200);
          if (!Array.isArray(items)) throw new Error("Expected a moderation queue");
          expect(items.map((item) => item.review.id)).toEqual(expected);
          expect(JSON.stringify(items)).not.toMatch(/"rating"|storageKey|sha256/);
          if (i >= 0) {
            times.push(elapsed);
            cpuMs += (cpu.user + cpu.system) / 1000;
          }
        }
        console.info(
          JSON.stringify({
            subjects,
            waiting: 4 * text,
            returned: expected.length,
            load: loadavg(),
            times,
            cpuMs,
            peakRssKiB: process.resourceUsage().maxRSS,
          }),
        );
      }
    },
    120_000,
  );
});
