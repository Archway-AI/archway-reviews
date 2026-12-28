// Public plan names and selected documented feature families, checked 2026-12-26.
// A family mention does not establish every workflow, market, add-on or host entitlement.
const yotpoFree = "M01 R01 R02 R03 R05 R06 C01 C02 C06 S01 S03 S07 A01 A07";
const yotpoStarter = yotpoFree + " C03 C08 S02 S04 S05";
const yotpoPro = yotpoStarter + " R08 C04 C05 S06 S08 S09 A04 A06";
const yotpoPremium = yotpoPro + " R07 A02 A05";

export const plans = [
  {
    vendor: "Yotpo",
    source: "https://www.yotpo.com/pricing/reviews/",
    tiers: {
      Free: yotpoFree,
      Starter: yotpoStarter,
      Pro: yotpoPro,
      Premium: yotpoPremium,
      Enterprise: yotpoPremium,
    },
  },
  {
    vendor: "Judge.me",
    source: "https://judge.me/pricing",
    tiers: {
      Free: "C01 C02 C03 S01 S07 A07",
      Awesome: "R07 C01 C02 C03 C08 S01 S05 S06 S07 S09 A04 A07",
    },
  },
  {
    vendor: "Okendo",
    source: "https://okendo.io/pricing/",
    tiers: {
      Essentials: "R07 C03 S07",
      Growth: "R07 C03 S06 S07 A05",
      Power: "R07 C03 S04 S06 S07 A04 A05",
      Advanced: "R07 C03 S04 S06 S07 S08 A04 A05",
      Enterprise:
        "M01 R02 R03 R04 R05 R06 R07 R08 C01 C02 C03 C04 C05 C06 C08 S01 S03 S04 S05 S06 S07 S08 S09 A01 A02 A04 A05 A07",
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

// A condition is attached only to the comparison it qualifies. In particular
// a storefront connector says nothing about merchant access or webhooks.
export function publicCondition(vendor: string, plan: string, id: string, task: string) {
  if (vendor === "Yotpo") {
    if (
      (plan === "Free" || plan === "Starter") &&
      (id === "C01" || id === "C02" || task === "Compare plan limits")
    )
      return {
        featureSource: "https://support.yotpo.com/docs/free-growth-plans-faq",
        qualification:
          plan === "Free"
            ? "Check the 50-order and 500-email monthly limits separately. First-month credits expire."
            : "Check the order band and total outgoing emails including reminders.",
      };
    if ((plan === "Premium" || plan === "Enterprise") && task === "Walmart")
      return {
        featureSource: "https://support.yotpo.com/docs/walmart-syndication",
        qualification:
          "Paid add-on. Check original product, GTIN and transaction evidence. Retailer moderation can differ from local visibility. Keep unapproved content private.",
      };
  }
  if (vendor === "Judge.me") {
    if (id === "C01")
      return {
        featureSource: "https://judge.me/help/en/articles/8379844-automatic-review-request-emails",
        qualification:
          "Check automatic requests separately from reminders. Pickup scheduling requires Shopify Plus or Enterprise and fulfillment order access.",
      };
    if (task === "Change a reminder")
      return {
        featureSource:
          "https://judge.me/help/en/articles/11792628-automatic-review-request-reminder-emails",
        qualification:
          "Reminder settings require Awesome. Verify the limit of three reminders per order.",
      };
    if (task === "Google seller ratings")
      return {
        featureSource:
          "https://judge.me/help/en/articles/13845576-syncing-product-reviews-to-google-shopping",
        qualification:
          "Seller ratings are listed as unsupported. Check product ratings separately.",
      };
    if (plan === "Awesome" && task === "Google product feeds")
      return {
        featureSource:
          "https://judge.me/help/en/articles/13845576-syncing-product-reviews-to-google-shopping",
        qualification:
          "The feed can include hidden, archived and pending items. Require separate export authorization and preserve Archway visibility rules.",
      };
    if (plan === "Awesome" && task === "Render headless")
      return {
        featureSource: "https://judge.me/help/en/articles/8394958-platform-independent-widgets",
        qualification:
          "External pages require a Shopify store backend and use the legacy review widget. Check native host support separately.",
      };
  }
  if (vendor === "Okendo") {
    const advanced = plan === "Advanced" || plan === "Enterprise";
    const power = advanced || plan === "Power";
    const growth = power || plan === "Growth";
    if (task === "Google seller ratings")
      return {
        featureSource:
          "https://support.okendo.io/en/articles/5746151-connecting-displaying-google-seller-ratings",
        qualification:
          plan === "Enterprise"
            ? "Seller ratings are listed as included. Verify account eligibility."
            : "Seller ratings are a paid add-on. Verify entitlement and account eligibility.",
      };
    if (advanced && task === "Replay webhooks")
      return {
        featureSource:
          "https://support.okendo.io/en/articles/15162377-getting-started-with-webhooks-and-okendo",
        qualification:
          "Advanced or above. Capture real retry and deduplication results for Reviews events.",
      };
    if (advanced && task === "Bazaarvoice")
      return {
        featureSource:
          "https://support.okendo.io/en/articles/14537930-syndicate-reviews-to-the-bazaarvoice-retail-network",
        qualification:
          "Advanced or above plus a separate contract. Confirm historical backfill rights.",
      };
    if (power && task === "Klaviyo")
      return {
        featureSource:
          "https://support.okendo.io/en/articles/7220816-display-specific-product-reviews-in-klaviyo-emails",
        qualification: "Review blocks require Power or above. Test event delivery separately.",
      };
    if (power && id === "S04")
      return {
        featureSource:
          "https://support.okendo.io/en/articles/1364635-how-does-review-syncing-between-stores-work",
        qualification:
          "Cross-store syndication is listed for Power or above. Verify grouping and withdrawal independently.",
      };
    if (id === "R07")
      return {
        featureSource:
          "https://support.okendo.io/en/articles/2881122-reply-to-your-customer-reviews",
        qualification:
          "AI reply suggestions are listed on all plans. Automatic responses require Growth or above. Test human approval separately.",
      };
    if (task === "Review multiple items")
      return {
        featureSource:
          "https://support.okendo.io/en/articles/14482904-collecting-reviews-for-bundled-products",
        qualification:
          "Check bundled products from Essentials upward. A bundle does not establish general multi-item completion.",
      };
    if (growth && task === "Verify MCP permissions")
      return {
        featureSource:
          "https://support.okendo.io/en/articles/18626252-getting-started-with-the-okendo-storefront-mcp",
        qualification:
          "Growth or above covers public Shopify storefront reads. Verify merchant tools and authorization separately.",
      };
    if (growth && id === "S06")
      return {
        featureSource:
          "https://support.okendo.io/en/articles/10001265-getting-started-with-reviews-summaries",
        qualification:
          "Growth or above lists summaries. Verify citations, opposing evidence and abstention separately.",
      };
  }
  return undefined;
}

// Pointers to relevant synthetic fixtures in this checkout. A pointer records no test
// result, host qualification or evidence for the SHA supplied to the generator.
type LocalCheck = {
  id: string;
  vendor?: (typeof plans)[number]["vendor"];
  host?: (typeof hosts)[number];
  tasks: string[];
  stage?: string;
  scope: string;
  files: string[];
};

export const localChecks: LocalCheck[] = [
  {
    id: "M01",
    tasks: ["Parse translated headers"],
    scope:
      "Curated Spanish CSV heading templates, including local Studio preview and repeat import on both tenant types. Unknown status values stay held. No confirmation of vendor export editions or general translation.",
    files: [
      "test/domain/csv-headings.test.ts",
      "apps/admin/test/review-migration.test.tsx",
      "test/service/migration-cutover.test.ts",
    ],
  },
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
    tasks: ["Match multiline records", "Preserve source dates"],
    scope:
      "Quoted CRLF and embedded quotes, explicit offsets, bare UTC and invalid calendar dates in synthetic CSV on both hosts. Invalid text dates fall back to import time.",
    files: ["test/service/vendor-csv-fidelity.test.ts", "test/domain/vendor-dates.test.ts"],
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
    tasks: ["Overlap a delta"],
    scope:
      "Synthetic overlap, rejection of ambiguous receipts, batch hashes and current review and imported reply fields on offline PostgreSQL snapshots. No verification of vendor ownership or historical outcomes per row.",
    files: [
      "test/domain/export-receipts.test.ts",
      "test/service/migration-cutover.test.ts",
      "test/service/reconcile-review-ledger.test.ts",
    ],
  },
  {
    id: "M02",
    tasks: ["Respect erasures"],
    scope: "Local vendor overlap, erasure and profile rollback with synthetic stores.",
    files: ["test/service/migration-cutover.test.ts"],
  },
  {
    id: "M03",
    tasks: ["Verify store markers"],
    scope:
      "Explicit store markers, conflicting catalog keys, replay, public store and product reads and ratings on both synthetic hosts. Judge.me uses an Archway annotation. No native export or catalog guarantee.",
    files: [
      "apps/admin/test/review-migration.test.tsx",
      "test/domain/csv-headings.test.ts",
      "test/domain/vendor-overlap.test.ts",
      "test/service/vendor-store-markers.test.ts",
    ],
  },
  {
    id: "M03",
    tasks: ["Map variants"],
    scope:
      "Persists an explicit variant on three synthetic CSV formats. No live catalog resolution.",
    files: ["test/service/vendor-csv-fidelity.test.ts"],
  },
  {
    id: "M05",
    tasks: ["Copy approved photos", "Resume an interrupted transfer", "Replace expired links"],
    scope:
      "Synthetic pictures on three CSV formats and both hosts. Exercises cursor resume, a refused link replaced on an incomplete row and individual approval before display. No license validation, same-count replacement or live provider.",
    files: ["test/service/import-pictures.test.ts", "apps/admin/test/import-screen.test.tsx"],
  },
  {
    id: "M06",
    tasks: ["Recheck purchase evidence"],
    scope:
      "Checks local order timing for a claimed purchase. Invalid source dates cannot qualify it. No retroactive badge change.",
    files: ["test/service/vendor-csv-fidelity.test.ts"],
  },
  {
    id: "M06",
    tasks: ["Preserve affiliations", "Preserve incentive disclosures"],
    scope:
      "New CSV reviews on both synthetic hosts. Archway columns retain employee or affiliated and four incentive kinds on held records. Checks preview, storage and ratings after deadlines. No native export guarantee or change to existing reviews.",
    files: [
      "test/domain/csv-headings.test.ts",
      "apps/admin/test/review-migration.test.tsx",
      "test/service/migration-cutover.test.ts",
    ],
  },
  {
    id: "M07",
    tasks: ["Preserve tags"],
    scope:
      "Read-only reconciliation of declared private follow-up tags in merchant-prepared CSV against synthetic PostgreSQL snapshots. No tag writes, automatic mapping of vendor tags or licensed acceptance.",
    files: ["test/service/reconcile-review-ledger.test.ts"],
  },
  {
    id: "M07",
    tasks: ["Preserve language"],
    scope:
      "Synthetic CSV primary language on both hosts. Reconciles explicit tags and flags ambiguous or changed values. Does not preserve region, script or inferred-language accuracy.",
    files: ["test/domain/csv-headings.test.ts", "test/service/reconcile-review-ledger.test.ts"],
  },
  {
    id: "M04",
    tasks: [
      "Keep private replies private",
      "Preserve public replies",
      "Withdraw restricted replies",
    ],
    scope:
      "Synthetic public and private replies, withdrawal without email, and offline checks of text, supplied dates, display permission and earlier linked restrictions. No proof of delivery history.",
    files: [
      "test/service/migration-cutover.test.ts",
      "test/service/reconcile-review-ledger.test.ts",
      "test/service/import-reply-permissions.test.ts",
    ],
  },
  {
    id: "M04",
    tasks: ["Separate email-only responses"],
    scope:
      "Synthetic Archway email-only markers on three CSV formats and both hosts. Reconciles conflict counts and checks restricted replies through retries. No native vendor field, author attribution or historical delivery proof.",
    files: [
      "apps/admin/test/review-migration.test.tsx",
      "test/domain/vendor-overlap.test.ts",
      "test/service/import-reply-permissions.test.ts",
      "test/service/large-migration.test.ts",
      "test/service/reconcile-review-ledger.test.ts",
    ],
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
  ...(["Judge.me", "Yotpo", "Okendo"] as const).map((vendor) => ({
    id: "M09",
    vendor,
    tasks: ["Check boundary dates"],
    scope:
      "Opt-in original submission windows, offset aliases and missing or shifted IDs on synthetic files. " +
      (vendor === "Judge.me" ? "Also a complete UTC day across two multipart imports. " : "") +
      "No evidence of provider export completeness.",
    files: [
      "test/domain/submission-windows.test.ts",
      "test/service/reconcile-review-ledger.test.ts",
      ...(vendor === "Judge.me" ? ["test/service/judgeme-split-rehearsal.test.ts"] : []),
    ],
  })),
  {
    id: "M09",
    tasks: ["Overlap 100,001 records"],
    scope: "Opt-in PostgreSQL scale rehearsal for each vendor on both synthetic hosts.",
    files: ["test/service/large-migration.test.ts"],
  },
  {
    id: "M09",
    tasks: ["Compare independent star counts"],
    scope:
      "Synthetic product and store counts and five-bucket file comparisons. An independent catalog can detect omissions from both files. Pinned receipts check ordered snapshot and catalog pages and scope declarations only.",
    files: ["test/service/migration-cutover.test.ts", "test/domain/rating-files.test.ts"],
  },
  {
    id: "M10",
    tasks: ["Transfer opt-outs"],
    scope:
      "Declared email and SMS opt-outs on synthetic orders. Capture delivery only. No evidence of vendor completeness, opt-ins or pending sends.",
    files: ["test/api/opt-out-import.test.ts"],
  },
  {
    id: "M10",
    host: "Shopify Plus",
    tasks: ["Roll back writers"],
    scope:
      "Synthetic pause and resume of captured Shopify rating writes after each vendor import recovers. Open jobs remain queued. No prior-provider restoration.",
    files: ["test/service/migration-switch-recovery.test.ts"],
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
    tasks: ["Find unanswered reviews"],
    scope:
      "Both host fixtures distinguish unanswered reviews, private threads and mixed replies in list and exports. Studio sample covers keyboard navigation and saved filters. A stored reply cannot confirm email delivery.",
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
    id: "R03",
    tasks: ["Review pending media"],
    scope:
      "Moderation and recovery of a later attachment, with separate controls for media-only items in the shared queue.",
    files: [
      "test/api/media-upload-hardening.test.ts",
      "test/api/ugc-media-publish-workflow.test.ts",
      "apps/admin/test/w0r2-queue-media-only.test.tsx",
    ],
  },
  {
    id: "R03",
    tasks: ["Handle flagged text"],
    scope:
      "Screening spans, human resolution and refusal of ungrounded rejection. No multilingual accuracy measurement.",
    files: ["test/service/screening.test.ts", "apps/admin/test/reviews-view.test.tsx"],
  },
  {
    id: "R03",
    tasks: ["Escalate a decision"],
    scope:
      "Private, versioned escalation on a pending review and follow-up after decision. No change to publication, deadline or external ticket.",
    files: [
      "test/service/review-follow-up.test.ts",
      "apps/admin/test/follow-up.test.tsx",
      "apps/admin/test/admin-client-routes.test.ts",
    ],
  },
  {
    id: "R03",
    tasks: ["Inspect deadlines"],
    scope:
      "Alert scheduling, edits, photo deadlines and static display. No installed countdown verification.",
    files: [
      "test/service/moderation-alerts.test.ts",
      "apps/admin/test/admin-ui.test.tsx",
      "test/api/admin-moderation-alerts.test.ts",
    ],
  },
  {
    id: "R03",
    tasks: ["Reconcile queue badges"],
    scope:
      "Partial pages, stale totals, pending media and sample publication. Cross-surface concurrency remains open.",
    files: [
      "apps/admin/test/r6-queue-sessions.test.tsx",
      "apps/admin/test/reviews-ia-overhaul.test.tsx",
      "apps/admin/test/studio-server.test.ts",
      "test/service/moderation-alerts.test.ts",
    ],
  },
  {
    id: "R04",
    tasks: ["Check the audit trail"],
    scope:
      "Read-only history of a publish or reject decision and its direct reversal by decision ID or Studio batch and review ID. Unknown outcomes require an explicit lookup. No directory search or cross-session bulk recovery.",
    files: [
      "scripts/check-offpage-moderation.mjs",
      "test/api/w0d-bulk-moderation-and-reply-edit.test.ts",
      "apps/admin/test/w0d-queue-bulk.test.tsx",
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
    tasks: ["Retry partial failures"],
    scope:
      "An unconfirmed decision outside the current queue page can be checked and retried once per confirmation, using the original command and unchanged revision. Pending media blocks an off-page publish. No session restoration after reload.",
    files: [
      "test/service/w0d-bulk-moderation.test.ts",
      "test/api/w0d-bulk-moderation-and-reply-edit.test.ts",
      "apps/admin/test/w0d-queue-bulk.test.tsx",
      "apps/admin/test/w0d-admin-client.test.ts",
      "scripts/check-studio-inbox.mjs",
    ],
  },
  {
    id: "R04",
    tasks: ["Undo a bulk action", "Repeat with ratings permuted"],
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
      "Studio and capture sender. Saved status distinguishes a queue receipt, acceptance and uncertainty. Replay protection requires the original command UUID. No buyer delivery proof.",
    files: [
      "test/service/replies-and-mcp.test.ts",
      "test/api/r7-admin-client-contract.test.ts",
      "apps/admin/test/reply-emailed-once.test.tsx",
      "apps/admin/test/r4-reviews-drafts.test.tsx",
      "scripts/check-studio-inbox.mjs",
    ],
  },
  {
    id: "R06",
    tasks: ["Tag a review", "Leave a private note"],
    scope:
      "Private tags and notes through self-claim and handoff to the unassigned escalation queue on both synthetic hosts. Named delegation and linked tickets remain open.",
    files: [
      "test/service/review-follow-up.test.ts",
      "apps/admin/test/follow-up.test.tsx",
      "test/api/team-handoff.test.ts",
      "scripts/check-studio-inbox.mjs",
    ],
  },
  {
    id: "R07",
    tasks: ["Draft in the buyer language"],
    scope:
      "Both synthetic hosts pass a language hint and discard stale drafts. Mocked provider requests prefer the review text. Spanish lint and manual approval are exercised locally. Model language quality and brand voice remain unverified.",
    files: [
      "test/service/qa-and-ai.test.ts",
      "test/service/token-custody-and-ai-providers.test.ts",
      "test/service/reply-lint-es.test.ts",
      "test/domain/reply-lint-es.test.ts",
    ],
  },
  {
    id: "R07",
    tasks: ["Review claims against evidence", "Approve a draft manually"],
    scope:
      "Studio locates common refund, replacement and delivery terms in English and Spanish and requires human confirmation. Edits and stale reads invalidate confirmation. Service checks the displayed decision at generation and posting. No automatic verification of fulfillment claims.",
    files: [
      "apps/admin/test/r4-reviews-drafts.test.tsx",
      "apps/admin/test/r5-decision-sessions.test.tsx",
      "test/api/r7-admin-client-contract.test.ts",
      "test/service/qa-and-ai.test.ts",
      "test/service/replies-and-mcp.test.ts",
    ],
  },
  {
    id: "R08",
    tasks: ["Test anonymous display"],
    scope:
      "Anonymous and named question bylines, private email excluded from public listings, publication, hiding, tenant isolation and erasure on both local hosts. No content anonymization, installed host or notification claim.",
    files: [
      "test/api/question-public-byline.test.ts",
      "packages/reviews-widgets/test/reviews.test.ts",
      "test/domain/theme-widget-i18n.test.ts",
      "packages/reviews-widgets/scripts/verify-question-display.mjs",
    ],
  },
  {
    id: "R08",
    tasks: ["Moderate an answer"],
    scope:
      "Answer visibility, hide and republish, edit rights and idempotent actions. No subscriber delivery.",
    files: [
      "test/api/w0d-qa-answers.test.ts",
      "test/service/w0d-qa-answers.test.ts",
      "apps/admin/test/w0d-qa-answers.test.tsx",
    ],
  },
  {
    id: "C01",
    tasks: ["Replay partial delivery"],
    scope:
      "Both synthetic hosts replay partial and sparse delivery before a complete shipment or full fulfillment. Checks first requests, reminders and resumed jobs after order edits. Does not aggregate separate shipments.",
    files: ["test/service/requests-and-host.test.ts", "test/service/sms-requests.test.ts"],
  },
  {
    id: "C01",
    tasks: ["Refund a purchase"],
    scope:
      "Paid, partially refunded and refunded order snapshots on both hosts. Refund or rating alone cannot filter buyers. Consent and cancellation still apply. No standalone refund event or payment action.",
    files: ["test/service/requests-and-host.test.ts"],
  },
  {
    id: "C01",
    tasks: ["Respect an unsubscribe"],
    scope:
      "Imported email and SMS opt-outs, one-click email retries and reminder suppression with simulated delivery on both hosts.",
    files: ["test/api/opt-out-import.test.ts", "test/service/w0a-reminders.test.ts"],
  },
  {
    id: "C01",
    tasks: ["Cancel an order"],
    scope:
      "Signed Shopify shell handles full and timestamp-only cancellations before creation. Direct Shopify requires a recorded order. Tests cover late fulfillment and the final email eligibility check before capture.",
    host: "Shopify Plus",
    files: [
      "test/service/r4-c-request-fencing.test.ts",
      "test/api/shopify-shell-bridge.test.ts",
      "test/service/requests-and-host.test.ts",
    ],
  },
  {
    id: "C01",
    tasks: ["Cancel an order"],
    host: "Archway Commerce",
    scope:
      "Signed Commerce cancellations before creation, including a timestamp-only event, and late delivery replay. Local capture only.",
    files: ["test/service/requests-and-host.test.ts", "test/api/w2b-attribution-wiring.test.ts"],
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
    tasks: ["Change templates"],
    scope:
      "Email and SMS template edits on synthetic orders in both hosts. Earlier opt-outs and other stores are unchanged. No provider or translated client proof.",
    files: ["test/service/request-sequence.test.ts"],
  },
  {
    id: "C02",
    tasks: ["Preview by order"],
    scope:
      "Synthetic order preview with event timing, product limits, consent and paused schedules.",
    files: ["test/domain/request-preview.test.ts"],
  },
  {
    id: "C02",
    tasks: ["Set product order"],
    scope:
      "Preserves eligible order lines in a capped email. Rechecks changes during claim. Merchant-defined ordering and live delivery remain open.",
    files: [
      "test/service/request-parity.test.ts",
      "test/domain/request-preview.test.ts",
      "test/service/r4-c-request-fencing.test.ts",
    ],
  },
  {
    id: "C02",
    host: "Shopify Plus",
    tasks: ["Change a reminder", "Stop on completion"],
    scope:
      "Reduced caps, inactive plans and changed coupon terms on queued invitations. Synthetic submission before dispatch.",
    files: [
      "test/service/r4-c-request-fencing.test.ts",
      "test/service/w0a-reminders.test.ts",
      "test/service/request-sequence.test.ts",
      "test/service/sms-requests.test.ts",
      "test/service/request-early-receipt.test.ts",
    ],
  },
  {
    id: "C02",
    host: "Archway Commerce",
    tasks: ["Change a reminder"],
    scope:
      "Synthetic email and SMS with delayed provider receipts. Rechecks caps and timing before scheduling. Existing dates stay fixed.",
    files: ["test/service/request-sequence.test.ts"],
  },
  {
    id: "C02",
    host: "Archway Commerce",
    tasks: ["Stop on completion"],
    scope:
      "Delayed acknowledgement of the first email after signed-link acceptance. Plan eligibility rechecked for queued reminders. Synthetic capture only.",
    files: ["test/service/request-early-receipt.test.ts", "test/service/sms-requests.test.ts"],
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
    tasks: ["Compare distributions"],
    scope:
      "Public per-question counts and percentages on two local host tenants sharing product and order IDs. Check edits, unpublishing, erasure, multi-select totals and card visibility. Aggregate profile answers can count even when hidden on individual cards.",
    files: ["test/api/custom-questions.test.ts"],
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
    tasks: ["Add media later"],
    scope:
      "Reopen the original valid hosted invitation for the submitted order line, attach media for moderation and keep the original review text. Local requests only.",
    files: [
      "test/api/media-upload-hardening.test.ts",
      "test/api/w2a-hosted-form-i18n.test.ts",
      "test/service/w0a-auto-coupons.test.ts",
      "scripts/verify-request-form.mjs",
    ],
  },
  {
    id: "C05",
    tasks: ["Skip a writing prompt", "Retain original opinion"],
    scope:
      "Optional hosted questions use local time cues. Opening or skipping a question leaves shopper text intact in the current draft.",
    files: ["scripts/verify-request-form.mjs", "test/api/w2a-hosted-form-i18n.test.ts"],
  },
  {
    id: "C06",
    tasks: ["Test translation fallback"],
    scope:
      "Studio sample and local admin requests on both hosts. Store default, English fallback, explicit preview language, RTL reminders, custom text and token-free localized example links. No mailbox rendering, provider delivery or automatic translation of custom text.",
    files: [
      "test/api/request-preview-language.test.ts",
      "test/api/email-templates.test.ts",
      "test/api/hosted-review-form.test.ts",
      "test/domain/w2a-email-locale.test.ts",
      "apps/admin/test/sample-request-language.test.ts",
      "apps/admin/test/w0b-email-template.test.tsx",
      "scripts/check-email-preview.mjs",
    ],
  },
  {
    id: "C07",
    tasks: ["Opt out of SMS"],
    scope: "Synthetic inbound Twilio STOP and suppression during the final dispatch decision.",
    files: ["test/runtime/sms-twilio-webhook.test.ts", "test/service/sms-requests.test.ts"],
  },
  {
    id: "C07",
    tasks: ["Enforce quiet hours"],
    scope: "Simulated SMS quiet hours before and after a claim, with a capture sender.",
    files: ["test/service/sms-requests.test.ts"],
  },
  {
    id: "C08",
    tasks: ["Expire an offer"],
    scope:
      "Local coupon expiry at provider acknowledgement, row lock and delivery, with both host fixtures and control ratings. Captured notifications and simulated revocation only. No proof of live redemption or loyalty expiry.",
    files: [
      "test/service/incentives-inactive-tenant.test.ts",
      "test/service/video-and-incentives.test.ts",
    ],
  },
  {
    id: "C08",
    tasks: ["Award one coupon", "Retry a reward", "Compare across ratings"],
    scope:
      "Two product reviews at one and five stars. Check disclosure before issuance, equal captured coupons and replay. No live redemption or loyalty transfer.",
    files: ["test/api/multi-product-journey.test.ts"],
  },
  {
    id: "S01",
    tasks: ["Submit a question"],
    scope:
      "Synthetic browser posts through the local public handler and PostgreSQL. Verify one pending question and event across lost and truncated receipts, keyboard retry and no published answer. Also check concurrent retries and erasure. No installed host or real notifications.",
    files: [
      "packages/reviews-widgets/scripts/verify-question-submission.mjs",
      "scripts/check-question-posts.mjs",
      "packages/reviews-widgets/test/reviews.test.ts",
      "test/service/qa-and-ai.test.ts",
    ],
  },
  {
    id: "S01",
    tasks: ["Navigate the gallery"],
    scope:
      "Chromium keyboard pagination, disclosure, lightbox and focus recovery on a synthetic French Shopify embed and Spanish Commerce fixture. No installed theme or physical device.",
    files: [
      "packages/reviews-widgets/scripts/verify-gallery.mjs",
      "packages/reviews-widgets/test/layouts.test.ts",
    ],
  },
  {
    id: "S01",
    tasks: ["Render empty state"],
    scope:
      "Local Chromium empty list status and hidden empty gallery. Unit checks for product and store lists. No screen reader certification.",
    files: [
      "packages/reviews-widgets/scripts/verify-gallery.mjs",
      "packages/reviews-widgets/test/layouts.test.ts",
      "packages/reviews-widgets/test/reviews.test.ts",
    ],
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
    tasks: ["Search and sort"],
    scope:
      "Local product widget in English, French and Arabic. Invalid input, multiword search, clearing while sorted and keyboard focus. Synthetic API queries cover sort cursors. No installed storefront or native-language signoff.",
    files: [
      "packages/reviews-widgets/scripts/verify-filters.mjs",
      "packages/reviews-widgets/test/i18n.test.ts",
      "test/api/w1b-public-filters.test.ts",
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
    id: "S04",
    tasks: ["Explain a rating discrepancy"],
    scope:
      "Approved synthetic group snapshots with unchanged average and count but different stars. Rust CLI identifies the pages and bucket changes for declared host and vendor labels. No attribution to an upstream cause or installed store.",
    files: ["test/domain/rating-explanation.test.ts"],
  },
  {
    id: "S04",
    tasks: ["Reconcile group totals", "Unshare a product", "Remove a product"],
    scope:
      "Public rollups and one-item pages across overlapping shares in both directions. Removal covers group membership only. No deletion from a host catalog, installed theme or cache purge.",
    files: ["test/service/product-groups.test.ts"],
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
    tasks: ["Render headless"],
    scope:
      "Shared server-rendered HTML and local Chromium hydration. Traditional and Simplified Chinese topic controls preserve the negative filter, keyboard focus and source text. No installed Hydrogen or Archway Commerce storefront, real translations or native language signoff.",
    files: [
      "test/domain/w2b-widget-topics-telemetry.test.ts",
      "test/domain/w2a-widgets-locales.test.ts",
      "packages/reviews-widgets/scripts/verify-headless-topics.mjs",
    ],
  },
  {
    id: "S05",
    host: "Shopify Plus",
    tasks: ["Test locale fallback"],
    scope:
      "Static carousel labels in 20 theme dictionaries and widget English fallback for missing, partial and malformed dictionaries. No installed theme or native speaker check.",
    files: ["test/domain/theme-widget-i18n.test.ts", "packages/reviews-widgets/test/i18n.test.ts"],
  },
  {
    id: "S05",
    host: "Archway Commerce",
    tasks: ["Test locale fallback"],
    scope:
      "Carousel labels in 18 headless languages with a Traditional Chinese display option. English fallback for missing, partial and malformed dictionaries. No host-supplied controls or native speaker check.",
    files: [
      "packages/reviews-widgets/test/i18n.test.ts",
      "test/domain/w2a-widgets-element.test.ts",
      "test/domain/w2a-widgets-locales.test.ts",
      "test/domain/w2a-widgets-translation.test.ts",
      "packages/reviews-widgets/scripts/verify-trust.mjs",
      "packages/reviews-widgets/scripts/verify-carousel.mjs",
    ],
  },
  {
    id: "S06",
    tasks: ["Compare cited answers"],
    scope:
      "Synthetic storefront width evidence links to exact published review text on both hosts. A second tenant cannot resolve those review IDs. This does not establish citations for generated summaries.",
    files: ["test/api/shopper-evidence.test.ts"],
  },
  {
    id: "S06",
    tasks: ["Test model outage"],
    scope:
      "Simulated model failure after a source review is erased on both hosts. Checks topic fallback, stale summary removal and recovery. No live provider or CDN tests.",
    files: ["test/api/shopper-evidence.test.ts"],
  },
  {
    id: "S06",
    tasks: ["Surface counterexamples", "Abstain with sparse evidence", "Refresh after erasure"],
    scope:
      "English and Spanish width statements on local published revisions. A missing trend is distinct from zero change. A single quote can include opposite directions for explicit shoe sides or fit areas. Ambiguous descriptions may be missed. No general product advice.",
    files: [
      "test/domain/fit-evidence.test.ts",
      "test/domain/fit-spanish.test.ts",
      "test/service/fit-evidence.test.ts",
      "test/service/fit-spanish.test.ts",
    ],
  },
  {
    id: "S07",
    tasks: ["Validate structured data"],
    scope:
      "Compare rendered product JSON-LD with published review counts and ratings through both withdrawals. No external search validation.",
    files: ["test/api/multi-product-journey.test.ts"],
  },
  {
    id: "S07",
    tasks: ["Google product feeds"],
    stage: "Correction",
    scope:
      "On each synthetic host the generated Google product XML uses the latest approved revision after a catalog wait. It excludes a newer pending edit. No Google receipt.",
    files: ["test/service/google-snapshot.test.ts"],
  },
  {
    id: "S07",
    tasks: ["Google product feeds"],
    stage: "Removal",
    scope:
      "Synthetic withdrawals remove both reviews from generated product XML. No receipt from Google.",
    files: ["test/api/multi-product-journey.test.ts"],
  },
  {
    id: "S07",
    tasks: ["Google seller ratings"],
    stage: "Correction",
    scope:
      "Captured store JSON on both host fixtures updates the review, count, average and histogram after a correction during the final plan check. No Google receipt.",
    files: ["test/service/retail-syndication-delivery.test.ts"],
  },
  {
    id: "S07",
    tasks: ["Google seller ratings"],
    stage: "Removal",
    scope:
      "Local store JSON omits the erased review and a second dispatch names the removal ID. A cancelled or unavailable plan yields no live reviews. No Google takedown receipt.",
    files: ["test/service/retail-syndication-delivery.test.ts"],
  },
  {
    id: "S08",
    tasks: ["Walmart", "Bazaarvoice"],
    stage: "Correction",
    scope:
      "Captured Walmart JSON over simulated SFTP and Bazaarvoice XML over simulated HTTPS on both hosts carry the corrected text and one-star rating. No partner receipt.",
    files: ["test/service/retail-syndication-delivery.test.ts"],
  },
  {
    id: "S08",
    tasks: ["Walmart", "Bazaarvoice"],
    stage: "Removal",
    scope:
      "On both host fixtures, captured messages omit erased content and identify the withdrawal. Cancelled or failed billing limits the removal to IDs without live reviews. No partner takedown receipt.",
    files: ["test/service/retail-syndication-delivery.test.ts"],
  },
  {
    id: "S08",
    tasks: ["Meta", "TikTok"],
    stage: "Correction",
    scope:
      "Local Meta and TikTok JSON on both host fixtures includes the corrected approved text and public reply after the catalog wait. No partner confirmation.",
    files: ["test/service/syndication-snapshot.test.ts"],
  },
  {
    id: "S08",
    tasks: ["Meta", "TikTok"],
    stage: "Removal",
    scope:
      "Local Meta and TikTok JSON on both host fixtures omits a review erased during catalog resolution. The export log counts only the surviving review. No partner takedown receipt.",
    files: ["test/service/syndication-snapshot.test.ts"],
  },
  {
    id: "S09",
    host: "Shopify Plus",
    tasks: ["Import marketplace content"],
    scope:
      "Shop fixtures only. Signed import, duplicate and invalid input, pending moderation, last ten local batches for an installed Shopify store, and read-only Studio refresh. No upstream pull, rights evidence, partner approval or live store.",
    files: [
      "test/api/managed-shopify-provision.test.ts",
      "test/api/wave9-integration.test.ts",
      "test/service/retail-syndication-delivery.test.ts",
      "test/store/shop-intake.test.ts",
      "apps/admin/test/shop-intake-panel.test.tsx",
      "scripts/check-shop-intake.mjs",
    ],
  },
  {
    id: "A01",
    tasks: ["Reconcile sends to publication", "Explain exclusions", "Export the same cohort"],
    scope:
      "First due and first send, two reminders, distinct orders by reviewed product, current publication, matching CSVs and synthetic Studio. No product invitation denominator, provider completeness or channel attribution.",
    files: [
      "test/service/analytics.test.ts",
      "test/store/request-cohort.test.ts",
      "test/service/request-bounce.test.ts",
      "apps/admin/test/analytics-view.test.tsx",
      "apps/admin/test/request-products-client.test.ts",
      "scripts/check-studio-inbox.mjs",
    ],
  },
  {
    id: "A02",
    tasks: ["Assign follow-up"],
    scope:
      "Operators can claim a cited published review on either synthetic host. The claim checks the public revision and preserves private fields. Team delegation and ownership of a whole issue remain open.",
    files: [
      "test/api/team-handoff.test.ts",
      "apps/admin/test/fit-variants.test.tsx",
      "apps/admin/test/follow-up.test.tsx",
      "scripts/check-fit-variants.mjs",
    ],
  },
  {
    id: "A02",
    tasks: ["Identify emerging defects", "Compare equal windows", "Inspect variant evidence"],
    scope:
      "English and opt-in Spanish width evidence in paired 28-day windows in Studio. Each period requires at least three matched reviews for a comparison. Spanish accepts explicit shoe and width claims with limited try-on, length and product context. Unknown statements and conflicting observations with unrelated remarks suppress the review. Merchant recurrence requires complete samples. No causal claim.",
    files: [
      "test/service/fit-evidence.test.ts",
      "test/domain/fit-spanish.test.ts",
      "test/service/fit-spanish.test.ts",
      "scripts/fit-evidence-benchmark.ts",
      "test/service/fit-variants.test.ts",
      "apps/admin/test/fit-variants.test.tsx",
      "scripts/check-fit-variants.mjs",
    ],
  },
  {
    id: "A03",
    tasks: ["Check holdout stability"],
    scope:
      "Synthetic cart assignments across concurrent reads, kernel changes and duplicate orders. No evidence of exposure by a live checkout.",
    files: ["test/service/checkout-cro.test.ts", "test/domain/convert-wasm-live-parity.test.ts"],
  },
  {
    id: "A03",
    tasks: ["Estimate conversion lift"],
    scope:
      "Identical and negative completion changes with repeat orders on both synthetic hosts. Single-currency cart totals and withheld revenue for mixed or historical amounts. No observed business lift or returns experiment.",
    files: ["test/service/checkout-cro.test.ts", "apps/admin/test/admin-ui.test.tsx"],
  },
  {
    id: "A03",
    tasks: ["Separate influenced revenue"],
    scope:
      "Interaction attribution covers matched lines, exclusions and currency breakdowns. Signed Commerce and Shopify shell replays keep cancelled orders out of paid totals. Checkout experiments use distinct exposed carts. Synthetic fixtures only.",
    files: [
      "test/service/w2b-attribution.test.ts",
      "test/api/w2b-attribution-wiring.test.ts",
      "apps/admin/test/w2b-attribution-card.test.tsx",
      "test/service/checkout-cro.test.ts",
    ],
  },
  {
    id: "C08",
    tasks: ["Verify referral or loyalty handoff"],
    scope:
      "Signed loyalty points capture for both hosts, with host-specific buyer IDs, an issuance replay and no review content. No referral or provider balance check.",
    files: ["test/service/w2c-loyalty-incentives.test.ts"],
  },
  ...Object.entries({
    Delivery:
      "The signed points award identifies the buyer on the correct host. The test verifies the signature on the captured request.",
    Retry:
      "A simulated HTTP 503 triggers one retry with a fresh signature timestamp, stable issuance time and stable event ID.",
    Disconnect:
      "Deleting the loyalty connector removes the pending retry. The local issuance remains issued, with no proof of credit.",
  }).map(([stage, scope]) => ({
    id: "A04",
    tasks: ["Loyalty"],
    stage,
    scope: `${scope} No provider receipt.`,
    files: ["test/service/w2c-loyalty-incentives.test.ts"],
  })),
  ...Object.entries({
    Delivery:
      "A verified buyer with matching original terms receives one captured award. An absent offer or another shop's review never triggers issuance.",
    Retry:
      "Replaying the same run returns its first receipt. A fresh run reports the existing award. The same run identifier is independent in another shop.",
    Disconnect:
      "After uninstall, both new and replayed runs are refused even with cached tenant resolution. Another shop can still issue its award.",
  }).map(([stage, scope]) => ({
    id: "A04",
    host: "Shopify Plus" as const,
    tasks: ["Shopify Flow"],
    stage,
    scope: `Local signed incentive action through the handler under reviews_app. ${scope} No real email, installed workflow or provider receipt.`,
    files: [
      "test/api/w2c-flow-actions.test.ts",
      "test/service/incentives-inactive-tenant.test.ts",
      "test/service/w2c-flow-actions.test.ts",
    ],
  })),
  ...Object.entries({
    Delivery:
      "A published review produces one Klaviyo event, a Gorgias internal note and a private Zendesk comment. Replaying the event adds no deliveries.",
    Retry:
      "HTTP 429 with a 120-second Retry-After delays each delivery for two minutes. The retry preserves the body and completes once.",
    Disconnect:
      "Deleting and recreating the connector drops pending retries in one shop without interrupting the other shop.",
  }).map(([stage, scope]) => ({
    id: "A04",
    tasks: ["Klaviyo", "Gorgias", "Zendesk"],
    stage,
    scope: `Local capture on both tenant types. ${scope} No provider receipt.`,
    files: ["test/service/w2c-integration-delivery.test.ts"],
  })),
  {
    id: "A05",
    tasks: ["Read reviews by API", "Export by API"],
    scope:
      "Admin handler and PostgreSQL with injected roles and colliding Yotpo and product IDs in two synthetic stores. Moderators see their own store's private reply preview. Lead row and rating exports omit text and replies. No installed authentication or partner proof.",
    files: ["test/api/decided-review-exports.test.ts"],
  },
  {
    id: "A05",
    tasks: ["Replay webhooks"],
    scope:
      "Synthetic webhook retry, bounded Retry-After delays, dead letters and store rotation under a short worker budget. No partner receipts.",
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
