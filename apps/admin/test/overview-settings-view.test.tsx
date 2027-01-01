import type { ReviewAnalytics } from "../../../src/domain/analytics.ts";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { OUTBOUND_WEBHOOK_TOPICS } from "../../../src/domain/outbound-webhooks.ts";
import type { ReviewsConfigDiffPlan } from "../../../src/domain/config-v1.ts";
import type { ProfileChange } from "../../../src/domain/reviews-profile.ts";
import type { AdminBillingSnapshot, AdminSetupStatus, ReviewsAdminClient } from "../src/client.ts";
import { StudioProvider, type StudioRuntime } from "../src/studio/runtime.tsx";
import type { StudioLocation } from "../src/studio/routes.ts";
import { sampleStudioSession, type StudioSession } from "../src/studio/session.ts";
import { type ManualSetupStep, setupProgress } from "../src/studio/setup.ts";
import { SAMPLE_MODE_COPY } from "../src/studio/ui.tsx";
import {
  AttentionCard,
  attentionItems,
  deadlineText,
  OverviewView,
} from "../src/studio/views/OverviewView.tsx";
import { SetupChecklist, SetupChecklistCard } from "../src/studio/views/SetupChecklist.tsx";
import { SettingsView } from "../src/studio/views/SettingsView.tsx";
import { BillingSummary, ConfirmationLink } from "../src/studio/views/settings/BillingPanel.tsx";
import { ConfigDiffView, parseConfigText } from "../src/studio/views/settings/ConfigPanel.tsx";
import {
  FLOW_TRIGGERS,
  IntegrationsPanel,
  WEBHOOK_TOPICS,
  webhookUrlError,
} from "../src/studio/views/settings/IntegrationsPanel.tsx";
import {
  describeProfileChange,
  IntegrityReportView,
  ModerationPanel,
} from "../src/studio/views/settings/ModerationPanel.tsx";

const API_KEY = "client-id-123";

function status(overrides: Partial<AdminSetupStatus> = {}): AdminSetupStatus {
  return {
    tenantId: "00000000-0000-4000-8000-000000000001",
    publicKey: "pk_sample_fieldwork",
    host: {
      kind: "shopify",
      shopDomain: "fieldwork-goods.myshopify.com",
      storefrontBaseUrl: "https://fieldworkgoods.example.com",
      deployment: null,
      connected: true,
    },
    metafieldSync: {
      enabled: true,
      syncedProducts: 3,
      pendingProducts: 1,
      failedProducts: 0,
      lastSyncedAt: new Date("2026-03-04T18:00:00.000Z"),
    },
    requests: {
      enabled: true,
      senderAdapter: "capture",
      senderConfigured: true,
      senderAvailable: true,
      delayBasis: "delivered",
      delayDays: 7,
    },
    publishPolicy: { autoPublishClean: false, decisionSlaHours: 48, deadlineDays: 14 },
    counts: {
      pendingModeration: 4,
      activeAlerts: 1,
      publishedReviews: 120,
      decidedReviews: 9,
      pendingQuestions: 2,
      productGroups: 1,
      runningExperiments: 2,
      outboundWebhooks: 1,
      retailTargets: 0,
    },
    shopifyExtensions: {
      appEmbed: "reviews-core",
      starRatingBlock: "star-rating",
      productReviewsBlock: "reviews",
      checkoutBlock: "archway-checkout-social-proof",
      customerAccountBlock: "archway-order-reviews",
    },
    ...overrides,
  };
}

const noop = () => undefined;

const BOTH_CONFIRMED: ReadonlySet<ManualSetupStep> = new Set(["app_embed", "theme_blocks"]);

function runtime(
  options: {
    readonly session?: Partial<StudioSession>;
    readonly location?: Partial<StudioLocation>;
    readonly confirmed?: ReadonlySet<ManualSetupStep>;
  } = {},
): StudioRuntime {
  return {
    client: {} as ReviewsAdminClient,
    session: sampleStudioSession({ shopifyApiKey: API_KEY, ...options.session }),
    location: { route: "overview", tab: null, focus: false, embedded: false, ...options.location },
    navigate: vi.fn(),
    setTab: vi.fn(),
    setFocus: vi.fn(),
    notify: vi.fn(),
    confirmedSteps: options.confirmed ?? new Set(),
    setStepConfirmed: vi.fn(),
    revision: 0,
    invalidate: vi.fn(),
  };
}

function render(node: ReactNode, preload: [string, unknown][] = [], rt: StudioRuntime = runtime()) {
  return renderToStaticMarkup(
    <StudioProvider runtime={rt} preload={new Map(preload)}>
      {node}
    </StudioProvider>,
  );
}

describe("SetupChecklistCard", () => {
  const progress = setupProgress(status(), new Set(), API_KEY);

  it("shows progress and theme editor deep links that open in a new tab", () => {
    const html = render(
      <SetupChecklistCard progress={progress} onToggleManual={noop} onOpenRoute={noop} />,
    );
    expect(html).toContain("4 of 6 done");
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="4"');
    expect(html).toContain('aria-valuemax="6"');
    expect(html).toContain(`activateAppId=${API_KEY}/reviews-core`);
    expect(html).toContain(`addAppBlockId=${API_KEY}/star-rating`);
    expect(html).toContain(`addAppBlockId=${API_KEY}/reviews&amp;target=mainSection`);
    expect(html.match(/target="_blank" rel="noopener noreferrer"/g)).toHaveLength(3);
    expect(html).toContain("Mark as done");
  });

  it("leaves out scheduling requests where no mail can be sent, so setup can finish", () => {
    const base = status();
    const at = (senderAvailable: boolean) =>
      setupProgress(
        {
          ...base,
          requests: { ...base.requests, enabled: false, senderConfigured: false, senderAvailable },
        },
        BOTH_CONFIRMED,
        API_KEY,
      );
    expect(at(true)).toMatchObject({ total: 6, completed: 5, complete: false });
    expect(at(false)).toMatchObject({ total: 5, completed: 5, complete: true });
    expect(at(false).steps.map((step) => step.id)).not.toContain("requests");
  });

  it("offers Mark as not done once a theme step is confirmed", () => {
    const done = setupProgress(status(), BOTH_CONFIRMED, API_KEY);
    const html = render(
      <SetupChecklistCard progress={done} onToggleManual={noop} onOpenRoute={noop} />,
    );
    expect(html).toContain("Mark as not done");
    expect(html).toContain("6 of 6 done");
    expect(html).toContain("All set");
  });

  it("renders nothing in the Overview variant at 6/6 but still renders in Settings", () => {
    const rt = runtime({ confirmed: BOTH_CONFIRMED });
    const preload: [string, unknown][] = [["getSetupStatus", status()]];
    expect(render(<SetupChecklist variant="overview" />, preload, rt)).toBe("");
    const settings = render(<SetupChecklist variant="settings" />, preload, rt);
    expect(settings).toContain("All set");
    expect(settings).toContain("6 of 6 done");
  });

  it("shows the Overview checklist while setup is unfinished", () => {
    const html = render(<SetupChecklist variant="overview" />, [["getSetupStatus", status()]]);
    expect(html).toContain("4 of 6 done");
    expect(html).toContain("Add to your store");
  });
});

describe("Overview", () => {
  const analytics = {
    range: "30d",
    received: { count: 2_460, previous: 403 },
    overall: { count: 120, average: 4.76 },
    requests: { sent: 78, reviewed: 17, previousSent: 0 },
  } as ReviewAnalytics;
  const ready: [string, unknown][] = [
    ["getSetupStatus", status()],
    ["getAnalytics:30d", analytics],
  ];

  it("shows four numbers without monospace", () => {
    const html = render(<OverviewView />, ready);
    expect(html.match(/<dt /g)).toHaveLength(4);
    for (const text of ["120", "4.8", "2,460", "Up 510% from 403", "78", "17 led to a review"])
      expect(html).toContain(text);
    expect(html).toContain("aui-num");
    expect(html).not.toContain("font-mono");
  });

  it("distinguishes recorded requests from delivery in shadow mode", () => {
    const shadow = runtime({ session: { mode: "live", shadowMode: true } });
    const html = render(<OverviewView />, ready, shadow);
    expect(html).toContain("Requests marked sent");
    expect(html).toContain("This count does not confirm delivery.");
    expect(html).not.toContain("17 led to a review");
    const noRequests: [string, unknown][] = [
      ["getSetupStatus", status()],
      ["getAnalytics:30d", { ...analytics, requests: { sent: 0, reviewed: 0, previousSent: 0 } }],
    ];
    expect(render(<OverviewView />, noRequests, shadow)).toContain(
      "No requests marked sent in this period",
    );
  });

  it("keeps the page when the server has no analytics yet", () => {
    const html = render(<OverviewView />, [["getSetupStatus", status()]]);
    expect(html).toContain("120");
    expect(html.match(/Loading…/g)).toHaveLength(3);
    expect(html).toContain("Needs you");
  });

  it("names what waits, most pressing first, and nothing else", () => {
    const { counts, metafieldSync } = status();
    const failed = { ...metafieldSync, failedProducts: 1 };
    expect(attentionItems(status({ metafieldSync: failed })).map((item) => item.text)).toEqual([
      "4 reviews wait for your decision, 1 is past your target",
      "2 questions wait for an answer",
      "Shopify did not take the rating of 1 product",
    ]);
    const commerce = status({
      metafieldSync: failed,
      host: { ...status().host, kind: "commerce" },
    });
    expect(attentionItems(commerce).map((item) => item.action)).not.toContain("Check widgets");
    const onTime = status({ counts: { ...counts, activeAlerts: 0 } });
    expect(attentionItems(onTime)[0]?.text).toBe("4 reviews wait for your decision");
    const calm = status({
      counts: { ...counts, pendingModeration: 0, activeAlerts: 0, pendingQuestions: 0 },
      metafieldSync: { ...failed, enabled: false },
    });
    expect(attentionItems(calm)).toEqual([]);
    expect(render(<AttentionCard status={calm} onOpen={noop} />)).toContain(
      "Nothing needs you right now.",
    );
  });

  it("shows sample mode and a row for each action", () => {
    const html = render(<OverviewView />, ready);
    expect(SAMPLE_MODE_COPY).toBe(
      "Sample mode. Changes stay in this preview and never reach customers.",
    );
    expect(html).toContain(SAMPLE_MODE_COPY);
    expect(html).toContain("Star ratings stay hidden until you decide.");
    expect(html).toContain("Aim to decide within 48 hours.");
    expect(html).toContain(
      "goes live on its own after 14 days, unless your old app had held it back.",
    );
    expect(html).not.toContain("See reports");
    for (const label of ["Review", "Answer", "Open", "Needs you"]) expect(html).toContain(label);
    expect(html).not.toContain("font-mono");
  });

  it("mentions immediate publication only when clean reviews skip the queue", () => {
    const enabled = status({
      publishPolicy: { ...status().publishPolicy, autoPublishClean: true },
    });
    const message = "Reviews that pass all checks go live immediately.";
    expect(render(<OverviewView />, [["getSetupStatus", enabled]])).toContain(message);
    expect(render(<OverviewView />, ready)).not.toContain(message);
  });

  it("names no decision target that lies after the deadline", () => {
    const { publishPolicy } = status();
    expect(deadlineText({ ...publishPolicy, decisionSlaHours: 48, deadlineDays: 1 })).toBe(
      "A review nobody decides on goes live on its own after 1 day, unless your old app had held it back. Star ratings stay hidden until you decide.",
    );
    expect(deadlineText({ ...publishPolicy, decisionSlaHours: 1, deadlineDays: 1 })).toContain(
      "Aim to decide within 1 hour. ",
    );
  });

  it("hides the sample banner in live mode", () => {
    const html = render(
      <OverviewView />,
      [["getSetupStatus", status()]],
      runtime({ session: { mode: "live" } }),
    );
    expect(html).not.toContain(SAMPLE_MODE_COPY);
  });
});

describe("Settings", () => {
  it("lists the five tabs and the connected store summary", () => {
    const rt = runtime({ location: { route: "settings", tab: "setup" } });
    const html = render(<SettingsView />, [["getSetupStatus", status()]], rt);
    for (const label of ["Setup", "Review rules", "Services", "Billing", "Import and export"])
      expect(html).toContain(label);
    // Custom questions moved to Collect.
    expect(html).not.toContain("Custom questions");
    expect(html).toContain("fieldwork-goods.myshopify.com");
    expect(html).toContain("Connected store");
    expect(html).not.toContain("Go to Setup");
  });

  it("warns when a fairness comparison has too few decisions", () => {
    const html = render(<IntegrityReportView report={{ countsRedacted: true } as never} />);
    expect(html).toContain('role="alert"');
    expect(html).toContain("Too few decisions to compare");
    expect(html).toContain("Choose a longer period.");
  });

  it("renders the moderation policy editor from the exported profile", () => {
    const profile = {
      tenantId: "00000000-0000-4000-8000-000000000001",
      version: 3,
      profile: {
        publishPolicy: {
          checks: { profanity: true, personal_info: true, spam_links: false, duplicate: true },
          auto_publish_clean: false,
          decision_sla_hours: 48,
          deadline_days: 14,
        },
      },
    };
    const html = render(<ModerationPanel />, [["exportProfile", profile]]);
    expect(html).toContain("Decide within");
    expect(html).toContain("48 hours");
    expect(html).toContain("14 days");
    expect(html.match(/role="combobox"/g)).toHaveLength(2);
    expect(html).toContain("Links and ads");
    expect(html).toContain("Review changes");
    expect(html).toContain("Fairness check");
  });

  it("describes a profile change in plain language", () => {
    const change: ProfileChange = {
      path: "publishPolicy.decision_sla_hours",
      op: "change",
      before: 48,
      after: 24,
    };
    expect(describeProfileChange(change)).toBe("Decide within (hours) changed from 48 to 24");
    expect(
      describeProfileChange({
        path: "publishPolicy.auto_publish_clean",
        op: "change",
        before: false,
        after: true,
      }),
    ).toBe("Publish clean reviews right away changed from off to on");
  });
});

describe("Integrations", () => {
  it("keeps the webhook topic list equal to the backend catalog", () => {
    expect([...WEBHOOK_TOPICS]).toEqual([...OUTBOUND_WEBHOOK_TOPICS]);
    expect(WEBHOOK_TOPICS).toHaveLength(12);
  });

  it("validates endpoint addresses inline", () => {
    expect(webhookUrlError("")).not.toBeNull();
    expect(webhookUrlError("http://hooks.fieldworkgoods.example.com")).toMatch(/https/);
    expect(webhookUrlError("https://u:p@hooks.fieldworkgoods.example.com")).toMatch(/username/);
    expect(webhookUrlError("https://hooks.fieldworkgoods.example.com/reviews")).toBeNull();
  });

  it("does not render a secret on a fresh page load, and lists endpoints, topics and Flow triggers", () => {
    const endpoint = {
      id: "wh_1",
      url: "https://hooks.fieldworkgoods.example.com/reviews",
      topics: ["review.published"],
      enabled: true,
      createdAt: new Date("2026-03-01T00:00:00.000Z"),
      updatedAt: new Date("2026-03-01T00:00:00.000Z"),
    };
    const html = render(<IntegrationsPanel />, [
      ["listOutboundWebhooks", [endpoint]],
      ['listWebhookDeliveries:{"limit":25}', []],
      [
        "getMcpManifest",
        {
          schema: "archway.mcp.v1",
          server: { name: "archway-reviews", version: "1.0.0" },
          endpoints: { rpc: "/mcp" },
          resources: [],
          tools: [
            {
              name: "list_reviews",
              description: "List reviews.",
              readOnly: true,
              approvalRequired: false,
              personOnly: false,
              inputSchema: {},
            },
          ],
        },
      ],
    ]);
    expect(html).not.toContain("data-webhook-secret");
    expect(html).toContain("hooks.fieldworkgoods.example.com/reviews");
    for (const topic of WEBHOOK_TOPICS) expect(html).toContain(`>${topic}<`);
    expect(FLOW_TRIGGERS).toHaveLength(4);
    for (const trigger of FLOW_TRIGGERS) expect(html).toContain(trigger.name);
    expect(html).toContain("For developers");
    expect(html).toContain("list_reviews");
  });
});

const snapshot = (inGracePeriod: boolean): AdminBillingSnapshot => ({
  subscription: {
    planTier: "growth",
    billingInterval: "monthly",
    status: inGracePeriod ? "past_due" : "active",
    externalSubscriptionId: null,
    monthlyOrderLimit: 5000,
    currentPeriodEnd: new Date("2026-04-01T12:00:00.000Z"),
    updatedAt: null,
  },
  entitlements: {
    planTier: "growth",
    status: inGracePeriod ? "past_due" : "active",
    active: true,
    inGracePeriod,
    monthlyOrderLimit: 5000,
    capabilities: {
      checkoutCro: true,
      productGroups: true,
      qaAndAi: false,
      outboundWebhooks: true,
      mcpAccess: false,
      videoReviews: false,
      incentiveCoupons: true,
      syndicationChannels: ["google_v2_4", "meta_commerce"],
    },
  },
});

describe("Billing", () => {
  it("shows a grace-period banner only when the plan is in grace", () => {
    const grace = render(<BillingSummary snapshot={snapshot(true)} />);
    expect(grace).toContain("data-billing-grace");
    expect(grace).toContain("Your payment is past due.");
    expect(grace).toContain("5,000");
    expect(grace).toContain("$149 a month");
    expect(grace).toContain("Google Product Reviews feed");
    expect(grace).toContain("Meta Commerce feed");
    expect(grace).toContain("1\u00a0Apr");
    expect(render(<BillingSummary snapshot={snapshot(false)} />)).not.toContain(
      "data-billing-grace",
    );
  });

  it("shows the confirmation link top-level in embedded mode and hides unsafe links", () => {
    const embedded = render(<ConfirmationLink url="https://admin.shopify.com/charge/1" topLevel />);
    expect(embedded).toContain("Confirm the charge in Shopify");
    expect(embedded).toContain('target="_top"');
    expect(embedded).toContain('rel="noopener noreferrer"');
    expect(
      render(<ConfirmationLink url="https://admin.shopify.com/charge/1" topLevel={false} />),
    ).not.toContain("target=");
    expect(render(<ConfirmationLink url="http://admin.shopify.com/charge/1" topLevel />)).toBe("");
    expect(render(<ConfirmationLink url="javascript:alert(1)" topLevel />)).toBe("");
  });
});

describe("Advanced config", () => {
  it("reports JSON errors with a line number", () => {
    const parsed = parseConfigText('{\n  "schema": "archway.reviews.config.v1",\n  oops\n}');
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.message).toMatch(/^Line 3, column \d+:/);
    expect(parseConfigText('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
  });

  it("keeps hashes inside technical details and lists changes in plain language", () => {
    const plan = {
      plan_hash: "hash-abc",
      base_revision: "rev-1",
      has_changes: true,
      risk: { level: "high", reasons: ["Turns off a screening check."] },
      operations: [
        {
          resource: "publish_policy",
          action: "update",
          before: { checks: { spam: true }, sender: "old.example", excluded: ["a"] },
          after: { checks: { spam: false }, sender: "new.example", excluded: ["b"] },
        },
        { resource: "widgets", action: "unchanged", before: {}, after: {} },
      ],
      unmanaged: ["incentive_program"],
    } as unknown as ReviewsConfigDiffPlan;
    const html = render(<ConfigDiffView plan={plan} />);
    expect(html).toContain("High risk");
    expect(html).toContain("Check for spam</td><td>On</td><td>Off");
    expect(html).toContain("Other review rules");
    expect(html).toContain("2 settings would change.");
    const schedule = render(
      <ConfigDiffView
        plan={
          {
            ...plan,
            operations: [
              {
                resource: "request_policy",
                action: "update",
                before: { delay_days: 5, reminders: 0 },
                after: { delay_days: 7, reminders: 1 },
              },
            ],
          } as unknown as ReviewsConfigDiffPlan
        }
      />,
    );
    expect(schedule).toContain("Days before the first email</td><td>5</td><td>7");
    expect(schedule).toContain("Reminders</td><td>0</td><td>1");
    expect(schedule).toContain("2 settings would change.");
    expect(html).not.toContain("new.example");
    expect(html).not.toContain("<td>widgets</td>");
    expect(html.indexOf("For developers")).toBeLessThan(html.indexOf("hash-abc"));
  });
});
