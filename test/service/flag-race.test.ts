// Review finding S9: a reject that cites a flag, and a person clearing that same flag, must not
// both stand. `checkEvidence` refuses a cleared flag when the clear came first. This file holds
// for the other orders: the clear arrives while the reject is mid-transaction, and the clear
// arrives after the reject committed.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWorld, lead, moderator, reviewInput, type World } from "../support/world.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("rejection and flag clearing at the same moment", () => {
  let w: World;
  let tenantId: string;
  // Runs once, inside the first transaction that reaches its commit while it is set.
  let atCommit: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    w = await createWorld({
      async beforeCommit() {
        const hook = atCommit;
        atCommit = undefined;
        await hook?.();
      },
    });
    tenantId = (await w.tenant()).id;
  });
  afterAll(() => w.close());

  async function flaggedReview(n: string) {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({ content: { body: `see https://race-${n}.example`, rating: 3 } }),
    );
    const flag = (await w.core.moderationItem(tenantId, reviewId)).review.pending.flags.find(
      (f) => f.check === "spam_links",
    );
    return { reviewId, flagId: flag?.id ?? "" };
  }
  const flagStatus = async (flagId: string) =>
    (
      await w.pool.query<{ status: string }>("select status from screening_flag where id = $1", [
        flagId,
      ])
    ).rows[0]?.status;
  const reject = (reviewId: string, flagId: string, cid: string) =>
    w.decide(
      tenantId,
      reviewId,
      { action: "reject", reason: "spam_or_advertising", evidence: { kind: "flag", flagId } },
      lead,
      cid,
    );

  it("waits for a reject that is mid-transaction, then refuses to clear the flag it cites", async () => {
    const { reviewId, flagId } = await flaggedReview("a");
    let clear: Promise<string> | undefined;
    atCommit = async () => {
      // The reject has read the flag as open and written its decision. A person clears it now.
      clear = w.core.resolveFlag(tenantId, flagId, "clear", moderator).then(
        () => "cleared",
        (error: { code?: string }) => String(error.code),
      );
      await sleep(300);
    };
    await reject(reviewId, flagId, "flag-race-a");
    expect(await clear).toBe("flag_cited");
    expect(await flagStatus(flagId)).toBe("open");
    expect(
      (await w.pool.query("select state from review where id = $1", [reviewId])).rows[0].state,
    ).toBe("rejected");
  });

  it("refuses to clear a flag that a stored decision cites, after the fact", async () => {
    const { reviewId, flagId } = await flaggedReview("b");
    await reject(reviewId, flagId, "flag-race-b");
    await expect(w.core.resolveFlag(tenantId, flagId, "clear", moderator)).rejects.toMatchObject({
      code: "flag_cited",
    });
    // Upholding it is fine, and so is clearing a flag that nothing cites.
    await w.core.resolveFlag(tenantId, flagId, "uphold", moderator);
    const other = await flaggedReview("c");
    await w.core.resolveFlag(tenantId, other.flagId, "clear", moderator);
    expect(await flagStatus(other.flagId)).toBe("cleared");
  });

  // Re-review nit N1: a decision that was undone no longer cites the flag.
  it("lets a person clear a flag again after the reject that cited it was undone", async () => {
    const { reviewId, flagId } = await flaggedReview("n1");
    const rejected = await reject(reviewId, flagId, "flag-race-n1");
    await expect(w.core.resolveFlag(tenantId, flagId, "clear", moderator)).rejects.toMatchObject({
      code: "flag_cited",
    });
    await w.decide(
      tenantId,
      reviewId,
      { action: "revert", decisionId: rejected.id },
      lead,
      "flag-race-n1-undo",
    );
    await w.core.resolveFlag(tenantId, flagId, "clear", moderator);
    expect(await flagStatus(flagId)).toBe("cleared");
    // And the cleared flag is no longer evidence for a new reject.
    await expect(reject(reviewId, flagId, "flag-race-n1-again")).rejects.toMatchObject({
      code: "flag_cleared",
    });
  });

  it("still refuses a reject that arrives after the clear", async () => {
    const { reviewId, flagId } = await flaggedReview("d");
    await w.core.resolveFlag(tenantId, flagId, "clear", moderator);
    await expect(reject(reviewId, flagId, "flag-race-d")).rejects.toMatchObject({
      code: "flag_cleared",
    });
  });

  it("never leaves a cleared flag under a rejection, however many of each run together", async () => {
    const items = await Promise.all(["e1", "e2", "e3", "e4", "e5", "e6"].map(flaggedReview));
    await Promise.all(
      items.flatMap(({ reviewId, flagId }, i) => [
        reject(reviewId, flagId, `flag-race-e${i}`).catch(() => undefined),
        w.core.resolveFlag(tenantId, flagId, "clear", moderator).catch(() => undefined),
      ]),
    );
    for (const { reviewId, flagId } of items) {
      const rejected = (
        await w.pool.query("select 1 from decision where review_id = $1 and action = 'reject'", [
          reviewId,
        ])
      ).rowCount;
      expect(rejected === 1 && (await flagStatus(flagId)) === "cleared", reviewId).toBe(false);
    }
  });
});
