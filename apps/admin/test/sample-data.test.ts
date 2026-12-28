import { describe, expect, it } from "vitest";
import {
  isCheckoutCroConfig,
  isCheckoutExperiment,
  isCheckoutExperimentList,
} from "../../../src/domain/checkout-cro-spec.ts";
import {
  createReviewsAdminClient,
  ReviewsAdminApiError,
  type ReviewsAdminClient,
} from "../src/client.ts";
import {
  createSampleReviewsAdminClient,
  SAMPLE_PRODUCTS,
  SAMPLE_TENANT_ID,
} from "../src/studio/sample-data.ts";

type Rec = Record<string, unknown>;

const FIXED_NOW = new Date("2026-06-15T12:00:00.000Z");

function fresh(): ReviewsAdminClient {
  return createSampleReviewsAdminClient({ now: () => FIXED_NOW });
}

async function apiError(promise: Promise<unknown>): Promise<ReviewsAdminApiError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ReviewsAdminApiError) return error;
    throw error;
  }
  throw new Error("Expected the call to be refused");
}

function keysAtAnyDepth(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) keysAtAnyDepth(item, into);
  } else if (typeof value === "object" && value !== null && !(value instanceof Date)) {
    for (const [key, child] of Object.entries(value)) {
      into.add(key);
      keysAtAnyDepth(child, into);
    }
  }
  return into;
}

function noteRejection(text: string) {
  return {
    decision: { action: "reject", revision: 1, reason: "fake", evidence: { kind: "note", text } },
    commandId: `cmd-reject-${text.length}`,
  };
}

function flagRejection(reason: string) {
  return {
    action: "reject",
    revision: 1,
    reason,
    evidence: { kind: "flag", flagId: "flag-rev-q-102-1" },
  };
}

const LONG_NOTE = "Near-identical text to other submissions and nothing about the product.";

describe("sample data: rating-blind queue", () => {
  it("never exposes a rating key at any depth", async () => {
    const client = fresh();
    const queue = await client.getModerationQueue();
    expect(queue.length).toBeGreaterThanOrEqual(5);
    expect(keysAtAnyDepth(queue).has("rating")).toBe(false);
    const item = await client.getModerationItem("rev-q-101");
    expect(keysAtAnyDepth(item).has("rating")).toBe(false);
    expect(keysAtAnyDepth(await client.getModerationAlerts()).has("rating")).toBe(false);
  });

  it("seeds clean and flagged items, media, and an edit of a published review", async () => {
    const queue = await fresh().getModerationQueue();
    const screenings = new Set(queue.map((item) => item.review.pending.screening));
    expect(screenings).toEqual(new Set(["clean", "flagged"]));
    const checks = queue.flatMap((item) => item.review.pending.flags.map((flag) => flag.check));
    expect(checks.some((check) => check === "personal_info" || check === "profanity")).toBe(true);
    expect(
      queue.some((item) => (item.review.media ?? []).some((media) => media.kind === "image")),
    ).toBe(true);
    const edit = queue.find((item) => item.published !== null);
    expect(edit?.review.pending.n).toBeGreaterThan(edit?.published?.n ?? Infinity);
  });
});

describe("sample data: decisions", () => {
  it("publishes a review into the decided list with its rating and updates setup counts", async () => {
    const client = fresh();
    const before = await client.getSetupStatus();
    await client.decideReview("rev-q-101", {
      decision: { action: "publish", revision: 1 },
      commandId: "cmd-publish-101",
    });
    const queue = await client.getModerationQueue();
    expect(queue.some((item) => item.review.id === "rev-q-101")).toBe(false);
    const decided = await client.getDecidedReview("rev-q-101");
    expect(decided.state).toBe("published");
    expect(decided.revision.rating).toBe(4);
    const timeline = await client.getReviewTimeline("rev-q-101");
    expect(timeline.entries.map((entry) => entry.kind)).toEqual(["revision", "decision"]);
    const after = await client.getSetupStatus();
    expect(after.counts.pendingModeration).toBe(before.counts.pendingModeration - 1);
    expect(after.counts.publishedReviews).toBe(before.counts.publishedReviews + 1);
    expect(after.counts.decidedReviews).toBe(before.counts.decidedReviews + 1);
  });

  it("refuses a reject with a short note and accepts a note of 20 or more characters", async () => {
    const client = fresh();
    const refused = await apiError(client.decideReview("rev-q-101", noteRejection("too short")));
    expect(refused.status).toBe(422);
    expect(refused.code).toBe("note_too_short");
    expect((await client.getModerationQueue()).some((i) => i.review.id === "rev-q-101")).toBe(true);
    await client.decideReview("rev-q-101", noteRejection(LONG_NOTE));
    const rejected = await client.listDecidedReviews({ state: "rejected" });
    expect(rejected.items.find((item) => item.id === "rev-q-101")?.rating).toBe(4);
  });

  it("accepts a cited flag as evidence and refuses a flag of the wrong check", async () => {
    const client = fresh();
    const mismatch = await apiError(
      client.decideReview("rev-q-102", {
        decision: flagRejection("spam_or_advertising"),
        commandId: "c1",
      }),
    );
    expect(mismatch.code).toBe("flag_check_mismatch");
    await client.decideReview("rev-q-102", {
      decision: flagRejection("personal_info"),
      commandId: "c2",
    });
    expect((await client.getDecidedReview("rev-q-102")).state).toBe("rejected");
  });

  it("refuses a stale revision with 409 revision_mismatch", async () => {
    const error = await apiError(
      fresh().decideReview("rev-q-101", {
        decision: { action: "publish", revision: 2 },
        commandId: "cmd-stale",
      }),
    );
    expect(error.status).toBe(409);
    expect(error.code).toBe("revision_mismatch");
  });

  it("is idempotent per command id and refuses a different command under the same id", async () => {
    const client = fresh();
    const input = { decision: { action: "publish", revision: 1 }, commandId: "cmd-once" };
    const first = await client.decideReview("rev-q-104", input);
    const second = await client.decideReview("rev-q-104", input);
    expect(second).toEqual(first);
    expect((await client.getReviewTimeline("rev-q-104")).entries).toHaveLength(2);
    const conflict = await apiError(
      client.decideReview("rev-q-103", { ...input, decision: { action: "publish", revision: 1 } }),
    );
    expect(conflict.code).toBe("command_conflict");
  });

  it("unpublishes, reverts a rejection back into the queue, and changes a reason", async () => {
    const client = fresh();
    await client.decideReview("rev-d-201", {
      decision: {
        action: "unpublish",
        revision: 1,
        reason: "fake",
        evidence: { kind: "note", text: LONG_NOTE },
      },
      commandId: "cmd-unpublish",
    });
    expect((await client.getDecidedReview("rev-d-201")).state).toBe("unpublished");

    const rejected = (await client.getDecidedReview("rev-d-210")).decision;
    await client.decideReview("rev-d-210", {
      decision: { action: "revert", decisionId: rejected.id },
      commandId: "cmd-revert",
    });
    const queue = await client.getModerationQueue();
    expect(queue.some((item) => item.review.id === "rev-d-210")).toBe(true);
    expect(keysAtAnyDepth(queue).has("rating")).toBe(false);
    expect((await apiError(client.getDecidedReview("rev-d-210"))).status).toBe(404);

    const unpublished = (await client.getDecidedReview("rev-d-211")).decision;
    await client.decideReview("rev-d-211", {
      decision: {
        action: "change_reason",
        decisionId: unpublished.id,
        reason: "fake",
        evidence: { kind: "note", text: LONG_NOTE },
      },
      commandId: "cmd-change",
    });
    expect((await client.getDecidedReview("rev-d-211")).decision.reason).toBe("fake");
  });

  it.each([
    ["rev-d-211", "unpublished", "published"],
    ["rev-d-210", "rejected", "pending"],
  ] as const)(
    "R10 P2-06 records a reason change on %s through the reverted state",
    async (reviewId, current, intermediate) => {
      const client = fresh();
      const target = (await client.getDecidedReview(reviewId)).decision;
      await client.decideReview(reviewId, {
        decision: {
          action: "change_reason",
          decisionId: target.id,
          reason: "fake",
          evidence: { kind: "note", text: LONG_NOTE },
        },
        commandId: `cmd-change-${reviewId}`,
      });
      const decisions = (await client.getReviewTimeline(reviewId)).entries.flatMap((entry) =>
        entry.kind === "decision" ? [entry.decision] : [],
      );
      expect(
        decisions.slice(-2).map(({ action, stateBefore, stateAfter }) => ({
          action,
          stateBefore,
          stateAfter,
        })),
      ).toEqual([
        { action: "revert", stateBefore: current, stateAfter: intermediate },
        { action: target.action, stateBefore: intermediate, stateAfter: current },
      ]);
    },
  );

  it("R9 P2-07 restores the publish decision after an unpublish is reverted", async () => {
    const client = fresh();
    const published = (await client.getDecidedReview("rev-d-201")).decision;
    expect(published.action).toBe("publish");
    await client.decideReview("rev-d-201", {
      decision: {
        action: "unpublish",
        revision: 1,
        reason: "fake",
        evidence: { kind: "note", text: LONG_NOTE },
      },
      commandId: "cmd-unpublish-201",
    });
    const unpublish = (await client.getDecidedReview("rev-d-201")).decision;
    await client.decideReview("rev-d-201", {
      decision: { action: "revert", decisionId: unpublish.id },
      commandId: "cmd-revert-201",
    });

    const detail = await client.getDecidedReview("rev-d-201");
    expect(detail.state).toBe("published");
    expect(detail.decision).toEqual(published);
    const listed = (await client.listDecidedReviews({ limit: 100 })).items.find(
      (item) => item.id === "rev-d-201",
    );
    expect(listed?.decision).toMatchObject({
      id: published.id,
      kind: "publish",
      at: published.at,
    });
    const actions = (await client.getReviewTimeline("rev-d-201")).entries.flatMap((entry) =>
      entry.kind === "decision" ? [entry.decision.action] : [],
    );
    expect(actions.slice(-2)).toEqual(["unpublish", "revert"]);
  });

  it("publishing an edit keeps the review published with the new revision", async () => {
    const client = fresh();
    await client.decideReview("rev-d-208", {
      decision: { action: "publish", revision: 2 },
      commandId: "cmd-edit",
    });
    const decided = await client.getDecidedReview("rev-d-208");
    expect(decided.revision.n).toBe(2);
    expect(decided.revision.rating).toBe(1);
  });

  it("keeps a pending edit off the queue while its review is unpublished", async () => {
    const client = fresh();
    await client.decideReview("rev-d-208", {
      decision: {
        action: "unpublish",
        revision: 1,
        reason: "fake",
        evidence: { kind: "note", text: LONG_NOTE },
      },
      commandId: "cmd-unpublish-208",
    });
    expect((await client.getModerationQueue()).some((i) => i.review.id === "rev-d-208")).toBe(
      false,
    );
    expect((await apiError(client.getModerationItem("rev-d-208"))).status).toBe(404);
    const refused = await apiError(
      client.decideReview("rev-d-208", {
        decision: { action: "publish", revision: 2 },
        commandId: "cmd-publish-208",
      }),
    );
    expect(refused.status).toBe(409);
    expect(refused.code).toBe("illegal_transition");
    const unpublish = (await client.getDecidedReview("rev-d-208")).decision;
    await client.decideReview("rev-d-208", {
      decision: { action: "revert", decisionId: unpublish.id },
      commandId: "cmd-revert-208",
    });
    expect((await client.getModerationItem("rev-d-208")).review.pending.n).toBe(2);
    await client.decideReview("rev-d-208", {
      decision: { action: "publish", revision: 2 },
      commandId: "cmd-publish-208b",
    });
    expect((await client.getDecidedReview("rev-d-208")).revision.n).toBe(2);
  });

  it("reports a reverted flagged review as an active alert", async () => {
    const client = fresh();
    await client.decideReview("rev-q-102", {
      decision: flagRejection("personal_info"),
      commandId: "c-reject",
    });
    const rejection = (await client.getDecidedReview("rev-q-102")).decision;
    await client.decideReview("rev-q-102", {
      decision: { action: "revert", decisionId: rejection.id },
      commandId: "c-revert",
    });
    const own = (await client.getModerationAlerts({ activeOnly: false })).filter(
      (alert) => alert.reviewId === "rev-q-102",
    );
    expect(own.length).toBeGreaterThan(0);
    expect(own.every((alert) => alert.active)).toBe(true);
    const active = await client.getModerationAlerts({ activeOnly: true });
    expect(active.filter((alert) => alert.reviewId === "rev-q-102").length).toBe(own.length);
  });

  it("flips media status on reject and restore", async () => {
    const client = fresh();
    expect((await client.moderateReviewMedia("rev-q-104", "media-104-1", "reject")).status).toBe(
      "rejected",
    );
    expect((await client.moderateReviewMedia("rev-q-104", "media-104-1", "restore")).status).toBe(
      "pending",
    );
    const preview = await client.fetchModerationMediaPreview("rev-q-104", "media-104-1");
    expect(preview.contentType).toBe("image/svg+xml");
    expect(preview.bytes.length).toBeGreaterThan(0);
    expect(client.getModerationMediaPreviewUrl("rev-q-104", "media-104-1")).toBe(
      client.getModerationMediaPreviewUrl("rev-q-104", "media-104-1"),
    );
  });
});

describe("sample data: decided reviews", () => {
  it("seeds twelve decided reviews across states and ratings, including low ratings", async () => {
    const client = fresh();
    const all = await client.listDecidedReviews({ limit: 100 });
    expect(all.total).toBe(12);
    const states = new Set(all.items.map((item) => item.state));
    expect(states).toEqual(new Set(["published", "rejected", "unpublished"]));
    const published = all.items.filter((item) => item.state === "published");
    expect(published.some((item) => item.rating === 1)).toBe(true);
    expect(published.some((item) => item.rating === 2)).toBe(true);
  });

  it("filters by state, rating, product and case-insensitive search", async () => {
    const client = fresh();
    const rejected = await client.listDecidedReviews({ state: "rejected" });
    expect(rejected.items.every((item) => item.state === "rejected")).toBe(true);
    expect(rejected.total).toBe(2);
    const ones = await client.listDecidedReviews({ rating: 1 });
    expect(ones.items.length).toBeGreaterThan(0);
    expect(ones.items.every((item) => item.rating === 1)).toBe(true);
    const tray = await client.listDecidedReviews({ productId: "sku-walnut-tray" });
    expect(tray.items.every((item) => item.productId === "sku-walnut-tray")).toBe(true);
    const search = await client.listDecidedReviews({ search: "SCRATCHES" });
    expect(search.items.map((item) => item.id)).toEqual(["rev-d-207"]);
    const byAuthor = await client.listDecidedReviews({ search: "hannah" });
    expect(byAuthor.items.map((item) => item.id)).toEqual(["rev-d-201"]);
  });

  it("names products and searches them by name or ID, most reviewed first", async () => {
    const client = fresh();
    const all = await client.listProducts();
    expect(all.map((p) => p.reviewCount)).toEqual(
      all.map((p) => p.reviewCount).toSorted((a, b) => b - a),
    );
    expect(await client.listProducts({ search: "WALNUT" })).toMatchObject([
      { productId: "sku-walnut-tray", name: "Walnut serving tray" },
    ]);
    expect(await client.listProducts({ search: "sku-walnut-tray" })).toHaveLength(1);
    expect(await client.listProducts({ search: "%" })).toEqual([]);
    expect((await client.getDecidedReview("rev-d-201")).productName).toEqual(expect.any(String));
  });

  it("paginates with limit, offset and total", async () => {
    const client = fresh();
    const first = await client.listDecidedReviews({ limit: 5, offset: 0 });
    const second = await client.listDecidedReviews({ limit: 5, offset: 5 });
    const last = await client.listDecidedReviews({ limit: 5, offset: 10 });
    expect([first.items.length, second.items.length, last.items.length]).toEqual([5, 5, 2]);
    expect(first.total).toBe(12);
    const ids = [...first.items, ...second.items, ...last.items].map((item) => item.id);
    expect(new Set(ids).size).toBe(12);
    expect((await apiError(client.listDecidedReviews({ limit: 0 }))).status).toBe(400);
  });

  it("refuses to reuse an accepted reply command in the same store", async () => {
    const client = fresh();
    const input = {
      commandId: crypto.randomUUID(),
      body: "Thanks!",
      shownOnSite: true,
      emailed: false,
    };
    await client.postReply("rev-d-205", input);
    expect((await apiError(client.postReply("rev-d-205", input))).status).toBe(409);
    expect((await fresh().postReply("rev-d-205", input)).reviewId).toBe("rev-d-205");
  });

  it("blocks a lint-failing reply unless a lead override is given", async () => {
    const client = fresh();
    const body = "If you remove your review we will send you a refund.";
    const blocked = await apiError(
      client.postReply("rev-d-205", { body, shownOnSite: true, emailed: false }),
    );
    expect(blocked.status).toBe(422);
    expect(blocked.code).toBe("reply_lint_blocked");
    const allowed = await client.postReply("rev-d-205", {
      body,
      shownOnSite: true,
      emailed: false,
      leadOverride: true,
    });
    expect(allowed.reviewId).toBe("rev-d-205");
    const clean = await client.postReply("rev-d-205", {
      body: "Thank you for the feedback, Grace.",
      shownOnSite: true,
      emailed: false,
    });
    const listed = (await client.listDecidedReviews({ search: "Grace" })).items[0];
    expect(listed?.replyCount).toBe(2);
    expect(listed).not.toHaveProperty("replies");
    expect((await client.getDecidedReview("rev-d-205")).replyCount).toBe(2);
    const page = await client.listReviewReplies("rev-d-205");
    expect(page.items.map((reply) => reply.id)).toEqual([allowed.id, clean.id]);
    expect(page.total).toBe(2);
    const second = await client.listReviewReplies("rev-d-205", { limit: 1, offset: 1 });
    expect(second.items.map((reply) => reply.id)).toEqual([clean.id]);
    expect(second).toMatchObject({ total: 2, limit: 1, offset: 1 });
    expect(clean.id).not.toBe(allowed.id);
  });

  it("refuses AI drafts and checked replies for a personal information decision", async () => {
    const client = fresh();
    const id = "rev-d-210";
    const { revision, decision, replyCount } = await client.getDecidedReview(id);
    const expectedSource = { revision: revision.n, decisionId: decision.id };
    const refusal = {
      status: 422,
      code: "invalid_content",
      detail: { reason: "personal_info_redacted" },
    };
    expect(await apiError(client.draftAiReply(id))).toMatchObject(refusal);
    expect(await apiError(client.draftAiReply(id, expectedSource))).toMatchObject(refusal);
    const input = {
      commandId: crypto.randomUUID(),
      body: "Thank you for your feedback.",
      shownOnSite: true,
      emailed: false,
    };
    expect(await apiError(client.postReply(id, { ...input, expectedSource }))).toMatchObject(
      refusal,
    );
    expect((await client.getDecidedReview(id)).replyCount).toBe(replyCount);
    expect((await client.postReply("rev-d-205", input)).shownOnSite).toBe(true);
  });

  it("drafts a polite reply that needs human approval and sets attributes and affiliation", async () => {
    const client = fresh();
    const draft = await client.draftAiReply("rev-d-203");
    expect(draft.requiresHumanApproval).toBe(true);
    expect(draft.lint.clean).toBe(true);
    const attributes = await client.setReviewAttributes("rev-d-203", [
      { attributeKey: "fit", attributeLabel: "Fit", valueText: "Snug", numericScale: 4 },
    ]);
    expect(attributes).toHaveLength(1);
    expect(
      (await client.listDecidedReviews({ search: "stopped heating" })).items[0]?.attributes,
    ).toHaveLength(1);
    const result = await client.setReviewAffiliation("rev-d-203", {
      affiliation: "affiliated",
      reason: "Reviewer is a reseller",
      commandId: "aff-1",
    });
    expect(result.affiliation).toBe("affiliated");
    expect(
      (await client.listDecidedReviews({ search: "stopped heating" })).items[0]?.affiliation,
    ).toBe("affiliated");
  });

  it("writes a balanced summary with the full rating range", async () => {
    const summary = await fresh().generateAiSummary("sku-pour-over-kettle", { force: true });
    expect(summary.positiveThemes.length).toBeGreaterThan(0);
    expect(summary.criticalThemes.length).toBeGreaterThan(0);
    expect(summary.minRatingSeen).toBe(1);
    expect(summary.maxRatingSeen).toBe(5);
  });
});

describe("sample data: questions, incentives, webhooks, billing", () => {
  it("filters questions and mutates them", async () => {
    const client = fresh();
    expect(await client.listQaQueue({ state: "pending" })).toHaveLength(2);
    expect((await client.moderateQuestion("qa-1", "published")).publishedAt).not.toBeNull();
    expect(await client.listQaQueue({ state: "pending" })).toHaveLength(1);
    const answer = await client.answerQuestion("qa-1", { body: "Yes, it works on induction." });
    expect(answer.authorKind).toBe("merchant");
    expect((await apiError(client.answerQuestion("qa-5", { body: "Hello there" }))).status).toBe(
      409,
    );
  });

  it("returns a webhook signing secret once and never lists it", async () => {
    const client = fresh();
    const created = await client.createOutboundWebhook({
      url: "https://hooks.example.com/second",
      topics: ["review.published"],
    });
    expect(created.signingSecret).toMatch(/^whsec_sample_[0-9a-f]{32}$/);
    const other = await client.createOutboundWebhook({
      url: "https://hooks.example.com/third",
      topics: ["review.published"],
    });
    expect(other.signingSecret).not.toBe(created.signingSecret);
    const listed = await client.listOutboundWebhooks();
    expect(listed).toHaveLength(3);
    expect(JSON.stringify(listed)).not.toContain("whsec_");
    expect(JSON.stringify(await client.getSetupStatus())).not.toContain("whsec_");
    await client.deleteOutboundWebhook(created.endpoint.id);
    expect(await client.listOutboundWebhooks()).toHaveLength(2);
    expect((await apiError(client.deleteOutboundWebhook("missing"))).status).toBe(404);
  });

  it("starts a subscription at the store's admin charge page without changing the active plan", async () => {
    const client = fresh();
    const result = await client.createBillingSubscription({
      planTier: "scale",
      billingInterval: "annual",
      returnUrl: "https://fieldworkgoods.example.com/admin/billing",
    });
    expect(
      result.confirmationUrl.startsWith("https://fieldworkgoods.myshopify.com/admin/charges/"),
    ).toBe(true);
    expect(result.subscription.status).toBe("pending");
    expect((await client.getBillingSubscription()).subscription.planTier).toBe("growth");
  });

  it("issues an incentive once per review and honors the program", async () => {
    const client = fresh();
    const first = await client.issueIncentive("rev-d-205");
    expect(first).toMatchObject({ issued: true, alreadyIssued: false });
    expect(await client.issueIncentive("rev-d-205")).toMatchObject({ alreadyIssued: true });
    const program = await client.getIncentiveProgram();
    await client.updateIncentiveProgram({ ...program, enabled: false });
    expect(await client.issueIncentive("rev-d-207")).toEqual({
      issued: false,
      reason: "program_disabled",
    });
    expect((await client.listIncentiveIssuances()).length).toBe(3);
  });
});

describe("sample data: profile and setup progress", () => {
  it("starts the checklist partly done", async () => {
    const status = await fresh().getSetupStatus();
    expect(status.tenantId).toBe(SAMPLE_TENANT_ID);
    expect(status.host.connected).toBe(true);
    expect(status.metafieldSync).toMatchObject({ enabled: true, syncedProducts: 0 });
    expect(status.requests).toMatchObject({ enabled: true, senderConfigured: false });
    expect(status.counts.decidedReviews).toBeGreaterThan(0);
  });

  it("plans and applies a profile, changing the export and setup progress", async () => {
    const client = fresh();
    const exported = await client.exportProfile();
    expect(exported.profile.host.shopDomain).toBe("fieldworkgoods.myshopify.com");
    expect(exported.profile.requestPolicy.senderDomain).toBe("fieldworkgoods.example.com");
    const proposal = {
      ...exported.profile,
      requestPolicy: { ...exported.profile.requestPolicy, senderAdapter: "resend" },
      widgets: { ...exported.profile.widgets, pageSize: 20 },
    };
    const plan = await client.planProfile(proposal);
    expect(plan.changes.map((change) => change.path)).toEqual([
      "requestPolicy.senderAdapter",
      "widgets.pageSize",
    ]);
    expect(plan.planHash).toMatch(/^[0-9a-f]{64}$/);
    expect((await client.planProfile(proposal)).planHash).toBe(plan.planHash);

    const stale = await apiError(
      client.applyProfile({ profile: proposal, expectedVersion: 1, planHash: plan.planHash }),
    );
    expect(stale.status).toBe(409);
    const wrongHash = await apiError(
      client.applyProfile({
        profile: proposal,
        expectedVersion: exported.version,
        planHash: "0".repeat(64),
      }),
    );
    expect(wrongHash.status).toBe(409);

    const applied = await client.applyProfile({
      profile: proposal,
      expectedVersion: exported.version,
      planHash: plan.planHash,
    });
    expect(applied).toEqual({ version: exported.version + 1, changed: true });
    const after = await client.exportProfile();
    expect(after.profile.requestPolicy.senderAdapter).toBe("resend");
    expect(after.profile.widgets.pageSize).toBe(20);
    const status = await client.getSetupStatus();
    expect(status.requests.senderConfigured).toBe(true);
    expect(status.metafieldSync.syncedProducts).toBe(SAMPLE_PRODUCTS.length);
  });

  it("refuses an invalid profile with profile_invalid", async () => {
    const client = fresh();
    const exported = await client.exportProfile();
    const error = await apiError(
      client.planProfile({
        ...exported.profile,
        requestPolicy: { ...exported.profile.requestPolicy, delayDays: -4 },
      }),
    );
    expect(error.status).toBe(422);
    expect(error.code).toBe("profile_invalid");
  });

  it("keeps state separate between clients", async () => {
    const a = fresh();
    const b = fresh();
    await a.decideReview("rev-q-101", {
      decision: { action: "publish", revision: 1 },
      commandId: "cmd-a",
    });
    expect((await a.getModerationQueue()).length).toBe(4);
    expect((await b.getModerationQueue()).length).toBe(5);
  });
});

describe("sample data: config v1", () => {
  it("round-trips export, validate, diff, dry run and apply with a revision bump", async () => {
    const client = fresh();
    const exported = await client.exportConfigV1();
    expect(exported.config.schema).toBe("archway.reviews.config.v1");
    expect((await client.validateConfigV1(exported.config)).valid).toBe(true);
    expect((await client.diffConfigV1(exported.config)).has_changes).toBe(false);

    const changed = {
      ...exported.config,
      resources: {
        ...exported.config.resources,
        widgets: { ...exported.config.resources.widgets, page_size: 24 },
      },
    };
    const plan = await client.diffConfigV1(changed);
    expect(plan.has_changes).toBe(true);
    expect(plan.operations.find((op) => op.resource === "widgets")?.action).toBe("update");
    expect(plan.plan_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(plan.unmanaged.length).toBeGreaterThan(0);

    const dry = await client.applyConfigV1({ config: changed });
    expect(dry).toMatchObject({ dry_run: true, applied: false });
    expect((await client.exportConfigV1()).revision).toBe(exported.revision);

    const missing = await apiError(client.applyConfigV1({ config: changed, dryRun: false }));
    expect(missing.status).toBe(428);
    const receipt = await client.applyConfigV1({
      config: changed,
      dryRun: false,
      expectedRevision: plan.base_revision,
      planHash: plan.plan_hash,
      idempotencyKey: "apply-1",
    });
    expect(receipt.applied).toBe(true);
    expect(receipt.after_revision).not.toBe(receipt.before_revision);
    expect((await client.exportProfile()).profile.widgets.pageSize).toBe(24);
    expect((await client.exportConfigV1()).revision).toBe(receipt.after_revision);
    const replay = await client.applyConfigV1({
      config: changed,
      dryRun: false,
      expectedRevision: plan.base_revision,
      planHash: plan.plan_hash,
      idempotencyKey: "apply-1",
    });
    expect(replay.idempotent_replay).toBe(true);
  });

  it("exports, validates and applies request_policy.email_template like the backend", async () => {
    const client = fresh();
    const exported = await client.exportConfigV1();
    expect(exported.config.resources.request_policy).not.toHaveProperty("email_template");
    const emailTemplate = {
      subject_template: "How was {{productTitle}}?",
      reminder_subject_template: "Still thinking about {{productTitle}}?",
      heading: "Tell {{storeName}} what you think",
      intro_body: "Every honest review helps.",
      cta_label: "Write a review",
      logo_url: null,
      accent_color: "#112233",
      show_product_thumbnails: true,
      show_quick_star_links: false,
    };
    const withTemplate = {
      ...exported.config,
      resources: {
        ...exported.config.resources,
        request_policy: {
          ...exported.config.resources.request_policy,
          email_template: emailTemplate,
        },
      },
    };
    expect((await client.validateConfigV1(withTemplate)).valid).toBe(true);
    const plan = await client.diffConfigV1(withTemplate);
    await client.applyConfigV1({
      config: withTemplate,
      dryRun: false,
      expectedRevision: plan.base_revision,
      planHash: plan.plan_hash,
      idempotencyKey: "email-template-1",
    });
    expect((await client.exportConfigV1()).config.resources.request_policy.email_template).toEqual(
      emailTemplate,
    );

    const camelCase = await client.validateConfigV1({
      ...withTemplate,
      resources: {
        ...withTemplate.resources,
        request_policy: {
          ...withTemplate.resources.request_policy,
          email_template: { subjectTemplate: "x" },
        },
      },
    });
    expect(camelCase.valid).toBe(false);
    expect(camelCase.issues.map((issue) => issue.path)).toContain(
      "resources.request_policy.email_template.subjectTemplate",
    );
  });

  it("reports validation issues for a bad document", async () => {
    const result = await fresh().validateConfigV1({
      schema: "archway.reviews.config.v1",
      schema_version: "1",
      resources: { widgets: { page_size: 9000 } },
    });
    expect(result.valid).toBe(false);
    expect(result.issues[0]?.path).toBe("resources.widgets.page_size");
    expect(result.canonical).toBeNull();
  });
});

describe("sample data: feeds, syndication, groups, imports, experiments", () => {
  it("rotates a feed token and marks the channel configured", async () => {
    const client = fresh();
    const before = await client.listFeedStatus();
    expect(Object.keys(before).toSorted()).toEqual([
      "google_v2_4",
      "meta_commerce",
      "retail_syndication",
      "tiktok_shop",
    ]);
    expect(before.meta_commerce.configured).toBe(false);
    const first = await client.rotateFeedToken("meta_commerce");
    const second = await client.rotateFeedToken("meta_commerce");
    expect(first.channel).toBe("meta_commerce");
    expect(first.path).toBe(`/v1/feeds/meta_commerce/${first.token}`);
    expect(second.token).not.toBe(first.token);
    const after = await client.listFeedStatus();
    expect(after.meta_commerce.configured).toBe(true);
    expect(JSON.stringify(after)).not.toContain(first.token);
  });

  it("queues and dispatches syndication deliveries", async () => {
    const client = fresh();
    const queued = await client.enqueueSyndicationDelivery({ targetId: "tgt-1", batchKey: "june" });
    expect(queued.duplicate).toBe(false);
    expect(
      await client.enqueueSyndicationDelivery({ targetId: "tgt-1", batchKey: "june" }),
    ).toMatchObject({
      duplicate: true,
      deliveryId: queued.deliveryId,
    });
    expect(await client.dispatchSyndicationDeliveries()).toMatchObject({
      claimed: 1,
      delivered: 1,
    });
    expect((await client.listSyndicationDeliveries({ status: "pending" })).length).toBe(0);
    const [current] = await client.listSyndicationTargets();
    await client.disableSyndicationTarget("tgt-1", current!.updatedAt.toISOString());
    expect((await client.listSyndicationTargets())[0]?.enabled).toBe(false);
  });

  it("edits a delivery target in place by partner when the channel changes", async () => {
    const client = fresh();
    const [loaded] = await client.listSyndicationTargets();
    const saved = await client.upsertSyndicationTarget({
      partner: "shop_app",
      channel: "google_v2_4",
      transport: "https_push",
      expectedUpdatedAt: loaded!.updatedAt.toISOString(),
    });
    expect(saved.id).toBe("tgt-1");
    expect(saved.endpointUrl).toBe("https://syndication.example.com/ingest");
    const targets = await client.listSyndicationTargets();
    expect(targets.map((target) => [target.id, target.channel])).toEqual([
      ["tgt-1", "google_v2_4"],
    ]);
  });

  it("refuses a delivery edit opened before the target was disabled", async () => {
    const client = fresh();
    const [loaded] = await client.listSyndicationTargets();
    await client.disableSyndicationTarget("tgt-1", loaded!.updatedAt.toISOString());
    const error = await apiError(
      client.upsertSyndicationTarget({
        partner: "shop_app",
        channel: "retail_syndication",
        transport: "https_push",
        enabled: true,
        expectedUpdatedAt: loaded!.updatedAt.toISOString(),
      }),
    );
    expect([error.status, error.code]).toEqual([409, "stale_revision"]);
    expect((await client.listSyndicationTargets())[0]?.enabled).toBe(false);
  });

  it("advances updatedAt on consecutive edits under a fixed clock and refuses the stale disable", async () => {
    const client = fresh();
    const [loaded] = await client.listSyndicationTargets();
    const edit = (expectedUpdatedAt: Date) =>
      client.upsertSyndicationTarget({
        partner: "shop_app",
        channel: "retail_syndication",
        transport: "https_push",
        expectedUpdatedAt: expectedUpdatedAt.toISOString(),
      });
    const first = await edit(loaded!.updatedAt);
    const second = await edit(first.updatedAt);
    expect(first.updatedAt.getTime()).toBeGreaterThan(loaded!.updatedAt.getTime());
    expect(second.updatedAt.getTime()).toBeGreaterThanOrEqual(first.updatedAt.getTime() + 1);
    const error = await apiError(
      client.disableSyndicationTarget("tgt-1", first.updatedAt.toISOString()),
    );
    expect([error.status, error.code]).toEqual([409, "stale_revision"]);
    expect((await client.listSyndicationTargets())[0]?.enabled).toBe(true);
  });

  it("refuses a rolled-over expectedUpdatedAt on target upsert and disable", async () => {
    const client = fresh();
    const rolledOver = "2026-02-30T13:15:17.123Z";
    const upsert = await apiError(
      client.upsertSyndicationTarget({
        partner: "shop_app",
        channel: "retail_syndication",
        transport: "https_push",
        expectedUpdatedAt: rolledOver,
      }),
    );
    expect([upsert.status, upsert.code]).toEqual([400, "invalid_command"]);
    const disable = await apiError(client.disableSyndicationTarget("tgt-1", rolledOver));
    expect([disable.status, disable.code]).toEqual([400, "invalid_command"]);
    expect((await client.listSyndicationTargets())[0]?.enabled).toBe(true);
  });

  it.each([
    ["a tab in the title", { title: "Bad\ttitle" }],
    [
      "duplicate initial product IDs with conflicting roles",
      {
        members: [
          { productId: "sku-walnut-tray", role: "primary" as const },
          { productId: "sku-walnut-tray", role: "variant" as const },
        ],
      },
    ],
    ["an explicit empty members list", { members: [] }],
  ])("refuses group creation with %s and leaves the group list unchanged", async (_name, patch) => {
    const client = fresh();
    const before = await client.listProductGroups();
    const error = await apiError(
      client.upsertProductGroup({
        groupKey: "bad-group",
        scope: "bundle",
        title: "Bad group",
        createOnly: true,
        ...patch,
      }),
    );
    expect([error.status, error.code]).toEqual([400, "invalid_command"]);
    expect(await client.listProductGroups()).toEqual(before);
  });

  it.each([
    ["an unknown productIds field", { productIds: ["p1"] }, "productIds"],
    ["a non-boolean createOnly", { createOnly: "yes" }, "createOnly"],
  ])("refuses group creation with %s like the live API", async (_name, patch, field) => {
    const client = fresh();
    const before = await client.listProductGroups();
    const error = await apiError(
      client.upsertProductGroup({
        groupKey: "g1",
        title: "G1",
        scope: "bundle",
        ...patch,
      } as unknown as Parameters<ReviewsAdminClient["upsertProductGroup"]>[0]),
    );
    expect([error.status, error.code, error.detail]).toEqual([
      400,
      "invalid_command",
      expect.objectContaining({ field }),
    ]);
    expect(await client.listProductGroups()).toEqual(before);
  });

  it("addresses a product group whose key holds a slash", async () => {
    const client = fresh();
    const created = await client.upsertProductGroup({
      groupKey: "season/winter",
      scope: "bundle",
      title: "Winter",
      members: [{ productId: "sku-walnut-tray", role: "primary" }],
    });
    const grown = await client.addProductGroupMember("season/winter", {
      members: [{ productId: "sku-ceramic-mug-12oz", role: "bundle_component" }],
    });
    expect(grown.productIds).toEqual(["sku-walnut-tray", "sku-ceramic-mug-12oz"]);
    const share = await client.createProductGroupShare(created.groupKey, {
      targetTenantId: "tenant-b",
      targetProductId: "sku-b",
    });
    expect(await client.revokeProductGroupShare("season/winter", share.id)).toEqual({
      revoked: true,
    });
  });

  it("keeps existing roles when adding members with preserveExistingRoles", async () => {
    const client = fresh();
    await client.upsertProductGroup({
      groupKey: "keep",
      scope: "bundle",
      title: "Keep",
      members: [{ productId: "sku-walnut-tray", role: "primary" }],
    });
    const kept = await client.addProductGroupMember("keep", {
      members: [
        { productId: "sku-walnut-tray", role: "member" },
        { productId: "sku-ceramic-mug-12oz", role: "member" },
      ],
      preserveExistingRoles: true,
    });
    expect(kept.productIds).toEqual(["sku-walnut-tray", "sku-ceramic-mug-12oz"]);
    const overwritten = await client.addProductGroupMember("keep", {
      members: [{ productId: "sku-walnut-tray", role: "member" }],
    });
    expect(overwritten.productIds).toHaveLength(2);
  });

  it("persists nothing when createOnly has an unknown SKU, so a corrected retry succeeds", async () => {
    const client = fresh();
    const before = (await client.listProductGroups()).length;
    const failed = await apiError(client.upsertProductGroup(retryGroup("sku-does-not-exist")));
    expect(failed.status).toBe(422);
    expect(failed.code).toBe("invalid_reference");
    expect(await client.listProductGroups()).toHaveLength(before);

    const created = await client.upsertProductGroup(retryGroup("sku-ceramic-mug-12oz"));
    expect(created.productIds).toEqual(["sku-walnut-tray", "sku-ceramic-mug-12oz"]);
    expect(await client.listProductGroups()).toHaveLength(before + 1);
  });

  it("manages product groups and incoming shares from the sister store", async () => {
    const client = fresh();
    const groups = await client.listProductGroups();
    expect(groups.length).toBeGreaterThanOrEqual(2);
    const created = await client.upsertProductGroup({
      groupKey: "serve-set",
      scope: "bundle",
      title: "Serving set",
      members: [{ productId: "sku-walnut-tray", role: "primary" }],
    });
    const grown = await client.addProductGroupMember(created.groupKey, {
      members: [{ productId: "sku-ceramic-mug-12oz", role: "bundle_component" }],
    });
    expect(grown.productIds).toEqual(["sku-walnut-tray", "sku-ceramic-mug-12oz"]);
    expect(await client.removeProductGroupMember(created.groupKey, "sku-walnut-tray")).toEqual({
      removed: true,
    });
    const share = await client.createProductGroupShare(created.groupKey, {
      targetTenantId: "tenant-b",
      targetProductId: "sku-b",
    });
    expect(await client.revokeProductGroupShare(created.groupKey, share.id)).toEqual({
      revoked: true,
    });

    const incoming = await client.listIncomingShares();
    const pending = incoming.find((item) => item.status === "pending");
    expect(pending).toBeDefined();
    expect((await client.acceptIncomingShare(pending?.id ?? "")).status).toBe("accepted");
    expect(await client.revokeIncomingShare(pending?.id ?? "")).toEqual({ revoked: true });
  });

  it("returns an import report with detail rows", async () => {
    const report = await fresh().runImport({ format: "judgeme", payload: "a,b\n1,2\n3,4" });
    expect(report.unmapped.length).toBeGreaterThan(0);
    expect(report.conflicts.length).toBeGreaterThan(0);
    expect(report.rejectedMediaUrls.length).toBeGreaterThan(0);
    expect(report.counts.unmapped).toBe(report.unmapped.length);
    const { counts } = report;
    expect(
      counts.created + counts.merged + counts.tombstoneSkipped + counts.unmapped + counts.conflicts,
    ).toBe(counts.total);
  });

  it("reports lift for two experiments", async () => {
    const client = fresh();
    const experiments = await client.listExperiments();
    expect(experiments).toHaveLength(2);
    for (const experiment of experiments) {
      const report = await client.getExperimentLift(experiment.experimentId);
      expect(report.variants.length).toBeGreaterThanOrEqual(2);
      expect(report.variants[0]?.liftVsControl).toBeNull();
      expect(report.variants[1]?.liftVsControl?.completionPValue).toBeGreaterThanOrEqual(0);
    }
    expect((await client.refreshExperimentRollups()).upsertedRows).toBe(4);
  });

  it("derives alerts that clear when a review is decided", async () => {
    const client = fresh();
    const kinds = new Set((await client.getModerationAlerts()).map((alert) => alert.kind));
    expect(kinds).toEqual(new Set(["decision_sla", "flagged_day_3", "flagged_day_10"]));
    const before = await client.getModerationAlerts({ activeOnly: true });
    await client.decideReview("rev-q-101", {
      decision: { action: "publish", revision: 1 },
      commandId: "cmd-sla",
    });
    const after = await client.getModerationAlerts({ activeOnly: true });
    expect(after.length).toBe(before.length - 1);
    expect(before.every((alert) => alert.active)).toBe(true);
    const history = await client.getModerationAlerts();
    expect(history.length).toBe(before.length);
    expect(
      history.map((alert) => [alert.reviewId, alert.active]).filter(([, active]) => !active),
    ).toEqual([["rev-q-101", false]]);
  });
});

it("returns stable Shop batch history that survives the admin wire contract", async () => {
  let now = FIXED_NOW;
  const sample = createSampleReviewsAdminClient({ now: () => now });
  const api = createReviewsAdminClient({
    baseUrl: "https://sample.invalid",
    fetchImpl: async () => Response.json(await sample.getShopIntake()),
  });
  const first = await sample.getShopIntake();
  const decoded = await api.getShopIntake();
  expect(decoded).toEqual(first);
  expect(decoded.batches).toMatchObject([
    { status: "running", finishedAt: null, counts: null },
    {
      status: "completed",
      finishedAt: expect.any(Date),
      counts: { created: 8, queuedForModeration: 8 },
    },
    { status: "failed", finishedAt: expect.any(Date), counts: null },
  ]);
  now = new Date(FIXED_NOW.getTime() + 60_000);
  first.batches[0]!.startedAt.setTime(0);
  expect(await sample.getShopIntake()).toEqual(decoded);
});

describe("sample store selection", () => {
  it("keeps a pending edit separate and clears the pick on replacement", async () => {
    const client = fresh();
    const id = "rev-d-208";
    const before = await client.getDecidedReview(id);
    const queue = await client.getModerationItem(id);
    const initial = await client.getReviewFeature(id);
    expect(initial).toEqual({ generation: "1", revision: 1, version: 0, featured: false });
    const select = { ...initial, featured: true };
    const selected = await client.setReviewFeature(id, select);
    expect(selected).toEqual({ ...select, version: 1 });
    expect(await client.setReviewFeature(id, selected)).toEqual(selected);
    await expect(
      client.setReviewFeature(id, { ...selected, version: 2_147_483_647 }),
    ).rejects.toMatchObject({ status: 400 });
    expect(await client.getDecidedReview(id)).toEqual(before);
    expect(await client.getModerationItem(id)).toEqual(queue);
    for (const stale of [select, { ...selected, revision: 2 }, { ...selected, generation: "2" }]) {
      await expect(client.setReviewFeature(id, stale)).rejects.toMatchObject({
        status: 409,
        code: "stale_revision",
      });
    }
    await client.decideReview(id, {
      decision: { action: "publish", revision: 2 },
      commandId: "replace-pick",
    });
    expect(await client.getReviewFeature(id)).toEqual({ ...initial, revision: 2, version: 2 });
    await expect(client.setReviewFeature(id, selected)).rejects.toMatchObject({ status: 409 });
  });

  it("does not restore a pick on revert or leak it into another sample session", async () => {
    const client = fresh();
    const id = "rev-d-203";
    const initial = await client.getReviewFeature(id);
    const selected = await client.setReviewFeature(id, { ...initial, featured: true });
    expect(await fresh().getReviewFeature(id)).toEqual(initial);
    await client.decideReview(id, {
      decision: {
        action: "unpublish",
        revision: 1,
        reason: "fake",
        evidence: { kind: "note", text: LONG_NOTE },
      },
      commandId: "hide-pick",
    });
    for (const other of [id, "rev-q-101", "rev-d-210", "missing"]) {
      await expect(client.getReviewFeature(other)).rejects.toMatchObject({ status: 404 });
      await expect(client.setReviewFeature(other, initial)).rejects.toMatchObject({ status: 404 });
    }
    const { decision } = await client.getDecidedReview(id);
    await client.decideReview(id, {
      decision: { action: "revert", decisionId: decision.id },
      commandId: "restore-review",
    });
    expect(await client.getReviewFeature(id)).toEqual({ ...initial, version: 2 });
    await expect(client.setReviewFeature(id, selected)).rejects.toMatchObject({ status: 409 });
  });
});

describe("sample data: every client method", () => {
  const calls: Readonly<
    Record<keyof ReviewsAdminClient, (c: ReviewsAdminClient) => Promise<unknown>>
  > = {
    getModerationQueue: (c) => c.getModerationQueue(),
    getModerationItem: (c) => c.getModerationItem("rev-q-101"),
    setPendingEscalation: (c) =>
      c.setPendingEscalation("rev-q-101", { revision: 1, version: 0, escalated: true }),
    bulkReviewFollowUp: (c) => c.bulkReviewFollowUp({}, { action: "escalate", exclude: [] }),
    getReviewFollowUp: (c) => c.getReviewFollowUp("rev-d-201"),
    saveReviewFollowUp: (c) =>
      c.saveReviewFollowUp("rev-d-201", {
        version: 0,
        tags: ["fit"],
        note: "Review with team",
        escalated: false,
        assignment: "claim",
      }),
    exportReviewRows: (c) => c.exportReviewRows(),
    exportReviewRatings: (c) => c.exportReviewRatings({ buyer: "verified" }),
    listDecidedReviews: (c) => c.listDecidedReviews({ limit: 3, offset: 1 }),
    getDecidedReview: (c) => c.getDecidedReview("rev-d-201"),
    getReviewFeature: (c) => c.getReviewFeature("rev-d-201"),
    setReviewFeature: (c) =>
      c.setReviewFeature("rev-d-201", { generation: "1", revision: 1, version: 0, featured: true }),
    listProducts: (c) => c.listProducts(),
    listReviewReplies: (c) => c.listReviewReplies("rev-d-201"),
    getReviewTimeline: (c) => c.getReviewTimeline("rev-d-201"),
    setReviewAffiliation: (c) =>
      c.setReviewAffiliation("rev-d-201", {
        affiliation: "none",
        reason: "Checked",
        commandId: "k",
      }),
    getIntegrityReport: (c) => c.getIntegrityReport({ from: "2026-01-01T00:00:00Z" }),
    getSetupStatus: (c) => c.getSetupStatus(),
    issueIncentive: (c) => c.issueIncentive("rev-d-202"),
    listWebhookDeliveries: (c) => c.listWebhookDeliveries({ endpointId: "whe-1", limit: 2 }),
    addProductGroupMember: (c) =>
      c.addProductGroupMember("mug-family", {
        members: [{ productId: "sku-walnut-tray", role: "member" }],
      }),
    removeProductGroupMember: (c) => c.removeProductGroupMember("brew-set", "sku-ceramic-mug-12oz"),
    createProductGroupShare: (c) =>
      c.createProductGroupShare("brew-set", { targetTenantId: "t", targetProductId: "p" }),
    revokeProductGroupShare: async (c) => {
      const share = await c.createProductGroupShare("brew-set", {
        targetTenantId: "t",
        targetProductId: "p",
      });
      return c.revokeProductGroupShare("brew-set", share.id);
    },
    listIncomingShares: (c) => c.listIncomingShares(),
    acceptIncomingShare: (c) => c.acceptIncomingShare("share-nw-1"),
    revokeIncomingShare: (c) => c.revokeIncomingShare("share-nw-2"),
    listFeedStatus: (c) => c.listFeedStatus(),
    listSyndicationTargets: (c) => c.listSyndicationTargets(),
    upsertSyndicationTarget: (c) =>
      c.upsertSyndicationTarget({
        partner: "shop_app",
        channel: "retail_syndication",
        transport: "https_push",
        endpointUrl: "https://syndication.example.com/ingest?key=abc",
        credential: "secret-value",
      }),
    disableSyndicationTarget: async (c) => {
      const [target] = await c.listSyndicationTargets();
      return c.disableSyndicationTarget("tgt-1", target!.updatedAt.toISOString());
    },
    listSyndicationDeliveries: (c) => c.listSyndicationDeliveries({ targetId: "tgt-1", limit: 5 }),
    enqueueSyndicationDelivery: (c) =>
      c.enqueueSyndicationDelivery({ targetId: "tgt-1", batchKey: "k1" }),
    dispatchSyndicationDeliveries: (c) => c.dispatchSyndicationDeliveries({ limit: 5 }),
    getGsrEligibility: (c) => c.getGsrEligibility(),
    getSyndicationAnalytics: (c) => c.getSyndicationAnalytics(30),
    getShopIntake: (c) => c.getShopIntake(),
    syncShopApp: (c) => c.syncShopApp({ productId: "sku-pour-over-kettle" }),
    ingestShopApp: (c) =>
      c.ingestShopApp({ reviews: [{ rating: 5, body: "Good" }, { rating: 9 }, "bad"] }),
    getConfigSchema: (c) => c.getConfigSchema(),
    getMcpManifest: (c) => c.getMcpManifest(),
    exportConfigV1: (c) => c.exportConfigV1(),
    validateConfigV1: async (c) => c.validateConfigV1((await c.exportConfigV1()).config),
    diffConfigV1: async (c) => c.diffConfigV1((await c.exportConfigV1()).config, { prune: true }),
    applyConfigV1: async (c) => c.applyConfigV1({ config: (await c.exportConfigV1()).config }),
    getModerationAlerts: (c) => c.getModerationAlerts({ limit: 2, activeOnly: true }),
    decideReview: (c) =>
      c.decideReview("rev-q-103", {
        decision: { action: "publish", revision: 1 },
        commandId: "table-1",
      }),
    bulkDecide: (c) =>
      c.bulkDecide({
        action: "publish",
        commandId: "table-bulk",
        items: [{ reviewId: "rev-q-103", expectedRevision: 1 }],
      }),
    moderateReviewMedia: (c) => c.moderateReviewMedia("rev-d-202", "media-202-1", "reject"),
    getModerationMediaPreviewUrl: async (c) =>
      c.getModerationMediaPreviewUrl("rev-q-104", "media-104-1"),
    fetchModerationMediaPreview: (c) => c.fetchModerationMediaPreview("rev-q-104", "media-104-1"),
    postReply: (c) =>
      c.postReply("rev-d-201", {
        body: "Thanks for the review.",
        shownOnSite: true,
        emailed: false,
      }),
    editReply: async (c) => {
      const { id } = await c.postReply("rev-d-201", {
        body: "Thanks for the review.",
        shownOnSite: true,
        emailed: false,
      });
      return c.editReply("rev-d-201", id, { body: "Thanks so much for the review." });
    },
    showReply: async (c) => {
      const { id } = await c.postReply("rev-d-201", {
        body: "Thanks for the review.",
        shownOnSite: false,
        emailed: true,
        recipientEmail: "buyer@example.com",
      });
      return c.showReply("rev-d-201", id);
    },
    getFitEvidence: (c) => c.getFitEvidence("boots"),
    listQaQueue: (c) => c.listQaQueue({ productId: "sku-walnut-tray", limit: 5, offset: 0 }),
    moderateQuestion: (c) => c.moderateQuestion("qa-2", "hidden"),
    answerQuestion: (c) =>
      c.answerQuestion("qa-3", { body: "Glad to help.", authorDisplayName: "Team" }),
    updateQaAnswer: (c) => c.updateQaAnswer("ans-qa-3-buyer", { state: "hidden" }),
    setReviewAttributes: (c) => c.setReviewAttributes("rev-d-201", []),
    generateAiSummary: (c) => c.generateAiSummary("sku-walnut-tray"),
    draftAiReply: (c) => c.draftAiReply("rev-d-207"),
    translateReview: (c) => c.translateReview("rev-d-207", "de"),
    getIncentiveProgram: (c) => c.getIncentiveProgram(),
    updateIncentiveProgram: async (c) =>
      c.updateIncentiveProgram({ ...(await c.getIncentiveProgram()), rewardValue: 15 }),
    listIncentiveIssuances: (c) => c.listIncentiveIssuances({ limit: 1, offset: 1 }),
    listSamplingCampaigns: (c) => c.listSamplingCampaigns(),
    getSamplingCampaign: async (c) => {
      const created = await c.createSamplingCampaign({
        name: "Seed",
        productIds: ["sku-walnut-tray"],
      });
      return c.getSamplingCampaign(created.id);
    },
    createSamplingCampaign: (c) =>
      c.createSamplingCampaign({ name: "Seed", productIds: ["sku-walnut-tray"] }),
    transitionSamplingCampaign: async (c) => {
      const created = await c.createSamplingCampaign({
        name: "Seed",
        productIds: ["sku-walnut-tray"],
      });
      return c.transitionSamplingCampaign(created.id, "activate");
    },
    listSamplingRecipients: async (c) => {
      const created = await c.createSamplingCampaign({
        name: "Seed",
        productIds: ["sku-walnut-tray"],
      });
      return c.listSamplingRecipients(created.id);
    },
    enrollSamplingRecipients: async (c) => {
      const created = await c.createSamplingCampaign({
        name: "Seed",
        productIds: ["sku-walnut-tray"],
      });
      return c.enrollSamplingRecipients(created.id, [
        { email: "a@example.com", productId: "sku-walnut-tray" },
      ]);
    },
    markSamplingShipped: async (c) => {
      const created = await c.createSamplingCampaign({
        name: "Seed",
        productIds: ["sku-walnut-tray"],
      });
      await c.transitionSamplingCampaign(created.id, "activate");
      await c.enrollSamplingRecipients(created.id, [
        { email: "a@example.com", productId: "sku-walnut-tray" },
      ]);
      const [row] = await c.listSamplingRecipients(created.id);
      return c.markSamplingShipped(created.id, { recipientIds: [row!.id] });
    },
    optOutSamplingRecipient: async (c) => {
      const created = await c.createSamplingCampaign({
        name: "Seed",
        productIds: ["sku-walnut-tray"],
      });
      await c.enrollSamplingRecipients(created.id, [
        { email: "a@example.com", productId: "sku-walnut-tray" },
      ]);
      const [row] = await c.listSamplingRecipients(created.id);
      return c.optOutSamplingRecipient(created.id, row!.id);
    },
    listOutboundWebhooks: (c) => c.listOutboundWebhooks(),
    createOutboundWebhook: (c) =>
      c.createOutboundWebhook({ url: "https://hooks.example.com/x", topics: ["review.rejected"] }),
    deleteOutboundWebhook: (c) => c.deleteOutboundWebhook("whe-1"),
    listCustomQuestions: (c) => c.listCustomQuestions(),
    createCustomQuestion: (c) =>
      c.createCustomQuestion({
        kind: "single_choice",
        attributeKey: "colour",
        label: "Colour",
        options: ["Warm", "Cool"],
      }),
    updateCustomQuestion: (c) => c.updateCustomQuestion("cq-1", { enabled: false }),
    deleteCustomQuestion: (c) => c.deleteCustomQuestion("cq-1"),
    listIntegrations: (c) => c.listIntegrations(),
    saveIntegration: (c) =>
      c.saveIntegration("klaviyo", { enabled: true, settings: { syncProfileAttributes: false } }),
    deleteIntegration: (c) => c.deleteIntegration("klaviyo"),
    testIntegration: (c) => c.testIntegration("klaviyo"),
    listIntegrationDeliveries: (c) => c.listIntegrationDeliveries({ kind: "klaviyo", limit: 2 }),
    exportIntegrationDeliveries: (c) => c.exportIntegrationDeliveries("klaviyo"),
    listFlowActionRuns: (c) => c.listFlowActionRuns({ limit: 2 }),
    getBillingSubscription: (c) => c.getBillingSubscription(),
    createBillingSubscription: (c) =>
      c.createBillingSubscription({
        planTier: "scale",
        billingInterval: "monthly",
        returnUrl: "https://fieldworkgoods.example.com/back",
        trialDays: 7,
      }),
    getAnalytics: (c) => c.getAnalytics("30d"),
    getRequestHealth: (c) => c.getRequestHealth(),
    previewRequestEmail: (c) => c.previewRequestEmail({ step: "reminder" }),
    sendTestRequestEmail: (c) => c.sendTestRequestEmail({ to: "owner@fieldworkgoods.example.com" }),
    getStoreQrCode: (c) => c.getStoreQrCode(),
    getProductQrCode: (c) => c.getProductQrCode("sku-ceramic-mug-12oz"),
    listExperiments: (c) => c.listExperiments(),
    getExperimentLift: (c) => c.getExperimentLift("exp-trust-grid"),
    refreshExperimentRollups: (c) => c.refreshExperimentRollups(),
    getAttributionSummary: (c) => c.getAttributionSummary({ days: 7 }),
    getReplyTemplates: (c) => c.getReplyTemplates(),
    setReplyTemplates: (c) => c.setReplyTemplates({ version: 0, templates: [] }),
    getReviewViews: (c) => c.getReviewViews(),
    setReviewViews: (c) => c.setReviewViews({ version: 0, views: [] }),
    previewImport: (c) => c.previewImport({ format: "judgeme", payload: "body,rating\nGreat,5" }),
    runImport: (c) => c.runImport({ format: "okendo", payload: "id,body\n1,Nice" }),
    copyImportPictures: (c) =>
      c.copyImportPictures({ format: "okendo", payload: "id,body\n1,Nice", from: 0 }),
    listImports: (c) => c.listImports(),
    listProductGroups: (c) => c.listProductGroups(),
    upsertProductGroup: (c) =>
      c.upsertProductGroup({ groupKey: "tray-family", scope: "sku_family", title: "Trays" }),
    rotateFeedToken: (c) => c.rotateFeedToken("tiktok_shop"),
    exportProfile: (c) => c.exportProfile(),
    planProfile: async (c) => c.planProfile((await c.exportProfile()).profile),
    applyProfile: async (c) => {
      const exported = await c.exportProfile();
      const plan = await c.planProfile(exported.profile);
      return c.applyProfile({
        profile: exported.profile,
        expectedVersion: exported.version,
        planHash: plan.planHash,
      });
    },
  };

  it("covers every method the client exposes", () => {
    expect(Object.keys(calls).toSorted()).toEqual(Object.keys(fresh()).toSorted());
  });

  for (const [name, call] of Object.entries(calls)) {
    it(`${name} succeeds on valid input`, async () => {
      await expect(Promise.resolve(call(fresh()))).resolves.not.toThrow();
    });
  }

  it("simulates latency only when asked", async () => {
    const slow = createSampleReviewsAdminClient({ latencyMs: 15 });
    const started = Date.now();
    await slow.getRequestHealth();
    expect(Date.now() - started).toBeGreaterThanOrEqual(10);
    expect(slow.getModerationMediaPreviewUrl("r", "m")).toBe("/sample-media/r/m");
  });
});

function retryGroup(second: string) {
  return {
    groupKey: "retry-set",
    scope: "bundle" as const,
    title: "Retry",
    createOnly: true,
    members: [
      { productId: "sku-walnut-tray", role: "member" as const },
      { productId: second, role: "member" as const },
    ],
  };
}

const sampleApiFetch =
  (sample: ReviewsAdminClient): typeof fetch =>
  async (input) => {
    const path = new URL(String(input)).pathname;
    const body =
      path === "/v1/admin/profile"
        ? await sample.exportProfile()
        : { experiments: await sample.listExperiments() };
    return new Response(JSON.stringify(body), { status: 200 });
  };

describe("sample data: checkout configuration", () => {
  it("seeds a profile and experiments that the shared and client validators accept", async () => {
    const sample = fresh();
    const api = createReviewsAdminClient({
      baseUrl: "https://sample.invalid",
      fetchImpl: sampleApiFetch(sample),
    });
    const { profile } = await api.exportProfile();
    const experiments = await api.listExperiments();
    expect(isCheckoutCroConfig(profile.checkoutCro)).toBe(true);
    expect(isCheckoutExperimentList(experiments)).toBe(true);
    expect(experiments.filter((experiment) => !isCheckoutExperiment(experiment))).toEqual([]);
  });

  const cases = {
    "a concluded experiment without a winner": (cro: Rec) => ({
      experiments: [{ experimentId: "exp-trust-grid", status: "concluded" }],
      blocks: cro.blocks,
    }),
    "a block order of 0": () => ({
      blocks: [{ id: "static-packed-with-care", order: 0 }],
    }),
    "a variant weight of 0": () => ({
      experiments: [
        { experimentId: "exp-trust-grid", variants: [{ variantKey: "control", weight: 0 }] },
      ],
    }),
    "variant weights that do not add up to 100": () => ({
      experiments: [
        { experimentId: "exp-trust-grid", variants: [{ variantKey: "control", weight: 60 }] },
      ],
    }),
    "a variant block order of 0": () => ({
      experiments: [
        {
          experimentId: "exp-trust-grid",
          variants: [{ variantKey: "control", blocks: [{ id: "tg-control", order: 0 }] }],
        },
      ],
    }),
  };

  for (const [name, patch] of Object.entries(cases)) {
    it(`refuses ${name} on every entry point and leaves the sample unchanged`, async () => {
      const client = fresh();
      const exported = await client.exportProfile();
      const checkoutCro = patch(exported.profile.checkoutCro as unknown as Rec);
      const profile = { ...exported.profile, checkoutCro };
      const config = (await client.exportConfigV1()).config;
      const doc = {
        ...config,
        resources: { ...config.resources, checkout_cro: checkoutCro },
      };

      const plan = await apiError(client.planProfile(profile));
      expect([plan.status, plan.code]).toEqual([422, "profile_invalid"]);
      const apply = await apiError(
        client.applyProfile({
          profile,
          expectedVersion: exported.version,
          planHash: "0".repeat(64),
        }),
      );
      expect([apply.status, apply.code]).toEqual([422, "profile_invalid"]);

      const validated = await client.validateConfigV1(doc);
      expect(validated.valid).toBe(false);
      expect(validated.issues.length).toBeGreaterThan(0);
      expect(validated.canonical).toBeNull();
      for (const run of [
        () => client.diffConfigV1(doc),
        () => client.applyConfigV1({ config: doc }),
        () => client.applyConfigV1({ config: doc, dryRun: false }),
      ]) {
        const error = await apiError(run());
        expect([error.status, error.code]).toEqual([422, "CONFIG_INVALID"]);
      }

      expect(await client.exportProfile()).toEqual(exported);
      expect(await client.exportConfigV1()).toEqual(await fresh().exportConfigV1());
    });
  }

  it("still accepts a valid experiment status change", async () => {
    const client = fresh();
    const { profile } = await client.exportProfile();
    const plan = await client.planProfile({
      ...profile,
      checkoutCro: { experiments: [{ experimentId: "exp-trust-grid", status: "paused" }] },
    });
    expect(plan.changes.map((change) => change.path)).toEqual(["checkoutCro.experiments"]);
  });

  const extraInvalidCases: Readonly<Record<string, (cro: Rec) => unknown>> = {
    "a new block with order 0": (cro) => ({
      ...cro,
      blocks: [
        ...(cro.blocks as unknown[]),
        {
          id: "static-new",
          slot: "before_pay_button",
          order: 0,
          enabled: true,
          block: { type: "control_holdout" },
        },
      ],
    }),
    "a duplicate block id": () => ({
      blocks: [
        { id: "static-packed-with-care", order: 1 },
        { id: "static-packed-with-care", order: 2 },
      ],
    }),
    "an unsupported block slot edit": () => ({
      blocks: [{ id: "static-packed-with-care", slot: "before_pay_button" }],
    }),
    "an added zero-weight variant": () => ({
      experiments: [
        {
          experimentId: "exp-trust-grid",
          variants: [
            { variantKey: "control", weight: 50 },
            { variantKey: "trust_grid", weight: 50 },
            { variantKey: "zero_extra", weight: 0 },
          ],
        },
      ],
    }),
    "a new concluded experiment without a winner": (cro) => ({
      ...cro,
      experiments: [
        ...(cro.experiments as unknown[]),
        {
          experimentId: "exp-extra",
          name: "Extra",
          slot: "after_order_summary",
          status: "concluded",
          winnerVariantKey: null,
          variants: [
            {
              variantKey: "control",
              weight: 100,
              blocks: [{ id: "b1", order: 1, block: { type: "control_holdout" } }],
            },
          ],
        },
      ],
    }),
    "a duplicate experiment id": () => ({
      experiments: [
        { experimentId: "exp-trust-grid", status: "paused" },
        { experimentId: "exp-trust-grid", status: "running" },
      ],
    }),
  };

  for (const [name, mutate] of Object.entries(extraInvalidCases)) {
    it(`R12 P2-01 refuses ${name} even alongside a valid widgets edit`, async () => {
      const client = fresh();
      const exported = await client.exportConfigV1();
      const checkoutCro = mutate(exported.config.resources.checkout_cro as unknown as Rec);
      const doc = {
        ...exported.config,
        resources: {
          ...exported.config.resources,
          widgets: { ...exported.config.resources.widgets, page_size: 24 },
          checkout_cro: checkoutCro,
        },
      };
      const validated = await client.validateConfigV1(doc);
      expect(validated.valid).toBe(false);
      expect(validated.canonical).toBeNull();
      const diffErr = await apiError(client.diffConfigV1(doc));
      expect([diffErr.status, diffErr.code]).toEqual([422, "CONFIG_INVALID"]);
      const applyErr = await apiError(client.applyConfigV1({ config: doc, dryRun: false }));
      expect([applyErr.status, applyErr.code]).toEqual([422, "CONFIG_INVALID"]);
      expect((await client.exportProfile()).profile.widgets.pageSize).toBe(
        exported.config.resources.widgets.page_size,
      );
    });
  }

  it("R12 P2-02 merges overlays before validating, diffing, and applying config", async () => {
    const client = fresh();
    const exported = await client.exportConfigV1();
    const badOverlay = {
      resources: {
        checkout_cro: {
          blocks: [{ id: "static-packed-with-care", order: 0 }],
        },
      },
    };
    const docWithWidgetEdit = {
      ...exported.config,
      resources: {
        ...exported.config.resources,
        widgets: { ...exported.config.resources.widgets, page_size: 24 },
      },
    };
    const validated = await client.validateConfigV1(docWithWidgetEdit, { overlay: badOverlay });
    expect(validated.valid).toBe(false);
    expect(validated.canonical).toBeNull();
    expect(
      (await apiError(client.diffConfigV1(docWithWidgetEdit, { overlay: badOverlay }))).code,
    ).toBe("CONFIG_INVALID");
    expect(
      (
        await apiError(
          client.applyConfigV1({ config: docWithWidgetEdit, overlay: badOverlay, dryRun: false }),
        )
      ).code,
    ).toBe("CONFIG_INVALID");
    expect((await client.exportProfile()).profile.widgets.pageSize).toBe(
      exported.config.resources.widgets.page_size,
    );

    const goodOverlay = { resources: { widgets: { page_size: 20 } } };
    const plan = await client.diffConfigV1(exported.config, { overlay: goodOverlay });
    expect(plan.has_changes).toBe(true);
    const receipt = await client.applyConfigV1({
      config: exported.config,
      overlay: goodOverlay,
      dryRun: false,
      expectedRevision: plan.base_revision,
      planHash: plan.plan_hash,
      idempotencyKey: "overlay-apply-1",
    });
    expect(receipt.applied).toBe(true);
    expect((await client.exportProfile()).profile.widgets.pageSize).toBe(20);
  });

  it("R12 P2-03 rejects changed payloads reusing a config apply idempotency key", async () => {
    const client = fresh();
    const exported = await client.exportConfigV1();
    const changed = {
      ...exported.config,
      resources: {
        ...exported.config.resources,
        widgets: { ...exported.config.resources.widgets, page_size: 24 },
      },
    };
    const plan = await client.diffConfigV1(changed);
    const first = await client.applyConfigV1({
      config: changed,
      dryRun: false,
      expectedRevision: plan.base_revision,
      planHash: plan.plan_hash,
      idempotencyKey: "idem-config-1",
    });
    expect(first.applied).toBe(true);
    const invalidChanged = {
      ...exported.config,
      resources: {
        ...exported.config.resources,
        checkout_cro: { blocks: [{ id: "static-packed-with-care", order: 0 }] },
      },
    };
    const conflict = await apiError(
      client.applyConfigV1({
        config: invalidChanged,
        dryRun: false,
        expectedRevision: plan.base_revision,
        planHash: plan.plan_hash,
        idempotencyKey: "idem-config-1",
      }),
    );
    expect([conflict.status, conflict.code]).toEqual([409, "IDEMPOTENCY_CONFLICT"]);
    const replay = await client.applyConfigV1({
      config: changed,
      dryRun: false,
      expectedRevision: plan.base_revision,
      planHash: plan.plan_hash,
      idempotencyKey: "idem-config-1",
    });
    expect(replay.idempotent_replay).toBe(true);
  });

  it("R12 P2-04 assesses checkout weight and block changes as medium risk", async () => {
    const client = fresh();
    const exported = await client.exportConfigV1();
    const reweighted = {
      ...exported.config,
      resources: {
        ...exported.config.resources,
        checkout_cro: {
          experiments: [
            {
              experimentId: "exp-trust-grid",
              variants: [
                { variantKey: "control", weight: 60 },
                { variantKey: "trust_grid", weight: 40 },
              ],
            },
          ],
        },
      },
    };
    const weightPlan = await client.diffConfigV1(reweighted);
    expect(weightPlan.risk.level).toBe("medium");

    const reordered = {
      ...exported.config,
      resources: {
        ...exported.config.resources,
        checkout_cro: {
          blocks: [{ id: "static-packed-with-care", order: 2 }],
        },
      },
    };
    const blockPlan = await client.diffConfigV1(reordered);
    expect(blockPlan.risk.level).toBe("medium");
  });

  it("R13 P2-01 rejects untrimmed or empty winnerVariantKey without silently normalizing", async () => {
    const client = fresh();
    const { profile } = await client.exportProfile();
    for (const badWinner of [" control ", ""]) {
      const err = await apiError(
        client.planProfile({
          ...profile,
          checkoutCro: {
            experiments: [
              { experimentId: "exp-trust-grid", status: "concluded", winnerVariantKey: badWinner },
            ],
          },
        }),
      );
      expect([err.status, err.code]).toEqual([422, "profile_invalid"]);
    }
    const valid = await client.planProfile({
      ...profile,
      checkoutCro: {
        experiments: [
          { experimentId: "exp-trust-grid", status: "concluded", winnerVariantKey: "control" },
        ],
      },
    });
    expect(valid.desired.checkoutCro.experiments[0]?.winnerVariantKey).toBe("control");
  });

  it("R13 P2-02 honors replacement semantics for checkout arrays and rejects empty variants/blocks", async () => {
    const client = fresh();
    const exported = await client.exportConfigV1();
    const clearOverlay = { resources: { checkout_cro: { blocks: [], experiments: [] } } };
    const plan = await client.diffConfigV1(exported.config, { overlay: clearOverlay });
    expect(plan.has_changes).toBe(true);
    expect(plan.risk.level).toBe("medium");
    const receipt = await client.applyConfigV1({
      config: exported.config,
      overlay: clearOverlay,
      dryRun: false,
      expectedRevision: plan.base_revision,
      planHash: plan.plan_hash,
      idempotencyKey: "clear-cro-1",
    });
    expect(receipt.applied).toBe(true);
    expect((await client.exportProfile()).profile.checkoutCro).toEqual({
      blocks: [],
      experiments: [],
    });

    const freshClient = fresh();
    const freshExport = await freshClient.exportConfigV1();
    for (const badCro of [
      { experiments: [{ experimentId: "exp-trust-grid", variants: [] }] },
      {
        experiments: [
          {
            experimentId: "exp-trust-grid",
            variants: [{ variantKey: "control", weight: 100, blocks: [] }],
          },
        ],
      },
    ]) {
      const badDoc = {
        ...freshExport.config,
        resources: { ...freshExport.config.resources, checkout_cro: badCro },
      };
      expect((await freshClient.validateConfigV1(badDoc)).valid).toBe(false);
      expect((await apiError(freshClient.diffConfigV1(badDoc))).code).toBe("CONFIG_INVALID");
    }
  });

  it("R13 P2-03 guards deeply nested overlays before fingerprinting in dry-run and live apply", async () => {
    const client = fresh();
    const exported = await client.exportConfigV1();
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 3_000; i++) deep = { nested: deep };

    const dryErr = await apiError(
      client.applyConfigV1({ config: exported.config, overlay: deep, dryRun: true }),
    );
    expect([dryErr.status, dryErr.code]).toEqual([422, "CONFIG_INVALID"]);

    const liveErr = await apiError(
      client.applyConfigV1({
        config: exported.config,
        overlay: deep,
        dryRun: false,
        expectedRevision: exported.revision,
        planHash: `sha256:${"0".repeat(64)}`,
        idempotencyKey: "deep-overlay-1",
      }),
    );
    expect([liveErr.status, liveErr.code]).toEqual([422, "CONFIG_INVALID"]);
  });

  it("R13 P2-04 rejects malformed content_sha256, extra $secretRef fields, bad incentive_program, and unknown checks", async () => {
    const overlayCases: readonly [string, Record<string, unknown>][] = [
      ["malformed content_sha256", { content_sha256: "not-a-sha" }],
      [
        "$secretRef with extra key",
        {
          resources: {
            host: {
              secrets: {
                host_client_secret: { $secretRef: "env:FOO", extra: "bad" },
              },
            },
          },
        },
      ],
      ["non-object incentive_program", { resources: { incentive_program: "off" } }],
      [
        "rating-gated incentive_program.min_rating",
        { resources: { incentive_program: { min_rating: 4 } } },
      ],
      [
        "unknown screening check",
        { resources: { publish_policy: { checks: { low_stars: true } } } },
      ],
    ];
    for (const [, overlay] of overlayCases) {
      const client = fresh();
      const exported = await client.exportConfigV1();
      const docWithWidget = {
        ...exported.config,
        resources: {
          ...exported.config.resources,
          widgets: { ...exported.config.resources.widgets, page_size: 24 },
        },
      };
      const validated = await client.validateConfigV1(docWithWidget, { overlay });
      expect(validated.valid).toBe(false);
      expect(validated.canonical).toBeNull();
      expect((await apiError(client.diffConfigV1(docWithWidget, { overlay }))).code).toBe(
        "CONFIG_INVALID",
      );
      expect(
        (await apiError(client.applyConfigV1({ config: docWithWidget, overlay, dryRun: true })))
          .code,
      ).toBe("CONFIG_INVALID");
      expect((await client.exportProfile()).profile.widgets.pageSize).toBe(
        exported.config.resources.widgets.page_size,
      );
    }
  });

  it("R13 P2-05 trims and validates config apply idempotency keys identically to backend", async () => {
    const client = fresh();
    const exported = await client.exportConfigV1();
    const doc1 = {
      ...exported.config,
      resources: {
        ...exported.config.resources,
        widgets: { ...exported.config.resources.widgets, page_size: 24 },
      },
    };
    const plan1 = await client.diffConfigV1(doc1);

    for (const badKey of ["", "   ", "a".repeat(257), "bad\nkey"]) {
      const err = await apiError(
        client.applyConfigV1({
          config: doc1,
          dryRun: false,
          expectedRevision: plan1.base_revision,
          planHash: plan1.plan_hash,
          idempotencyKey: badKey,
        }),
      );
      expect([err.status, err.code]).toEqual([400, "INVALID_PRECONDITION"]);
    }

    const first = await client.applyConfigV1({
      config: doc1,
      dryRun: false,
      expectedRevision: plan1.base_revision,
      planHash: plan1.plan_hash,
      idempotencyKey: "round13",
    });
    expect(first.applied).toBe(true);

    const doc2 = {
      ...exported.config,
      resources: {
        ...exported.config.resources,
        widgets: { ...exported.config.resources.widgets, page_size: 30 },
      },
    };
    const conflict = await apiError(
      client.applyConfigV1({
        config: doc2,
        dryRun: false,
        expectedRevision: plan1.base_revision,
        planHash: plan1.plan_hash,
        idempotencyKey: " round13 ",
      }),
    );
    expect([conflict.status, conflict.code]).toEqual([409, "IDEMPOTENCY_CONFLICT"]);

    const replay = await client.applyConfigV1({
      config: doc1,
      dryRun: false,
      expectedRevision: plan1.base_revision,
      planHash: plan1.plan_hash,
      idempotencyKey: " round13 ",
    });
    expect(replay.idempotent_replay).toBe(true);
  });

  it("R13 P2-06 validates supplied preconditions on dry runs and returns current revision/digest", async () => {
    const client = fresh();
    const exported = await client.exportConfigV1();
    const changed = {
      ...exported.config,
      resources: {
        ...exported.config.resources,
        widgets: { ...exported.config.resources.widgets, page_size: 24 },
      },
    };
    const plan = await client.diffConfigV1(changed);

    const dry = await client.applyConfigV1({
      config: changed,
      dryRun: true,
      expectedRevision: plan.base_revision,
      planHash: plan.plan_hash,
    });
    expect(dry.dry_run).toBe(true);
    expect(dry.applied).toBe(false);
    expect(dry.revision).toBe(exported.revision);
    expect(dry.before_revision).toBe(exported.revision);
    expect(dry.after_revision).toBe(plan.desired_revision);
    expect(dry.content_sha256).toBe(exported.content_sha256);
    expect(dry.config).toEqual(exported.config);

    const badRev = await apiError(
      client.applyConfigV1({
        config: changed,
        dryRun: true,
        expectedRevision: "cfg_0000000000000000",
      }),
    );
    expect([badRev.status, badRev.code]).toEqual([409, "REVISION_CONFLICT"]);

    const badHash = await apiError(
      client.applyConfigV1({
        config: changed,
        dryRun: true,
        planHash: `sha256:${"0".repeat(64)}`,
      }),
    );
    expect([badHash.status, badHash.code]).toEqual([409, "PLAN_HASH_CONFLICT"]);
  });

  it("R14 P2-06 keeps rollback snapshots usable after removing checkout blocks and experiments", async () => {
    const client = fresh();
    const exported = await client.exportConfigV1();
    const clearOverlay = { resources: { checkout_cro: { blocks: [], experiments: [] } } };
    const plan = await client.diffConfigV1(exported.config, { overlay: clearOverlay });
    const receipt = await client.applyConfigV1({
      config: exported.config,
      overlay: clearOverlay,
      dryRun: false,
      expectedRevision: plan.base_revision,
      planHash: plan.plan_hash,
      idempotencyKey: "clear-then-rollback-1",
    });
    expect((await client.exportProfile()).profile.checkoutCro).toEqual({
      blocks: [],
      experiments: [],
    });

    const rollbackValid = await client.validateConfigV1(receipt.rollback_snapshot);
    expect(rollbackValid.valid).toBe(true);
    const rollbackPlan = await client.diffConfigV1(receipt.rollback_snapshot);
    expect(rollbackPlan.has_changes).toBe(true);
    expect(rollbackPlan.risk.level).toBe("medium");
    const restored = await client.applyConfigV1({
      config: receipt.rollback_snapshot,
      dryRun: false,
      expectedRevision: rollbackPlan.base_revision,
      planHash: rollbackPlan.plan_hash,
      idempotencyKey: "clear-then-rollback-2",
    });
    expect(restored.applied).toBe(true);
    expect((await client.exportProfile()).profile.checkoutCro).toEqual(
      exported.config.resources.checkout_cro,
    );
  });

  it("R14 P2-07 rejects merged config + overlay exceeding 10,000 JSON nodes without throwing", async () => {
    const client = fresh();
    const exported = await client.exportConfigV1();
    const bigA = Array.from({ length: 5_000 }, () => 1);
    const bigB = Array.from({ length: 5_000 }, () => 2);
    const doc = {
      ...exported.config,
      resources: {
        ...exported.config.resources,
        request_policy: { ...exported.config.resources.request_policy, reminders: bigA },
      },
    };
    const overlay = { resources: { request_policy: { delay_days: bigB } } };
    const validated = await client.validateConfigV1(doc, { overlay });
    expect(validated.valid).toBe(false);
    expect(validated.issues[0]?.code).toBe("STRUCTURE_LIMIT_EXCEEDED");
    expect((await apiError(client.diffConfigV1(doc, { overlay }))).code).toBe("CONFIG_INVALID");
    expect(
      (await apiError(client.applyConfigV1({ config: doc, overlay, dryRun: true }))).code,
    ).toBe("CONFIG_INVALID");
  });

  it("R14 P2-08 rejects rating-gated incentive disclosure text in sample mode", async () => {
    const client = fresh();
    const exported = await client.exportConfigV1();
    const doc = {
      ...exported.config,
      resources: {
        ...exported.config.resources,
        widgets: { ...exported.config.resources.widgets, page_size: 24 },
      },
    };
    const overlay = {
      resources: {
        incentive_program: { disclosure_text: "Coupons only for positive reviews." },
      },
    };
    const validated = await client.validateConfigV1(doc, { overlay });
    expect(validated.valid).toBe(false);
    expect(validated.issues.some((issue) => issue.code === "FORBIDDEN_SIGNAL")).toBe(true);
    expect((await apiError(client.diffConfigV1(doc, { overlay }))).code).toBe("CONFIG_INVALID");
    expect((await client.exportProfile()).profile.widgets.pageSize).toBe(
      exported.config.resources.widgets.page_size,
    );
  });

  it("R14 P2-09 rejects malformed secret references in read-only webhook and retail target sections", async () => {
    const client = fresh();
    const exported = await client.exportConfigV1();
    const [webhook] = exported.config.resources.outbound_webhooks;
    const [target] = exported.config.resources.retail_syndication_targets;
    expect(webhook).toBeDefined();
    expect(target).toBeDefined();

    for (const patch of [
      {
        outbound_webhooks: [
          {
            ...webhook!,
            signing_secret_ref: { ...webhook!.signing_secret_ref, extra: "bad" },
          },
        ],
      },
      {
        retail_syndication_targets: [
          {
            ...target!,
            auth_secret_ref: { $secretRef: "env:SAMPLE_PARTNER_CREDENTIAL", extra: "bad" },
          },
        ],
      },
    ]) {
      const doc = {
        ...exported.config,
        resources: {
          ...exported.config.resources,
          widgets: { ...exported.config.resources.widgets, page_size: 23 },
          ...patch,
        },
      };
      const validated = await client.validateConfigV1(doc);
      expect(validated.valid).toBe(false);
      expect(validated.issues.some((issue) => issue.code === "INVALID_SECRET_REF")).toBe(true);
      expect((await apiError(client.diffConfigV1(doc))).code).toBe("CONFIG_INVALID");
    }
  });

  it("R14 P2-10 supports free shipping (rewardValue 0) and enforces backend reward bounds", async () => {
    const client = fresh();
    const current = await client.getIncentiveProgram();
    const saved = await client.updateIncentiveProgram({
      ...current,
      rewardType: "free_shipping",
      rewardValue: 0,
      currencyCode: null,
    });
    expect(saved.rewardType).toBe("free_shipping");
    expect(saved.rewardValue).toBe(0);

    const exported = await client.exportConfigV1();
    const badPct = await client.validateConfigV1(exported.config, {
      overlay: {
        resources: {
          incentive_program: {
            reward_type: "percentage_off",
            reward_value: 98,
            currency_code: null,
          },
        },
      },
    });
    expect(badPct.valid).toBe(false);

    const pctWithCurrency = await client.validateConfigV1(exported.config, {
      overlay: {
        resources: {
          incentive_program: {
            reward_type: "percentage_off",
            reward_value: 15,
            currency_code: "USD",
          },
        },
      },
    });
    expect(pctWithCurrency.valid).toBe(false);
  });

  it("R14 P2-11 matches backend request policy bounds and enabled sender requirements", async () => {
    const client = fresh();
    const { profile } = await client.exportProfile();
    const validPlan = await client.planProfile({
      ...profile,
      requestPolicy: { ...profile.requestPolicy, delayDays: 120, fallbackDays: 0 },
    });
    expect(validPlan.desired.requestPolicy.delayDays).toBe(120);
    expect(validPlan.desired.requestPolicy.fallbackDays).toBe(0);

    for (const badPatch of [
      { reminders: 3 },
      { dedupWindowDays: 0 },
      { maxProductsPerRequest: 8 },
      { enabled: true, senderName: null },
      { enabled: true, postalAddress: null },
    ]) {
      const err = await apiError(
        client.planProfile({
          ...profile,
          requestPolicy: { ...profile.requestPolicy, ...badPatch },
        }),
      );
      expect([err.status, err.code]).toEqual([422, "profile_invalid"]);
    }
  });

  it("R14 P2-12 rejects invalid host deployments with spaces and storefront URLs with fragments", async () => {
    const client = fresh();
    const exported = await client.exportConfigV1();
    for (const hostPatch of [
      { deployment: "prod us" },
      { storefront_base_url: "https://fieldworkgoods.example.com/#frag" },
      { storefront_base_url: "https://fieldworkgoods.example.com/?a=1" },
    ]) {
      const validated = await client.validateConfigV1(exported.config, {
        overlay: { resources: { host: hostPatch } },
      });
      expect(validated.valid).toBe(false);
    }
  });

  it("R14 P2-13 enforces 60-char label and 80-char value limits on buyer attributes", async () => {
    const client = fresh();
    const longValueErr = await apiError(
      client.setReviewAttributes("rev-d-201", [
        { attributeKey: "fit", attributeLabel: "Fit", valueText: "x".repeat(81) },
      ]),
    );
    expect([longValueErr.status, longValueErr.code]).toEqual([422, "invalid_content"]);

    const longLabelErr = await apiError(
      client.setReviewAttributes("rev-d-201", [
        { attributeKey: "fit", attributeLabel: "x".repeat(61), valueText: "True to size" },
      ]),
    );
    expect([longLabelErr.status, longLabelErr.code]).toEqual([422, "invalid_content"]);

    const exact = await client.setReviewAttributes("rev-d-201", [
      { attributeKey: "fit", attributeLabel: "x".repeat(60), valueText: "y".repeat(80) },
    ]);
    expect(exact).toHaveLength(1);
  });

  it("R15 P2-04 rejects incomplete or mistyped read-only config entries before apply", async () => {
    const readOnlyCases: readonly [string, Record<string, unknown>][] = [
      ["empty retail target", { retail_syndication_targets: [{}] }],
      [
        "webhook with numeric topics",
        {
          outbound_webhooks: [
            {
              key: "hook-1",
              url: "https://hooks.example.com/reviews",
              topics: [123],
              enabled: true,
              signing_secret_ref: { $secretRef: "env:SAMPLE_WEBHOOK_SIGNING" },
            },
          ],
        },
      ],
      [
        "product group with numeric members",
        {
          product_review_groups: [
            {
              group_key: "brew-set",
              scope: "bundle",
              title: "Brew set",
              members: [42],
            },
          ],
        },
      ],
    ];
    for (const [, patch] of readOnlyCases) {
      const client = fresh();
      const exported = await client.exportConfigV1();
      const doc = {
        ...exported.config,
        resources: {
          ...exported.config.resources,
          widgets: { ...exported.config.resources.widgets, page_size: 23 },
          ...patch,
        },
      };
      const validated = await client.validateConfigV1(doc);
      expect(validated.valid).toBe(false);
      expect(validated.canonical).toBeNull();
      expect((await apiError(client.diffConfigV1(doc))).code).toBe("CONFIG_INVALID");
      expect((await apiError(client.applyConfigV1({ config: doc, dryRun: false }))).code).toBe(
        "CONFIG_INVALID",
      );
      expect((await client.exportProfile()).profile.widgets.pageSize).toBe(
        exported.config.resources.widgets.page_size,
      );
    }
  });

  it("R15 P2-05 accepts multiline postal addresses and sender email text matching backend", async () => {
    const client = fresh();
    const exported = await client.exportConfigV1();
    const multilineAddress = "1200 Sample Avenue\nSuite 4\nChicago, IL 60601";
    const senderWithEmail = "Fieldwork Goods (hello@example.com)";
    const doc = {
      ...exported.config,
      resources: {
        ...exported.config.resources,
        request_policy: {
          ...exported.config.resources.request_policy,
          postal_address: multilineAddress,
          sender_name: senderWithEmail,
        },
      },
    };
    const validated = await client.validateConfigV1(doc);
    expect(validated.valid).toBe(true);
    expect(validated.canonical?.resources.request_policy.postal_address).toBe(multilineAddress);
    expect(validated.canonical?.resources.request_policy.sender_name).toBe(senderWithEmail);
    const plan = await client.diffConfigV1(doc);
    expect(plan.has_changes).toBe(true);
  });

  it("R15 P2-06 uses backend defaults for standalone validateConfigV1 while diff inherits current state", async () => {
    const client = fresh();
    const partial = {
      schema: "archway.reviews.config.v1",
      schema_version: "1",
      resources: { request_policy: { enabled: true } },
    };
    const validated = await client.validateConfigV1(partial);
    expect(validated.valid).toBe(false);
    expect(validated.issues.map((issue) => issue.path).toSorted()).toEqual([
      "resources.request_policy.postal_address",
      "resources.request_policy.sender_name",
    ]);

    const diff = await client.diffConfigV1(partial);
    expect(diff.desired.resources.request_policy.enabled).toBe(true);
    expect(diff.desired.resources.request_policy.sender_name).toBe("Fieldwork Goods");
  });

  it("R15 P2-07 rejects 9,950 excluded product IDs before creating unusable rollback snapshots", async () => {
    const client = fresh();
    const excluded = Array.from({ length: 9_950 }, (_, i) => `sku-item-${i}`);
    const partial = {
      schema: "archway.reviews.config.v1",
      schema_version: "1",
      resources: { request_policy: { excluded_product_ids: excluded } },
    };
    const validated = await client.validateConfigV1(partial);
    expect(validated.valid).toBe(false);
    expect(validated.issues[0]?.code).toBe("STRUCTURE_LIMIT_EXCEEDED");

    const diffErr = await apiError(client.diffConfigV1(partial));
    expect([diffErr.status, diffErr.code]).toEqual([422, "CONFIG_INVALID"]);

    const applyErr = await apiError(client.applyConfigV1({ config: partial, dryRun: false }));
    expect([applyErr.status, applyErr.code]).toEqual([422, "CONFIG_INVALID"]);

    const { profile } = await client.exportProfile();
    const planErr = await apiError(
      client.planProfile({
        ...profile,
        requestPolicy: { ...profile.requestPolicy, excludedProductIds: excluded },
      }),
    );
    expect([planErr.status, planErr.code]).toEqual([422, "profile_invalid"]);
  });

  it("R16 P2-03 rejects partial seeded checkout entries during standalone validation", async () => {
    const client = fresh();
    const partialBlock = await client.validateConfigV1({
      schema: "archway.reviews.config.v1",
      schema_version: "1",
      resources: { checkout_cro: { blocks: [{ id: "static-packed-with-care" }] } },
    });
    expect(partialBlock.valid).toBe(false);
    expect(partialBlock.canonical).toBeNull();
    expect(partialBlock.issues.length).toBeGreaterThanOrEqual(4);

    const partialExp = await client.validateConfigV1({
      schema: "archway.reviews.config.v1",
      schema_version: "1",
      resources: { checkout_cro: { experiments: [{ experimentId: "exp-trust-grid" }] } },
    });
    expect(partialExp.valid).toBe(false);
    expect(partialExp.canonical).toBeNull();
  });

  it("R16 P2-04 keeps export, validate, re-validate, and dry-run revisions identical with zero false warnings", async () => {
    const client = fresh();
    const exported = await client.exportConfigV1();
    const validated = await client.validateConfigV1(exported.config);
    expect(validated.valid).toBe(true);
    expect(validated.warnings).toEqual([]);
    expect(validated.revision).toBe(exported.revision);
    expect(validated.content_sha256).toBe(exported.content_sha256);

    const revalidated = await client.validateConfigV1(validated.canonical);
    expect(revalidated.valid).toBe(true);
    expect(revalidated.warnings).toEqual([]);
    expect(revalidated.revision).toBe(exported.revision);

    const dry = await client.applyConfigV1({
      config: validated.canonical,
      dryRun: true,
      expectedRevision: validated.revision!,
    });
    expect(dry.dry_run).toBe(true);
    expect(dry.revision).toBe(exported.revision);
  });

  it("R16 P2-05 rejects invalid partnerAccountId and oversized webhook URLs in sample editors", async () => {
    const client = fresh();
    const badTarget = await apiError(
      client.upsertSyndicationTarget({
        partner: "walmart",
        channel: "retail_syndication",
        transport: "https_push",
        endpointUrl: "https://partner.example.com/ingest",
        partnerAccountId: "a".repeat(201),
      }),
    );
    expect([badTarget.status, badTarget.code]).toEqual([422, "invalid_content"]);

    const badWebhook = await apiError(
      client.createOutboundWebhook({
        url: `https://hooks.example.com/${"x".repeat(2050)}`,
        topics: ["review.published"],
      }),
    );
    expect([badWebhook.status, badWebhook.code]).toEqual([422, "invalid_content"]);

    expect((await client.validateConfigV1((await client.exportConfigV1()).config)).valid).toBe(
      true,
    );
  });

  it("R16 P2-06 rejects an oversized canonical proposal with 2,000 groups before sample apply", async () => {
    const client = fresh();
    const exported = await client.exportConfigV1();
    const groups = Array.from({ length: 2_000 }, (_, i) => ({
      group_key: `grp-${i}`,
      scope: "bundle",
      title: `Group ${i}`,
    }));
    const doc = {
      schema: "archway.reviews.config.v1",
      schema_version: "1",
      resources: {
        widgets: { page_size: 23 },
        product_review_groups: groups,
      },
    };
    expect((await client.validateConfigV1(doc)).valid).toBe(false);
    expect((await apiError(client.diffConfigV1(doc))).code).toBe("CONFIG_INVALID");
    expect((await apiError(client.applyConfigV1({ config: doc, dryRun: false }))).code).toBe(
      "CONFIG_INVALID",
    );
    expect((await client.exportProfile()).profile.widgets.pageSize).toBe(
      exported.config.resources.widgets.page_size,
    );
  });

  it("R16 P2-07 refuses alternate sample writes that would push the exported config over 10,000 nodes", async () => {
    const client = fresh();
    const excluded = Array.from({ length: 9_807 }, (_, i) => `sku-item-${i}`);
    const partial = {
      schema: "archway.reviews.config.v1",
      schema_version: "1",
      resources: { request_policy: { excluded_product_ids: excluded } },
    };
    const plan = await client.diffConfigV1(partial);
    const applied = await client.applyConfigV1({
      config: partial,
      dryRun: false,
      expectedRevision: plan.base_revision,
      planHash: plan.plan_hash,
      idempotencyKey: "r16-p2-07-seed",
    });
    expect(applied.applied).toBe(true);

    // Adding a webhook would push canonical export past 10,000 nodes -> refused before mutating.
    const hookErr = await apiError(
      client.createOutboundWebhook({
        url: "https://hooks.example.com/overflow",
        topics: ["review.published", "review.rejected", "review.submitted"],
      }),
    );
    expect([hookErr.status, hookErr.code]).toEqual([422, "invalid_content"]);

    // Subsequent reduction returns a valid rollback snapshot.
    const clear = {
      schema: "archway.reviews.config.v1",
      schema_version: "1",
      resources: { request_policy: { excluded_product_ids: [] } },
    };
    const clearPlan = await client.diffConfigV1(clear);
    const cleared = await client.applyConfigV1({
      config: clear,
      dryRun: false,
      expectedRevision: clearPlan.base_revision,
      planHash: clearPlan.plan_hash,
      idempotencyKey: "r16-p2-07-clear",
    });
    expect((await client.validateConfigV1(cleared.rollback_snapshot)).valid).toBe(true);
  });

  it("R17 P2-03 refuses disableSyndicationTarget when flipping enabled to false would exceed MAX_CONFIG_DOCUMENT_BYTES", async () => {
    const client = fresh();
    const baseExport = await client.exportConfigV1();
    const baseBytes = new TextEncoder().encode(JSON.stringify(baseExport.config)).byteLength;
    // Build excluded_product_ids so total serialized config lands on exactly 921,600 bytes.
    const targetBytes = 900 * 1024;
    const remaining = targetBytes - baseBytes;
    const entryLen = 100; // `"<97 chars>",` -> 100 bytes each (last has no comma -> 99 bytes)
    const fullCount = Math.floor((remaining - 10) / entryLen);
    const ids = Array.from(
      { length: fullCount },
      (_, i) => `sku-${"a".repeat(88)}${String(i).padStart(5, "0")}`,
    );
    const probe = async (list: readonly string[]) => {
      const p = await client.diffConfigV1({
        schema: "archway.reviews.config.v1",
        schema_version: "1",
        resources: { request_policy: { excluded_product_ids: list } },
      });
      return new TextEncoder().encode(JSON.stringify(p.desired)).byteLength;
    };
    const beforeLast = await probe(ids);
    const needed = targetBytes - beforeLast;
    // Adding one more quoted item adds `,"<id>"` = 3 + id.length bytes.
    ids.push(`z${"b".repeat(needed - 4)}`);
    expect(await probe(ids)).toBe(targetBytes);

    const exactDoc = {
      schema: "archway.reviews.config.v1",
      schema_version: "1",
      resources: { request_policy: { excluded_product_ids: ids } },
    };
    const exactPlan = await client.diffConfigV1(exactDoc);
    await client.applyConfigV1({
      config: exactDoc,
      dryRun: false,
      expectedRevision: exactPlan.base_revision,
      planHash: exactPlan.plan_hash,
      idempotencyKey: "r17-p2-03-exact",
    });

    const [target] = await client.listSyndicationTargets();
    const disableErr = await apiError(
      client.disableSyndicationTarget(target!.id, target!.updatedAt.toISOString()),
    );
    expect([disableErr.status, disableErr.code]).toEqual([422, "invalid_content"]);
    // Export and dry-run clearing exclusions still succeed because target remained enabled.
    expect((await client.validateConfigV1((await client.exportConfigV1()).config)).valid).toBe(
      true,
    );
  });

  it("R17 P2-06 validates groups with 501 members in declarative config documents", async () => {
    const client = fresh();
    const members = Array.from({ length: 501 }, (_, i) => ({
      product_id: `sku-grp-${String(i).padStart(4, "0")}`,
      role: "member",
    }));
    const validated = await client.validateConfigV1({
      schema: "archway.reviews.config.v1",
      schema_version: "1",
      resources: {
        product_review_groups: [
          { group_key: "big-group", scope: "sku_family", title: "Big group", members },
        ],
      },
    });
    expect(validated.valid).toBe(true);
    expect(validated.canonical?.resources.product_review_groups[0]?.members).toHaveLength(501);
  });

  it("R17 P2-07 rejects Unicode URLs whose percent-encoded length exceeds 2,048 chars", async () => {
    const client = fresh();
    const unicodeUrl = `https://example.com/${"é".repeat(340)}`;
    const hookErr = await apiError(
      client.createOutboundWebhook({ url: unicodeUrl, topics: ["review.published"] }),
    );
    expect([hookErr.status, hookErr.code]).toEqual([422, "invalid_content"]);

    const targetErr = await apiError(
      client.upsertSyndicationTarget({
        partner: "walmart",
        channel: "retail_syndication",
        transport: "https_push",
        endpointUrl: unicodeUrl,
      }),
    );
    expect([targetErr.status, targetErr.code]).toEqual([422, "invalid_content"]);
    expect((await client.validateConfigV1((await client.exportConfigV1()).config)).valid).toBe(
      true,
    );
  });

  it("R17 P2-08 applies backend checkout defaults in standalone validation without seeded inheritance", async () => {
    const client = fresh();
    const validated = await client.validateConfigV1({
      schema: "archway.reviews.config.v1",
      schema_version: "1",
      resources: {
        checkout_cro: {
          blocks: [
            {
              id: "banner-defaults",
              slot: "before_pay_button",
              order: 1,
              enabled: true,
              block: {
                type: "rating_banner",
                maxStars: 5,
                starStyle: "stars",
                starColor: "#c8892b",
                labelTemplate: "Rated {score} from {count} reviews",
                backgroundColor: "#faf7f2",
              },
            },
          ],
          experiments: [
            {
              experimentId: "exp-no-winner-key",
              name: "Running experiment omitting winnerVariantKey",
              slot: "after_order_summary",
              status: "running",
              variants: [
                {
                  variantKey: "control",
                  weight: 100,
                  blocks: [{ id: "b1", order: 1, block: { type: "control_holdout" } }],
                },
              ],
            },
          ],
        },
      },
    });
    expect(validated.valid).toBe(true);
    expect(validated.canonical?.resources.checkout_cro.blocks[0]?.block).toMatchObject({
      type: "rating_banner",
      scoreMode: "live",
      minReviewsToShow: 1,
      countFormat: "exact",
      starColor: "#C8892B",
      backgroundColor: "#FAF7F2",
    });
    expect(validated.canonical?.resources.checkout_cro.experiments[0]?.winnerVariantKey).toBeNull();
  });

  it("R18 P2-01..03 matches backend null defaults, trust-grid URL byte canonicalization, and canonical checkout ordering", async () => {
    const client = fresh();

    // P2-01: explicit null defaults for rating_banner.countFormat and quote_card fields.
    const withNulls = await client.validateConfigV1({
      schema: "archway.reviews.config.v1",
      schema_version: "1",
      resources: {
        checkout_cro: {
          blocks: [
            {
              id: "quote-nulls",
              slot: "before_pay_button",
              order: 1,
              enabled: true,
              block: {
                type: "quote_card",
                matchMode: null,
                verifiedOnly: null,
                minRating: null,
              },
            },
            {
              id: "banner-nulls",
              slot: "after_order_summary",
              order: 1,
              enabled: true,
              block: {
                type: "rating_banner",
                countFormat: null,
                maxStars: 5,
                starStyle: "stars",
                starColor: "#c8892b",
                labelTemplate: "Rated {score} from {count} reviews",
                backgroundColor: "#faf7f2",
              },
            },
          ],
        },
      },
    });
    expect(withNulls.valid).toBe(true);
    expect(withNulls.canonical?.resources.checkout_cro.blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "quote-nulls",
          block: expect.objectContaining({
            matchMode: "cart_product_first",
            verifiedOnly: true,
            minRating: 5,
            maxBodyChars: 180,
          }),
        }),
        expect.objectContaining({
          id: "banner-nulls",
          block: expect.objectContaining({ countFormat: "exact" }),
        }),
      ]),
    );

    // P2-02: trust_grid icon URL percent-encoding is accounted for in 900 KiB byte check.
    const hugeIconUrl = `https://cdn.example.com/${"é".repeat(154_000)}.png`;
    const overIconBytes = await client.validateConfigV1({
      schema: "archway.reviews.config.v1",
      schema_version: "1",
      resources: {
        checkout_cro: {
          blocks: [
            {
              id: "huge-icon-grid",
              slot: "before_pay_button",
              order: 1,
              enabled: true,
              block: {
                type: "trust_grid",
                columns: 2,
                items: [
                  { icon: { url: hugeIconUrl, alt: "Badge" }, title: "Fast", subtitle: "Quick" },
                  { icon: "truck", title: "Shipped", subtitle: "Two days" },
                ],
              },
            },
          ],
        },
      },
    });
    expect(overIconBytes.valid).toBe(false);
    expect(overIconBytes.issues[0]?.code).toBe("STRUCTURE_LIMIT_EXCEEDED");

    // P2-03: applying reversed experiments & variants stores canonical order so export/validate/dry-run match.
    const exported = await client.exportConfigV1();
    const reversed = {
      ...exported.config,
      resources: {
        ...exported.config.resources,
        checkout_cro: {
          ...exported.config.resources.checkout_cro,
          blocks: exported.config.resources.checkout_cro.blocks.map((block, index) =>
            index === 0 ? { ...block, enabled: !block.enabled } : block,
          ),
          experiments: exported.config.resources.checkout_cro.experiments
            .toReversed()
            .map((exp) => ({ ...exp, variants: exp.variants.toReversed() })),
        },
      },
    };
    const revPlan = await client.diffConfigV1(reversed);
    expect(revPlan.has_changes).toBe(true);
    const liveApplied = await client.applyConfigV1({
      config: reversed,
      dryRun: false,
      expectedRevision: revPlan.base_revision,
      planHash: revPlan.plan_hash,
    });
    expect(liveApplied.applied).toBe(true);
    const afterExport = await client.exportConfigV1();
    const validatedExport = await client.validateConfigV1(afterExport.config);
    expect(validatedExport.valid).toBe(true);
    expect(validatedExport.revision).toBe(afterExport.revision);
    const dry = await client.applyConfigV1({
      config: afterExport.config,
      dryRun: true,
      expectedRevision: validatedExport.revision!,
    });
    expect(dry.dry_run).toBe(true);

    // RC-4b compatibility: Studio accepts "campaigns" in both profile and config-v1 request policy.
    const campaignsDoc = {
      ...afterExport.config,
      resources: {
        ...afterExport.config.resources,
        request_policy: {
          ...afterExport.config.resources.request_policy,
          sender_adapter: "campaigns",
        },
      },
    };
    const campaignsValidated = await client.validateConfigV1(campaignsDoc);
    expect(campaignsValidated.valid).toBe(true);
    const campaignsPlan = await client.diffConfigV1(campaignsDoc);
    const campaignsApplied = await client.applyConfigV1({
      config: campaignsDoc,
      dryRun: false,
      expectedRevision: campaignsPlan.base_revision,
      planHash: campaignsPlan.plan_hash,
    });
    expect(campaignsApplied.applied).toBe(true);
    expect((await client.exportProfile()).profile.requestPolicy.senderAdapter).toBe("campaigns");
  });
});
