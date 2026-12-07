// Done-when: "a transition not in a table is refused". The table is tested in
// test/domain/transitions.test.ts. This is the same claim through the service and the database:
// the refusal reaches the caller as a code and the stored row does not move.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

describe("transitions through the service", () => {
  let w: World;
  let tenantId: string;
  beforeAll(async () => {
    w = await createWorld();
    tenantId = (await w.tenant()).id;
  });
  afterAll(() => w.close());

  const row = async (id: string) =>
    (
      await w.pool.query(
        "select state, current_revision, published_revision, published_at, updated_at from review where id = $1",
        [id],
      )
    ).rows[0];

  it("refuses to publish a rejected review and leaves the row exactly as it was", async () => {
    const { reviewId } = await w.core.submitReview(tenantId, reviewInput());
    await w.core.decide(
      tenantId,
      reviewId,
      { action: "reject", reason: "unrelated", evidence: { kind: "span", quote: "tea" } },
      lead,
      "t-1",
    );
    const before = await row(reviewId);
    w.clock.advance(60_000);
    await expect(
      w.core.decide(tenantId, reviewId, { action: "publish" }, lead, "t-2"),
    ).rejects.toMatchObject({ code: "illegal_transition" });
    expect(await row(reviewId)).toEqual(before);
  });

  it("refuses to unpublish a pending review, and to reject a published one with nothing pending", async () => {
    const pending = (await w.core.submitReview(tenantId, reviewInput())).reviewId;
    await expect(
      w.core.decide(
        tenantId,
        pending,
        { action: "unpublish", reason: "unrelated", evidence: { kind: "span", quote: "tea" } },
        lead,
        "t-3",
      ),
    ).rejects.toMatchObject({ code: "illegal_transition" });

    const published = (await w.core.submitReview(tenantId, reviewInput())).reviewId;
    await w.core.decide(tenantId, published, { action: "publish" }, lead, "t-4");
    await expect(
      w.core.decide(
        tenantId,
        published,
        { action: "reject", reason: "unrelated", evidence: { kind: "span", quote: "tea" } },
        lead,
        "t-5",
      ),
    ).rejects.toMatchObject({ code: "no_pending_revision" });
    await expect(
      w.core.decide(tenantId, published, { action: "publish" }, lead, "t-6"),
    ).rejects.toMatchObject({ code: "no_pending_revision" });
  });

  it("refuses any decision on an erased review", async () => {
    const { reviewId } = await w.core.submitReview(tenantId, reviewInput());
    await w.core.eraseReview(tenantId, reviewId);
    await expect(
      w.core.decide(tenantId, reviewId, { action: "publish" }, lead, "t-7"),
    ).rejects.toMatchObject({ code: "illegal_transition" });
  });

  it("walks a new review through received to pending inside submit", async () => {
    const { reviewId } = await w.core.submitReview(tenantId, reviewInput());
    expect((await row(reviewId)).state).toBe("pending");
  });
});
