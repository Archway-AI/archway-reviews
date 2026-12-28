// Every account gets the same checklist, including tasks with unknown entitlement.
import {
  comparisons,
  hosts,
  localChecks,
  plans,
  publicCondition,
} from "./reviews-reference-plans.ts";
import { readFileSync } from "node:fs";
const tasks: Record<string, string> = {
  M01: "Parse translated headers|Match multiline records|Account for rating-only rows|Preserve source dates|Resolve conflicting visibility",
  M02: "Repeat a baseline|Overlap a delta|Respect erasures|Apply edits without duplication",
  M03: "Resolve ambiguous products|Map variants|Map bundles|Map archived items|Verify store markers",
  M04: "Keep private replies private|Preserve public replies|Withdraw restricted replies|Separate email-only responses",
  M05: "Verify reuse permission|Copy approved photos|Copy video|Resume an interrupted transfer|Replace expired links",
  M06: "Recheck purchase evidence|Preserve incentive disclosures|Preserve affiliations",
  M07: "Migrate question definitions|Map buyer attributes|Keep recommendations|Preserve tags|Preserve votes|Preserve language",
  M08: "Transfer public Q&A|Audit restricted threads|Reconcile the final 24 hours|Compare hides and deletes",
  M09: "Overlap 100,001 records|Check boundary dates|Compare independent star counts",
  M10: "Transfer opt-outs|Import prior sends|Honor offers|Reconcile pending requests|Compare shadow sends|Switch writers|Roll back writers",
  R01: "Save a personal view|Share a team view|Pin and reorder|Edit and delete|Detect conflicting saves|Set a default|Verify store isolation",
  R02: "Find unanswered reviews|Combine date and source|Filter media types|Filter by tag|Select multiple products|Export the filtered list",
  R03: "Review pending media|Handle flagged text|Escalate a decision|Inspect deadlines|Reconcile queue badges",
  R04: "Select across pages|Exclude items|Retry partial failures|Undo a bulk action|Check the audit trail|Repeat with ratings permuted",
  R05: "Post a public reply|Send a private response|Edit a reply|Use a template|Retry without sending twice",
  R06: "Tag a review|Assign a teammate|Leave a private note|Open the linked support case",
  R07: "Draft in the buyer language|Review claims against evidence|Approve a draft manually",
  R08: "Invite a buyer|Moderate an answer|Notify a subscriber|Test anonymous display",
  C01: "Replay partial delivery|Cancel an order|Refund a purchase|Skip excluded items|Respect an unsubscribe|Withhold after a review during dispatch",
  C02: "Change a reminder|Preview by order|Set product order|Change templates|Backfill eligible orders|Stop on completion",
  C03: "Review multiple items|Review the store|Complete in email|Use hosted fallback|Save and resume",
  C04: "Show category questions|Show variant questions|Edit answers|Compare distributions",
  C05: "Skip a writing prompt|Add media later|Retain original opinion",
  C06: "Verify sending domain|Preview in email clients|Test translation fallback|Confirm tracking",
  C07: "Opt out of SMS|Enforce quiet hours|Attribute QR scans|Review from an account page",
  C08: "Award one coupon|Expire an offer|Retry a reward|Verify referral or loyalty handoff|Compare across ratings",
  S01: "Render rating stars|Open review list|Navigate the gallery|Submit a question|Render empty state",
  S02: "Label curated picks|Play featured video|Explain trust indicators|Preserve headline ratings",
  S03: "Intersect attribute filters|Filter by variant|Search and sort|Check counts and pagination",
  S04: "Explain a rating discrepancy|Reconcile group totals|Unshare a product|Remove a product",
  S05: "Navigate by keyboard|Read right to left|Test locale fallback|Verify white labeling|Render headless",
  S06: "Compare cited answers|Surface counterexamples|Abstain with sparse evidence|Refresh after erasure|Test model outage",
  S07: "Google product feeds|Google seller ratings|Validate structured data",
  S08: "Shop|Meta|TikTok|Walmart|Bazaarvoice|Other pilot retailers",
  S09: "Import marketplace content|Obtain usage rights|Tag products|Withdraw consent",
  A01: "Reconcile sends to publication|Explain exclusions|Export the same cohort",
  A02: "Find products with few reviews|Identify emerging defects|Compare equal windows|Inspect variant evidence|Assign follow-up",
  A03: "Preview and approve|Check holdout stability|Estimate conversion lift|Estimate returns|Separate influenced revenue",
  A04: "Klaviyo|Shopify Flow|Gorgias|Zendesk|Loyalty|Attentive|Postscript|Omnisend",
  A05: "Read reviews by API|Export by API|Verify MCP permissions|Replay webhooks|Disconnect",
  A06: "Check delegated roles|Sign in with SSO|Switch stores|Export audit data|Offboard",
  A07: "Compare plan limits|Compare languages|Verify onboarding|Verify support commitments",
};
const audit = readFileSync(new URL("../docs/reviews-parity.md", import.meta.url), "utf8");
const groups = [...audit.matchAll(/^\| ([MRCSA]\d\d)\s*\|[^|]+\|([^|]+)\|([^|]+)\|/gm)];
if (
  groups.length !== Object.keys(tasks).length ||
  new Set(groups.map((g) => g[1])).size !== groups.length ||
  groups.some((g) => !tasks[g[1]!])
)
  throw new Error("Update the task list to match the audit.");

function scorecard(vendor: string, plan: string, region: string, host: string, build: string) {
  return groups.flatMap((g) => {
    const id = g[1]!;
    return tasks[id]!.split("|").flatMap((task) => {
      const lifecycle =
        (id === "S07" && task !== "Validate structured data") || id === "S08"
          ? ["Acceptance", "Correction", "Removal"]
          : id === "A04"
            ? ["Delivery", "Retry", "Disconnect"]
            : [""];
      return lifecycle.map((stage) => ({
        id,
        task,
        stage,
        vendor,
        plan,
        region,
        host,
        build,
        fixture: null,
        expected: g[3]!.trim(),
        observed: null,
        owner: null,
        date: null,
        evidence: null,
        status: "Unverified",
      }));
    });
  });
}
const args = process.argv.slice(2);
if (args[0] === "--matrix") {
  const [, region, build] = args;
  if (args.length !== 3 || !region?.trim() || !build || !/^[0-9a-f]{40}$/.test(build))
    throw new Error("Provide --matrix REGION FULL_BUILD_SHA.");
  const rows = [];
  for (const combo of comparisons()) {
    if (combo.groups.some((id) => !tasks[id])) throw new Error("Unknown plan feature group");
    const checklist = scorecard(combo.vendor, combo.plan, region, combo.host, build);
    const fixtures = new Map<(typeof checklist)[number], (typeof localChecks)[number]>();
    for (const check of localChecks) {
      if (check.vendor && check.vendor !== combo.vendor) continue;
      if (check.host && check.host !== combo.host) continue;
      for (const task of check.tasks) {
        // An omitted stage covers only tasks without a provider lifecycle.
        const match = checklist.find(
          (row) => row.id === check.id && row.task === task && row.stage === (check.stage ?? ""),
        );
        if (!match || fixtures.has(match))
          throw new Error(
            `Stale or duplicate local check ${check.id}/${task}/${check.stage ?? ""}`,
          );
        fixtures.set(match, check);
      }
    }
    for (const row of checklist) {
      const local = fixtures.get(row);
      const group = groups.find((g) => g[1] === row.id)!;
      rows.push({
        ...row,
        vendorReference: {
          date: "2026-12-26",
          planSource: combo.source,
          featureSource: combo.specification,
          ...publicCondition(combo.vendor, combo.plan, row.id, row.task),
          family: combo.groups.includes(row.id) ? "Mentioned" : "Unconfirmed",
          entitlement: "Unverified",
        },
        implementation: local?.implementation?.description ?? group[2]!.trim(),
        implementationSource: local?.implementation?.source ?? "docs/reviews-parity.md",
        localScope: local?.scope ?? null,
        regressionFiles: local?.files ?? [],
        localTest: null,
        independentVerification: null,
        status: "Blocked",
        blocker:
          "Requires licensed reference workflow, regional entitlement and authorized host comparison.",
      });
    }
  }
  console.log(JSON.stringify(rows));
} else {
  const [vendor, plan, region, host, build] = args;
  if (
    args.length !== 5 ||
    !vendor ||
    !plans.some((p) => p.vendor === vendor) ||
    !plan?.trim() ||
    !region?.trim() ||
    !host ||
    !hosts.some((h) => h === host) ||
    !build ||
    !/^[0-9a-f]{40}$/.test(build)
  ) {
    throw new Error(
      "Provide vendor (Yotpo, Judge.me, Okendo), plan, region, host (Shopify Plus, Archway Commerce) and a full build SHA.",
    );
  }

  console.log(JSON.stringify(scorecard(vendor, plan, region, host, build), null, 2));
}
