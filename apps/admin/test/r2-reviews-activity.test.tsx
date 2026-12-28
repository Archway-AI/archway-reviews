import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DEFAULT_REVIEWS_PROFILE, exportProfile } from "../../../src/domain/reviews-profile.ts";
import type { ModerationItem } from "../../../src/domain/views.ts";
import {
  ReviewsAdminApiError,
  type AdminModerationAlert,
  type ReviewsAdminClient,
} from "../src/client.ts";
import { StudioProvider, type StudioRuntime } from "../src/studio/runtime.tsx";
import { sampleStudioSession } from "../src/studio/session.ts";
import {
  type ActiveAlertsState,
  ActivityLog,
  ActivityView,
  ACTIVITY_RESOURCE_KEYS,
  buildActivityEntries,
  describeActivityEntry,
} from "../src/studio/views/ActivityView.tsx";
import { planDraftKey } from "../src/studio/views/profile-edit.tsx";
import {
  isReviewGone,
  loadPinned,
  MediaFetchRegistry,
} from "../src/studio/views/reviews/QueueTab.tsx";
import { QA_PAGE_SIZE, qaQueueKey, QaPagination } from "../src/studio/views/reviews/QaTab.tsx";
import {
  draftForVersion,
  ModerationPanel,
  toDraft,
} from "../src/studio/views/settings/ModerationPanel.tsx";

function runtime(): StudioRuntime {
  return {
    client: {} as ReviewsAdminClient,
    session: sampleStudioSession(),
    location: { route: "activity", tab: null, focus: false, embedded: false },
    navigate: () => undefined,
    setTab: () => undefined,
    setFocus: () => undefined,
    notify: () => undefined,
    confirmedSteps: new Set(),
    setStepConfirmed: () => undefined,
    revision: 0,
    invalidate: () => undefined,
  };
}

function render(node: React.ReactNode, preload: ReadonlyMap<string, unknown> = new Map()): string {
  return renderToStaticMarkup(
    <StudioProvider runtime={runtime()} preload={preload}>
      {node}
    </StudioProvider>,
  );
}

const clientFor = (get: () => Promise<ModerationItem>) =>
  ({ getModerationItem: get }) as Pick<ReviewsAdminClient, "getModerationItem">;
const failure = (status: number) => new ReviewsAdminApiError(status, "x", "x");

const noop = () => undefined;
const TENANT = "00000000-0000-4000-8000-000000000001";

describe("moderation policy refresh after a conflict (P1 #3)", () => {
  const v4 = exportProfile(TENANT, 4, DEFAULT_REVIEWS_PROFILE);
  const otherEditor = exportProfile(TENANT, 5, {
    ...DEFAULT_REVIEWS_PROFILE,
    publishPolicy: {
      ...DEFAULT_REVIEWS_PROFILE.publishPolicy,
      checks: { ...DEFAULT_REVIEWS_PROFILE.publishPolicy.checks, profanity: false },
      decision_sla_hours: 12,
    },
  });
  const edited = {
    version: 4,
    draft: { ...toDraft(v4.profile.publishPolicy), decisionSlaHours: "99" },
  };

  it("keeps the merchant's edits while the loaded version is unchanged", () => {
    expect(draftForVersion(edited, v4).decisionSlaHours).toBe("99");
  });

  it("drops edits made against an older version and loads the latest server policy", () => {
    const draft = draftForVersion(edited, otherEditor);
    expect(draft).toEqual(toDraft(otherEditor.profile.publishPolicy));
    expect(draft.decisionSlaHours).toBe("12");
    expect(draft.checks.profanity).toBe(false);
  });

  it("starts from the server policy when nothing was edited", () => {
    expect(draftForVersion(null, otherEditor)).toEqual(toDraft(otherEditor.profile.publishPolicy));
  });

  it("binds a plan to the loaded version, so the same draft never reuses an older plan", () => {
    const draft = JSON.stringify(toDraft(v4.profile.publishPolicy));
    expect(planDraftKey(4, draft)).not.toBe(planDraftKey(5, draft));
    expect(planDraftKey(4, draft)).toBe(planDraftKey(4, draft));
  });

  it("renders the refreshed server policy values", () => {
    const html = render(<ModerationPanel />, new Map([["exportProfile", otherEditor]]));
    expect(html).toContain(">12 hours<");
  });
});

describe("media download aborts (P2 #2)", () => {
  it("aborts the earlier download when the same media is fetched again", () => {
    const registry = new MediaFetchRegistry();
    const first = registry.begin("m1");
    const second = registry.begin("m1");
    expect(first.aborted).toBe(true);
    expect(second.aborted).toBe(false);
  });

  it("aborts downloads for media that left the queue and keeps the rest", () => {
    const registry = new MediaFetchRegistry();
    const kept = registry.begin("m1");
    const removed = registry.begin("m2");
    registry.keepOnly(new Set(["m1"]));
    expect(removed.aborted).toBe(true);
    expect(kept.aborted).toBe(false);
  });

  it("aborts every download on unmount", () => {
    const registry = new MediaFetchRegistry();
    const signals = [registry.begin("m1"), registry.begin("m2")];
    registry.abortAll();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  it("forgets a finished download so a later removal does not touch it", () => {
    const registry = new MediaFetchRegistry();
    const signal = registry.begin("m1");
    registry.finish("m1", signal);
    registry.abortAll();
    expect(signal.aborted).toBe(false);
  });

  it("does not let a replaced download clear its replacement", () => {
    const registry = new MediaFetchRegistry();
    const first = registry.begin("m1");
    const second = registry.begin("m1");
    registry.finish("m1", first);
    registry.abortAll();
    expect(second.aborted).toBe(true);
  });
});

describe("pinned review reloads (P2 #4)", () => {
  const item = { review: { id: "rev-9" } } as unknown as ModerationItem;

  it("returns the server's current copy", async () => {
    expect(
      await loadPinned(
        clientFor(async () => item),
        "rev-9",
      ),
    ).toBe(item);
  });

  it.each([404, 409])("reports a %s as no longer pending so the pin clears", async (status) => {
    expect(isReviewGone(failure(status))).toBe(true);
    expect(
      await loadPinned(
        clientFor(async () => {
          throw failure(status);
        }),
        "rev-9",
      ),
    ).toBe("gone");
  });

  it("keeps the pin on a transient failure", async () => {
    expect(isReviewGone(failure(500))).toBe(false);
    expect(
      await loadPinned(
        clientFor(async () => {
          throw failure(500);
        }),
        "rev-9",
      ),
    ).toBe("error");
  });
});

describe("historical alerts when active alerts fail (P2 #6)", () => {
  const alert = {
    id: "alert-1",
    kind: "decision_sla",
    reviewId: "r1",
    triggeredAt: new Date("2026-03-01T10:00:00Z"),
  } as unknown as AdminModerationAlert;
  const statusFor = (state: ActiveAlertsState, active = true) =>
    describeActivityEntry(buildActivityEntries([{ ...alert, active }], [], [], state)[0]!).status;

  it("says Status unavailable instead of Needs a decision when the active list failed", () => {
    expect(statusFor("error")).toBe("Status unavailable");
  });

  it("says Checking status while the active list loads", () => {
    expect(statusFor("loading")).toBe("Checking status");
  });

  it("still labels decided and active alerts once the list is ready", () => {
    expect(statusFor("ready", false)).toBe("Resolved");
    expect(statusFor("ready", true)).toBe("Needs a decision");
  });

  it("never shows Needs a decision on the page before the active list arrives", () => {
    const html = render(
      <ActivityView />,
      new Map<string, unknown>([
        [ACTIVITY_RESOURCE_KEYS.webhooks, []],
        [ACTIVITY_RESOURCE_KEYS.syndication, []],
      ]),
    );
    expect(html).toContain("Loading activity");
    expect(html).not.toContain("Needs a decision");
  });

  it("shows the active-alert failure in an alert with a retry button", () => {
    const html = render(
      <ActivityLog
        entries={buildActivityEntries([alert, { ...alert, id: "alert-2" }], [], [], "error")}
        filter="all"
        onFilter={() => undefined}
        errors={[
          {
            kind: "alert",
            label: "The status of moderation alerts",
            copy: { title: "x", description: "Try again in a moment." },
            onRetry: () => undefined,
          },
        ]}
      />,
    );
    expect(html).toContain("The status of moderation alerts could not load.");
    expect(html).toContain("Try again");
    expect(html).toContain("Status unavailable");
    expect(html).toContain("2 of 2 events");
    expect(html).not.toContain("Needs a decision");
  });
});

describe("Q&A pagination (P2 #18)", () => {
  it("pages by 50", () => {
    expect(QA_PAGE_SIZE).toBe(50);
  });

  it("keeps the first page's cache key and gives later pages their own", () => {
    expect(qaQueueKey("all", "")).toBe(qaQueueKey("all", "", 0));
    expect(qaQueueKey("all", "", 50)).not.toBe(qaQueueKey("all", ""));
    expect(qaQueueKey("all", "", 50)).toContain('"offset":50');
  });

  it("offers Next with the range when a full page came back", () => {
    const html = renderToStaticMarkup(
      <QaPagination offset={0} count={50} onPrevious={noop} onNext={noop} />,
    );
    expect(html).toContain("Showing 1 to 50");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Previous/);
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Next/);
  });

  it("offers Previous on a later page and ends Next on a short page", () => {
    const html = renderToStaticMarkup(
      <QaPagination offset={50} count={12} onPrevious={noop} onNext={noop} />,
    );
    expect(html).toContain("Showing 51 to 62");
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Previous/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Next/);
  });

  it("lets the merchant step back from an empty page", () => {
    const html = renderToStaticMarkup(
      <QaPagination offset={100} count={0} onPrevious={noop} onNext={noop} />,
    );
    expect(html).toContain("No more questions");
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Previous/);
  });

  it("shows no controls when everything fits on one page", () => {
    expect(
      renderToStaticMarkup(<QaPagination offset={0} count={7} onPrevious={noop} onNext={noop} />),
    ).toBe("");
  });
});
