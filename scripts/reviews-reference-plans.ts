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
    id: "M02",
    host: "Shopify Plus",
    tasks: ["Repeat a baseline"],
    scope:
      "Duplicate completed file and resumption after a failed slice on a synthetic Shopify tenant.",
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
    tasks: ["Keep private replies private", "Preserve public replies"],
    scope: "Public and private reply flags on synthetic imports.",
    files: ["test/service/migration-cutover.test.ts"],
  },
  {
    id: "M04",
    host: "Shopify Plus",
    vendor: "Okendo",
    tasks: ["Withdraw restricted replies"],
    scope: "Okendo visibility change for the same reply on a later import.",
    files: ["test/service/review-workspace.test.ts"],
  },
  {
    id: "M04",
    host: "Shopify Plus",
    vendor: "Yotpo",
    tasks: ["Withdraw restricted replies"],
    scope: "Yotpo visibility change within one import slice.",
    files: ["test/service/review-workspace.test.ts"],
  },
  {
    id: "M09",
    host: "Shopify Plus",
    tasks: ["Overlap 100,001 records"],
    scope: "Opt-in PostgreSQL scale rehearsal for each vendor on a synthetic Shopify tenant.",
    files: ["test/service/large-migration.test.ts"],
  },
  {
    id: "M09",
    tasks: ["Compare independent star counts"],
    scope: "Small synthetic cutover with fixed per-product and store rating counts.",
    files: ["test/service/migration-cutover.test.ts"],
  },
  {
    id: "R01",
    tasks: [
      "Save a personal view",
      "Share a team view",
      "Detect conflicting saves",
      "Verify store isolation",
    ],
    scope: "Versioned per-operator filters with opt-in team sharing. Excludes search text.",
    files: ["test/service/review-workspace.test.ts", "apps/admin/test/review-migration.test.tsx"],
  },
  {
    id: "R02",
    tasks: [
      "Combine date and source",
      "Filter media types",
      "Filter by tag",
      "Select multiple products",
    ],
    scope: "Combined review filters in the decided list and sample Studio.",
    files: [
      "test/service/review-workspace.test.ts",
      "test/store/decided-reviews-perf.test.ts",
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
    tasks: ["Cancel an order", "Withhold after a review during dispatch"],
    scope:
      "Email eligibility after a durable claim and before transport on a simulated Shopify order.",
    host: "Shopify Plus",
    files: ["test/service/r4-c-request-fencing.test.ts"],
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
    files: ["test/service/w0a-reminders.test.ts", "test/service/sms-requests.test.ts"],
  },
  {
    id: "C03",
    tasks: ["Review multiple items", "Use hosted fallback"],
    scope:
      "Synthetic hosted link. Product-specific drafts and selected files last until page close.",
    files: ["scripts/verify-request-form.mjs", "test/service/request-parity.test.ts"],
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
    scope: "Intercepted English, French and Arabic browser sessions.",
    files: ["packages/reviews-widgets/scripts/verify-filters.mjs"],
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
    id: "A02",
    tasks: ["Identify emerging defects", "Compare equal windows", "Inspect variant evidence"],
    scope: "English width signals in paired 28-day windows. No causal claim or inferred rating.",
    files: ["test/service/fit-evidence.test.ts", "scripts/fit-evidence-benchmark.ts"],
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
    scope: "Person-only reply tool. Replayed commands conflict without duplicate side effects.",
    files: ["test/service/replies-and-mcp.test.ts"],
  },
];
