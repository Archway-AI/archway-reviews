// Done-when: "no decision screen or API returns the rating of an undecided review" (J5, §5.3).
// test/domain/decision-types.test-d.ts proves the types. This proves the values: a `select *`
// cast to a type without `rating` would pass the compiler and still leak.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

function keysDeep(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((item) => keysDeep(item, found));
  else if (value && typeof value === "object" && !(value instanceof Date)) {
    for (const [key, inner] of Object.entries(value)) {
      found.add(key);
      keysDeep(inner, found);
    }
  }
  return found;
}

describe("rating-blind moderation", () => {
  let w: World;
  let tenantId: string;
  beforeAll(async () => {
    w = await createWorld();
    tenantId = (await w.tenant()).id;
  });
  afterAll(() => w.close());

  it("has no rating key anywhere in the queue item of an undecided review", async () => {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({ content: { body: "Tea was fine", rating: 1 } }),
    );
    const queue = await w.core.moderationQueue(tenantId);
    const item = queue.find((entry) => entry.review.id === reviewId);
    expect(item?.published).toBeNull();
    const keys = keysDeep(item);
    for (const forbidden of ["rating", "stars", "sentiment", "score"])
      expect(keys.has(forbidden)).toBe(false);
    expect(JSON.stringify(item)).not.toMatch(/"rating"/);
    // The text is there for the person to read.
    expect(item?.review.pending.body).toBe("Tea was fine");
  });

  it("refuses to show the decision view of an undecided review", async () => {
    const { reviewId } = await w.core.submitReview(tenantId, reviewInput());
    await expect(w.core.decidedReview(tenantId, reviewId)).rejects.toMatchObject({
      code: "review_undecided",
    });
  });

  it("shows the rating once a decision exists, for a publish and for a reject", async () => {
    const pub = (
      await w.core.submitReview(
        tenantId,
        reviewInput({ content: { body: "Tea was fine", rating: 4 } }),
      )
    ).reviewId;
    await w.decide(tenantId, pub, { action: "publish" }, lead, "b-1");
    expect(await w.core.decidedReview(tenantId, pub)).toMatchObject({
      state: "published",
      revision: { rating: 4, n: 1 },
    });

    const rej = (
      await w.core.submitReview(
        tenantId,
        reviewInput({ content: { body: "Tea was awful", rating: 1 } }),
      )
    ).reviewId;
    await w.decide(
      tenantId,
      rej,
      { action: "reject", reason: "unrelated", evidence: { kind: "span", quote: "Tea" } },
      lead,
      "b-2",
    );
    expect(await w.core.decidedReview(tenantId, rej)).toMatchObject({
      state: "rejected",
      revision: { rating: 1 },
    });
  });

  // Review finding S2: the decision screen for an edit shows the published text for context, and
  // no rating at all. The old rating is public, but beside an angry edit it invites rejecting the
  // edit to keep the stars (J5).
  it("shows no rating for a pending edit, and none for the published revision beside it", async () => {
    const id = (
      await w.core.submitReview(
        tenantId,
        reviewInput({ content: { body: "Tea was fine", rating: 5 } }),
      )
    ).reviewId;
    await w.decide(tenantId, id, { action: "publish" }, lead, "b-3");
    await w.core.submitRevision(tenantId, id, { body: "Tea was fine, but", rating: 2 });
    const item = await w.core.moderationItem(tenantId, id);
    expect(item.published).toMatchObject({ n: 1, body: "Tea was fine" });
    for (const forbidden of ["rating", "stars", "sentiment", "score"]) {
      expect(keysDeep(item).has(forbidden)).toBe(false);
    }
    expect(JSON.stringify(await w.core.moderationQueue(tenantId))).not.toMatch(/"rating"/);
  });

  it("keeps the rating out of the audit timeline and the decision log", async () => {
    const id = (
      await w.core.submitReview(
        tenantId,
        reviewInput({ content: { body: "Tea was fine", rating: 3 } }),
      )
    ).reviewId;
    await w.decide(tenantId, id, { action: "publish" }, lead, "b-4");
    expect(keysDeep(await w.core.auditTimeline(tenantId, id)).has("rating")).toBe(false);
  });

  it("has no column that could carry a rating or sentiment into the decision log", async () => {
    const { rows } = await w.pool.query<{ column_name: string }>(
      "select column_name from information_schema.columns where table_name in ('decision', 'screening_flag', 'screening_result')",
    );
    expect(
      rows.map((r) => r.column_name).filter((name) => /rating|star|sentiment|score/.test(name)),
    ).toEqual([]);
  });
});
