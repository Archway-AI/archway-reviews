import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { REASON_INFO, REJECTION_REASONS } from "../../../src/domain/reasons.ts";
import type { ModerationItem } from "../../../src/domain/views.ts";
import type { ReviewsAdminClient } from "../src/client.ts";
import { STUDIO_ROUTES, type StudioLocation } from "../src/studio/routes.ts";
import { StudioProvider, type StudioRuntime } from "../src/studio/runtime.tsx";
import { SAMPLE_STORE, type StudioSession } from "../src/studio/session.ts";
import {
  allowedEvidenceKinds,
  AiSummaryCard,
  BlindQueueList,
  buildEvidence,
  DecidedList,
  decidedOptions,
  decidedReviewsKey,
  evidenceContext,
  evidenceIssue,
  EvidenceForm,
  INITIAL_DECIDED_FILTERS,
  moderationAlertsKey,
  moderationQueueKey,
  qaQueueKey,
  QuestionList,
  ReviewsView,
  selectableFlags,
} from "../src/studio/views/ReviewsView.tsx";

const queueItems: readonly ModerationItem[] = [
  {
    review: {
      id: "rev-1",
      subjectKind: "product",
      productId: "sku-pour-over-kettle",
      authorDisplayName: "Jordan",
      state: "pending",
      submittedAt: new Date("2026-12-01T12:00:00Z"),
      pending: {
        n: 2,
        title: "Spout drips",
        body: "Call me at 555 0100 about the kettle.",
        submittedAt: new Date("2026-12-01T12:00:00Z"),
        screening: "flagged",
        flags: [
          { id: "flag-1", check: "personal_info", span: "555 0100", status: "open" },
          { id: "flag-2", check: "spam_links", span: "example.com", status: "upheld" },
          { id: "flag-3", check: "personal_info", span: "a@example.com", status: "cleared" },
        ],
      },
      media: [{ id: "media-1", kind: "image", status: "pending", width: 640, height: 480 }],
    },
    published: { n: 1, title: "Lovely kettle", body: "Pours well." },
  },
  {
    review: {
      id: "rev-2",
      subjectKind: "product",
      productId: "sku-walnut-tray",
      authorDisplayName: null,
      state: "pending",
      submittedAt: new Date("2026-12-02T12:00:00Z"),
      pending: {
        n: 1,
        title: null,
        body: "Sturdy tray.",
        submittedAt: new Date("2026-12-02T12:00:00Z"),
        screening: "clean",
        flags: [],
      },
    },
    published: null,
  },
];

describe("blind queue", () => {
  const html = renderToStaticMarkup(
    <BlindQueueList items={queueItems} onPublish={() => undefined} onReject={() => undefined} />,
  );

  it("shows the publication deadline separately from the decision target", () => {
    const content = renderToStaticMarkup(
      <BlindQueueList
        items={queueItems}
        formatDate={(date) => date.toISOString().slice(0, 10)}
        alerts={[
          {
            id: "a",
            reviewId: "rev-1",
            revisionN: 2,
            active: true,
            kind: "decision_sla",
            subjectKind: "product",
            productId: "sku-pour-over-kettle",
            screening: "flagged",
            flagChecks: [],
            submittedAt: new Date("2026-12-01"),
            dueAt: new Date("2026-12-03"),
            triggeredAt: new Date("2026-12-03"),
            deadlineAt: new Date("2026-12-15"),
            deadlineDays: 14,
            decisionSlaHours: 48,
            policyVersion: 2,
          },
        ]}
      />,
    ).replace(/<[^>]*>/g, "");
    expect(content).toContain("Overdue");
    expect(content).toContain("Publishes 2026-12-15");
    expect(content).not.toContain("sku-");
  });
  it("shows no stars, rating attributes, or rating words", () => {
    expect(html).not.toContain("<svg");
    expect(html).not.toContain("data-rating");
    expect(html).not.toMatch(/[1-5]\s*(★|stars?)/i);
    expect(html.toLowerCase()).not.toContain("rating");
  });

  it("shows flags, the published comparison, and decision buttons", () => {
    expect(html).toContain("Has a phone number · Open");
    expect(html).toContain("Has a link · Confirmed");
    expect(html).toContain("Has an email address · Cleared");
    expect(html).toContain("Currently published");
    expect(html).toContain("Pending edit");
    expect(html).toContain("Publish");
    expect(html).toContain("Reject");
    expect(html).toContain("Preview media");
    expect(html).toContain("Reject media");
  });

  it("shows the empty state", () => {
    expect(renderToStaticMarkup(<BlindQueueList items={[]} />)).toContain("No reviews waiting");
  });
});

describe("evidence rules", () => {
  const flags = [
    { id: "f-open", check: "personal_info" as const, status: "open" as const },
    { id: "f-cleared", check: "personal_info" as const, status: "cleared" as const },
    { id: "f-spam", check: "spam_links" as const, status: "open" as const },
  ];
  const context = evidenceContext("Spout drips", "It leaks at the seam.", flags);

  it("blocks a note under 20 characters and accepts a valid one", () => {
    expect(evidenceIssue("fake", { kind: "note", text: "too short" }, context)).toMatch(
      /20 characters/,
    );
    expect(
      evidenceIssue(
        "fake",
        { kind: "note", text: "Same wording as three other reviews today." },
        context,
      ),
    ).toBeNull();
  });

  it("blocks a quote that is not in the review", () => {
    expect(evidenceIssue("confidential", { kind: "span", quote: "not there" }, context)).toMatch(
      /word for word/,
    );
    expect(
      evidenceIssue("confidential", { kind: "span", quote: "leaks at the seam" }, context),
    ).toBeNull();
  });

  it("rejects spam or advertising with a flag or a quote from the review", () => {
    expect(allowedEvidenceKinds("spam_or_advertising")).toEqual(["flag", "span"]);
    const spam = evidenceContext(null, "Buy cheap watches at spam.example today.", []);
    const quote = buildEvidence("span", { flagId: "", quote: "Buy cheap watches", note: "" });
    expect(quote).toEqual({ kind: "span", quote: "Buy cheap watches" });
    expect(evidenceIssue("spam_or_advertising", quote, spam)).toBeNull();
    expect(
      evidenceIssue("spam_or_advertising", { kind: "span", quote: "free crypto" }, spam),
    ).toMatch(/word for word/);
    expect(
      evidenceIssue("spam_or_advertising", { kind: "note", text: "x".repeat(30) }, spam),
    ).toMatch(/isn't accepted/);
  });

  it("requires an open flag that matches the reason", () => {
    expect(evidenceIssue("personal_info", { kind: "flag", flagId: "" }, context)).toMatch(
      /Choose a screening flag/,
    );
    expect(evidenceIssue("personal_info", { kind: "flag", flagId: "f-cleared" }, context)).toMatch(
      /cleared/,
    );
    expect(evidenceIssue("personal_info", { kind: "flag", flagId: "f-spam" }, context)).toMatch(
      /doesn't match/,
    );
    expect(evidenceIssue("personal_info", { kind: "flag", flagId: "f-open" }, context)).toBeNull();
  });

  it("offers a flag kind only for reasons that accept flags", () => {
    for (const reason of REJECTION_REASONS) {
      expect(allowedEvidenceKinds(reason).includes("flag")).toBe(
        REASON_INFO[reason].flagChecks.length > 0,
      );
    }
    expect(allowedEvidenceKinds("unrelated")).toEqual(["span"]);
    expect(selectableFlags("personal_info", flags).map((flag) => flag.id)).toEqual(["f-open"]);
  });

  it("builds the evidence shape the server expects", () => {
    expect(buildEvidence("note", { flagId: "", quote: "", note: "x" })).toEqual({
      kind: "note",
      text: "x",
    });
  });

  it("renders the form with the submit button disabled until valid", () => {
    const html = renderToStaticMarkup(
      <EvidenceForm
        open
        onOpenChange={() => undefined}
        title="Reject"
        description=""
        submitLabel="Reject review"
        reviewTitle={null}
        reviewBody="Body"
        flags={[]}
        pending={false}
        onSubmit={() => undefined}
      />,
    );
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Reject review<\/button>/);
    expect(html).toContain("Choose a reason…");
  });
});

const decidedItem = {
  id: "rev-9",
  subjectKind: "product" as const,
  productId: "sku-ceramic-mug-12oz",
  authorDisplayName: "Sam",
  state: "published" as const,
  verifiedBuyer: true,
  affiliation: "none" as const,
  incentiveDisclosed: false,
  submittedAt: new Date("2026-11-20T12:00:00Z"),
  revisionN: 1,
  rating: 4,
  title: "Great mug",
  body: "Keeps coffee warm.",
  decision: {
    id: "dec-1",
    kind: "publish" as const,
    reason: null,
    at: new Date("2026-11-21T18:00:00Z"),
    actorRole: "lead",
  },
  replyCount: 0,
  mediaCount: 0,
  attributes: [],
  flags: [],
};

function runtime(tab: string): StudioRuntime {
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
  const location: StudioLocation = { route: "reviews", tab, focus: false, embedded: false };
  return {
    client: {} as unknown as ReviewsAdminClient,
    session,
    location,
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

const row = (item: Partial<Parameters<typeof DecidedList>[0]["items"][number]>) =>
  renderToStaticMarkup(
    <DecidedList
      items={[{ ...decidedItem, ...item }]}
      formatTime={(at) => new Date(at ?? 0).toISOString().slice(0, 10)}
      onOpen={() => undefined}
    />,
  );

describe("decided reviews", () => {
  it("shows stars in the decided list and keeps status badges on one line", () => {
    const html = renderToStaticMarkup(
      <DecidedList items={[decidedItem]} formatTime={() => "Nov 21, 2026"} />,
    );
    expect(html).not.toContain("<button");
    expect(html).toContain('data-rating="4"');
    expect(html).toContain("Great mug");
    expect(html).toContain("Published");
    expect(html).toMatch(/whitespace-nowrap[^>]*>Published</);
  });

  it("renders the decided tab with preloaded data and no queue data", () => {
    const preload = new Map<string, unknown>([
      [
        decidedReviewsKey(INITIAL_DECIDED_FILTERS),
        { items: [decidedItem], total: 11, limit: 10, offset: 0 },
      ],
    ]);
    const html = renderToStaticMarkup(
      <StudioProvider runtime={runtime("published")} preload={preload}>
        <ReviewsView />
      </StudioProvider>,
    );
    expect(html).toContain("1 of 11");
    expect(html).not.toContain("Previous");
    expect(html).toContain("Show more");
    expect(html).toContain('data-rating="4"');
    expect(html).toContain('data-slot="data-table"');
  });

  it("shows the whole review, its own date and your latest reply in the row", () => {
    const body = "Sturdy pages. ".repeat(20).trim();
    const submittedAt = new Date("2026-11-02T10:00:00Z");
    const replied = row({
      body,
      submittedAt,
      source: "import_judgeme",
      replyCount: 1,
      latestReply: {
        body: "Thank you!",
        shownOnSite: false,
        createdAt: new Date("2026-11-03T10:00:00Z"),
      },
    });
    expect(replied).toContain(body);
    expect(replied).toContain("2026-11-02");
    expect(replied).toContain("Imported from Judge.me");
    expect(replied).toContain("Your reply, not on your site");
    expect(replied).toContain("Thank you!");
    expect(replied).toMatch(/>Details<\/button>/);
    expect(row({ replyCount: 0, latestReply: null })).toMatch(/>Reply<\/button>/);
    expect(row({ replyCount: 0, latestReply: null })).toContain(
      'aria-label="Reply to the review by ',
    );
  });

  it("asks for all decided reviews first and passes every filter on", () => {
    expect(decidedOptions(INITIAL_DECIDED_FILTERS)).toEqual({
      limit: 25,
      offset: 0,
    });
    expect(
      decidedOptions({
        ...INITIAL_DECIDED_FILTERS,
        state: "published",
        rating: 1,
        subject: "store",
        reply: "without",
      }),
    ).toEqual({
      state: "published",
      rating: 1,
      subject: "store",
      replied: false,
      limit: 25,
      offset: 0,
    });
  });

  it("renders the blind queue tab with no stars even beside decided data", () => {
    const preload = new Map<string, unknown>([
      [moderationQueueKey(), queueItems],
      [moderationAlertsKey(true), []],
    ]);
    const html = renderToStaticMarkup(
      <StudioProvider runtime={runtime("queue")} preload={preload}>
        <ReviewsView />
      </StudioProvider>,
    );
    expect(html).toContain('data-queue-item="rev-1"');
    expect(html).not.toContain("Moderation alerts");
    expect(html).not.toContain("Decision overdue");
    expect(html).not.toContain("data-rating");
  });
});

describe("questions and AI", () => {
  it("opens a linked published question with answer and summary controls", () => {
    const qa = runtime("qa");
    const preload = new Map<string, unknown>([
      [
        qaQueueKey("all", ""),
        [
          {
            id: "q-1",
            productId: "sku-walnut-tray",
            authorDisplayName: "Pat",
            body: "Is it food safe?",
            state: "published",
            submittedAt: new Date("2026-12-03T12:00:00Z"),
            publishedAt: new Date("2026-12-03T13:00:00Z"),
          },
        ],
      ],
    ]);
    const html = renderToStaticMarkup(
      <StudioProvider
        runtime={{ ...qa, location: { ...qa.location, target: { kind: "question", id: "q-1" } } }}
        preload={preload}
      >
        <ReviewsView />
      </StudioProvider>,
    );
    expect(html).toContain("Is it food safe?");
    expect(html).toContain("Post answer");
    expect(html).toContain("Generate summary");
    expect(html).toContain("A new summary replaces the one shoppers can see.");
  });

  it("shows balanced themes and the review range", () => {
    const html = renderToStaticMarkup(
      <AiSummaryCard
        productId="sku-pour-over-kettle"
        summary={{
          productId: "sku-pour-over-kettle",
          summaryText: "Buyers like the pour and dislike the handle heat.",
          positiveThemes: ["Steady pour"],
          criticalThemes: ["Hot handle"],
          modelId: "m",
          sourceReviewCount: 6,
          minRatingSeen: 2,
          maxRatingSeen: 5,
          inputHash: "h",
          generatedAt: new Date("2026-12-04T00:00:00Z"),
        }}
      />,
    );
    expect(html).toContain("Steady pour");
    expect(html).toContain("Hot handle");
    expect(html).toContain("From 6 published reviews. Read it before you use it.");
    expect(html).toContain("Write it again");
  });

  it("lists questions without crashing on an empty list", () => {
    expect(renderToStaticMarkup(<QuestionList questions={[]} formatTime={() => "-"} />)).toContain(
      "No questions yet",
    );
  });
});

it("keeps the route's tab ids, with All reviews first", () => {
  expect(STUDIO_ROUTES.reviews.tabs).toEqual([
    { id: "published", label: "All reviews" },
    { id: "queue", label: "Waiting" },
    { id: "qa", label: "Questions" },
  ]);
});
