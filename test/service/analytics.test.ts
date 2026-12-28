import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ReviewAnalytics } from "../../src/domain/analytics.ts";
import { createAnalyticsService } from "../../src/service/analytics.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const DAY_MS = 86_400_000;
const noOrders = { sent: 0, reviewed: 0, published: 0 };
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
      readonly productId?: string | null;
      readonly publish?: boolean;
      readonly source?: string;
    },
  ): Promise<string> {
    n += 1;
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject:
          options.productId === null
            ? { kind: "store" }
            : { kind: "product", productId: options.productId ?? "p-1" },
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

  async function requestReview(
    tenantId: string,
    orderId: string,
    productId: string | null,
    options: {
      writtenAt?: Date;
      publish?: boolean;
      source?: "request_email" | "onsite";
      method?: "signed_link" | "order_match";
    } = {},
  ) {
    const { method = "signed_link", ...overrides } = options;
    const id = await review(tenantId, {
      rating: 4,
      productId,
      source: "request_email",
      ...overrides,
    });
    await w.pool.query("update review set order_id=$2, verification_method=$3 where id=$1", [
      id,
      orderId,
      method,
    ]);
    return id;
  }

  async function receipt(
    tenantId: string,
    orderId: string,
    products: unknown,
    overrides: { record?: object; result?: object; step?: string; owner?: string } = {},
  ) {
    const step = overrides.step ?? "first";
    const { rows } = await w.pool.query<{ id: string }>(
      `update request set email_hmac='intact', provider_message_id=$4
       where tenant_id=$1 and order_id=$2 and step=$3 returning id`,
      [tenantId, orderId, step, orderId],
    );
    const record = {
      state: "completed",
      workspaceId: tenantId,
      deliveryId: orderId,
      provider: "resend",
      ...overrides.record,
      result: {
        ok: true,
        status: "sent",
        provider: "resend",
        deliveryId: orderId,
        providerMessageId: orderId,
        invitationAdapter: "resend",
        invitationProductIds: products,
        ...overrides.result,
      },
    };
    await w.pool.query(
      `insert into mail_send_idempotency (tenant_id, scoped_key, record, updated_at)
       values ($1, $2, $3, now())`,
      [overrides.owner ?? tenantId, `${tenantId}:reviews:${rows[0]!.id}:${step}`, record],
    );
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
    await requestReview(tenant, "a", "p1");
    await requestReview(tenant, "a", "p2");
    // Only the other store has a valid submission for each of these order IDs.
    await requestReview(tenant, "c", "p3");
    await requestReview(sibling, "d", "p4");
    await requestReview(tenant, "b", "future-submission");
    await requestReview(tenant, "e", "unconfirmed-first");
    const result = await read("30d", tenant);
    expect(result.requests).toEqual({ sent: 4, reviewed: 2, previousSent: 0 });
    expect(result.requestCohort).toEqual({
      measuredAt: now,
      delivered: 1,
      opened: 1,
      clicked: 2,
      bounced: 1,
      published: 1,
      routes: {
        email: noOrders,
        klaviyoEvent: noOrders,
        unclassified: { sent: 4, reviewed: 2, published: 1 },
      },
      products: [
        { productId: "p1", submitted: 1, published: 1 },
        { productId: "p2", submitted: 1, published: 1 },
      ],
      invitations: { coveredOrders: 0, products: [] },
      schedule: { due: 0, sent: 0, late: 0, skipped: 0, failed: 0, unconfirmed: 0 },
    });
    expect((await read("all", sibling)).requestCohort).toMatchObject({
      published: 0,
      products: [],
    });
  });

  it.each(["shopify", "commerce"] as const)(
    "counts signed product submissions by first send and current visibility on %s",
    async (host) => {
      const shopKey = host === "shopify" ? "products.myshopify.com" : "products.example.com";
      const { id } = await w.core.createTenant({ host, shopKey });
      const now = w.clock.now();
      const first = new Date(now.getTime() - DAY_MS);
      await w.pool.query(
        `insert into request (tenant_id, order_id, step, state, sent_at, submitted_at) values
           ($1,'one','first','submitted',$2,$2), ($1,'one','reminder','submitted',$3,$3),
           ($1,'two','first','submitted',$2,$3),
           ($1,'prior','first','sent',$4,null), ($1,'prior','reminder','submitted',$2,$3)`,
        [id, first, now, new Date(now.getTime() - 45 * DAY_MS)],
      );
      await receipt(id, "one", ["500", "zero"], {
        record: { provider: "ses_tenant" },
        result: { provider: "ses_tenant", invitationAdapter: "ses_tenant" },
      });
      await receipt(id, "one", ["shopify-500"], { step: "reminder" });
      await receipt(id, "two", ["500", "withdrawn", "erased", "zero"], {
        result: { invitationAdapter: "campaigns", status: "queued", providerMessageId: undefined },
      });
      await receipt(id, "prior", ["500"]);
      await requestReview(id, "one", "500", { writtenAt: first });
      await requestReview(id, "one", "shopify-500");
      await requestReview(id, "two", "500", { publish: false });
      await requestReview(id, "prior", "500");
      const withdrawn = await requestReview(id, "two", "withdrawn");
      await w.decide(
        id,
        withdrawn,
        { action: "unpublish", reason: "confidential", evidence: { kind: "span", quote: "tea" } },
        lead,
        "withdraw",
      );
      await w.core.eraseReview(id, await requestReview(id, "two", "erased"));
      await requestReview(id, "two", null);
      await requestReview(id, "two", "other-source", { source: "onsite" });
      await requestReview(id, "two", "other-proof", { method: "order_match" });
      await requestReview(id, "two", "early", { writtenAt: new Date(first.getTime() - 1) });
      await requestReview(id, "two", "future", { writtenAt: new Date(now.getTime() + 1) });

      const recent = await read("30d", id);
      expect(recent.requests).toEqual({ sent: 2, reviewed: 2, previousSent: 1 });
      expect(recent.requestCohort?.published).toBe(1);
      expect(recent.requestCohort?.routes).toEqual({
        email: { sent: 2, reviewed: 2, published: 1 },
        klaviyoEvent: noOrders,
        unclassified: noOrders,
      });
      expect(recent.requestCohort?.products).toEqual([
        { productId: "500", submitted: 2, published: 1 },
        { productId: "shopify-500", submitted: 1, published: 1 },
        { productId: "withdrawn", submitted: 1, published: 0 },
      ]);
      expect(recent.requestCohort?.invitations).toEqual({
        coveredOrders: 2,
        products: [
          { productId: "500", invited: 2, submitted: 2, published: 1 },
          { productId: "zero", invited: 2, submitted: 0, published: 0 },
          { productId: "erased", invited: 1, submitted: 0, published: 0 },
          { productId: "withdrawn", invited: 1, submitted: 1, published: 0 },
        ],
      });
      const all = await read("all", id);
      expect(all.requestCohort?.invitations?.coveredOrders).toBe(3);
      expect(all.requestCohort?.invitations?.products[0]).toEqual({
        productId: "500",
        invited: 3,
        submitted: 3,
        published: 2,
      });
      expect(all.requests).toEqual({ sent: 3, reviewed: 3, previousSent: null });
      expect(all.requestCohort?.published).toBe(2);
      expect(all.requestCohort?.products).toEqual([
        { productId: "500", submitted: 3, published: 2 },
        { productId: "shopify-500", submitted: 1, published: 1 },
        { productId: "withdrawn", submitted: 1, published: 0 },
      ]);
    },
  );

  it.each(["shopify", "commerce"] as const)(
    "partitions orders by first mail route, independent of reminders and SMS on %s",
    async (host) => {
      const shopKey = host === "shopify" ? "routes.myshopify.com" : "routes.example.com";
      const { id } = await w.core.createTenant({ host, shopKey });
      const now = w.clock.now();
      const since = new Date(now);
      since.setUTCHours(0, 0, 0, 0);
      since.setUTCDate(since.getUTCDate() - 29);
      await w.pool.query(
        `insert into request (tenant_id, order_id, step, state, sent_at, submitted_at) values
          ($1,'legacy','first','sent',$2,null), ($1,'legacy','reminder','submitted',$3,$3),
          ($1,'queued','first','sent',$3,null),
          ($1,'event','first','submitted',$3,$3), ($1,'event','reminder','submitted',$3,$3),
          ($1,'ambiguous','first','submitted',$3,$3), ($1,'sms','first','scheduled',$2,null),
          ($1,'before','first','sent',$4,null), ($1,'future','first','sent',$5,null)`,
        [id, since, now, new Date(+since - 1), new Date(+now + 1)],
      );
      const event = { invitationAdapter: "klaviyo_event" };
      await receipt(id, "legacy", undefined);
      await receipt(id, "legacy", undefined, { step: "reminder", result: event });
      await receipt(id, "queued", ["mug"], {
        result: { status: "queued", invitationAdapter: "campaigns", providerMessageId: undefined },
      });
      await receipt(id, "event", undefined, { result: event });
      await receipt(id, "event", ["mug"], { step: "reminder" });
      await receipt(id, "ambiguous", undefined, { result: { invitationAdapter: undefined } });
      await receipt(id, "before", undefined);
      await receipt(id, "future", undefined, { result: event });
      await w.pool.query(
        `insert into sms_send_idempotency
           (tenant_id, idempotency_key, phone_hmac, state, provider, provider_message_id, created_at)
         select $1, 'sms:' || k || ':first', repeat('0',64), 'sent', 'twilio', k, $2
         from unnest(array['legacy','event','sms']) as orders(k)`,
        [id, since],
      );
      await requestReview(id, "legacy", "mug", { publish: false });
      await requestReview(id, "event", "mug");
      await requestReview(id, "event", "cup");
      await requestReview(id, "ambiguous", "mug");
      const recent = await read("30d", id);
      expect(recent.requests).toMatchObject({ sent: 4, reviewed: 3 });
      expect(recent.requestCohort?.published).toBe(2);
      expect(recent.requestCohort?.routes).toEqual({
        email: { sent: 2, reviewed: 1, published: 0 },
        klaviyoEvent: { sent: 1, reviewed: 1, published: 1 },
        unclassified: { sent: 1, reviewed: 1, published: 1 },
      });
      expect(recent.requestCohort?.invitations?.coveredOrders).toBe(1);
      expect((await read("all", id)).requestCohort?.routes).toEqual({
        email: { sent: 3, reviewed: 1, published: 0 },
        klaviyoEvent: { sent: 1, reviewed: 1, published: 1 },
        unclassified: { sent: 1, reviewed: 1, published: 1 },
      });
    },
  );

  it("shows committed coverage during a concurrent receipt deletion and drops it after commit", async () => {
    const { id } = await w.tenant();
    await w.pool.query(
      `insert into request (tenant_id, order_id, step, state, sent_at)
       values ($1,'concurrent','first','sent',$2)`,
      [id, w.clock.now()],
    );
    await receipt(id, "concurrent", ["mug"]);
    const writer = await w.pool.connect();
    try {
      await writer.query("begin");
      const result = await writer.query("delete from mail_send_idempotency where tenant_id=$1", [
        id,
      ]);
      expect(result.rowCount).toBe(1);
      const during = (await read("30d", id)).requestCohort;
      expect(during?.routes?.email.sent).toBe(1);
      expect(during?.invitations).toEqual({
        coveredOrders: 1,
        products: [{ productId: "mug", invited: 1, submitted: 0, published: 0 }],
      });
      await writer.query("commit");
    } catch (error) {
      await writer.query("rollback");
      throw error;
    } finally {
      writer.release();
    }
    const after = (await read("30d", id)).requestCohort;
    expect(after?.routes?.unclassified.sent).toBe(1);
    expect(after?.invitations).toEqual({
      coveredOrders: 0,
      products: [],
    });
  });

  it("excludes incomplete, malformed, foreign, synthetic and unconfirmed invitation evidence", async () => {
    const { id } = await w.tenant();
    const { id: sibling } = await w.tenant();
    const cases: [unknown, Parameters<typeof receipt>[3]?][] = [
      [undefined],
      [null],
      [[]],
      ["mug"],
      [{ id: "mug" }],
      [["mug", "mug"]],
      [["mug", "bad key"]],
      [["mug", "x".repeat(129)]],
      [["mug", 123]],
      [["mug", null]],
      [["mug", "a", "b", "c", "d", "e", "f", "g"]],
      [["mug"], { owner: sibling }],
      [["mug"], { record: { workspaceId: sibling } }],
      [["mug"], { record: { state: "dispatching" } }],
      [["mug"], { record: { deliveryId: "other" } }],
      [["mug"], { record: { provider: "ses_tenant" } }],
      [["mug"], { result: { providerMessageId: "other" } }],
      [["mug"], { result: { providerMessageId: 16 } }],
      [["mug"], { result: { status: "suppressed" } }],
      [["mug"], { result: { ok: false } }],
      [["mug"], { result: { invitationAdapter: "klaviyo_event" } }],
      [["mug"], { result: { invitationAdapter: "ses_tenant" } }],
      [["mug"], { result: { invitationAdapter: null } }],
      [["mug"], { result: { invitationAdapter: "capture" } }],
      [undefined, { result: { invitationAdapter: "klaviyo_event", providerMessageId: null } }],
      [
        undefined,
        {
          record: { provider: "ses_tenant" },
          result: { provider: "ses_tenant", invitationAdapter: "klaviyo_event" },
        },
      ],
    ];
    await w.pool.query(
      `insert into request (tenant_id, order_id, step, state, sent_at)
       select $1::uuid, n::text, 'first'::request_step, 'sent'::request_state, $2::timestamptz
       from generate_series(0, $3::int - 1) n
       union all select $1, 'erased', 'first', 'sent', $2
       union all select $1, 'claim', 'first', 'scheduled', $2
       union all select $1, 'valid', 'first', 'sent', $2`,
      [id, w.clock.now(), cases.length],
    );
    for (const [index, [products, overrides]] of cases.entries())
      await receipt(id, String(index), products, overrides);
    await receipt(id, "claim", ["mug"]);
    await receipt(id, "erased", ["mug"]);
    await w.pool.query(
      "update request set email_hmac=null where tenant_id=$1 and order_id='erased'",
      [id],
    );
    await receipt(id, "valid", ["shopify-1", "a", "A", "B", "1", "Z", "0"]);
    const report = await read("30d", id);
    expect(report.requests.sent).toBe(cases.length + 2);
    // Only the legacy receipt with no selection property and the valid array qualify.
    expect(report.requestCohort?.routes).toEqual({
      email: { sent: 2, reviewed: 0, published: 0 },
      klaviyoEvent: noOrders,
      unclassified: { sent: cases.length, reviewed: 0, published: 0 },
    });
    expect(report.requestCohort?.invitations).toEqual({
      coveredOrders: 1,
      products: ["0", "1", "A", "B", "Z"].map((productId) => ({
        productId,
        invited: 1,
        submitted: 0,
        published: 0,
      })),
    });
  });

  it.each(["shopify", "commerce"] as const)(
    "keeps a published order with a legacy product key out of the product breakdown on %s",
    async (host) => {
      const shopKey = host === "shopify" ? "legacy.myshopify.com" : "legacy.example.com";
      const { id } = await w.core.createTenant({ host, shopKey });
      await w.pool.query(
        `insert into request (tenant_id, order_id, step, state, sent_at, submitted_at)
         values ($1,'legacy','first','submitted',$2,$2)`,
        [id, w.clock.now()],
      );
      const reviewId = await requestReview(id, "legacy", "old-sku");
      await w.pool.query("update review set product_id='old sku' where tenant_id=$1 and id=$2", [
        id,
        reviewId,
      ]);
      const report = await read("30d", id);
      expect(report.requests).toEqual({ sent: 1, reviewed: 1, previousSent: 0 });
      expect(report.requestCohort).toMatchObject({ published: 1, products: [] });
    },
  );

  it("breaks top-five ties by product ID bytes and counts published orders beyond the cutoff", async () => {
    const { id } = await w.tenant();
    await w.pool.query(
      `insert into request (tenant_id, order_id, step, state, sent_at, submitted_at) values
         ($1,'a','first','submitted',$2,$2), ($1,'b','first','submitted',$2,$2)`,
      [id, w.clock.now()],
    );
    for (const productId of ["a", "_", "Z", "A", "z"])
      await requestReview(id, "a", productId, { publish: false });
    await requestReview(id, "b", "z", { publish: false });
    await requestReview(id, "b", "x");
    const report = await read("30d", id);
    expect(report.requests).toEqual({ sent: 2, reviewed: 2, previousSent: 0 });
    expect(report.requestCohort?.published).toBe(1);
    expect(report.requestCohort?.products).toEqual([
      { productId: "z", submitted: 2, published: 0 },
      { productId: "A", submitted: 1, published: 0 },
      { productId: "Z", submitted: 1, published: 0 },
      { productId: "_", submitted: 1, published: 0 },
      { productId: "a", submitted: 1, published: 0 },
    ]);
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
    expect(report.requestCohort?.products).toEqual([]);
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
        requestCohort: {
          published: 0,
          products: [],
          routes: { email: noOrders, klaviyoEvent: noOrders, unclassified: noOrders },
        },
        undated: 0,
        sources: [],
        topProducts: [],
      });
    }
    await expect(read("30d", "nope")).rejects.toMatchObject({ code: "not_found" });
  });
});
