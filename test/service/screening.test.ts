// Machine 2 through the core: screening runs before a review waits, flags are proposals that only
// a person resolves, and no check reads the rating.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agent, createWorld, lead, reviewInput, type World } from "../support/world.ts";

describe("screening", () => {
  let w: World;
  let tenantId: string;
  beforeAll(async () => {
    w = await createWorld();
    tenantId = (await w.tenant()).id;
  });
  afterAll(() => w.close());

  it("leaves a clean review pending with a clean screening result", async () => {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({ content: { body: "Works well", rating: 5 } }),
    );
    const item = await w.core.moderationItem(tenantId, reviewId);
    expect(item.review.state).toBe("pending");
    expect(item.review.pending).toMatchObject({ screening: "clean", flags: [] });
  });

  it("flags personal information, links and profanity, each with its span", async () => {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        content: {
          body: "Shit mug. Email me at jo@example.com or see https://x.example",
          rating: 1,
        },
      }),
    );
    const flags = (await w.core.moderationItem(tenantId, reviewId)).review.pending.flags;
    expect(flags.map((f) => [f.check, f.span, f.status]).toSorted()).toEqual([
      ["personal_info", "jo@example.com", "open"],
      ["profanity", "Shit", "open"],
      ["spam_links", "https://x.example", "open"],
    ]);
  });

  it("flags a copy of another review's text, whoever wrote it", async () => {
    const text = "Exactly the same words in another review";
    await w.core.submitReview(tenantId, reviewInput({ content: { body: text, rating: 5 } }));
    const copy = await w.core.submitReview(
      tenantId,
      reviewInput({ content: { body: `  ${text}  `, rating: 1 }, author: { displayName: "Else" } }),
    );
    const flags = (await w.core.moderationItem(tenantId, copy.reviewId)).review.pending.flags;
    expect(flags.map((f) => f.check)).toEqual(["duplicate"]);
  });

  const spamFlagId = async (reviewId: string): Promise<string> =>
    (await w.core.moderationItem(tenantId, reviewId)).review.pending.flags.find(
      (f) => f.check === "spam_links",
    )?.id ?? "";

  it("lets only a person clear or uphold a flag, and only once", async () => {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({ content: { body: "see https://one.example", rating: 3 } }),
    );
    const id = await spamFlagId(reviewId);
    await expect(w.core.resolveFlag(tenantId, id, "uphold", agent)).rejects.toMatchObject({
      code: "actor_not_allowed",
    });
    await w.core.resolveFlag(tenantId, id, "uphold", lead);
    expect(
      (await w.core.moderationItem(tenantId, reviewId)).review.pending.flags.find(
        (f) => f.id === id,
      )?.status,
    ).toBe("upheld");
    await expect(w.core.resolveFlag(tenantId, id, "clear", lead)).rejects.toMatchObject({
      code: "illegal_transition",
    });
  });

  it("does not let a cleared flag stand as the evidence for a rejection", async () => {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({ content: { body: "see https://unique-b.example", rating: 3 } }),
    );
    const flagId = await spamFlagId(reviewId);
    await w.core.resolveFlag(tenantId, flagId, "clear", lead);
    await expect(
      w.core.decide(
        tenantId,
        reviewId,
        { action: "reject", reason: "spam_or_advertising", evidence: { kind: "flag", flagId } },
        lead,
        "s-1",
      ),
    ).rejects.toMatchObject({ code: "flag_cleared" });
  });

  it("accepts a flag as the evidence for the reason it matches", async () => {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({ content: { body: "see https://unique-b.example", rating: 3 } }),
    );
    const flagId = await spamFlagId(reviewId);
    const decision = await w.core.decide(
      tenantId,
      reviewId,
      { action: "reject", reason: "spam_or_advertising", evidence: { kind: "flag", flagId } },
      lead,
      "s-2",
    );
    expect(decision.stateAfter).toBe("rejected");
  });

  it("does not run a check the tenant's policy turned off", async () => {
    const t = (await w.tenant()).id;
    const policy = (await w.core.activePolicy(t)).config;
    await w.core.publishPolicy(
      t,
      { ...policy, checks: { ...policy.checks, spam_links: false } },
      lead,
    );
    const { reviewId } = await w.core.submitReview(
      t,
      reviewInput({ content: { body: "see https://x.example", rating: 3 } }),
    );
    expect((await w.core.moderationItem(t, reviewId)).review.pending.flags).toEqual([]);
  });
});
