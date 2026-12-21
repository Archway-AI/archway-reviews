// Round 9 P2-01: decidedReview read the decision history and the effective decision in separate
// statements, so a change_reason committing between them answered 409 review_undecided for a
// review that stayed rejected. It now locks the review row first and waits for the decision.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

describe("decidedReview under a concurrent change_reason", () => {
  let w: World;
  let tenantId: string;
  let gate: { readonly entered: () => void; readonly release: Promise<void> } | null = null;
  beforeAll(async () => {
    w = await createWorld({
      beforeCommit: async () => {
        const held = gate;
        gate = null;
        if (!held) return;
        held.entered();
        await held.release;
      },
    });
    tenantId = (await w.tenant()).id;
  });
  afterAll(() => w.close());

  it("waits for the in-flight change_reason and returns its decision", async () => {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({ content: { body: "Call me at +1 415 555 0100 about this mug", rating: 2 } }),
    );
    const first = await w.decide(
      tenantId,
      reviewId,
      { action: "reject", reason: "unrelated", evidence: { kind: "span", quote: "Call me" } },
      lead,
      "r9-lock-reject",
    );

    let open: (() => void) | undefined;
    const release = new Promise<void>((resolve) => {
      open = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      gate = { entered: resolve, release };
    });
    const changing = w.core.decide(
      tenantId,
      reviewId,
      {
        action: "change_reason",
        decisionId: first.id,
        reason: "personal_info",
        evidence: { kind: "span", quote: "+1 415 555 0100" },
      },
      lead,
      "r9-lock-change",
    );
    await entered;

    let settled = false;
    const reading = w.core.decidedReview(tenantId, reviewId).finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(settled).toBe(false);

    open?.();
    const changed = await changing;
    const view = await reading;
    expect(view.state).toBe("rejected");
    expect(view.decision).toMatchObject({
      id: changed.id,
      action: "reject",
      reason: "personal_info",
    });
  });
});
