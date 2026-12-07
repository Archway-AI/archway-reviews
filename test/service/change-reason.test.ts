// Review finding S6: correcting the reason of a reject or unpublish must not pass through
// `pending`. Revert then reject leaves a window in which the deadline sweep, or a reader, can
// publish what the first reason was meant to keep off (a personal-information review marked
// "unrelated" by mistake). `change_reason` does both steps in one transaction.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPublicReads, type PublicReads } from "../../src/service/public-reads.ts";
import { createWorld, DAY, lead, moderator, reviewInput, type World } from "../support/world.ts";

describe("change of reason", () => {
  let w: World;
  let reads: PublicReads;
  let tenantId: string;
  beforeAll(async () => {
    w = await createWorld();
    reads = createPublicReads(w.pool);
    tenantId = (await w.tenant()).id;
  });
  afterAll(() => w.close());

  const body = "Call me at +1 415 555 0100 about this mug";
  const state = async (id: string) =>
    (await w.pool.query<{ state: string }>("select state from review where id = $1", [id])).rows[0]
      ?.state;

  async function rejected(reason: "unrelated" | "personal_info" = "unrelated") {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({ content: { body, rating: 2 } }),
    );
    const decision = await w.decide(
      tenantId,
      reviewId,
      { action: "reject", reason, evidence: { kind: "span", quote: "Call me" } },
      lead,
      `cr-${reviewId}`,
    );
    return { reviewId, decision };
  }

  it("changes the reason of a reject in one step, and the review never returns to pending", async () => {
    const { reviewId, decision } = await rejected("unrelated");
    const changed = await w.core.decide(
      tenantId,
      reviewId,
      {
        action: "change_reason",
        decisionId: decision.id,
        reason: "personal_info",
        evidence: { kind: "span", quote: "+1 415 555 0100" },
      },
      lead,
      "cr-change-1",
    );
    expect(changed).toMatchObject({
      action: "reject",
      reason: "personal_info",
      stateBefore: "pending",
      stateAfter: "rejected",
    });
    expect(await state(reviewId)).toBe("rejected");
    // The log keeps all three entries, in order, so the correction is auditable.
    const { rows } = await w.pool.query(
      "select action, reason_code, state_after from decision where review_id = $1 order by seq",
      [reviewId],
    );
    expect(rows).toEqual([
      { action: "reject", reason_code: "unrelated", state_after: "rejected" },
      { action: "revert", reason_code: null, state_after: "pending" },
      { action: "reject", reason_code: "personal_info", state_after: "rejected" },
    ]);
  });

  it("is not published by a sweep that runs after day 14, because the review was never pending in between", async () => {
    const { reviewId, decision } = await rejected("unrelated");
    w.clock.advance(20 * DAY);
    await w.core.decide(
      tenantId,
      reviewId,
      {
        action: "change_reason",
        decisionId: decision.id,
        reason: "personal_info",
        evidence: { kind: "span", quote: "+1 415 555 0100" },
      },
      lead,
      "cr-change-2",
    );
    expect(await w.core.sweepDeadlines(tenantId)).toEqual([]);
    expect(await state(reviewId)).toBe("rejected");
    expect(await reads.review(tenantId, reviewId)).toBeNull();
  });

  it("leaves everything as it was when the new reason or evidence is refused", async () => {
    const { reviewId, decision } = await rejected("unrelated");
    await expect(
      w.core.decide(
        tenantId,
        reviewId,
        {
          action: "change_reason",
          decisionId: decision.id,
          reason: "personal_info",
          evidence: { kind: "span", quote: "words that are not in the review" },
        },
        lead,
        "cr-change-3",
      ),
    ).rejects.toMatchObject({ code: "quote_not_in_review" });
    expect(await state(reviewId)).toBe("rejected");
    expect(
      Number(
        (await w.pool.query("select count(*) n from decision where review_id = $1", [reviewId]))
          .rows[0].n,
      ),
    ).toBe(1);
  });

  it("changes the reason of an unpublish, and the review stays off the public throughout", async () => {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({ content: { body, rating: 5 } }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, "cr-pub");
    const unpublish = await w.decide(
      tenantId,
      reviewId,
      { action: "unpublish", reason: "unrelated", evidence: { kind: "span", quote: "Call me" } },
      lead,
      "cr-unp",
    );
    const changed = await w.core.decide(
      tenantId,
      reviewId,
      {
        action: "change_reason",
        decisionId: unpublish.id,
        reason: "personal_info",
        evidence: { kind: "span", quote: "+1 415 555 0100" },
      },
      lead,
      "cr-change-4",
    );
    expect(changed).toMatchObject({
      action: "unpublish",
      reason: "personal_info",
      stateAfter: "unpublished",
    });
    expect(await state(reviewId)).toBe("unpublished");
    expect(await reads.review(tenantId, reviewId)).toBeNull();
    // The feed follows the new reason: personal information is withdrawn, not sent as spam.
    expect(
      (await w.pool.query("select state from feed_entry where review_id = $1", [reviewId])).rows[0]
        .state,
    ).toBe("not_sent");
  });

  it("is idempotent on its command id, and conflicts when the command id is reused for something else", async () => {
    const { reviewId, decision } = await rejected("unrelated");
    const command = {
      action: "change_reason",
      decisionId: decision.id,
      reason: "personal_info",
      evidence: { kind: "span", quote: "+1 415 555 0100" },
    };
    const first = await w.core.decide(tenantId, reviewId, command, lead, "cr-change-5");
    const again = await w.core.decide(tenantId, reviewId, command, lead, "cr-change-5");
    expect(again.id).toBe(first.id);
    expect(
      Number(
        (await w.pool.query("select count(*) n from decision where review_id = $1", [reviewId]))
          .rows[0].n,
      ),
    ).toBe(3);
    await expect(
      w.core.decide(tenantId, reviewId, { ...command, reason: "unrelated" }, lead, "cr-change-5"),
    ).rejects.toMatchObject({ code: "command_conflict" });
  });

  it("refuses when the decision is not the review's effective reject or unpublish", async () => {
    const { reviewId, decision } = await rejected("unrelated");
    const stale = {
      action: "change_reason",
      reason: "personal_info",
      evidence: { kind: "span", quote: "+1 415 555 0100" },
      decisionId: "5b0f6a2e-0d7e-4f0e-9a43-3a1d6b1f5c11",
    };
    await expect(
      w.core.decide(tenantId, reviewId, stale, lead, "cr-change-6"),
    ).rejects.toMatchObject({
      code: "decision_not_found",
    });
    // After a change, the original decision is no longer effective.
    await w.core.decide(
      tenantId,
      reviewId,
      { ...stale, decisionId: decision.id },
      lead,
      "cr-change-7",
    );
    await expect(
      w.core.decide(tenantId, reviewId, { ...stale, decisionId: decision.id }, lead, "cr-change-8"),
    ).rejects.toMatchObject({ code: "decision_not_revertable" });
  });

  it("is a person's action: an agent or a rule cannot change a reason", async () => {
    const { reviewId, decision } = await rejected("unrelated");
    const command = {
      action: "change_reason",
      decisionId: decision.id,
      reason: "personal_info",
      evidence: { kind: "span", quote: "+1 415 555 0100" },
    };
    await expect(
      w.core.decide(tenantId, reviewId, command, { kind: "agent", id: "a" }, "cr-change-9"),
    ).rejects.toMatchObject({ code: "actor_not_allowed" });
    expect(await state(reviewId)).toBe("rejected");
    // A moderator may, as for any decision.
    await w.core.decide(tenantId, reviewId, command, moderator, "cr-change-10");
  });
});
