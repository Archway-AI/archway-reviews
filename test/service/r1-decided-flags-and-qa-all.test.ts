import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdminQaAndAiHandler } from "../../src/api/qa-and-ai.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createReviewCore, type ReviewCore } from "../../src/service/review-core.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { withRepeatableReadTenantTransaction } from "../../src/store/db.ts";
import { decidedReviewPage } from "../../src/store/decided-reviews.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, lead, MINUTE, moderator, reviewInput, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

describe("R1 decided-review flags come from the decided revision", () => {
  let w: World;
  let appPool: pg.Pool;
  let appCore: ReviewCore;
  let tenantId: string;

  beforeAll(async () => {
    w = await createWorld();
    appPool = await reviewsAppPool(w.pool);
    appCore = createReviewCore({ pool: appPool, clock: w.clock, keyring });
    tenantId = (await w.tenant("r1-flags.myshopify.com")).id;
  });
  afterAll(async () => {
    await appPool.end();
    await w.close();
  });

  const addFlag = (reviewId: string, revisionN: number, check: string, span: string) =>
    w.pool.query(
      `insert into screening_flag (tenant_id, review_id, revision_n, check_kind, span, status, created_at)
       values ($1, $2, $3, $4, $5, 'open', $6)`,
      [tenantId, reviewId, revisionN, check, span, w.clock.now()],
    );

  it("exposes the published revision's flags, never the pending edit's", async () => {
    w.clock.advance(MINUTE);
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        author: { customerId: "c-flag", displayName: "Fay", email: "fay@example.com" },
        order: { orderId: "o-flag", lineItemId: "li-flag" },
        content: { title: null, body: "Buy at cheap-deals.example now", rating: 4 },
      }),
    );
    await addFlag(reviewId, 1, "spam_links", "cheap-deals.example");
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, "flag-pub");
    w.clock.advance(MINUTE);
    await w.core.submitRevision(tenantId, reviewId, {
      body: "Edit with 555-0100 phone",
      rating: 1,
    });
    await addFlag(reviewId, 2, "personal_info", "555-0100");

    const single = await appCore.decidedReview(tenantId, reviewId);
    expect(single.revision.n).toBe(1);
    expect(single.flags.map((f) => [f.check, f.span, f.status])).toEqual([
      ["spam_links", "cheap-deals.example", "open"],
    ]);

    const listed = (await appCore.listDecidedReviews(tenantId)).items.find(
      (item) => item.id === reviewId,
    );
    expect(listed?.revisionN).toBe(1);
    expect(listed?.flags).toEqual(single.flags);
    expect(JSON.stringify(listed?.flags)).not.toContain("555-0100");
  });

  it("pairs each listed revision with its own flags when an edit is published mid-read", async () => {
    w.clock.advance(MINUTE);
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        author: { customerId: "c-race", displayName: "Rae", email: "rae@example.com" },
        order: { orderId: "o-race", lineItemId: "li-race" },
        content: { title: null, body: "Deals at race-one.example", rating: 4 },
      }),
    );
    await addFlag(reviewId, 1, "spam_links", "race-one.example");
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, "race-pub-1");
    w.clock.advance(MINUTE);
    await w.core.submitRevision(tenantId, reviewId, { body: "Call 555-0199", rating: 2 });
    await addFlag(reviewId, 2, "personal_info", "555-0199");

    let published = false;
    const racing = {
      query: async (text: string, values?: unknown[]) => {
        const result = await w.pool.query(text, values);
        if (!published && text.includes("limit $")) {
          published = true;
          await w.decide(tenantId, reviewId, { action: "publish" }, lead, "race-pub-2");
        }
        return result;
      },
    } as Parameters<typeof decidedReviewPage>[0];
    const page = await decidedReviewPage(racing, tenantId, { limit: 50, offset: 0 });
    const listed = page.items.find((item) => item.id === reviewId);
    expect(published).toBe(true);
    expect([listed?.revisionN, listed?.body]).toEqual([1, "Deals at race-one.example"]);
    expect(listed?.flags.map((f) => f.span)).toEqual(["race-one.example"]);
  });

  it("keeps the matching revision if an edit is published between selecting and loading its ID", async () => {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        order: { orderId: "o-filter", lineItemId: "li-filter" },
        content: { body: "Matching original", title: null, rating: 4 },
      }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, "filter-pub-1");
    await w.core.submitRevision(tenantId, reviewId, { body: "New today", rating: 2 });
    const filter = { search: "Matching original", limit: 10, offset: 0 };
    let published = false;
    const page = await withRepeatableReadTenantTransaction(appPool, tenantId, (db) =>
      decidedReviewPage(
        {
          async query(text: string, values?: unknown[]) {
            const result = await db.query(text, values);
            if (!published) {
              expect(result.rows[0].ids).toEqual([reviewId]);
              await w.decide(tenantId, reviewId, { action: "publish" }, lead, "filter-pub-2");
              published = true;
            }
            return result;
          },
        } as Parameters<typeof decidedReviewPage>[0],
        tenantId,
        filter,
      ),
    );
    expect(published).toBe(true);
    expect(page).toMatchObject({
      total: 1,
      items: [{ id: reviewId, revisionN: 1, body: "Matching original" }],
    });
    const fresh = await withRepeatableReadTenantTransaction(appPool, tenantId, (db) =>
      decidedReviewPage(db, tenantId, filter),
    );
    expect(fresh.total).toBe(0);
  });

  it("returns an empty list for a decided review without flags and keeps rejected flags", async () => {
    w.clock.advance(MINUTE);
    const clean = (
      await w.core.submitReview(
        tenantId,
        reviewInput({
          author: { customerId: "c-clean", displayName: "Cy", email: "cy@example.com" },
          order: { orderId: "o-clean", lineItemId: "li-clean" },
          content: { title: null, body: "Nice and plain", rating: 5 },
        }),
      )
    ).reviewId;
    await w.decide(tenantId, clean, { action: "publish" }, lead, "flag-clean");
    expect((await appCore.decidedReview(tenantId, clean)).flags).toEqual([]);

    w.clock.advance(MINUTE);
    const rejected = (
      await w.core.submitReview(
        tenantId,
        reviewInput({
          author: { customerId: "c-rej", displayName: "Ray", email: "ray@example.com" },
          order: { orderId: "o-rej", lineItemId: "li-rej" },
          content: { title: null, body: "Visit spam-site.example today", rating: 2 },
        }),
      )
    ).reviewId;
    await addFlag(rejected, 1, "spam_links", "spam-site.example");
    const [flag] = (await appCore.moderationItem(tenantId, rejected)).review.pending.flags;
    await w.decide(
      tenantId,
      rejected,
      {
        action: "reject",
        reason: "spam_or_advertising",
        evidence: { kind: "flag", flagId: flag!.id },
      },
      lead,
      "flag-rej",
    );
    const view = await appCore.decidedReview(tenantId, rejected);
    expect(view.flags.map((f) => f.id)).toEqual([flag!.id]);
  });
});

describe("R1 Q&A list supports state=all", () => {
  let w: World;
  let qa: ReturnType<typeof createQaAndAiService>;

  beforeAll(async () => {
    w = await createWorld();
    qa = createQaAndAiService({ pool: w.pool, keyring, clock: w.clock });
  });
  afterAll(() => w.close());

  const ask = (tenantId: string, n: number) =>
    qa.submitQuestion(tenantId, {
      productId: "prod-1",
      body: `Does it come in size ${n}?`,
      authorDisplayName: "Sam",
      email: `sam${n}@example.com`,
    });

  it("returns every tenant-visible state for all, and pending when state is omitted", async () => {
    const { id } = await w.tenant("r1-qa-all.myshopify.com");
    const other = await w.tenant("r1-qa-other.myshopify.com");
    const pending = await ask(id, 1);
    const published = await ask(id, 2);
    const hidden = await ask(id, 3);
    await ask(other.id, 4);
    await qa.moderateQuestion(id, published.id, "published", moderator);
    await qa.moderateQuestion(id, hidden.id, "hidden", moderator);

    const handle = createAdminQaAndAiHandler({
      qaAndAi: qa,
      authenticate: async () => ({ tenantId: id, actor: moderator }),
    });
    const get = async (query: string) => {
      const res = await handle(
        new Request(`https://reviews.example/v1/admin/qa/questions${query}`),
      );
      expect(res.status).toBe(200);
      return ((await res.json()) as { id: string }[]).map((q) => q.id).toSorted();
    };
    expect(await get("")).toEqual([pending.id]);
    expect(await get("?state=pending")).toEqual([pending.id]);
    expect(await get("?state=all")).toEqual([pending.id, published.id, hidden.id].toSorted());
    const bad = await handle(
      new Request("https://reviews.example/v1/admin/qa/questions?state=nonsense"),
    );
    expect(bad.status).toBe(400);
  });
});
