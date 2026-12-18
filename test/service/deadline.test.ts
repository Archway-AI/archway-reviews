// Done-when: "a pending review at day 14 on a test clock publishes by the deadline rule and the
// app's decision log names the rule" (D8, §5.4). Time comes from the injected clock only.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEADLINE_CLOCK } from "../../src/domain/deadline.ts";
import { createPublicReads, type PublicReads } from "../../src/service/public-reads.ts";
import { overdueCandidates, queueRows } from "../../src/store/reads.ts";
import { createWorld, DAY, lead, MINUTE, reviewInput, type World } from "../support/world.ts";

describe("decision deadline", () => {
  let w: World;
  let reads: PublicReads;
  beforeAll(async () => {
    w = await createWorld();
    reads = createPublicReads(w.pool);
  });
  afterAll(() => w.close());

  const stateOf = async (id: string) =>
    (await w.pool.query<{ state: string }>("select state from review where id = $1", [id])).rows[0]
      ?.state;

  it("bounds the queue and deadline scan with the oldest submissions first", async () => {
    const { id } = await w.tenant();
    await w.pool.query(
      `with pending as (
         insert into review (tenant_id, subject_kind, source, collection_method, app_verification_status,
           verification_method, state, current_revision, submitted_at, created_at, updated_at)
         select $1, 'store', 'onsite', 'unsolicited', 'unverified', 'none', 'pending', 1,
           $2::timestamptz - n * interval '1 minute', $2, $2 from generate_series(1, 501) n
         returning tenant_id, id, submitted_at
       )
       insert into review_revision (tenant_id, review_id, n, body, body_hash, rating, submitted_at)
       select tenant_id, id, 1, 'Waiting', 'hash', 1, submitted_at from pending`,
      [id, w.clock.now()],
    );
    const queue = await queueRows(w.pool, id);
    expect(queue).toHaveLength(200);
    expect(queue[0]?.submittedAt.getTime()).toBe(w.clock.now().getTime() - 501 * MINUTE);
    expect(await queueRows(w.pool, id, 2)).toEqual(queue.slice(0, 2));
    expect(await queueRows(w.pool, id, 501)).toHaveLength(500);
    expect(await overdueCandidates(w.pool, id, w.clock.now())).toEqual(
      queue.map((row) => ({ id: row.id })),
    );
  });

  it("leaves a review pending at 13 days 23 hours 59 minutes, and publishes it at day 14", async () => {
    const t = await w.tenant();
    const { reviewId } = await w.core.submitReview(
      t.id,
      reviewInput({ content: { body: "A fine mug", rating: 1 } }),
    );

    w.clock.advance(14 * DAY - MINUTE);
    expect(await w.core.sweepDeadlines(t.id)).toEqual([]);
    expect(await stateOf(reviewId)).toBe("pending");

    w.clock.advance(MINUTE);
    const decided = await w.core.sweepDeadlines(t.id);
    expect(decided).toHaveLength(1);
    expect(decided[0]).toMatchObject({
      reviewId,
      action: "publish",
      stateBefore: "pending",
      stateAfter: "published",
      actor: { kind: "rule", rule: "deadline", policyVersion: 1, id: null },
    });
    expect(await stateOf(reviewId)).toBe("published");
    expect(await reads.review(t.id, reviewId)).toMatchObject({ rating: 1 });
  });

  it("names the rule and the policy version in the decision log itself", async () => {
    const t = await w.tenant();
    const { reviewId } = await w.core.submitReview(t.id, reviewInput());
    w.clock.advance(14 * DAY);
    await w.core.sweepDeadlines(t.id);
    const { rows } = await w.pool.query(
      "select actor_kind, rule, policy_version, actor_id, command_id, at from decision where review_id = $1",
      [reviewId],
    );
    expect(rows).toEqual([
      {
        actor_kind: "rule",
        rule: "deadline",
        policy_version: 1,
        actor_id: null,
        command_id: `deadline:${reviewId}:1`,
        at: w.clock.now(),
      },
    ]);
  });

  it("publishes a flagged review too: a flag does not keep a review pending forever", async () => {
    const t = await w.tenant();
    const { reviewId } = await w.core.submitReview(
      t.id,
      reviewInput({ content: { body: "Call me on +1 415 555 0100 about it", rating: 3 } }),
    );
    expect((await w.core.moderationItem(t.id, reviewId)).review.pending.screening).toBe("flagged");
    w.clock.advance(14 * DAY);
    const decided = await w.core.sweepDeadlines(t.id);
    expect(decided.map((d) => d.reviewId)).toEqual([reviewId]);
  });

  it("writes nothing the second time", async () => {
    const t = await w.tenant();
    await w.core.submitReview(t.id, reviewInput());
    w.clock.advance(15 * DAY);
    expect(await w.core.sweepDeadlines(t.id)).toHaveLength(1);
    expect(await w.core.sweepDeadlines(t.id)).toEqual([]);
    expect(
      Number(
        (await w.pool.query("select count(*) n from decision where tenant_id = $1", [t.id])).rows[0]
          .n,
      ),
    ).toBe(1);
  });

  it("leaves a review a person has decided, and one still within its deadline", async () => {
    const t = await w.tenant();
    const rejected = (
      await w.core.submitReview(t.id, reviewInput({ content: { body: "off topic", rating: 2 } }))
    ).reviewId;
    await w.decide(
      t.id,
      rejected,
      { action: "reject", reason: "unrelated", evidence: { kind: "span", quote: "off topic" } },
      lead,
      "dl-1",
    );
    w.clock.advance(10 * DAY);
    const young = (await w.core.submitReview(t.id, reviewInput())).reviewId;
    w.clock.advance(5 * DAY);
    expect(await w.core.sweepDeadlines(t.id)).toEqual([]);
    expect(await stateOf(rejected)).toBe("rejected");
    expect(await stateOf(young)).toBe("pending");
  });

  it("measures a pending edit from the edit's own time, not the review's", async () => {
    const t = await w.tenant();
    const { reviewId } = await w.core.submitReview(
      t.id,
      reviewInput({
        subject: { kind: "product", productId: "p-dl" },
        content: { body: "First text", rating: 5 },
      }),
    );
    await w.decide(t.id, reviewId, { action: "publish" }, lead, "dl-pub");
    w.clock.advance(10 * DAY);
    await w.core.submitRevision(t.id, reviewId, { body: "Edited text", rating: 2 });
    const reads2 = createPublicReads(w.pool);

    w.clock.advance(4 * DAY); // the review is 14 days old, the edit 4 days
    expect(await w.core.sweepDeadlines(t.id)).toEqual([]);
    expect(await reads2.review(t.id, reviewId)).toMatchObject({ body: "First text" });

    w.clock.advance(10 * DAY); // the edit is now 14 days old
    const decided = await w.core.sweepDeadlines(t.id);
    expect(decided).toHaveLength(1);
    expect(decided[0]).toMatchObject({
      scope: "revision",
      revisionN: 2,
      actor: { rule: "deadline" },
    });
    expect(await reads2.review(t.id, reviewId)).toMatchObject({ body: "Edited text", rating: 2 });
  });

  // Review finding B2 (decision pending Mike's confirmation, see DEADLINE_CLOCK in
  // src/domain/deadline.ts): an edit to a pending review restarts the 14 days, so a person always
  // has the full window with the text that goes live.
  it("P1: an edit to spam at 13d23h59m is not published a minute later", async () => {
    const t = await w.tenant();
    const { reviewId } = await w.core.submitReview(
      t.id,
      reviewInput({ content: { body: "Nice mug, works well", rating: 5 } }),
    );
    w.clock.advance(14 * DAY - MINUTE);
    await w.core.submitRevision(t.id, reviewId, {
      body: "Buy watches at https://spam.example call +1 415 555 0100",
      rating: 5,
    });
    expect((await w.core.moderationItem(t.id, reviewId)).review.pending.screening).toBe("flagged");

    w.clock.advance(MINUTE);
    expect(await w.core.sweepDeadlines(t.id)).toEqual([]);
    expect(await reads.review(t.id, reviewId)).toBeNull();
    expect(await stateOf(reviewId)).toBe("pending");
  });

  it("publishes the edit by rule only once the edit itself has waited 14 days", async () => {
    const t = await w.tenant();
    const { reviewId } = await w.core.submitReview(
      t.id,
      reviewInput({ content: { body: "v1", rating: 3 } }),
    );
    w.clock.advance(13 * DAY);
    await w.core.submitRevision(t.id, reviewId, { body: "v2", rating: 3 });
    w.clock.advance(14 * DAY - MINUTE);
    expect(await w.core.sweepDeadlines(t.id)).toEqual([]);
    w.clock.advance(MINUTE);
    const decided = await w.core.sweepDeadlines(t.id);
    expect(decided.map((d) => [d.reviewId, d.revisionN])).toEqual([[reviewId, 2]]);
    expect(decided[0]?.actor).toMatchObject({ rule: "deadline", policyVersion: 1 });
  });

  it("names the clock it used, so the rule can be switched without reading code", () => {
    expect(DEADLINE_CLOCK).toBe("current_revision_submission");
  });

  it("follows the tenant's current policy: a shorter deadline, recorded with its version", async () => {
    const t = await w.tenant();
    const policy = (await w.core.activePolicy(t.id)).config;
    const { version } = await w.core.publishPolicy(t.id, { ...policy, deadline_days: 7 }, lead);
    expect(version).toBe(2);
    await w.core.submitReview(t.id, reviewInput());
    w.clock.advance(7 * DAY);
    const decided = await w.core.sweepDeadlines(t.id);
    expect(decided[0]?.actor).toMatchObject({ rule: "deadline", policyVersion: 2 });
  });

  it("publishes a review again after an undo that left it pending past its deadline", async () => {
    // Named choice: the deadline counts from submission (§5.4), so an undone reject that returns a
    // review to pending after day 14 is published by the next sweep unless a person decides first.
    const t = await w.tenant();
    const { reviewId } = await w.core.submitReview(
      t.id,
      reviewInput({ content: { body: "mug text", rating: 2 } }),
    );
    const reject = await w.decide(
      t.id,
      reviewId,
      { action: "reject", reason: "unrelated", evidence: { kind: "span", quote: "mug" } },
      lead,
      "undo-1",
    );
    w.clock.advance(20 * DAY);
    await w.decide(t.id, reviewId, { action: "revert", decisionId: reject.id }, lead, "undo-2");
    expect(await stateOf(reviewId)).toBe("pending");
    expect((await w.core.sweepDeadlines(t.id)).map((d) => d.reviewId)).toEqual([reviewId]);
  });

  it("does not double-decide when a person and the sweep race for the same review", async () => {
    const t = await w.tenant();
    const ids: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      ids.push(
        (
          await w.core.submitReview(
            t.id,
            reviewInput({ content: { body: `racing mug ${i}`, rating: 2 } }),
          )
        ).reviewId,
      );
    }
    w.clock.advance(14 * DAY);
    await Promise.all([
      w.core.sweepDeadlines(t.id),
      ...ids.map((id) =>
        w
          .decide(
            t.id,
            id,
            { action: "reject", reason: "unrelated", evidence: { kind: "span", quote: "racing" } },
            lead,
            `race-${id}`,
          )
          .catch((error: { code?: string }) => error.code),
      ),
    ]);
    for (const id of ids) {
      const { rows } = await w.pool.query(
        "select action, state_after from decision where review_id = $1",
        [id],
      );
      expect(rows).toHaveLength(1);
      expect(await stateOf(id)).toBe(rows[0].action === "publish" ? "published" : "rejected");
    }
  });
});
