import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { MAX_DECISION_SLA_HOURS, parsePublishPolicy } from "../../../src/domain/policy.ts";
import { disclosureProblem } from "../../../src/domain/incentive-disclosure.ts";
import {
  DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
  validateIncentiveProgramInput,
} from "../../../src/domain/incentives.ts";
import {
  DEFAULT_REVIEWS_PROFILE,
  diffProfile,
  exportProfile,
  type ProfileExport,
} from "../../../src/domain/reviews-profile.ts";
import type { AdminIncentiveProgramInput, ReviewsAdminClient } from "../src/client.ts";
import {
  NO_REFRESH_ERROR,
  recordRefresh,
  RefreshNotice,
  StudioProvider,
  type StudioRuntime,
} from "../src/studio/runtime.tsx";
import { sampleStudioSession } from "../src/studio/session.ts";
import { incentiveSubmission, validateIncentive } from "../src/studio/views/CollectView.tsx";
import {
  createPlanGuard,
  planIsStale,
  sectionProposal,
} from "../src/studio/views/profile-edit.tsx";
import { ModerationPanel } from "../src/studio/views/settings/ModerationPanel.tsx";

const exported: ProfileExport = exportProfile(
  "00000000-0000-4000-8000-000000000001",
  4,
  DEFAULT_REVIEWS_PROFILE,
);

describe("partial domain-scoped proposals (P2 #1)", () => {
  it("sends only the schema version and the edited section", () => {
    const widgets = { ...exported.profile.widgets, pageSize: 20 };
    const proposal = sectionProposal(exported, "widgets", widgets);
    expect(Object.keys(proposal).toSorted()).toEqual(["schemaVersion", "widgets"]);
    const policy = { ...exported.profile.requestPolicy, delayDays: 3 };
    expect(Object.keys(sectionProposal(exported, "requestPolicy", policy)).toSorted()).toEqual([
      "requestPolicy",
      "schemaVersion",
    ]);
    expect(
      Object.keys(sectionProposal(exported, "publishPolicy", exported.profile.publishPolicy)),
    ).toEqual(["schemaVersion", "publishPolicy"]);
  });

  it("is a valid API proposal that leaves a concurrently changed section alone", () => {
    // The live profile moved on (another editor changed requestPolicy) after this editor loaded.
    const live = exportProfile("00000000-0000-4000-8000-000000000001", 5, {
      ...DEFAULT_REVIEWS_PROFILE,
      requestPolicy: { ...DEFAULT_REVIEWS_PROFILE.requestPolicy, delayDays: 11 },
    });
    const plan = diffProfile(
      live,
      sectionProposal(exported, "widgets", { ...exported.profile.widgets, pageSize: 20 }),
    );
    expect(plan.changes.map((change) => change.path)).toEqual(["widgets.pageSize"]);
    expect(plan.desired.requestPolicy.delayDays).toBe(11);
    expect(plan.baseVersion).toBe(5);
  });

  it("flags a plan made against a newer version than the editor loaded", () => {
    const plan = diffProfile(exportProfile(exported.tenantId, 5, exported.profile), {
      schemaVersion: exported.profile.schemaVersion,
    });
    expect(planIsStale(plan, exported)).toBe(true);
    expect(planIsStale({ ...plan, baseVersion: exported.version }, exported)).toBe(false);
  });
});

describe("late profile plans (P1 #2, P2 #20)", () => {
  it("accepts a response for the draft that is still on screen", () => {
    const guard = createPlanGuard("A");
    const ticket = guard.begin();
    expect(guard.accepts(ticket)).toBe(true);
  });

  it("discards a response when the draft changed while it was in flight", () => {
    const guard = createPlanGuard("A");
    const ticket = guard.begin();
    guard.track("B");
    expect(guard.accepts(ticket)).toBe(false);
  });

  it("discards a response after the draft changes and changes back", () => {
    const guard = createPlanGuard("A");
    const ticket = guard.begin();
    guard.track("B");
    guard.track("A");
    expect(guard.accepts(ticket)).toBe(false);
  });

  it("lets only the newest request land", () => {
    const guard = createPlanGuard("A");
    const first = guard.begin();
    const second = guard.begin();
    expect(guard.accepts(first)).toBe(false);
    expect(guard.accepts(second)).toBe(true);
  });

  it("refuses to approve a plan whose draft is no longer on screen", () => {
    const guard = createPlanGuard("A");
    const entry = { draftKey: "A" };
    expect(guard.isCurrent(entry)).toBe(true);
    guard.track("B");
    expect(guard.isCurrent(entry)).toBe(false);
  });
});

function runtime(): StudioRuntime {
  return {
    client: {} as ReviewsAdminClient,
    session: sampleStudioSession(),
    location: { route: "settings", tab: "moderation", focus: false, embedded: false },
    navigate: vi.fn(),
    setTab: vi.fn(),
    setFocus: vi.fn(),
    notify: vi.fn(),
    confirmedSteps: new Set(),
    setStepConfirmed: vi.fn(),
    revision: 0,
    invalidate: vi.fn(),
  };
}

describe("decision target limit (P2 #18)", () => {
  it("uses the domain maximum, which the API accepts", () => {
    expect(MAX_DECISION_SLA_HOURS).toBe(336);
    const html = renderToStaticMarkup(
      <StudioProvider runtime={runtime()} preload={new Map([["exportProfile", exported]])}>
        <ModerationPanel />
      </StudioProvider>,
    );
    expect(html.match(/role="combobox"/g)).toHaveLength(2);
    expect(html).toContain("1 to 336 hours");
    expect(html).toContain("1 to 14 days");
    expect(html).toContain("Common swear words");
    expect(html).not.toContain("168");
    const policy = { ...exported.profile.publishPolicy, decision_sla_hours: 336 };
    expect(parsePublishPolicy(policy).ok).toBe(true);
  });
});

const PROGRAM: AdminIncentiveProgramInput = {
  enabled: true,
  rewardType: "percentage_off",
  rewardValue: 10,
  currencyCode: null,
  minOrderCents: null,
  codePrefix: "THANKS",
  expiresInDays: 30,
  requireMedia: false,
  disclosureText: DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
};

describe("incentive disclosure validation (P2 #17)", () => {
  it("accepts vetted catalog disclosures and rejects unvetted free text, the same as the API", () => {
    expect(disclosureProblem(PROGRAM.disclosureText)).toBeNull();
    expect(() => validateIncentiveProgramInput(PROGRAM)).not.toThrow();
    expect(validateIncentive(PROGRAM).disclosureText).toBeUndefined();

    const freeText = {
      ...PROGRAM,
      disclosureText: "Reviewer received a thank-you coupon (equal reward for 1-5 star reviews).",
    };
    expect(validateIncentive(freeText).disclosureText).toMatch(/vetted FTC 16 CFR 465/);
    expect(() => validateIncentiveProgramInput(freeText)).toThrow();
  });

  it("still rejects a reward tied to a rating", () => {
    const gated = { ...PROGRAM, disclosureText: "Coupon only for 5 star reviews." };
    expect(validateIncentive(gated).disclosureText).toMatch(/cannot tie the reward to a rating/);
    expect(() => validateIncentiveProgramInput(gated)).toThrow();
  });

  it("does not block turning the program off with an invalid draft", () => {
    const saved = PROGRAM;
    const draft = { ...PROGRAM, enabled: false, disclosureText: "short", codePrefix: "x" };
    const { blocking, payload } = incentiveSubmission(draft, saved);
    expect(blocking).toEqual({});
    expect(payload).toEqual({ ...saved, enabled: false });
    expect(() => validateIncentiveProgramInput(payload)).not.toThrow();

    for (const enabled of [true, false]) {
      for (const requireMedia of [true, false]) {
        const legacy = {
          ...PROGRAM,
          enabled,
          requireMedia,
          disclosureText: "Reviewer received a coupon for sharing an honest review.",
        };
        const disabled = incentiveSubmission(draft, legacy);
        expect(disabled.blocking).toEqual({});
        expect(disabled.payload).toEqual({
          ...legacy,
          enabled: false,
          disclosureText: requireMedia
            ? "Reviewer received a thank-you coupon for 10% off after submitting an honest review with a photo or video (equal reward for all ratings)."
            : DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
        });
        expect(() => validateIncentiveProgramInput(disabled.payload)).not.toThrow();
      }
    }
  });

  it("keeps blocking an invalid draft while the program is on", () => {
    const { blocking } = incentiveSubmission({ ...PROGRAM, disclosureText: "short" }, PROGRAM);
    expect(blocking.disclosureText).toBeDefined();
  });
});

describe("refresh failures (P2 #19)", () => {
  it("marks a resource stale on failure and fresh again on success", () => {
    const failed = recordRefresh(new Map(), "listThings", new Error("down"));
    expect(failed.size).toBe(1);
    expect(recordRefresh(failed, "listThings", NO_REFRESH_ERROR).size).toBe(0);
  });

  it("shows a warning with a Retry refresh button", () => {
    const retry = vi.fn();
    const html = renderToStaticMarkup(<RefreshNotice onRetry={retry} />);
    expect(html).toContain('role="alert"');
    expect(html).toContain("Retry refresh");
    expect(html).toContain("out of date");
  });
});
