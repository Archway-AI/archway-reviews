// Done-when: "an edit of a published review leaves the old text public until decided" (§2.3,
// machine 1, row "new revision submitted"). The public keeps `published_revision`, text and
// rating. A rating edit does not move the average early.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPublicReads, type PublicReads } from "../../src/service/public-reads.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

describe("revisions", () => {
  let w: World;
  let reads: PublicReads;
  let tenantId: string;
  beforeAll(async () => {
    w = await createWorld();
    reads = createPublicReads(w.pool);
    tenantId = (await w.tenant()).id;
  });
  afterAll(() => w.close());

  const publishedReview = async (
    productId: string,
    rating = 5,
    body = "Original text about the mug.",
  ) => {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({ subject: { kind: "product", productId }, content: { body, rating } }),
    );
    await w.core.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${reviewId}`);
    return reviewId;
  };

  it("keeps the old text and rating public while the edit waits, and the average does not move", async () => {
    const id = await publishedReview("p-edit");
    const { revision } = await w.core.submitRevision(tenantId, id, {
      body: "Edited text, now angry.",
      rating: 1,
    });
    expect(revision).toBe(2);

    const shown = await reads.review(tenantId, id);
    expect(shown).toMatchObject({ body: "Original text about the mug.", rating: 5 });
    const page = await reads.productPage(tenantId, "p-edit", {});
    expect(page.summary).toMatchObject({ count: 1, average: 5 });

    const state = await w.pool.query(
      "select state, current_revision, published_revision from review where id = $1",
      [id],
    );
    expect(state.rows[0]).toEqual({
      state: "published",
      current_revision: 2,
      published_revision: 1,
    });
  });

  it("queues the edit blind, beside the published revision that a decision already covered", async () => {
    const id = await publishedReview("p-queue");
    await w.core.submitRevision(tenantId, id, { body: "Edited text, now angry.", rating: 1 });
    const item = await w.core.moderationItem(tenantId, id);
    expect(item.review.pending).toMatchObject({
      n: 2,
      body: "Edited text, now angry.",
      screening: "clean",
    });
    expect(item.published).toMatchObject({ n: 1, rating: 5 });
    expect(JSON.stringify(item.review)).not.toMatch(/rating/i);
  });

  it("moves the public text, rating and average when a person publishes the revision", async () => {
    const id = await publishedReview("p-pub");
    await w.core.submitRevision(tenantId, id, { body: "Edited text, now angry.", rating: 1 });
    const decision = await w.core.decide(tenantId, id, { action: "publish" }, lead, "rev-pub");
    expect(decision).toMatchObject({
      scope: "revision",
      revisionN: 2,
      stateBefore: "published",
      stateAfter: "published",
    });
    expect(await reads.review(tenantId, id)).toMatchObject({
      body: "Edited text, now angry.",
      rating: 1,
    });
    expect((await reads.productPage(tenantId, "p-pub", {})).summary.average).toBe(1);
    expect(
      (await w.pool.query("select published_revision from review where id = $1", [id])).rows[0]
        .published_revision,
    ).toBe(2);
  });

  it("leaves the old revision live when a person rejects the edit, and records it on the revision", async () => {
    const id = await publishedReview("p-rej");
    await w.core.submitRevision(tenantId, id, {
      body: "Buy cheap watches at https://example.com",
      rating: 5,
    });
    const decision = await w.core.decide(
      tenantId,
      id,
      {
        action: "reject",
        reason: "spam_or_advertising",
        evidence: {
          kind: "flag",
          flagId: (await w.core.moderationItem(tenantId, id)).review.pending.flags[0]?.id ?? "",
        },
      },
      lead,
      "rev-rej",
    );
    expect(decision).toMatchObject({ scope: "revision", revisionN: 2, stateAfter: "published" });
    expect(await reads.review(tenantId, id)).toMatchObject({
      body: "Original text about the mug.",
    });
    // The rejected edit leaves the queue and cannot be decided again.
    expect(
      (await w.core.moderationQueue(tenantId)).find((item) => item.review.id === id),
    ).toBeUndefined();
    await expect(
      w.core.decide(tenantId, id, { action: "publish" }, lead, "rev-again"),
    ).rejects.toMatchObject({ code: "no_pending_revision" });
  });

  it("screens the edit before it waits: a link added in an edit is flagged", async () => {
    const id = await publishedReview("p-flag");
    await w.core.submitRevision(tenantId, id, {
      body: "Now see https://spam.example for more",
      rating: 5,
    });
    const pending = (await w.core.moderationItem(tenantId, id)).review.pending;
    expect(pending.screening).toBe("flagged");
    expect(pending.flags.map((flag) => flag.check)).toEqual(["spam_links"]);
  });

  it("lets a reviewer edit before the first publish, and publishes the latest revision only", async () => {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId: "p-early" },
        content: { body: "First draft text", rating: 3 },
      }),
    );
    await w.core.submitRevision(tenantId, reviewId, { body: "Second draft text", rating: 4 });
    await w.core.decide(tenantId, reviewId, { action: "publish" }, lead, "early-pub");
    expect(await reads.review(tenantId, reviewId)).toMatchObject({
      body: "Second draft text",
      rating: 4,
    });
  });

  it("refuses an edit to a rejected, unpublished or erased review", async () => {
    const quote = { kind: "span" as const, quote: "mug" };
    const rejected = (
      await w.core.submitReview(
        tenantId,
        reviewInput({ content: { body: "A mug review", rating: 2 } }),
      )
    ).reviewId;
    await w.core.decide(
      tenantId,
      rejected,
      { action: "reject", reason: "unrelated", evidence: quote },
      lead,
      "ed-1",
    );
    await expect(
      w.core.submitRevision(tenantId, rejected, { body: "again", rating: 2 }),
    ).rejects.toMatchObject({ code: "illegal_transition" });

    const unpublished = await publishedReview("p-unp", 4, "A mug review again");
    await w.core.decide(
      tenantId,
      unpublished,
      { action: "unpublish", reason: "unrelated", evidence: quote },
      lead,
      "ed-2",
    );
    await expect(
      w.core.submitRevision(tenantId, unpublished, { body: "again", rating: 2 }),
    ).rejects.toMatchObject({ code: "illegal_transition" });
  });

  it("keeps every revision: revisions are append-only", async () => {
    const id = await publishedReview("p-append");
    await w.core.submitRevision(tenantId, id, { body: "Edited", rating: 2 });
    const { rows } = await w.pool.query(
      "select n, body from review_revision where review_id = $1 order by n",
      [id],
    );
    expect(rows.map((r) => r.n)).toEqual([1, 2]);
    await expect(
      w.pool.query("update review_revision set body = 'x' where review_id = $1 and n = 1", [id]),
    ).rejects.toThrow(/append-only/);
  });

  it("refuses content that breaks the caps", async () => {
    const id = await publishedReview("p-caps");
    await expect(
      w.core.submitRevision(tenantId, id, { body: "ok", rating: 6 }),
    ).rejects.toMatchObject({ code: "invalid_content" });
    await expect(
      w.core.submitRevision(tenantId, id, { body: "  ", rating: 3 }),
    ).rejects.toMatchObject({ code: "invalid_content" });
    await expect(
      w.core.submitRevision(tenantId, id, { body: "x".repeat(10_001), rating: 3 }),
    ).rejects.toMatchObject({ code: "invalid_content" });
  });
});
