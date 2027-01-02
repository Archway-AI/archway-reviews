import { Dialog } from "@archwayai/ui";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModerationItem } from "../../../src/domain/views.ts";
import { DECIDED_REVIEW_LIMITS } from "../../../src/service/review-core.ts";
import { ReviewsAdminApiError, type ReviewsAdminClient } from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { StudioProvider, type StudioRuntime } from "../src/studio/runtime.tsx";
import { SAMPLE_STORE, type StudioSession } from "../src/studio/session.ts";
import {
  DECIDED_MAX_OFFSET,
  DECIDED_PAGE_SIZE,
  PaginationBar,
} from "../src/studio/views/reviews/DecidedTab.tsx";
import { qaQueueKey } from "../src/studio/views/ReviewsView.tsx";
import {
  ObjectUrlRegistry,
  resolveInspect,
  withPinned,
} from "../src/studio/views/reviews/QueueTab.tsx";
import { DrawerBody } from "../src/studio/views/reviews/ReviewDrawer.tsx";

const FIXED_NOW = new Date("2026-11-24T12:00:00Z");

function runtime(client: ReviewsAdminClient): StudioRuntime {
  const session: StudioSession = {
    storeName: SAMPLE_STORE.name,
    storeDomain: SAMPLE_STORE.domain,
    timezone: SAMPLE_STORE.timezone,
    stores: [SAMPLE_STORE],
    peerApps: [],
    consoleUrl: null,
    mode: "sample",
    embedded: false,
    shopifyEmbedded: false,
    shopifyApiKey: null,
    operator: { name: "Alex Doe", initials: "AD" },
    publicKey: null,
    publicApiUrl: null,
    widgetApiUrl: null,
    playgroundUrl: null,
    oidc: null,
    checkoutAllowedOrigins: ["https://reviews.your-store.com"],
    customerAccountAllowedOrigins: ["https://reviews.your-store.com"],
    authMode: "none",
    signedIn: false,
    billingEnabled: true,
    brandName: "Archway Reviews",
    supportUrl: null,
    archwayIntegrationsEnabled: true,
  };
  return {
    client,
    session,
    location: { route: "reviews", tab: "published", focus: false, embedded: false },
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

describe("P2 #3 media object URL cleanup", () => {
  const created: string[] = [];
  const revoked: string[] = [];
  vi.stubGlobal("URL", {
    ...URL,
    createObjectURL: () => {
      const url = `blob:${created.length}`;
      created.push(url);
      return url;
    },
    revokeObjectURL: (url: string) => void revoked.push(url),
  });
  afterEach(() => {
    created.length = 0;
    revoked.length = 0;
  });

  it("never creates a URL after the registry closed (unmounted before the fetch finished)", () => {
    const registry = new ObjectUrlRegistry();
    registry.close();
    expect(registry.add("m1", new Blob(["x"]))).toBeNull();
    expect(created).toEqual([]);
  });

  it("never creates a URL for media that already left the queue", () => {
    const registry = new ObjectUrlRegistry();
    registry.keepOnly(new Set(["m2"]));
    expect(registry.add("m1", new Blob(["x"]))).toBeNull();
    expect(created).toEqual([]);
  });

  it("revokes URLs of media removed from the queue and everything on close", () => {
    const registry = new ObjectUrlRegistry();
    registry.keepOnly(new Set(["m1", "m2"]));
    registry.add("m1", new Blob(["a"]));
    registry.add("m2", new Blob(["b"]));
    expect(registry.keepOnly(new Set(["m2"]))).toEqual(["m1"]);
    expect(revoked).toEqual(["blob:0"]);
    registry.close();
    expect(revoked).toEqual(["blob:0", "blob:1"]);
  });
});

describe("P2 #4 decided flags in the sample client", () => {
  it("carries the decided revision's flags on list items and the single read", async () => {
    const client = createSampleReviewsAdminClient({ now: () => FIXED_NOW });
    const page = await client.listDecidedReviews({ limit: 100 });
    const flagged = page.items.find((item) => item.flags.length > 0);
    expect(flagged).toBeDefined();
    const single = await client.getDecidedReview(flagged!.id);
    expect(single.flags).toEqual(flagged!.flags);
  });
});

describe("P2 #5 revert only for rejected and unpublished reviews", () => {
  it("shows Revert for rejected and unpublished, never for published", async () => {
    const client = createSampleReviewsAdminClient({ now: () => FIXED_NOW });
    const page = await client.listDecidedReviews({ limit: 100 });
    const html = (state: string) => {
      const item = page.items.find((i) => i.state === state);
      expect(item, state).toBeDefined();
      return renderToStaticMarkup(
        <StudioProvider runtime={runtime(client)}>
          <Dialog open>
            <DrawerBody item={item!} reloadList={vi.fn()} onClose={() => undefined} />
          </Dialog>
        </StudioProvider>,
      );
    };
    expect(html("published")).not.toContain("Revert");
    expect(html("rejected")).toContain("Revert");
    expect(html("unpublished")).toContain("Revert");
  });
});

describe("W2-A translate only published reviews", () => {
  it("shows the translate control for a published review only", async () => {
    const client = createSampleReviewsAdminClient({ now: () => FIXED_NOW });
    const page = await client.listDecidedReviews({ limit: 100 });
    const html = (state: string) => {
      const item = page.items.find((i) => i.state === state);
      expect(item, state).toBeDefined();
      return renderToStaticMarkup(
        <StudioProvider runtime={runtime(client)}>
          <Dialog open>
            <DrawerBody item={item!} reloadList={vi.fn()} onClose={() => undefined} />
          </Dialog>
        </StudioProvider>,
      );
    };
    // The translate endpoint answers 404 for a review that is not published.
    expect(html("published")).toContain("Translate into");
    expect(html("rejected")).not.toContain("Translate into");
    expect(html("unpublished")).not.toContain("Translate into");
  });
});

const inspectClient = (result: () => Promise<unknown>) =>
  ({ getModerationItem: vi.fn(result) }) as unknown as Pick<
    ReviewsAdminClient,
    "getModerationItem"
  >;

describe("P2 #6 inspect review on alerts", () => {
  const notFound = new ReviewsAdminApiError(404, "not_found", "nope");

  it("does not ask the server when the review is in the loaded queue", async () => {
    const c = inspectClient(async () => ({}));
    expect(await resolveInspect(c, new Set(["r1"]), "r1")).toBe("in_queue");
    expect(c.getModerationItem).not.toHaveBeenCalled();
  });

  it("treats a review missing from a stale queue but still pending as pending", async () => {
    expect(
      await resolveInspect(
        inspectClient(async () => ({})),
        new Set(),
        "r1",
      ),
    ).toBe("pending");
  });

  it("reports decided only for 404 or 409", async () => {
    expect(
      await resolveInspect(
        inspectClient(() => Promise.reject(notFound)),
        new Set(),
        "r1",
      ),
    ).toBe("decided");
    expect(
      await resolveInspect(
        inspectClient(() => Promise.reject(new ReviewsAdminApiError(409, "review_undecided", "x"))),
        new Set(),
        "r1",
      ),
    ).toBe("decided");
    expect(
      await resolveInspect(
        inspectClient(() => Promise.reject(new ReviewsAdminApiError(500, "boom", "x"))),
        new Set(),
        "r1",
      ),
    ).toBe("error");
  });

  it("the sample client mirrors the server: decided reviews are 404 on the queue read", async () => {
    const sample = createSampleReviewsAdminClient({ now: () => FIXED_NOW });
    const decided = (await sample.listDecidedReviews({ limit: 1 })).items[0]!;
    expect(await resolveInspect(sample, new Set(), decided.id)).toBe("decided");
    const pending = (await sample.getModerationQueue())[0]!;
    expect(await resolveInspect(sample, new Set(), pending.review.id)).toBe("pending");
  });
});

const bar = (offset: number, total: number) =>
  renderToStaticMarkup(
    <PaginationBar
      page={{ total, offset, limit: DECIDED_PAGE_SIZE, count: DECIDED_PAGE_SIZE }}
      onPrevious={() => undefined}
      onNext={() => undefined}
    />,
  );

describe("P2 #6 inspected review beyond the loaded queue page", () => {
  it("pins the pending item the server returned when the queue page omits it", async () => {
    const sample = createSampleReviewsAdminClient({ now: () => FIXED_NOW });
    const [first, ...rest] = await sample.getModerationQueue();
    let pinned: ModerationItem | null = null;
    const outcome = await resolveInspect(sample, new Set(), first!.review.id, (item) => {
      pinned = item;
    });
    expect(outcome).toBe("pending");
    const shown = withPinned(rest, pinned);
    expect(shown[0]?.review.id).toBe(first!.review.id);
    expect(withPinned([first!, ...rest], pinned)).toHaveLength(rest.length + 1);
  });
});

describe("P2 #7 decided pagination cap", () => {
  it("keeps the local cap equal to the API cap", () => {
    expect(DECIDED_MAX_OFFSET).toBe(DECIDED_REVIEW_LIMITS.maxOffset);
  });

  it("disables Next and shows the hint when the next page would pass the cap", () => {
    const html = bar(DECIDED_MAX_OFFSET, 20_000);
    expect(html).toMatch(/disabled=""[^>]*>Show more/);
    expect(html).toContain("Narrow your filters to browse beyond the first 10,000 results");
  });

  it("keeps Next enabled below the cap and shows no hint", () => {
    const html = bar(0, 20_000);
    expect(html).not.toMatch(/disabled=""[^>]*>Show more/);
    expect(html).not.toContain("Narrow your filters");
  });
});

describe("P2 #8 Q&A All filter", () => {
  it("asks for state=all and keeps the cache key distinct", () => {
    expect(qaQueueKey("all", "")).toContain('"state":"all"');
    expect(qaQueueKey("all", "")).not.toBe(qaQueueKey("pending", ""));
  });

  it("sample client: omitted state is pending, all returns every state", async () => {
    const client = createSampleReviewsAdminClient({ now: () => FIXED_NOW });
    const pending = await client.listQaQueue({ state: "pending" });
    expect(await client.listQaQueue()).toEqual(pending);
    const all = await client.listQaQueue({ state: "all" });
    expect(all.length).toBeGreaterThan(pending.length);
    expect(new Set(all.map((q) => q.state)).size).toBeGreaterThan(1);
  });
});
