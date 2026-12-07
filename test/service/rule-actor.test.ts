// Review finding S1: a rule actor is not something a caller can pass. Before the fix, `decide`
// accepted `{kind: "rule", name: "deadline"}` from any caller, so day-0 publishes could be logged
// as the deadline rule and counted by the integrity check as auto-publishes (§5.3).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Actor } from "../../src/domain/actor.ts";
import { createWorld, DAY, reviewInput, type World } from "../support/world.ts";

const forged = (name: "deadline" | "auto_publish"): Actor => ({
  kind: "rule",
  name,
  policyVersion: 1,
});

describe("rule actors", () => {
  let w: World;
  let tenantId: string;
  beforeAll(async () => {
    w = await createWorld();
    tenantId = (await w.tenant()).id;
  });
  afterAll(() => w.close());

  it("P2: refuses a forged day-0 deadline publish and writes nothing", async () => {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({ content: { body: "flag me +1 415 555 0100", rating: 1 } }),
    );
    await expect(
      w.core.decide(
        tenantId,
        reviewId,
        { action: "publish", revision: 1 },
        forged("deadline") as never,
        "forge-1",
      ),
    ).rejects.toMatchObject({ code: "actor_not_allowed" });
    expect(
      (await w.pool.query("select state from review where id = $1", [reviewId])).rows[0].state,
    ).toBe("pending");
    expect(
      Number(
        (await w.pool.query("select count(*) n from decision where review_id = $1", [reviewId]))
          .rows[0].n,
      ),
    ).toBe(0);
  });

  it("P2: refuses a forged auto_publish while the policy has auto_publish_clean off", async () => {
    const { reviewId } = await w.core.submitReview(tenantId, reviewInput());
    await expect(
      w.core.decide(
        tenantId,
        reviewId,
        { action: "publish", revision: 1 },
        forged("auto_publish") as never,
        "forge-2",
      ),
    ).rejects.toMatchObject({ code: "actor_not_allowed" });
  });

  it("refuses a rule on every action, not only publish", async () => {
    const { reviewId } = await w.core.submitReview(tenantId, reviewInput());
    for (const command of [
      {
        action: "reject",
        revision: 1,
        reason: "unrelated",
        evidence: { kind: "note", text: "not about the product at all" },
      },
      { action: "revert", decisionId: "5b0f6a2e-0d7e-4f0e-9a43-3a1d6b1f5c11" },
    ]) {
      await expect(
        w.core.decide(tenantId, reviewId, command, forged("deadline") as never, "forge-3"),
      ).rejects.toMatchObject({ code: "actor_not_allowed" });
    }
  });

  it("still lets the sweep write the deadline rule, at day 14 and not before", async () => {
    const t = (await w.tenant()).id;
    const { reviewId } = await w.core.submitReview(t, reviewInput());
    w.clock.advance(14 * DAY - 1);
    expect(await w.core.sweepDeadlines(t)).toEqual([]);
    w.clock.advance(1);
    const decided = await w.core.sweepDeadlines(t);
    expect(decided.map((d) => [d.reviewId, d.actor.kind, d.actor.rule])).toEqual([
      [reviewId, "rule", "deadline"],
    ]);
  });

  it("keeps forged rule decisions out of the integrity check's auto-publish share", async () => {
    const t = (await w.tenant()).id;
    const { reviewId } = await w.core.submitReview(t, reviewInput());
    await expect(
      w.core.decide(
        t,
        reviewId,
        { action: "publish", revision: 1 },
        forged("deadline") as never,
        "forge-4",
      ),
    ).rejects.toThrow();
    const report = await w.core.integrityReport(t, {
      from: new Date("2026-01-01T00:00:00Z"),
      to: new Date("2027-12-31T00:00:00Z"),
    });
    expect(report.high.autoPublishShare).toBeNull();
  });
});
