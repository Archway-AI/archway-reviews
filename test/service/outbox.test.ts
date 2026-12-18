// §2.5: a decision and its propagation jobs are written in one transaction. R6 consumes the
// outbox; R1 only records it. Machine 3 (feed) moves with the same decision.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRatingSyncService } from "../../src/service/rating-sync.ts";
import { DEFAULT_OUTBOX_LIST_LIMIT } from "../../src/store/outbox.ts";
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
    await w.decide(t.id, reviewId, { action: "publish" }, lead, "o-1");
    const unpublish = await w.decide(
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
    await w.decide(
      t.id,
      rejected,
      { action: "reject", reason: "unrelated", evidence: quote },
      lead,
      "o-3",
    );
    expect(await w.core.outbox(t.id)).toEqual([]);

    const pub = (await w.core.submitReview(t.id, input())).reviewId;
    await w.decide(t.id, pub, { action: "publish" }, lead, "o-4");
    const un = await w.decide(
      t.id,
      pub,
      { action: "unpublish", reason: "unrelated", evidence: quote },
      lead,
      "o-5",
    );
    await w.decide(t.id, pub, { action: "revert", decisionId: un.id }, lead, "o-6");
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
    await w.decide(t.id, reviewId, { action: "publish" }, lead, "o-7");
    expect((await w.core.outbox(t.id)).map((j) => j.kind)).toEqual(["purge_cdn"]);
  });

  it("leaves no decision, no state change, no feed change and no job when the commit never happens", async () => {
    const t = await w.tenant();
    const { reviewId } = await w.core.submitReview(t.id, input());
    await w.decide(t.id, reviewId, { action: "publish" }, lead, "o-8");
    await w.pool.query("update feed_entry set state = 'sent' where review_id = $1", [reviewId]);
    const jobsBefore = (await w.core.outbox(t.id)).length;

    failNext = true;
    await expect(
      w.decide(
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
    await w.decide(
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
      await w.decide(t.id, reviewId, { action: "publish" }, lead, `${cid}-p`);
      await w.pool.query("update feed_entry set state = 'sent' where review_id = $1", [reviewId]);
      return reviewId;
    };
    const spam = await make("f1");
    const spamDecision = await w.decide(
      t.id,
      spam,
      { action: "unpublish", reason: "unrelated", evidence: quote },
      lead,
      "f1-u",
    );
    expect(await feed(spam)).toBe("sent_as_spam");

    const withdrawn = await make("f2");
    await w.decide(
      t.id,
      withdrawn,
      { action: "unpublish", reason: "confidential", evidence: quote },
      lead,
      "f2-u",
    );
    expect(await feed(withdrawn)).toBe("withdrawn");

    await w.decide(t.id, spam, { action: "revert", decisionId: spamDecision.id }, lead, "f1-r");
    expect(await feed(spam)).toBe("sent");
  });

  it("keeps a review that never reached a feed at not_sent, and has no feed row for a store review", async () => {
    const t = await w.tenant();
    const { reviewId } = await w.core.submitReview(t.id, input());
    await w.decide(t.id, reviewId, { action: "publish" }, lead, "n-1");
    await w.decide(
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
    await w.decide(t.id, reviewId, { action: "publish" }, lead, "d-1");
    const open = await w.core.outbox(t.id, { open: true });
    expect(open).toHaveLength(4);
    await w.core.markOutboxDone(
      t.id,
      open.map((j) => j.id),
    );
    expect(await w.core.outbox(t.id, { open: true })).toEqual([]);
  });

  it("reads the outbox in bounded pages and still drains a backlog larger than one page", async () => {
    const t = await w.tenant();
    const { reviewId } = await w.core.submitReview(t.id, input("p-backlog"));
    await w.decide(t.id, reviewId, { action: "publish" }, lead, "b-1");
    await w.pool.query(
      `insert into outbox (tenant_id, review_id, kind, product_id, cause, payload, created_at)
       select $1, $2, 'purge_cdn', 'p-backlog', 'publish',
         jsonb_build_object('surrogateKeys', jsonb_build_array('review:' || n)), $3
       from generate_series(1, 700) n`,
      [t.id, reviewId, w.clock.now()],
    );

    const firstPage = await w.core.outbox(t.id, { open: true });
    expect(firstPage).toHaveLength(DEFAULT_OUTBOX_LIST_LIMIT);
    const two = await w.core.outbox(t.id, { open: true, limit: 2 });
    expect(two.map((job) => job.id)).toEqual(firstPage.slice(0, 2).map((job) => job.id));
    const rest = await w.core.outbox(t.id, { open: true, afterId: firstPage.at(-1)!.id });
    expect(rest).toHaveLength(704 - DEFAULT_OUTBOX_LIST_LIMIT);
    expect(BigInt(rest[0]!.id)).toBeGreaterThan(BigInt(firstPage.at(-1)!.id));

    // Only the CDN is configured, so the host and storefront jobs stay open on every drain.
    // The drain still reaches every purge behind them, on both pages, in one call.
    const purged: string[] = [];
    const sync = createRatingSyncService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      purgeCdn: async (keys) => {
        purged.push(...keys);
      },
    });
    expect(await sync.drainOutbox(t.id)).toBe(701);
    expect(new Set(purged).size).toBeGreaterThanOrEqual(700);
    expect((await w.core.outbox(t.id, { open: true })).map((job) => job.kind).toSorted()).toEqual([
      "revalidate_storefront",
      "rewrite_widget_metafield",
      "sync_rating",
    ]);
  });

  it("stops a drain at the newest job that was open when it started", async () => {
    const t = await w.tenant();
    const { reviewId } = await w.core.submitReview(t.id, input("p-arrivals"));
    await w.decide(t.id, reviewId, { action: "publish" }, lead, "a-1");
    const arrive = (from: number) =>
      w.pool.query(
        `insert into outbox (tenant_id, review_id, kind, product_id, cause, payload, created_at)
         select $1, $2, 'purge_cdn', 'p-arrivals', 'publish',
           jsonb_build_object('surrogateKeys', jsonb_build_array('arrival:' || n)), $3
         from generate_series($4::int, $4::int + $5::int - 1) n`,
        [t.id, reviewId, w.clock.now(), from, DEFAULT_OUTBOX_LIST_LIMIT],
      );
    await arrive(0);
    const openAtStart = await w.core.outbox(t.id, { open: true, limit: 1000 });
    const maxIdAtStart = BigInt(openAtStart.at(-1)!.id);

    // Every purge is followed by a full page of new jobs, so an uncapped drain never ends.
    let purges = 0;
    const sync = createRatingSyncService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      purgeCdn: async () => {
        purges += 1;
        if (purges > 10) throw new Error("the drain ran past the jobs open at its start");
        await arrive(purges * DEFAULT_OUTBOX_LIST_LIMIT);
      },
    });
    // The 500 seeded purges and the publish's own purge. The other publish jobs have no adapter.
    expect(await sync.drainOutbox(t.id)).toBe(DEFAULT_OUTBOX_LIST_LIMIT + 1);
    expect(purges).toBe(2);

    const left = await w.core.outbox(t.id, { open: true, limit: 5000 });
    const arrived = left.filter((job) => BigInt(job.id) > maxIdAtStart);
    expect(arrived).toHaveLength(2 * DEFAULT_OUTBOX_LIST_LIMIT);
    expect(left.length - arrived.length).toBe(3);
  });
});
