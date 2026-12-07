// Review finding B1: a person's decision covers the revision the person read, never a newer one.
// Before the fix a publish applied to whatever revision was current when the command arrived, so an
// edit made after the moderator opened the item went live unread (§2.2: "no edit goes live
// unmoderated"). These are the reviewer's probes P3 and P7, plus the neighbours.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPublicReads, type PublicReads } from "../../src/service/public-reads.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

describe("a decision names the revision it covers", () => {
  let w: World;
  let reads: PublicReads;
  let tenantId: string;
  beforeAll(async () => {
    w = await createWorld();
    reads = createPublicReads(w.pool);
    tenantId = (await w.tenant()).id;
  });
  afterAll(() => w.close());

  const quote = { kind: "span" as const, quote: "mug" };
  const submit = async (body: string) =>
    (await w.core.submitReview(tenantId, reviewInput({ content: { body, rating: 4 } }))).reviewId;
  const published = async (body: string) => {
    const id = await submit(body);
    await w.decide(tenantId, id, { action: "publish" }, lead, `bind-pub-${id}`);
    return id;
  };

  it("P3: refuses a publish of revision 1 when revision 2 has arrived, and publishes nothing", async () => {
    const id = await submit("Seen by the moderator, a mug");
    const seen = await w.core.moderationItem(tenantId, id);
    await w.core.submitRevision(tenantId, id, { body: "Never seen by the moderator", rating: 1 });

    await expect(
      w.core.decide(
        tenantId,
        id,
        { action: "publish", revision: seen.review.pending.n },
        lead,
        "p3-1",
      ),
    ).rejects.toMatchObject({ code: "stale_revision" });
    expect(await reads.review(tenantId, id)).toBeNull();
    expect(
      Number(
        (await w.pool.query("select count(*) n from decision where review_id = $1", [id])).rows[0]
          .n,
      ),
    ).toBe(0);

    // Reading the item again and sending its revision works.
    const fresh = await w.core.moderationItem(tenantId, id);
    expect(fresh.review.pending.n).toBe(2);
    const decision = await w.core.decide(
      tenantId,
      id,
      { action: "publish", revision: fresh.review.pending.n },
      lead,
      "p3-2",
    );
    expect(decision.revisionN).toBe(2);
  });

  it("P7: refuses publish_revision of edit 2 when edit 3 has arrived", async () => {
    const id = await published("Original mug");
    await w.core.submitRevision(tenantId, id, { body: "Edit two, harmless mug", rating: 4 });
    const seen = await w.core.moderationItem(tenantId, id);
    await w.core.submitRevision(tenantId, id, { body: "Edit three, never read", rating: 1 });

    await expect(
      w.core.decide(
        tenantId,
        id,
        { action: "publish", revision: seen.review.pending.n },
        lead,
        "p7-1",
      ),
    ).rejects.toMatchObject({ code: "stale_revision" });
    expect(await reads.review(tenantId, id)).toMatchObject({ body: "Original mug" });
  });

  it("refuses a reject of a revision that is no longer the current one", async () => {
    const id = await submit("A mug, then an edit");
    await w.core.submitRevision(tenantId, id, { body: "A mug, edited", rating: 4 });
    await expect(
      w.core.decide(
        tenantId,
        id,
        { action: "reject", revision: 1, reason: "unrelated", evidence: quote },
        lead,
        "rej-stale",
      ),
    ).rejects.toMatchObject({ code: "stale_revision" });
  });

  it("refuses an unpublish that names a revision other than the published one", async () => {
    const id = await published("A mug to unpublish");
    await w.core.submitRevision(tenantId, id, { body: "A mug, edit two", rating: 4 });
    await expect(
      w.core.decide(
        tenantId,
        id,
        { action: "unpublish", revision: 2, reason: "unrelated", evidence: quote },
        lead,
        "unp-stale",
      ),
    ).rejects.toMatchObject({ code: "stale_revision" });
    const ok = await w.core.decide(
      tenantId,
      id,
      { action: "unpublish", revision: 1, reason: "unrelated", evidence: quote },
      lead,
      "unp-ok",
    );
    expect(ok.revisionN).toBe(1);
  });

  it("refuses a command with no revision, or one that is not a positive whole number", async () => {
    const id = await submit("A mug");
    for (const revision of [undefined, 0, -1, 1.5, "1", null]) {
      await expect(
        w.core.decide(tenantId, id, { action: "publish", revision }, lead, "rev-bad"),
      ).rejects.toMatchObject({ code: "revision_required" });
    }
    expect((await w.pool.query("select state from review where id = $1", [id])).rows[0].state).toBe(
      "pending",
    );
  });

  it("refuses a revision that does not exist yet, the same way", async () => {
    const id = await submit("A mug");
    await expect(
      w.core.decide(tenantId, id, { action: "publish", revision: 7 }, lead, "rev-future"),
    ).rejects.toMatchObject({ code: "stale_revision" });
  });

  it("replays a command id only for the same revision, and conflicts for another", async () => {
    const id = await submit("A mug to replay");
    const first = await w.core.decide(
      tenantId,
      id,
      { action: "publish", revision: 1 },
      lead,
      "replay-1",
    );
    const again = await w.core.decide(
      tenantId,
      id,
      { action: "publish", revision: 1 },
      lead,
      "replay-1",
    );
    expect(again.id).toBe(first.id);
    await expect(
      w.core.decide(tenantId, id, { action: "publish", revision: 2 }, lead, "replay-1"),
    ).rejects.toMatchObject({ code: "command_conflict" });
  });

  it("keeps the revert command free of a revision: it names its target decision", async () => {
    const id = await submit("A mug to revert");
    const reject = await w.core.decide(
      tenantId,
      id,
      { action: "reject", revision: 1, reason: "unrelated", evidence: quote },
      lead,
      "rv-1",
    );
    const undo = await w.core.decide(
      tenantId,
      id,
      { action: "revert", decisionId: reject.id },
      lead,
      "rv-2",
    );
    expect(undo.stateAfter).toBe("pending");
  });
});
