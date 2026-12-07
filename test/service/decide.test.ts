// Done-when: "a reject without reason is refused". Also the §5.2 evidence rules and the §2.2
// decision log: append-only, idempotent on the command id, undo keeps the reverted decision.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agent, createWorld, lead, reviewInput, type World } from "../support/world.ts";

describe("decide", () => {
  let w: World;
  let tenantId: string;
  beforeAll(async () => {
    w = await createWorld();
    tenantId = (await w.tenant()).id;
  });
  afterAll(() => w.close());

  const submit = async (body = "Keeps my tea warm for an hour.") =>
    (await w.core.submitReview(tenantId, reviewInput({ content: { body, rating: 2 } }))).reviewId;
  const stateOf = async (id: string) =>
    (await w.pool.query<{ state: string }>("select state from review where id = $1", [id])).rows[0]
      ?.state;
  const decisionCount = async (id: string) =>
    Number(
      (
        await w.pool.query<{ n: string }>("select count(*) n from decision where review_id = $1", [
          id,
        ])
      ).rows[0]?.n,
    );

  it("refuses a reject with no reason, and changes nothing", async () => {
    const id = await submit();
    await expect(
      w.core.decide(
        tenantId,
        id,
        { action: "reject", evidence: { kind: "span", quote: "tea" } },
        lead,
        "c-no-reason",
      ),
    ).rejects.toMatchObject({ code: "reason_required" });
    expect(await stateOf(id)).toBe("pending");
    expect(await decisionCount(id)).toBe(0);
  });

  it("refuses a reason outside the closed set, including one about the rating", async () => {
    const id = await submit();
    await expect(
      w.core.decide(
        tenantId,
        id,
        { action: "reject", reason: "low_rating", evidence: { kind: "span", quote: "tea" } },
        lead,
        "c-bad-reason",
      ),
    ).rejects.toMatchObject({ code: "reason_unknown" });
    expect(await stateOf(id)).toBe("pending");
  });

  it("is also refused by the database, whatever the app does", async () => {
    const id = await submit();
    await expect(
      w.pool.query(
        `insert into decision (tenant_id, review_id, revision_n, scope, action, evidence, actor_kind,
           actor_id, state_before, state_after, command_id, at)
         values ($1, $2, 1, 'review', 'reject', '{"kind": "note"}', 'person', 'p', 'pending',
           'rejected', 'raw-1', now())`,
        [tenantId, id],
      ),
    ).rejects.toMatchObject({ constraint: "decision_reason_required" });
  });

  it("refuses an agent and a rule that try to reject: they propose or publish only", async () => {
    const id = await submit();
    const command = {
      action: "reject",
      reason: "unrelated",
      evidence: { kind: "span", quote: "tea" },
    };
    await expect(w.core.decide(tenantId, id, command, agent, "c-agent")).rejects.toMatchObject({
      code: "actor_not_allowed",
    });
    const rule = { kind: "rule", name: "deadline", policyVersion: 1 } as const;
    await expect(w.core.decide(tenantId, id, command, rule, "c-rule")).rejects.toMatchObject({
      code: "actor_not_allowed",
    });
    expect(await stateOf(id)).toBe("pending");
  });

  it("checks the evidence on the server: the quote must be in the review", async () => {
    const id = await submit();
    await expect(
      w.core.decide(
        tenantId,
        id,
        { action: "reject", reason: "unrelated", evidence: { kind: "span", quote: "not in it" } },
        lead,
        "c-quote",
      ),
    ).rejects.toMatchObject({ code: "quote_not_in_review" });
    expect(await stateOf(id)).toBe("pending");
  });

  it("rejects with a closed reason, retains the review and logs the decision", async () => {
    const id = await submit();
    const decision = await w.core.decide(
      tenantId,
      id,
      {
        action: "reject",
        reason: "unrelated",
        evidence: { kind: "span", quote: "warm for an hour" },
      },
      lead,
      "c-reject",
    );
    expect(decision).toMatchObject({
      action: "reject",
      reason: "unrelated",
      stateBefore: "pending",
      stateAfter: "rejected",
      actor: { kind: "person", id: lead.kind === "person" ? lead.id : "", role: "lead" },
    });
    expect(await stateOf(id)).toBe("rejected");
    const timeline = await w.core.auditTimeline(tenantId, id);
    expect(timeline.map((entry) => entry.kind)).toContain("decision");
  });

  it("is idempotent on the command id, and refuses the same id with a different command", async () => {
    const id = await submit();
    const first = await w.core.decide(tenantId, id, { action: "publish" }, lead, "c-idem");
    const again = await w.core.decide(tenantId, id, { action: "publish" }, lead, "c-idem");
    expect(again).toEqual(first);
    expect(await decisionCount(id)).toBe(1);
    await expect(
      w.core.decide(
        tenantId,
        id,
        { action: "unpublish", reason: "unrelated", evidence: { kind: "span", quote: "tea" } },
        lead,
        "c-idem",
      ),
    ).rejects.toMatchObject({ code: "command_conflict" });
  });

  it("undoes a reject back to pending, and keeps the reverted decision in the log", async () => {
    const id = await submit();
    const reject = await w.core.decide(
      tenantId,
      id,
      { action: "reject", reason: "unrelated", evidence: { kind: "span", quote: "tea" } },
      lead,
      "c-r1",
    );
    const revert = await w.core.decide(
      tenantId,
      id,
      { action: "revert", decisionId: reject.id },
      lead,
      "c-r2",
    );
    expect(revert).toMatchObject({
      action: "revert",
      stateBefore: "rejected",
      stateAfter: "pending",
      revertsDecisionId: reject.id,
    });
    expect(await stateOf(id)).toBe("pending");
    expect(await decisionCount(id)).toBe(2);
    // A decision that was already reverted cannot be reverted again.
    await expect(
      w.core.decide(tenantId, id, { action: "revert", decisionId: reject.id }, lead, "c-r3"),
    ).rejects.toMatchObject({ code: "illegal_transition" });
  });

  it("undoes an unpublish back to published", async () => {
    const id = await submit();
    await w.core.decide(tenantId, id, { action: "publish" }, lead, "c-u1");
    const unpublish = await w.core.decide(
      tenantId,
      id,
      { action: "unpublish", reason: "personal_info", evidence: { kind: "span", quote: "tea" } },
      lead,
      "c-u2",
    );
    expect(await stateOf(id)).toBe("unpublished");
    await w.core.decide(tenantId, id, { action: "revert", decisionId: unpublish.id }, lead, "c-u3");
    expect(await stateOf(id)).toBe("published");
  });

  it("cannot revert a publish, and cannot revert a decision that is not the latest", async () => {
    const id = await submit();
    const publish = await w.core.decide(tenantId, id, { action: "publish" }, lead, "c-v1");
    await expect(
      w.core.decide(tenantId, id, { action: "revert", decisionId: publish.id }, lead, "c-v2"),
    ).rejects.toMatchObject({ code: "illegal_transition" });
    await expect(
      w.core.decide(
        tenantId,
        id,
        { action: "revert", decisionId: "11111111-1111-4111-8111-111111111111" },
        lead,
        "c-v3",
      ),
    ).rejects.toMatchObject({ code: "illegal_transition" });
  });

  it("keeps the decision log append-only", async () => {
    const id = await submit();
    const d = await w.core.decide(tenantId, id, { action: "publish" }, lead, "c-append");
    await expect(
      w.pool.query("update decision set at = now() where id = $1", [d.id]),
    ).rejects.toThrow(/append-only/);
    await expect(w.pool.query("delete from decision where id = $1", [d.id])).rejects.toThrow(
      /append-only/,
    );
  });
});
