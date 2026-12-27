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

function profile(
  db: Db,
  fixture: {
    subjects: number;
    waiting: number;
    analyzed: boolean;
    phase?: string;
  },
) {
  return {
    async query(sql: string, values: unknown[]) {
      const plan = await db.query(
        "explain (analyze, buffers, timing off, format json) " + sql,
        values,
      );
      const result = plan.rows[0]["QUERY PLAN"][0];
      const work = visits(result.Plan);
      console.info(
        JSON.stringify({
          ...fixture,
          visits: work,
          executionMs: result["Execution Time"],
          sharedBuffers: result.Plan["Shared Hit Blocks"] + result.Plan["Shared Read Blocks"],
          tempWritten: result.Plan["Temp Written Blocks"],
        }),
      );
      // Leave room for scans and joins, but catch repeated full attachment scans.
      expect(work).toBeLessThan(Math.max(100000, fixture.subjects * 40));
      return db.query(sql, values);
    },
  } as Pick<Db, "query">;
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

  // Each new subject can hold a transaction-scoped lock. Bound the fixture
  // writes independently of the history size, including the final partial batch.
  function* batches(count: number, start = 1) {
    for (let first = start; first < start + count; first += 1000)
      yield [first, Math.min(first + 999, start + count - 1)] as const;
  }
  // Historical photos arrive in the opposite order to their review dates.
  async function seed(text: number, media: number, { history = 0, olderText = false } = {}) {
    const { id } = await w.tenant();
    for (const [first, last] of batches(text + media + history)) {
      await w.pool.query(
        `with created as (
         insert into review (tenant_id, subject_kind, product_id, source, collection_method,
           app_verification_status, verification_method, state, current_revision, published_revision, published_rating,
           submitted_at, created_at, updated_at)
         select $1, 'product', n::text, 'onsite', 'unsolicited', 'unverified', 'none',
           case when n > $3 then 'published' else 'pending' end::publication_state, 1,
           case when n > $3 then 1 end, case when n > $3 then 1 + n % 5 end,
           $2::timestamptz - (n + case when n <= $3 then $6::int else 0 end) * interval '1 minute', $2, $2
         from generate_series($5::int, $7::int) n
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
        [id, w.clock.now(), text, media, first, olderText ? text + media : 0, last],
      );
    }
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
    const original = await core.moderationQueue(id);
    expect(original.map((item) => item.review.productId)).toEqual(["1", "2"]);
    expect(await core.moderationQueue(id, 1)).toEqual(original.slice(0, 1));
    const edited = original[1]!.review.id;
    await core.submitRevision(id, edited, { rating: 2, body: "Updated words" });
    const mixed = await core.moderationQueue(id);
    expect(mixed.map((item) => item.review.id)).toEqual([edited, original[0]!.review.id]);
    expect(mixed[0]?.review.pending.body).toBe("Updated words");
    expect(await core.moderationQueue(id, 1)).toEqual(mixed.slice(0, 1));
  });

  it("falls back to the review date only if every pending attachment lacks a blob", async () => {
    const id = await seed(0, 2, { history: 1 });
    await w.pool.query(
      `insert into review_media (tenant_id,review_id,kind,storage_key,status,requires_media_approval)
       select tenant_id, id, 'image', 'missing/' || id, 'pending', true
       from review where tenant_id=$1 and product_id in ('2','3')`,
      [id],
    );
    const page = await core.moderationQueue(id);
    expect(page.map((item) => item.review.productId)).toEqual(["3", "1", "2"]);
    expect(page[2]?.review.media).toHaveLength(2);
  });

  it("bounds the work before and after updating planner statistics", async () => {
    const tenantId = await seed(500, 1500, { history: 8000 });
    for (const analyzed of [false, true]) {
      if (analyzed)
        await w.pool.query("analyze review, review_revision, review_media, review_media_blob");
      await withTenantTransaction(app, tenantId, async (db) => {
        const measured = profile(db, { analyzed, subjects: 10000, waiting: 2000 });
        const page = await queueRows(measured, tenantId, 200, true);
        expect(page).toHaveLength(200);
        expect(page.filter((x) => x.state === "pending")).toHaveLength(100);
        expect(new Set(page.map((x) => x.id)).size).toBe(200);
      });
    }
  });

  // Keep the first 401 reviews fixed. Only the history after them changes.
  // The small fixture exercises exactly the same phases in ordinary CI.
  it.each(process.env.REVIEWS_MIXED_QUEUE_HISTORY === "1" ? [101, 100001] : [101])(
    "separates %i historical photos from active uploads and rejected edits",
    async (history) => {
      const tenantId = await seed(200, 201, { history });
      const subjects = history + 401;
      const params = [tenantId, w.clock.now()];
      const server = await app.query<{ version: number; role: string }>(
        "select current_setting('server_version_num')::int as version, current_user as role",
      );
      expect(server.rows[0]?.version).toBeGreaterThanOrEqual(180000);
      expect(server.rows[0]?.role).toBe("reviews_app");

      async function check(phase: string, newUploads = false) {
        const waiting = 401 + (newUploads ? history : 0);
        await w.pool.query(
          "analyze review, review_revision, review_media, review_media_blob, decision",
        );
        const firstMedia = newUploads ? 402 : 201;
        const expected = Array.from({ length: 100 }, (_, i) => [
          String(200 - i),
          String(firstMedia + i),
        ]).flat();
        await withTenantTransaction(app, tenantId, async (db) => {
          const rows = await queueRows(
            profile(db, { phase, subjects, waiting, analyzed: true }),
            tenantId,
            200,
            true,
          );
          expect(rows.map((r) => r.productId)).toEqual(expected);
          expect(rows.every((r) => r.revisionN === 1 && r.body === "Review " + r.productId)).toBe(
            true,
          );
          const photos = rows.filter((row) => row.state === "published");
          expect(photos).toHaveLength(100);
          expect(
            photos.every((row) => row.media.filter((m) => m.status === "pending").length === 1),
          ).toBe(true);
          if (newUploads) {
            expect(
              photos.filter((row) => row.media.some((m) => m.status === "rejected")),
            ).toHaveLength(20);
            expect(
              photos.filter((row) => row.media.some((m) => m.status === "published")),
            ).toHaveLength(80);
          }
        });
        const times = [];
        for (let trial = 0; trial < (history > 101 ? 5 : 1); trial++) {
          const start = performance.now();
          const page = await core.moderationQueue(tenantId, 200, true);
          times.push(performance.now() - start);
          expect(page.map((item) => item.review.productId)).toEqual(expected);
          expect(JSON.stringify(page)).not.toMatch(/"rating"|storageKey|sha256|Rejected edit/);
        }
        console.info(
          JSON.stringify({ phase, history, waiting, ...server.rows[0], times, load: loadavg() }),
        );
      }

      async function addPhotos(pending: boolean) {
        for (const [first, last] of batches(history, 402)) {
          const inserted = await w.pool.query(
            `with media as (
             insert into review_media (tenant_id, review_id, kind, storage_key, status, requires_media_approval)
             select tenant_id, id, 'image',
               (case when $3 then 'fresh/' else 'old/' end) || id,
               (case when $3 then 'pending' when product_id::int % 5 = 0 then 'rejected' else 'published' end)::media_status,
               $3
             from review where tenant_id=$1 and product_id::int between $4 and $5
             returning tenant_id, review_id, id, storage_key
           )
           insert into review_media_blob (tenant_id, media_id, storage_key, mime_type, byte_length, sha256, created_at)
           select m.tenant_id, m.id, m.storage_key, 'image/jpeg', 20480,
             encode(sha256(convert_to(m.storage_key,'UTF8')), 'hex'),
             case when $3 then $2::timestamptz - interval '1 second' + r.product_id::int * interval '1 microsecond'
               else r.submitted_at + interval '1 minute' end
           from media m join review r on r.tenant_id = m.tenant_id and r.id = m.review_id`,
            [...params, pending, first, last],
          );
          expect(inserted.rowCount).toBe(last - first + 1);
        }
      }

      await check("reviews");
      await addPhotos(false);
      await check("settled");
      let rejectedCount = 0;
      for (const [first, last] of batches(history, 402)) {
        const rejected = await w.pool.query(
          `with edited as (
           update review set current_revision = 2, edited_at=submitted_at + interval '2 minutes'
           where tenant_id=$1 and product_id::int between $2 and $3 and product_id::int % 10 = 2
           returning tenant_id,id,edited_at
         ), drafts as (
           insert into review_revision (tenant_id, review_id, n, body, body_hash, rating, submitted_at)
           select tenant_id, id, 2, 'Rejected edit', 'edit', 1, edited_at from edited
           returning tenant_id,review_id,submitted_at
         )
         insert into decision (tenant_id,review_id,revision_n,scope,action,reason_code,evidence,
           actor_kind,actor_id,actor_role,state_before,state_after,command_id,at)
         select tenant_id,review_id,2,'revision','reject','unrelated','{"kind":"span","quote":"edit"}',
           'person','fixture','moderator','published','published','reject/' || review_id,
           submitted_at + interval '1 minute' from drafts`,
          [tenantId, first, last],
        );
        rejectedCount += rejected.rowCount ?? 0;
      }
      expect(rejectedCount).toBe(Math.ceil(history / 10));
      await check("rejected edits");
      await addPhotos(true);
      await check("pending uploads", true);
    },
    600_000,
  );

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
