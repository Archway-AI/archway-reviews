// §2.5: a decision and its propagation jobs are written in one transaction. R6 consumes the
// outbox; R1 only records it. Machine 3 (feed) moves with the same decision.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const input = (productId = "p-1") =>
  reviewInput({
    subject: { kind: "product", productId },
    content: { body: "A mug review", rating: 3 },
  });

describe("outbox and feed state", () => {
  let w: World;
  let failNext = false;
  beforeAll(async () => {
    w = await createWorld({
      beforeCommit() {
        if (failNext) {
          failNext = false;
          throw new Error("crash before commit");
        }
      },
    });
  });
  afterAll(() => w.close());

  const quote = { kind: "span" as const, quote: "mug" };
  const feed = async (id: string) =>
    (
      await w.pool.query<{ state: string }>("select state from feed_entry where review_id = $1", [
        id,
      ])
    ).rows[0]?.state;

  it("writes the four jobs with the decision when a review is unpublished", async () => {
    const t = await w.tenant();
    const { reviewId } = await w.core.submitReview(t.id, input("p-77"));
    await w.core.decide(t.id, reviewId, { action: "publish" }, lead, "o-1");
    const unpublish = await w.core.decide(
      t.id,
      reviewId,
      { action: "unpublish", reason: "unrelated", evidence: quote },
      lead,
      "o-2",
    );

    const jobs = (await w.core.outbox(t.id)).filter((job) => job.cause === "unpublish");
    expect(jobs.map((job) => job.kind)).toEqual([
      "rewrite_widget_metafield",
      "sync_rating",
      "purge_cdn",
      "revalidate_storefront",
    ]);
    expect(
      jobs.every(
        (job) => job.reviewId === reviewId && job.productId === "p-77" && job.doneAt === null,
      ),
    ).toBe(true);
    expect(jobs[2]?.payload).toMatchObject({
      surrogateKeys: [`review:${reviewId}`, "product:p-77"],
      decisionId: unpublish.id,
    });
  });

  it("writes jobs for a publish and for the undo that publishes again, but none for a reject of a pending review", async () => {
    const t = await w.tenant();
    const rejected = (await w.core.submitReview(t.id, input())).reviewId;
    await w.core.decide(
      t.id,
      rejected,
      { action: "reject", reason: "unrelated", evidence: quote },
      lead,
      "o-3",
    );
    expect(await w.core.outbox(t.id)).toEqual([]);

    const pub = (await w.core.submitReview(t.id, input())).reviewId;
    await w.core.decide(t.id, pub, { action: "publish" }, lead, "o-4");
    const un = await w.core.decide(
      t.id,
      pub,
      { action: "unpublish", reason: "unrelated", evidence: quote },
      lead,
      "o-5",
    );
    await w.core.decide(t.id, pub, { action: "revert", decisionId: un.id }, lead, "o-6");
    expect(
      (await w.core.outbox(t.id)).filter((j) => j.kind === "sync_rating").map((j) => j.cause),
    ).toEqual(["publish", "unpublish", "revert"]);
  });

  it("writes only a CDN purge for a store review, which has no product", async () => {
    const t = await w.tenant();
    const { reviewId } = await w.core.submitReview(
      t.id,
      reviewInput({ subject: { kind: "store" } }),
    );
    await w.core.decide(t.id, reviewId, { action: "publish" }, lead, "o-7");
    expect((await w.core.outbox(t.id)).map((j) => j.kind)).toEqual(["purge_cdn"]);
  });

  it("leaves no decision, no state change, no feed change and no job when the commit never happens", async () => {
    const t = await w.tenant();
    const { reviewId } = await w.core.submitReview(t.id, input());
    await w.core.decide(t.id, reviewId, { action: "publish" }, lead, "o-8");
    await w.pool.query("update feed_entry set state = 'sent' where review_id = $1", [reviewId]);
    const jobsBefore = (await w.core.outbox(t.id)).length;

    failNext = true;
    await expect(
      w.core.decide(
        t.id,
        reviewId,
        { action: "unpublish", reason: "unrelated", evidence: quote },
        lead,
        "o-9",
      ),
    ).rejects.toThrow("crash before commit");

    expect(
      (await w.pool.query("select state from review where id = $1", [reviewId])).rows[0].state,
    ).toBe("published");
    expect(
      Number(
        (await w.pool.query("select count(*) n from decision where review_id = $1", [reviewId]))
          .rows[0].n,
      ),
    ).toBe(1);
    expect(await feed(reviewId)).toBe("sent");
    expect(await w.core.outbox(t.id)).toHaveLength(jobsBefore);

    // The same command id then succeeds, once.
    await w.core.decide(
      t.id,
      reviewId,
      { action: "unpublish", reason: "unrelated", evidence: quote },
      lead,
      "o-9",
    );
    expect(
      (await w.pool.query("select state from review where id = $1", [reviewId])).rows[0].state,
    ).toBe("unpublished");
  });

  it("moves the feed state with the decision: spam reasons and withdrawn reasons differ, and undo restores", async () => {
    const t = await w.tenant();
    const make = async (cid: string) => {
      const { reviewId } = await w.core.submitReview(t.id, input());
      await w.core.decide(t.id, reviewId, { action: "publish" }, lead, `${cid}-p`);
      await w.pool.query("update feed_entry set state = 'sent' where review_id = $1", [reviewId]);
      return reviewId;
    };
    const spam = await make("f1");
    const spamDecision = await w.core.decide(
      t.id,
      spam,
      { action: "unpublish", reason: "unrelated", evidence: quote },
      lead,
      "f1-u",
    );
    expect(await feed(spam)).toBe("sent_as_spam");

    const withdrawn = await make("f2");
    await w.core.decide(
      t.id,
      withdrawn,
      { action: "unpublish", reason: "confidential", evidence: quote },
      lead,
      "f2-u",
    );
    expect(await feed(withdrawn)).toBe("withdrawn");

    await w.core.decide(
      t.id,
      spam,
      { action: "revert", decisionId: spamDecision.id },
      lead,
      "f1-r",
    );
    expect(await feed(spam)).toBe("sent");
  });

  it("keeps a review that never reached a feed at not_sent, and has no feed row for a store review", async () => {
    const t = await w.tenant();
    const { reviewId } = await w.core.submitReview(t.id, input());
    await w.core.decide(t.id, reviewId, { action: "publish" }, lead, "n-1");
    await w.core.decide(
      t.id,
      reviewId,
      { action: "unpublish", reason: "confidential", evidence: quote },
      lead,
      "n-2",
    );
    expect(await feed(reviewId)).toBe("not_sent");
    const store = (await w.core.submitReview(t.id, reviewInput({ subject: { kind: "store" } })))
      .reviewId;
    expect(await feed(store)).toBeUndefined();
  });

  it("lets the consumer mark jobs done", async () => {
    const t = await w.tenant();
    const { reviewId } = await w.core.submitReview(t.id, input());
    await w.core.decide(t.id, reviewId, { action: "publish" }, lead, "d-1");
    const open = await w.core.outbox(t.id, { open: true });
    expect(open).toHaveLength(4);
    await w.core.markOutboxDone(
      t.id,
      open.map((j) => j.id),
    );
    expect(await w.core.outbox(t.id, { open: true })).toEqual([]);
  });
});
