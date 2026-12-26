import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ReviewAnalytics } from "../../src/domain/analytics.ts";
import { createAnalyticsService } from "../../src/service/analytics.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const DAY_MS = 86_400_000;
const sum = (data: ReviewAnalytics) => data.timeline.reduce((all, slot) => all + slot.count, 0);

describe("review analytics through the RLS-bound app role", () => {
  let w: World;
  let appPool: pg.Pool;
  let shop: string;
  let empty: string;
  let read: (range: ReviewAnalytics["range"], tenantId?: string) => Promise<ReviewAnalytics>;
  let n = 0;

  async function review(
    tenantId: string,
    options: {
      readonly rating: number;
      readonly daysAgo?: number;
      readonly writtenAt?: Date;
      readonly productId?: string;
      readonly publish?: boolean;
      readonly source?: string;
    },
  ): Promise<string> {
    n += 1;
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId: options.productId ?? "p-1" },
        content: { title: null, body: `A cup of tea, number ${n}.`, rating: options.rating },
        author: { customerId: `c-${n}`, displayName: "Sam", email: `b${n}@example.com` },
        order: { orderId: `order-${n}`, lineItemId: `li-${n}` },
      }),
    );
    if (options.publish !== false)
      await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${reviewId}`);
    await w.pool.query(
      `update review set submitted_at = $2, source = coalesce($3::review_source, source) where id = $1`,
      [
        reviewId,
        options.writtenAt ?? new Date(w.clock.now().getTime() - (options.daysAgo ?? 0) * DAY_MS),
        options.source ?? null,
      ],
    );
    return reviewId;
  }

  beforeAll(async () => {
    w = await createWorld();
    appPool = await reviewsAppPool(w.pool);
    const service = createAnalyticsService({ pool: appPool, clock: w.clock });
    shop = (await w.tenant("analytics-a.myshopify.com")).id;
    empty = (await w.tenant("analytics-b.myshopify.com")).id;
    const other = (await w.tenant("analytics-c.myshopify.com")).id;
    read = (range, tenantId = shop) => service.analytics(tenantId, range);

    await review(shop, { rating: 5, daysAgo: 1 });
    await review(shop, { rating: 4, daysAgo: 1, productId: "p-2", source: "import_judgeme" });
    await review(shop, { rating: 5, daysAgo: 3, source: "import_judgeme" });
    await review(shop, { rating: 1, daysAgo: 2, publish: false });
    await review(shop, { rating: 2, daysAgo: 40 });
    await review(shop, { rating: 3, writtenAt: new Date(0), source: "import_judgeme" });
    const edited = await review(shop, { rating: 5, daysAgo: 4 });
    await w.core.submitRevision(shop, edited, { body: "It broke, sadly.", rating: 1 });
    const erased = await review(shop, { rating: 1, daysAgo: 1 });
    await w.core.eraseReview(shop, erased);
    await review(other, { rating: 1, daysAgo: 1 });
    await w.pool.query(
      `insert into product_name (tenant_id, product_id, name, named_at)
       values ($1, 'p-1', 'Mug', now()), ($2, 'p-1', 'Bowl', now()), ($2, 'p-2', 'Plate', now())`,
      [shop, other],
    );

    const daysAgo = (days: number) => new Date(w.clock.now().getTime() - days * DAY_MS);
    await w.pool.query(
      `insert into request (tenant_id, order_id, step, state, sent_at, submitted_at) values
         ($1, 'o-1', 'first', 'submitted', $2, $2), ($1, 'o-2', 'first', 'sent', $2, null),
         ($1, 'o-2', 'reminder', 'submitted', $2, $2), ($1, 'o-3', 'first', 'sent', $2, null),
         ($1, 'o-4', 'first', 'scheduled', null, null), ($1, 'o-5', 'first', 'sent', $3, null)`,
      [shop, daysAgo(5), daysAgo(45)],
    );
  });
  afterAll(async () => {
    await appPool.end();
    await w.close();
  });

  it("counts every review, but rates only what is published", async () => {
    const data = await read("30d");
    expect(data.received).toEqual({ count: 5, previous: 1 });
    expect(data.published).toEqual({
      count: 4,
      average: 4.75,
      previousAverage: 2,
      verified: expect.any(Number),
      stars: [0, 0, 0, 1, 3],
    });
    expect(data.overall).toEqual({ count: 6, average: 4 });
    expect(data.sources).toEqual([
      { source: "import_judgeme", count: 2, average: 4.5 },
      { source: expect.not.stringContaining("import"), count: 2, average: 5 },
    ]);
    expect(data.topProducts).toEqual([
      { productId: "p-1", productName: "Mug", count: 3, average: 5 },
      { productId: "p-2", productName: null, count: 1, average: 4 },
    ]);
  });

  it("counts a product once when older Okendo reviews hold another form of its ID", async () => {
    const { id: tenantId } = await w.tenant();
    await review(tenantId, { rating: 5, daysAgo: 1, productId: "500" });
    await review(tenantId, { rating: 2, daysAgo: 1, productId: "shopify-500" });
    await review(tenantId, { rating: 5, daysAgo: 1, productId: "shopify-500" });
    await review(tenantId, { rating: 3, daysAgo: 1, productId: "shopify-shirt" });
    await w.pool.query(
      `insert into product_name (tenant_id, product_id, name, named_at)
       values ($1, '500', 'Blue mug', now())`,
      [tenantId],
    );
    expect((await read("30d", tenantId)).topProducts).toEqual([
      { productId: "500", productName: "Blue mug", count: 3, average: 4 },
      { productId: "shopify-shirt", productName: null, count: 1, average: 3 },
    ]);
  });

  it("gives one column to every day, week and month, also to empty ones", async () => {
    const days = await read("30d");
    expect(days.timeline).toHaveLength(30);
    expect(days.timeline[0]?.startAt).toEqual(days.sinceAt);
    expect(sum(days)).toBe(5);
    const weeks = await read("90d");
    expect(weeks.unit).toBe("week");
    expect(sum(weeks)).toBe(6);
    const months = await read("12m");
    expect(months.timeline).toHaveLength(12);
    expect(sum(months)).toBe(6);
  });

  it("keeps reviews without a date out of the chart and says how many there are", async () => {
    const data = await read("all");
    expect(data).toMatchObject({ sinceAt: null, unit: "month", undated: 1 });
    expect(data.received).toEqual({ count: 7, previous: null });
    expect(sum(data)).toBe(6);
    expect(data.published.count).toBe(data.overall.count);
  });

  it("counts an order once, also when the reminder led to the review", async () => {
    expect((await read("30d")).requests).toEqual({ sent: 3, reviewed: 2, previousSent: 1 });
    expect((await read("all")).requests).toEqual({ sent: 4, reviewed: 2, previousSent: null });
  });

  it("compares with the same part of the range before, and leaves out what is dated after now", async () => {
    const tenant = (await w.tenant("analytics-edges.myshopify.com")).id;
    const now = w.clock.now().getTime();
    const hour = DAY_MS / 24;
    await review(tenant, { rating: 5, writtenAt: new Date(now + 2 * DAY_MS) });
    expect((await read("all", tenant)).timeline.length).toBeGreaterThan(0);
    await review(tenant, { rating: 4, writtenAt: new Date(now - 30 * DAY_MS - hour) });
    await review(tenant, { rating: 1, writtenAt: new Date(now - 30 * DAY_MS + 1) });
    const data = await read("30d", tenant);
    expect(data.received).toEqual({ count: 0, previous: 1 });
    expect(data.published).toMatchObject({ count: 0, previousAverage: 4 });
    expect(data.topProducts).toEqual([]);
    const all = await read("all", tenant);
    expect(sum(all)).toBe(all.received.count);
    const weeks = await read("90d", tenant);
    expect(weeks.timeline[0]?.startAt).toEqual(weeks.sinceAt);
  });

  it("follows the first send through reminders, excluding impossible event times and other stores", async () => {
    const tenant = (await w.tenant("requests.myshopify.com")).id;
    const sibling = (await w.tenant("other-requests.myshopify.com")).id;
    const now = w.clock.now();
    const first = new Date(now.getTime() - DAY_MS);
    const before = new Date(first.getTime() - 1);
    const future = new Date(now.getTime() + 1);
    await w.pool.query(
      `insert into request (tenant_id, order_id, step, state, sent_at, delivered_at, opened_at, clicked_at, submitted_at, bounced_at)
       values
         ($1,'a','first','sent',$3,$3,null,$5,null,null),
         ($1,'a','reminder','sent',$3,$3,null,null,null,null),
         ($1,'a','reminder_2','submitted',$4,$4,$4,$4,$4,null),
         ($1,'b','first','submitted',$3,$5,$6,$6,$6,null),
         ($1,'c','first','submitted',$3,null,null,null,$5,$4),
         ($1,'c','reminder','sent',$4,$3,$3,$3,null,null),
         ($1,'d','first','submitted',$3,null,null,$4,$4,null),
         ($1,'e','first','scheduled',$3,null,null,null,null,null),
         ($1,'e','reminder','sent',$4,$4,null,null,null,null),
         ($1,'b','reminder','scheduled',$3,$3,$3,$3,$3,null),
         ($1,'f','first','sent',$6,null,null,null,null,null),
         ($2,'c','first','submitted',$3,$4,$4,$4,$4,null)`,
      [tenant, sibling, first, now, before, future],
    );
    for (const [owner, orderId, productId] of [
      [tenant, "a", "p1"],
      [tenant, "a", "p2"],
      [sibling, "d", "p3"],
    ] as const) {
      const id = await review(owner, { rating: 4, productId, source: "request_email" });
      await w.pool.query(
        "update review set order_id=$2, verification_method='signed_link' where id=$1",
        [id, orderId],
      );
    }
    const result = await read("30d", tenant);
    expect(result.requests).toEqual({ sent: 4, reviewed: 2, previousSent: 0 });
    expect(result.requestCohort).toEqual({
      measuredAt: now,
      delivered: 1,
      opened: 1,
      clicked: 2,
      bounced: 1,
      published: 1,
      schedule: { due: 0, sent: 0, late: 0, skipped: 0, failed: 0, unconfirmed: 0 },
    });
    expect((await read("all", sibling)).requestCohort?.published).toBe(0);
  });

  it("separates requests due from sent orders, including failures and pending claims", async () => {
    const tenant = (await w.tenant("request-schedule.myshopify.com")).id;
    const now = w.clock.now();
    const due = new Date(now.getTime() - DAY_MS);
    await w.pool.query(
      `insert into request (tenant_id, order_id, step, state, scheduled_at, sent_at, exit_reason)
       values
         ($1,'a','first','sent',$2,$3,null),
         ($1,'a','reminder','scheduled',$3,null,null),
         ($1,'b','first','scheduled',$2,$3,null),
         ($1,'c','first','not_requested',$2,null,'send_failed'),
         ($1,'d','first','not_requested',$3,null,'suppressed'),
         ($1,'e','first','scheduled',$4,null,null),
         ($1,'f','first','not_requested',null,null,'no_email'),
         ($1,'g','first','sent',$5,$3,null),
         ($1,'h','first','bounced',$2,$2,null)`,
      [tenant, due, now, new Date(now.getTime() + 1), new Date(now.getTime() - 45 * DAY_MS)],
    );
    const report = await read("30d", tenant);
    expect(report.requests.sent).toBe(3);
    expect(report.requestCohort?.schedule).toEqual({
      due: 5,
      sent: 2,
      skipped: 1,
      failed: 1,
      unconfirmed: 1,
      late: 1,
    });
    expect((await read("all", tenant)).requestCohort?.schedule).toMatchObject({
      due: 6,
      sent: 3,
      late: 2,
    });
  });

  it("answers for a store without a review or a request", async () => {
    for (const range of ["30d", "all"] as const) {
      expect(await read(range, empty)).toMatchObject({
        received: { count: 0 },
        published: { count: 0, average: null, verified: 0, stars: [0, 0, 0, 0, 0] },
        overall: { count: 0, average: null },
        requests: { sent: 0, reviewed: 0 },
        undated: 0,
        sources: [],
        topProducts: [],
      });
    }
    await expect(read("30d", "nope")).rejects.toMatchObject({ code: "not_found" });
  });
});
