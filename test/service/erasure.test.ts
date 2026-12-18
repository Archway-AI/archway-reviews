// §2.3 (`erased`), §2.5 and §9: erasure takes a review off the public at once, follows the removal
// outbox, and deletes text, media and identity only when the jobs are done. The row that is left
// is a tombstone.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPublicReads, type PublicReads } from "../../src/service/public-reads.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

describe("erasure", () => {
  let w: World;
  let reads: PublicReads;
  beforeAll(async () => {
    w = await createWorld();
    reads = createPublicReads(w.pool);
  });
  afterAll(() => w.close());

  const published = async (tenantId: string, extra: Parameters<typeof reviewInput>[0] = {}) => {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({ subject: { kind: "product", productId: "p-erase" }, ...extra }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, `e-${reviewId}`);
    return reviewId;
  };

  it("takes the review off the public at once and removes its rating from the average", async () => {
    const t = await w.tenant();
    const keep = await published(t.id, { content: { body: "keeper", rating: 5 } });
    const gone = await published(t.id, { content: { body: "goner", rating: 1 } });
    expect((await reads.productPage(t.id, "p-erase", {})).summary).toMatchObject({
      count: 2,
      average: 3,
    });

    await w.core.eraseReview(t.id, gone);
    expect(await reads.review(t.id, gone)).toBeNull();
    const page = await reads.productPage(t.id, "p-erase", {});
    expect(page.summary).toMatchObject({ count: 1, average: 5 });
    expect(page.reviews.map((r) => r.id)).toEqual([keep]);
    // Erasure is not a moderation decision: no reason code, no decision row.
    expect(
      Number(
        (
          await w.pool.query(
            "select count(*) n from decision where review_id = $1 and action <> 'publish'",
            [gone],
          )
        ).rows[0].n,
      ),
    ).toBe(0);
  });

  it("queues the host rewrite for a review that was published once, whatever state it is erased from", async () => {
    const t = await w.tenant();
    const eraseJobKinds = async () =>
      (await w.core.outbox(t.id, { open: true }))
        .filter((job) => job.cause === "erase")
        .map((job) => job.kind)
        .toSorted();
    const settle = async () =>
      w.core.markOutboxDone(
        t.id,
        (await w.core.outbox(t.id)).map((job) => job.id),
      );

    // Published, copied to the host, then unpublished: the host copy is still there.
    const unpublished = await published(t.id, { content: { body: "A mug review", rating: 4 } });
    await w.decide(
      t.id,
      unpublished,
      { action: "unpublish", reason: "confidential", evidence: { kind: "span", quote: "mug" } },
      lead,
      `u-${unpublished}`,
    );
    await settle();
    await w.core.eraseReview(t.id, unpublished);
    expect(await eraseJobKinds()).toEqual([
      "purge_cdn",
      "revalidate_storefront",
      "rewrite_widget_metafield",
      "sync_rating",
    ]);
    await settle();

    // Never published: nothing reached the host, so nothing is queued.
    const { reviewId: pending } = await w.core.submitReview(
      t.id,
      reviewInput({ subject: { kind: "product", productId: "p-erase" } }),
    );
    await w.core.eraseReview(t.id, pending);
    expect(await eraseJobKinds()).toEqual([]);
  });

  it("is terminal: nothing moves an erased review", async () => {
    const t = await w.tenant();
    const id = await published(t.id);
    await w.core.eraseReview(t.id, id);
    await expect(w.core.eraseReview(t.id, id)).rejects.toMatchObject({
      code: "illegal_transition",
    });
    await expect(
      w.core.submitRevision(t.id, id, { body: "back", rating: 5 }),
    ).rejects.toMatchObject({ code: "illegal_transition" });
  });

  it("queues the removal jobs, and finalizes only after they are done", async () => {
    const t = await w.tenant();
    const id = await published(t.id);
    await w.core.markOutboxDone(
      t.id,
      (await w.core.outbox(t.id)).map((j) => j.id),
    );
    await w.core.eraseReview(t.id, id);
    const open = await w.core.outbox(t.id, { open: true });
    expect(open.map((j) => j.cause)).toEqual(["erase", "erase", "erase", "erase"]);

    await expect(w.core.finalizeErasure(t.id, id)).rejects.toMatchObject({
      code: "erasure_jobs_pending",
    });
    await w.core.markOutboxDone(
      t.id,
      open.map((j) => j.id),
    );
    await w.core.finalizeErasure(t.id, id);
  });

  it("refuses to finalize a review that was not erased", async () => {
    const t = await w.tenant();
    const id = await published(t.id);
    await expect(w.core.finalizeErasure(t.id, id)).rejects.toMatchObject({ code: "not_erased" });
  });

  it("leaves a tombstone: id, product id and dates only", async () => {
    const t = await w.tenant();
    const id = await published(t.id, {
      content: { body: "Call Jo on +1 415 555 0100", rating: 2 },
      author: { customerId: "cust-5", displayName: "Jo", email: "jo@example.com" },
      order: { orderId: "order-5", lineItemId: "li-5" },
    });
    await w.pool.query(
      `insert into reply (tenant_id, review_id, shown_on_site, emailed, body, author_id, posted_at) values ($1, $2, true, false, 'thanks', 'p', now())`,
      [t.id, id],
    );
    await w.pool.query(
      `insert into review_media (tenant_id, review_id, kind, storage_key) values ($1, $2, 'image', 'k')`,
      [t.id, id],
    );
    await w.core.markOutboxDone(
      t.id,
      (await w.core.outbox(t.id)).map((j) => j.id),
    );
    await w.core.eraseReview(t.id, id);
    await w.core.markOutboxDone(
      t.id,
      (await w.core.outbox(t.id)).map((j) => j.id),
    );
    await w.core.finalizeErasure(t.id, id);

    const review = (await w.pool.query("select * from review where id = $1", [id])).rows[0];
    expect(review).toMatchObject({
      id,
      state: "erased",
      product_id: "p-erase",
      author_customer_id: null,
      author_display_name: null,
      author_email_hmac: null,
      author_email_key_id: null,
      order_id: null,
      line_item_id: null,
      variant_id: null,
      import_key: null,
    });
    expect(review.submitted_at).toBeInstanceOf(Date);
    expect(review.erased_at).toBeInstanceOf(Date);
    expect(review.scrubbed_at).toBeInstanceOf(Date);

    const revision = (
      await w.pool.query("select * from review_revision where review_id = $1", [id])
    ).rows[0];
    expect(revision).toMatchObject({ title: null, body: null, rating: null, body_hash: null });
    expect(
      (await w.pool.query("select span from screening_flag where review_id = $1", [id])).rows.every(
        (r) => r.span === null,
      ),
    ).toBe(true);
    expect(
      (
        await w.pool.query(
          "select evidence from decision where review_id = $1 and evidence is not null",
          [id],
        )
      ).rows,
    ).toEqual([]);
    expect((await w.pool.query("select 1 from reply where review_id = $1", [id])).rowCount).toBe(0);
    expect(
      (await w.pool.query("select 1 from review_media where review_id = $1", [id])).rowCount,
    ).toBe(0);
    // The audit log stays, so the decision history is consistent.
    expect((await w.pool.query("select 1 from decision where review_id = $1", [id])).rowCount).toBe(
      1,
    );
    const timelineJson = JSON.stringify(await w.core.auditTimeline(t.id, id));
    expect(timelineJson).not.toContain("415 555 0100");
    expect(timelineJson).not.toContain("Call Jo");
  });

  it("scrubs the quoted evidence of a decision on an erased review, though the log is append-only", async () => {
    const t = await w.tenant();
    const { reviewId } = await w.core.submitReview(
      t.id,
      reviewInput({ content: { body: "Private detail here", rating: 2 } }),
    );
    await w.decide(
      t.id,
      reviewId,
      {
        action: "reject",
        reason: "personal_info",
        evidence: { kind: "span", quote: "Private detail" },
      },
      lead,
      "ev-1",
    );
    await w.core.eraseReview(t.id, reviewId);
    await w.core.finalizeErasure(t.id, reviewId);
    const { rows } = await w.pool.query(
      "select evidence, reason_code from decision where review_id = $1",
      [reviewId],
    );
    expect(rows).toEqual([{ evidence: { kind: "erased" }, reason_code: "personal_info" }]);
    await expect(
      w.pool.query("update decision set evidence = null where review_id = $1", [reviewId]),
    ).rejects.toThrow(/append-only/);
  });

  it("erases every review of a customer, or of an email address in any case, and only in that tenant", async () => {
    const a = await w.tenant();
    const b = await w.tenant();
    const mine1 = await published(a.id, {
      author: { customerId: "cust-x", email: "Kim@Example.com" },
    });
    const mine2 = await published(a.id, {
      author: { customerId: "cust-x", email: "kim@example.com" },
    });
    const other = await published(a.id, {
      author: { customerId: "cust-y", email: "lee@example.com" },
    });
    const sameEmailOtherTenant = await published(b.id, {
      author: { customerId: "cust-x", email: "kim@example.com" },
    });

    expect((await w.core.eraseReviewsForEmail(a.id, "  KIM@example.com ")).toSorted()).toEqual(
      [mine1, mine2].toSorted(),
    );
    expect(await reads.review(a.id, mine1)).toBeNull();
    expect(await reads.review(a.id, other)).not.toBeNull();
    expect(await reads.review(b.id, sameEmailOtherTenant)).not.toBeNull();

    const byCustomer = await w.core.eraseReviewsForCustomer(a.id, "cust-y");
    expect(byCustomer).toEqual([other]);
    expect(await w.core.eraseReviewsForCustomer(a.id, "cust-y")).toEqual([]);
  });
});
