// Public plan names and selected documented feature families, checked 2026-12-25.
// A family mention does not establish every workflow, market, add-on or host entitlement.
export const plans = [
  {
    vendor: "Yotpo",
    source: "https://www.yotpo.com/pricing/reviews/",
    tiers: {
      Starter: "C06 S01",
      Pro: "C05 C08 S06 S07",
      Premium: "S01 S04 S05 S06 S08 A02 A06 A07",
      Enterprise: "S04 S08 A05 A07",
    },
  },
  {
    vendor: "Judge.me",
    source: "https://judge.me/app/pricing",
    tiers: {
      Free: "C03 S01 S07 A07",
      Awesome: "R07 C08 S05 S06 S07 S09 A04",
    },
  },
  {
    vendor: "Okendo",
    source: "https://okendo.io/pricing/",
    tiers: {
      Essentials: "",
      Growth: "",
      Power: "",
      Advanced: "",
      Enterprise:
        "M01 R02 R03 R04 R05 R06 R08 C01 C02 C03 C04 C05 C06 C08 S01 S03 S04 S05 S07 S08 S09 A01 A02 A04 A05 A07",
    },
  },
] as const;

export const hosts = ["Shopify Plus", "Archway Commerce"] as const;

export function* comparisons() {
  for (const { vendor, source, tiers } of plans) {
    for (const [plan, groups] of Object.entries(tiers)) {
      for (const host of hosts) {
        yield {
          vendor,
          plan,
          host,
          source,
          groups: groups ? groups.split(" ") : [],
          specification:
            vendor === "Okendo" && plan === "Enterprise"
              ? "https://okendo.io/enterprise-plan-specifications/"
              : source,
        };
      }
    }
  }
}

// Pointers to relevant synthetic fixtures in this checkout. A pointer records no test
// result, host qualification or evidence for the SHA supplied to the generator.
type LocalCheck = {
  id: string;
  vendor?: (typeof plans)[number]["vendor"];
  host?: (typeof hosts)[number];
  tasks: string[];
  scope: string;
  files: string[];
};

export const localChecks: LocalCheck[] = [
  {
    id: "M01",
    tasks: ["Account for rating-only rows"],
    scope: "Rating-only product row in the small synthetic cutover.",
    files: ["test/service/migration-cutover.test.ts"],
  },
  {
    id: "M01",
    vendor: "Yotpo",
    host: "Shopify Plus",
    tasks: ["Resolve conflicting visibility"],
    scope: "Yotpo Review Status and Published flags, including a simulated deadline sweep.",
    files: ["test/domain/expanded-importers.test.ts", "test/service/held-back-imports.test.ts"],
  },
  {
    id: "M01",
    vendor: "Yotpo",
    host: "Archway Commerce",
    tasks: ["Resolve conflicting visibility"],
    scope: "CSV parser only. Conflicting Yotpo Review Status and Published flags.",
    files: ["test/domain/expanded-importers.test.ts"],
  },
  {
    id: "M01",
    vendor: "Judge.me",
    tasks: ["Resolve conflicting visibility"],
    scope: "CSV parser only. Conflicting Judge.me status and curated columns.",
    files: ["test/domain/expanded-importers.test.ts"],
  },
  {
    id: "M01",
    vendor: "Judge.me",
    tasks: ["Match multiline records", "Preserve source dates"],
    scope:
      "Quoted multiline bodies and original instants through Studio split files, including held records with a separate moderation clock.",
    files: ["test/service/judgeme-split-rehearsal.test.ts"],
  },
  {
    id: "M01",
    vendor: "Okendo",
    tasks: ["Resolve conflicting visibility"],
    scope:
      "A conflicting Published column triggers operator review in a local CSV comparison. No live resolution verified.",
    files: ["test/domain/vendor-overlap.test.ts"],
  },
  {
    id: "M02",
    tasks: ["Repeat a baseline"],
    scope: "Duplicate completed file and resumption after a failed slice on each synthetic host.",
    files: ["test/service/large-migration.test.ts"],
  },
  {
    id: "M02",
    tasks: ["Overlap a delta", "Respect erasures"],
    scope: "Local vendor overlap, erasure and profile rollback with synthetic stores.",
    files: ["test/service/migration-cutover.test.ts"],
  },
  {
    id: "M04",
    tasks: [
      "Keep private replies private",
      "Preserve public replies",
      "Withdraw restricted replies",
    ],
    scope:
      "Public and private replies on a synthetic baseline. An overlapping export withdraws a public reply without emailing it.",
    files: ["test/service/migration-cutover.test.ts"],
  },
  {
    id: "M08",
    vendor: "Yotpo",
    tasks: ["Transfer public Q&A", "Audit restricted threads"],
    scope:
      "Separate normalized public threads with merchant replies. Reject restricted records. No vendor extraction, automatic approvals or merchant reconciliation.",
    files: [
      "test/api/yotpo-qa-import.test.ts",
      "test/api/wave4-integration.test.ts",
      "scripts/check-studio-inbox.mjs",
    ],
  },
  {
    id: "M08",
    vendor: "Yotpo",
    tasks: ["Reconcile the final 24 hours", "Compare hides and deletes"],
    scope:
      "Declared 24-hour overlap and synthetic visibility changes. No vendor completeness, live edits, automatic deletion or Q&A coverage.",
    files: ["test/domain/yotpo-overlap.test.ts", "test/service/yotpo-delta.test.ts"],
  },
  {
    id: "M08",
    vendor: "Judge.me",
    tasks: ["Reconcile the final 24 hours", "Compare hides and deletes"],
    scope:
      "Two declared export windows, a full UTC overlap, removal labels and a stale import after erasure. No proof of source completeness.",
    files: ["test/domain/vendor-overlap.test.ts", "test/service/judgeme-split-rehearsal.test.ts"],
  },
  {
    id: "M08",
    vendor: "Okendo",
    tasks: ["Reconcile the final 24 hours", "Compare hides and deletes"],
    scope:
      "Two synthetic CSV windows with 24 hours of declared overlap, hidden reviews and a removal label. No independent vendor clock or live changes.",
    files: ["test/domain/vendor-overlap.test.ts"],
  },
  {
    id: "M09",
    vendor: "Judge.me",
    tasks: ["Check boundary dates"],
    scope:
      "Synthetic UTC day with tied instants and explicit offsets through Studio multipart imports and PostgreSQL.",
    files: ["test/service/judgeme-split-rehearsal.test.ts"],
  },
  {
    id: "M09",
    tasks: ["Overlap 100,001 records"],
    scope: "Opt-in PostgreSQL scale rehearsal for each vendor on both synthetic hosts.",
    files: ["test/service/large-migration.test.ts"],
  },
  {
    id: "M09",
    tasks: ["Compare independent star counts"],
    scope: "Small synthetic cutover with fixed per-product and store rating counts.",
    files: ["test/service/migration-cutover.test.ts"],
  },
  {
    id: "M10",
    tasks: ["Transfer opt-outs"],
    scope:
      "Declared email and SMS opt-outs on synthetic orders. Capture delivery only. No evidence of vendor completeness, opt-ins or pending sends.",
    files: ["test/api/opt-out-import.test.ts"],
  },
  {
    id: "R01",
    tasks: [
      "Save a personal view",
      "Share a team view",
      "Pin and reorder",
      "Edit and delete",
      "Set a default",
      "Detect conflicting saves",
      "Verify store isolation",
    ],
    scope: "Versioned per-operator filters with opt-in team sharing. Excludes search text.",
    files: [
      "test/service/review-workspace.test.ts",
      "apps/admin/test/review-migration.test.tsx",
      "scripts/check-studio-inbox.mjs",
    ],
  },
  {
    id: "R02",
    tasks: [
      "Combine date and source",
      "Filter media types",
      "Filter by tag",
      "Select multiple products",
    ],
    scope:
      "Combined review filters in the decided list and sample Studio. Separate checks compare concurrent pages and retain the same published revision throughout one read.",
    files: [
      "test/service/review-workspace.test.ts",
      "test/store/decided-reviews-perf.test.ts",
      "test/store/inbox-mixed.test.ts",
      "test/service/r1-decided-flags-and-qa-all.test.ts",
      "scripts/check-studio-inbox.mjs",
    ],
  },
  {
    id: "R02",
    tasks: ["Export the filtered list"],
    scope: "Lead-only review index across pages. Seven fields, 5,000 rows and 1.5 MiB maximum.",
    files: [
      "test/service/review-workspace.test.ts",
      "test/store/decided-reviews-perf.test.ts",
      "scripts/check-studio-inbox.mjs",
    ],
  },
  {
    id: "R04",
    tasks: ["Select across pages", "Exclude items"],
    scope: "Cross-page team updates with exclusions. Publication is a separate decision.",
    files: ["test/service/review-follow-up.test.ts"],
  },
  {
    id: "R04",
    tasks: ["Retry partial failures", "Undo a bulk action", "Repeat with ratings permuted"],
    scope:
      "Current queue session, selected unchanged items with unknown outcomes and one confirmed rejection reversal. No publication undo. Swapped ratings in PostgreSQL.",
    files: [
      "test/service/w0d-bulk-moderation.test.ts",
      "apps/admin/test/w0d-queue-bulk.test.tsx",
      "scripts/check-studio-inbox.mjs",
    ],
  },
  {
    id: "R05",
    tasks: [
      "Post a public reply",
      "Send a private response",
      "Edit a reply",
      "Use a template",
      "Retry without sending twice",
    ],
    scope:
      "Sample Studio and capture sender. Replay protection requires the original command UUID.",
    files: [
      "test/service/replies-and-mcp.test.ts",
      "apps/admin/test/r4-reviews-drafts.test.tsx",
      "scripts/check-studio-inbox.mjs",
    ],
  },
  {
    id: "R06",
    tasks: ["Tag a review", "Leave a private note"],
    scope:
      "Team-only notes, self-assignment and escalation. Delegation and linked tickets remain open.",
    files: ["test/service/review-follow-up.test.ts", "apps/admin/test/follow-up.test.tsx"],
  },
  {
    id: "C01",
    tasks: ["Cancel an order"],
    scope:
      "Email eligibility after a durable claim and before transport on a simulated Shopify order.",
    host: "Shopify Plus",
    files: ["test/service/r4-c-request-fencing.test.ts"],
  },
  {
    id: "C01",
    tasks: ["Withhold after a review during dispatch"],
    scope:
      "Synthetic email claim and delayed provider acknowledgement with a signed review outside the invitation product limit.",
    files: ["test/service/request-early-receipt.test.ts"],
  },
  {
    id: "C01",
    tasks: ["Skip excluded items"],
    scope: "Excluded products on a synthetic multi-item order and hosted form.",
    files: ["test/service/request-parity.test.ts"],
  },
  {
    id: "C02",
    host: "Shopify Plus",
    tasks: ["Change a reminder", "Stop on completion"],
    scope: "Reduced caps on queued SMS and email, submission before dispatch.",
    files: [
      "test/service/w0a-reminders.test.ts",
      "test/service/sms-requests.test.ts",
      "test/service/request-early-receipt.test.ts",
    ],
  },
  {
    id: "C02",
    host: "Archway Commerce",
    tasks: ["Stop on completion"],
    scope:
      "Delayed acknowledgement of the first email after signed-link acceptance. Synthetic capture only.",
    files: ["test/service/request-early-receipt.test.ts"],
  },
  {
    id: "C03",
    tasks: ["Review multiple items", "Use hosted fallback"],
    scope:
      "Synthetic hosted form with per-product drafts and acceptance checks after reload. Drafts and files do not survive reload.",
    files: [
      "scripts/verify-request-form.mjs",
      "test/service/request-parity.test.ts",
      "test/api/hosted-review-form.test.ts",
    ],
  },
  {
    id: "C04",
    tasks: ["Show variant questions", "Edit answers"],
    scope:
      "Unambiguous purchased variants, edits and retargeting on synthetic orders. No category targeting or installed host evidence.",
    files: [
      "test/api/variant-questions.test.ts",
      "test/api/question-capacity.test.ts",
      "test/store/answer-visibility.test.ts",
      "scripts/check-question-targets.mjs",
    ],
  },
  {
    id: "C05",
    tasks: ["Skip a writing prompt", "Retain original opinion"],
    scope:
      "Optional hosted questions use local time cues. Opening or skipping a question leaves shopper text intact in the current draft. No later media edits tested.",
    files: ["scripts/verify-request-form.mjs", "test/api/w2a-hosted-form-i18n.test.ts"],
  },
  {
    id: "C07",
    host: "Shopify Plus",
    tasks: ["Opt out of SMS"],
    scope: "Synthetic inbound Twilio STOP and suppression during the final dispatch decision.",
    files: ["test/runtime/sms-twilio-webhook.test.ts", "test/service/sms-requests.test.ts"],
  },
  {
    id: "C07",
    host: "Shopify Plus",
    tasks: ["Enforce quiet hours"],
    scope: "Simulated SMS quiet hours before and after a claim, with a capture sender.",
    files: ["test/service/sms-requests.test.ts"],
  },
  {
    id: "S01",
    tasks: ["Render rating stars", "Open review list"],
    scope: "Chromium product fixture with a 3/5 rating and star bounds.",
    files: ["packages/reviews-widgets/scripts/verify-filters.mjs"],
  },
  {
    id: "S02",
    tasks: ["Explain trust indicators"],
    scope:
      "Synthetic theme and headless reviews explain linked purchases, brand relationships and incentives. These checks do not establish certification or test curation.",
    files: [
      "packages/reviews-widgets/scripts/verify-trust.mjs",
      "packages/reviews-widgets/test/layouts.test.ts",
      "test/domain/r4-widgets-importers-feed.test.ts",
    ],
  },
  {
    id: "S03",
    tasks: ["Intersect attribute filters", "Check counts and pagination"],
    scope: "Synthetic public API and widget with combined buyer attributes across pages.",
    files: ["test/api/w1b-public-filters.test.ts", "packages/reviews-widgets/test/reviews.test.ts"],
  },
  {
    id: "S03",
    host: "Shopify Plus",
    tasks: ["Filter by variant"],
    scope: "Widget, order variants and static Liquid selector for 2–50 variants.",
    files: [
      "test/domain/theme-widget-i18n.test.ts",
      "test/api/w1b-public-filters.test.ts",
      "packages/reviews-widgets/test/reviews.test.ts",
      "test/service/request-parity.test.ts",
    ],
  },
  {
    id: "S03",
    host: "Archway Commerce",
    tasks: ["Filter by variant"],
    scope: "Headless variant queries and synthetic orders. Live catalog binding remains open.",
    files: [
      "test/api/w1b-public-filters.test.ts",
      "packages/reviews-widgets/test/reviews.test.ts",
      "test/service/request-parity.test.ts",
    ],
  },
  {
    id: "S05",
    tasks: ["Navigate by keyboard", "Read right to left"],
    scope:
      "Local English, French, Hebrew and Arabic Chromium sessions, including carousel keyboard and horizontal wheel navigation. No physical touch device.",
    files: [
      "packages/reviews-widgets/scripts/verify-filters.mjs",
      "packages/reviews-widgets/scripts/verify-carousel.mjs",
    ],
  },
  {
    id: "S05",
    tasks: ["Test locale fallback"],
    scope: "Widget English fallback for missing, partial and malformed dictionaries.",
    files: ["packages/reviews-widgets/test/i18n.test.ts"],
  },
  {
    id: "S06",
    tasks: ["Surface counterexamples", "Abstain with sparse evidence", "Refresh after erasure"],
    scope: "English width evidence only, on local published revisions.",
    files: ["test/service/fit-evidence.test.ts"],
  },
  {
    id: "A01",
    tasks: ["Reconcile sends to publication", "Explain exclusions", "Export the same cohort"],
    scope:
      "First-due and first-send orders with two reminders, current published request reviews, aggregate CSV and synthetic Studio. No provider completeness, product breakdown or attribution claim.",
    files: [
      "test/service/analytics.test.ts",
      "test/store/request-cohort.test.ts",
      "test/service/request-bounce.test.ts",
      "apps/admin/test/analytics-view.test.tsx",
      "scripts/check-studio-inbox.mjs",
    ],
  },
  {
    id: "A02",
    tasks: ["Identify emerging defects", "Compare equal windows", "Inspect variant evidence"],
    scope:
      "English width signals in paired 28-day windows. Merchant variant recurrence requires complete samples. No causal claim or inferred rating.",
    files: [
      "test/service/fit-evidence.test.ts",
      "scripts/fit-evidence-benchmark.ts",
      "test/service/fit-variants.test.ts",
      "apps/admin/test/fit-variants.test.tsx",
      "scripts/check-fit-variants.mjs",
    ],
  },
  {
    id: "A05",
    tasks: ["Replay webhooks"],
    scope: "Synthetic webhook retry, dead letters and concurrent dispatch. No partner receipts.",
    files: [
      "test/service/webhooks-and-billing.test.ts",
      "test/service/webhook-dispatch-scale.test.ts",
    ],
  },
  {
    id: "A05",
    tasks: ["Disconnect"],
    scope: "Synthetic connector disconnection during DNS lookup.",
    files: ["test/service/integration-lookup.test.ts"],
  },
  {
    id: "A05",
    tasks: ["Verify MCP permissions"],
    scope:
      "Person-only reply commands and read-only width evidence for agents. No installed MCP client.",
    files: ["test/service/replies-and-mcp.test.ts", "test/api/wave4-integration.test.ts"],
  },
];
