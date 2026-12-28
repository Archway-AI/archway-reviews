import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { expect, it } from "vitest";
import { comparisons, localChecks } from "../../scripts/reviews-reference-plans.ts";

const build = "402ddd3b66b5e27dd889b0a5afa505b0116fe569";
function generate(...args: string[]) {
  const json = execFileSync(process.execPath, ["scripts/reviews-scorecard.ts", ...args], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(json) as Array<{
    vendor: string;
    plan: string;
    host: string;
    task: string;
    id: string;
    stage: string;
    expected: string;
    build: string;
    status: string;
    fixture: unknown;
    observed: unknown;
    owner: unknown;
    date: unknown;
    independentVerification?: unknown;
    localScope?: string | null;
    localTest?: unknown;
    regressionFiles?: string[];
    vendorReference?: {
      entitlement: string;
      family: string;
      featureSource: string;
      qualification?: string;
    };
    evidence: unknown;
  }>;
}
function checklist(rows: ReturnType<typeof generate>) {
  return rows.map((row) => [row.id, row.task, row.stage].join("/"));
}

it("keeps all tasks on blank account sheets regardless of public mentions or entitlement", () => {
  const one = generate("Judge.me", "Free", "US", "Shopify Plus", build);
  const other = generate("Okendo", "Enterprise", "US", "Archway Commerce", build);
  expect(one).toHaveLength(229);
  expect(checklist(one)).toEqual(checklist(other));
  expect(new Set(checklist(one)).size).toBe(one.length);
  expect(new Set(one.map((row) => row.id)).size).toBe(42);
  expect(
    [...one, ...other].every(
      (row) =>
        row.status === "Unverified" &&
        row.fixture === null &&
        row.observed === null &&
        row.owner === null &&
        row.date === null &&
        row.evidence === null &&
        !("localTest" in row) &&
        !("vendorReference" in row) &&
        !("regressionFiles" in row),
    ),
  ).toBe(true);
});

it("qualifies add-ons, backend prerequisites and public MCP separately from licensed evidence", () => {
  const rows = generate("--matrix", "unverified", build);
  const ref = (vendor: string, plan: string, task: string) =>
    rows.find((r) => r.vendor === vendor && r.plan === plan && r.task === task)?.vendorReference;
  for (const plan of ["Premium", "Enterprise"]) {
    expect(ref("Yotpo", plan, "Walmart")?.qualification).toContain("add-on");
    expect(ref("Yotpo", plan, "Walmart")?.featureSource).toMatch(/walmart-syndication$/);
    expect(ref("Yotpo", plan, "Meta")?.qualification).toBeUndefined();
  }
  expect(ref("Judge.me", "Awesome", "Render headless")?.qualification).toContain("Shopify");
  expect(ref("Judge.me", "Free", "Change a reminder")?.qualification).toContain("Awesome");
  expect(ref("Judge.me", "Awesome", "Google product feeds")?.qualification).toContain("hidden");
  expect(ref("Judge.me", "Awesome", "Google seller ratings")?.qualification).toContain(
    "unsupported",
  );
  expect(ref("Okendo", "Advanced", "Bazaarvoice")?.qualification).toContain("contract");
  expect(ref("Okendo", "Enterprise", "Google seller ratings")?.qualification).toContain("included");
  expect(ref("Okendo", "Growth", "Google seller ratings")?.qualification).toContain("add-on");
  expect(ref("Judge.me", "Free", "Render headless")?.qualification).toBeUndefined();
  expect(ref("Okendo", "Essentials", "Verify MCP permissions")?.family).toBe("Unconfirmed");
  for (const plan of ["Growth", "Power", "Advanced", "Enterprise"]) {
    expect(ref("Okendo", plan, "Verify MCP permissions")?.qualification).toContain("public");
    expect(Boolean(ref("Okendo", plan, "Replay webhooks")?.qualification)).toBe(
      ["Advanced", "Enterprise"].includes(plan),
    );
    expect(Boolean(ref("Okendo", plan, "Klaviyo")?.qualification)).toBe(plan !== "Growth");
  }
  expect(ref("Okendo", "Essentials", "Approve a draft manually")?.qualification).toContain(
    "suggestions",
  );
  expect(ref("Okendo", "Essentials", "Review multiple items")?.qualification).toContain("bundle");
});

it("keeps current fixture pointers separate from build results and host verification", () => {
  const one = generate("Yotpo", "Premium", "US", "Shopify Plus", build);
  const matrix = generate("--matrix", "US", build);
  expect(
    matrix.every(
      (row) =>
        row.status === "Blocked" &&
        row.build === build &&
        row.expected &&
        row.localTest === null &&
        row.evidence === null &&
        row.independentVerification === null &&
        row.vendorReference?.entitlement === "Unverified",
    ),
  ).toBe(true);
  const dimensions = [...comparisons()];
  expect(dimensions).toHaveLength(24);
  expect(
    new Set(dimensions.map(({ vendor, plan, host }) => [vendor, plan, host].join("/"))).size,
  ).toBe(24);
  for (const target of ["Shopify Plus", "Archway Commerce"]) {
    const free = matrix.filter(
      (r) => r.vendor === "Yotpo" && r.host === target && r.plan === "Free",
    );
    expect(checklist(free)).toEqual(checklist(one));
    expect(free.find((r) => r.id === "C01")?.vendorReference).toMatchObject({
      family: "Mentioned",
      featureSource: "https://support.yotpo.com/docs/free-growth-plans-faq",
    });
    expect(free.find((r) => r.id === "A05")?.vendorReference?.family).toBe("Unconfirmed");
  }
  expect(matrix).toHaveLength(229 * dimensions.length);
  for (const { vendor, plan, host, groups } of dimensions) {
    const rows = matrix.filter(
      (row) => row.vendor === vendor && row.plan === plan && row.host === host,
    );
    expect(checklist(rows)).toEqual(checklist(one));
    expect(
      rows.every(
        (row) =>
          row.vendorReference?.family === (groups.includes(row.id) ? "Mentioned" : "Unconfirmed"),
      ),
    ).toBe(true);
    expect(rows.filter((row) => row.task === "Walmart").map((row) => row.stage)).toEqual([
      "Acceptance",
      "Correction",
      "Removal",
    ]);
    expect(rows.find((row) => row.task === "Retry without sending twice")?.localScope).toContain(
      "UUID",
    );
    expect(rows.find((row) => row.task === "Complete in email")?.localScope).toBeNull();
    const files = (task: string) => rows.find((row) => row.task === task)?.regressionFiles;
    const shopify = host === "Shopify Plus";
    expect(files("Import marketplace content")).toEqual(
      shopify
        ? expect.arrayContaining([
            "test/store/shop-intake.test.ts",
            "scripts/check-shop-intake.mjs",
          ])
        : [],
    );
    expect(files("Obtain usage rights")).toEqual([]);
    expect(files("Parse translated headers")).toEqual([
      "test/domain/csv-headings.test.ts",
      "apps/admin/test/review-migration.test.tsx",
      "test/service/migration-cutover.test.ts",
    ]);
    for (const task of [
      "Match multiline records",
      "Preserve source dates",
      "Map variants",
      "Recheck purchase evidence",
    ])
      expect(files(task)).toContain("test/service/vendor-csv-fidelity.test.ts");
    for (const task of ["Preserve affiliations", "Preserve incentive disclosures"]) {
      expect(files(task)).toEqual([
        "test/domain/csv-headings.test.ts",
        "apps/admin/test/review-migration.test.tsx",
        "test/service/migration-cutover.test.ts",
      ]);
    }
    expect(files("Preserve language")).toEqual([
      "test/domain/csv-headings.test.ts",
      "test/service/reconcile-review-ledger.test.ts",
    ]);
    expect(files("Escalate a decision")).toContain("test/service/review-follow-up.test.ts");
    expect(files("Leave a private note")).toContain("test/api/team-handoff.test.ts");
    expect(files("Tag a review")).toContain("scripts/check-studio-inbox.mjs");
    expect(files("Assign a teammate")).toEqual([]);
    expect(files("Assign follow-up")).toEqual([
      "test/api/team-handoff.test.ts",
      "apps/admin/test/fit-variants.test.tsx",
      "apps/admin/test/follow-up.test.tsx",
      "scripts/check-fit-variants.mjs",
    ]);
    for (const task of [
      "Copy approved photos",
      "Resume an interrupted transfer",
      "Replace expired links",
    ]) {
      expect(files(task)).toEqual([
        "test/service/import-pictures.test.ts",
        "apps/admin/test/import-screen.test.tsx",
      ]);
    }
    expect(files("Verify reuse permission")).toEqual([]);
    expect(files("Copy video")).toEqual([]);
    expect(files("Open the linked support case")).toEqual([]);
    expect(files("Draft in the buyer language")).toEqual([
      "test/service/qa-and-ai.test.ts",
      "test/service/token-custody-and-ai-providers.test.ts",
      "test/service/reply-lint-es.test.ts",
      "test/domain/reply-lint-es.test.ts",
    ]);
    expect(files("Review claims against evidence")).toContain(
      "apps/admin/test/r4-reviews-drafts.test.tsx",
    );
    expect(files("Approve a draft manually")).toContain(
      "apps/admin/test/r5-decision-sessions.test.tsx",
    );
    expect(files("Replay partial delivery")).toEqual([
      "test/service/requests-and-host.test.ts",
      "test/service/sms-requests.test.ts",
    ]);
    expect(files("Refund a purchase")).toEqual(["test/service/requests-and-host.test.ts"]);
    for (const task of ["Compare cited answers", "Test model outage"])
      expect(files(task)).toEqual(["test/api/shopper-evidence.test.ts"]);
    expect(files("Respect an unsubscribe")).toContain("test/service/w0a-reminders.test.ts");
    expect(files("Set product order")).toContain("test/service/r4-c-request-fencing.test.ts");
    expect(files("Find unanswered reviews")).toContain("scripts/check-studio-inbox.mjs");
    expect(files("Search and sort")).toContain(
      "packages/reviews-widgets/scripts/verify-filters.mjs",
    );
    expect(files("Check the audit trail")).toContain("scripts/check-offpage-moderation.mjs");
    expect(files("Overlap a delta")).toContain("test/domain/export-receipts.test.ts");
    expect(files("Filter by variant")?.includes("test/domain/theme-widget-i18n.test.ts")).toBe(
      shopify,
    );
    expect(
      files("Resolve conflicting visibility")?.includes("test/service/held-back-imports.test.ts"),
    ).toBe(vendor === "Yotpo" && shopify);
    expect(files("Withdraw restricted replies")).toContain(
      "test/service/migration-cutover.test.ts",
    );
    expect(files("Overlap a delta")).toContain("test/service/reconcile-review-ledger.test.ts");
    expect(files("Respect erasures")).not.toContain("test/service/reconcile-review-ledger.test.ts");
    expect(files("Test locale fallback")?.includes("test/domain/theme-widget-i18n.test.ts")).toBe(
      shopify,
    );
    expect(files("Test locale fallback")?.includes("test/domain/w2a-widgets-locales.test.ts")).toBe(
      !shopify,
    );
    expect(files("Render headless")).toContain(
      "packages/reviews-widgets/scripts/verify-headless-topics.mjs",
    );
    expect(files("Abstain with sparse evidence")).toContain("test/domain/fit-evidence.test.ts");
    expect(files("Refresh after erasure")).toContain("test/service/fit-spanish.test.ts");
    expect(files("Inspect variant evidence")).toContain("scripts/check-fit-variants.mjs");
    expect(files("Inspect variant evidence")).toContain("test/service/fit-spanish.test.ts");
    expect(files("Preserve public replies")).toContain(
      "test/service/reconcile-review-ledger.test.ts",
    );
    expect(files("Verify store markers")).toEqual([
      "apps/admin/test/review-migration.test.tsx",
      "test/domain/csv-headings.test.ts",
      "test/domain/vendor-overlap.test.ts",
      "test/service/vendor-store-markers.test.ts",
    ]);
    expect(rows.find((row) => row.task === "Verify store markers")?.localScope).toContain(
      "Judge.me uses an Archway annotation",
    );
    expect(files("Separate email-only responses")).toEqual([
      "apps/admin/test/review-migration.test.tsx",
      "test/domain/vendor-overlap.test.ts",
      "test/service/import-reply-permissions.test.ts",
      "test/service/large-migration.test.ts",
      "test/service/reconcile-review-ledger.test.ts",
    ]);
    expect(rows.find((row) => row.task === "Separate email-only responses")?.localScope).toContain(
      "No native vendor field, author attribution or historical delivery proof",
    );
    expect(files("Compare independent star counts")).toContain("test/domain/rating-files.test.ts");
    expect(files("Retry partial failures")).toContain("apps/admin/test/w0d-admin-client.test.ts");
    expect(files("Undo a bulk action")).not.toContain("apps/admin/test/w0d-admin-client.test.ts");
    expect(files("Export the same cohort")).toContain("test/store/request-cohort.test.ts");
    expect(files("Use hosted fallback")).toContain("test/api/hosted-review-form.test.ts");
    expect(files("Skip a writing prompt")).toContain("scripts/verify-request-form.mjs");
    expect(files("Retain original opinion")).toContain("test/api/w2a-hosted-form-i18n.test.ts");
    for (const task of ["Reconcile group totals", "Unshare a product", "Remove a product"])
      expect(files(task)).toEqual(["test/service/product-groups.test.ts"]);
    expect(files("Explain a rating discrepancy")).toEqual([
      "test/domain/rating-explanation.test.ts",
    ]);
    expect(files("Submit a question")).toContain("scripts/check-question-posts.mjs");
    expect(files("Submit a question")).toContain(
      "packages/reviews-widgets/scripts/verify-question-submission.mjs",
    );
    for (const task of ["Navigate the gallery", "Render empty state"])
      expect(files(task)).toContain("packages/reviews-widgets/scripts/verify-gallery.mjs");
    for (const task of ["Read reviews by API", "Export by API"])
      expect(files(task)).toEqual(["test/api/decided-review-exports.test.ts"]);
    expect(files("Add media later")).toContain("test/api/media-upload-hardening.test.ts");
    expect(files("Check the audit trail")).toContain("apps/admin/test/w0d-queue-bulk.test.tsx");
    expect(files("Check holdout stability")).toContain(
      "test/domain/convert-wasm-live-parity.test.ts",
    );
    expect(files("Estimate conversion lift")).toContain("test/service/checkout-cro.test.ts");
    expect(files("Separate influenced revenue")).toContain("test/service/w2b-attribution.test.ts");
    expect(files("Estimate returns")).toEqual([]);
    for (const task of [
      "Award one coupon",
      "Retry a reward",
      "Compare across ratings",
      "Validate structured data",
    ])
      expect(files(task)).toContain("test/api/multi-product-journey.test.ts");
    expect(files("Expire an offer")).toContain("test/service/incentives-inactive-tenant.test.ts");
    for (const task of ["Google seller ratings", "Switch writers"]) expect(files(task)).toEqual([]);
    for (const task of ["Klaviyo", "Gorgias", "Zendesk"]) {
      const lifecycle = rows.filter((row) => row.id === "A04" && row.task === task);
      expect(lifecycle.map((row) => row.stage)).toEqual(["Delivery", "Retry", "Disconnect"]);
      for (const row of lifecycle) {
        expect(row.regressionFiles).toEqual(["test/service/w2c-integration-delivery.test.ts"]);
        expect(row.localScope).toContain("No provider receipt");
      }
    }
    expect(files("Verify referral or loyalty handoff")).toEqual([
      "test/service/w2c-loyalty-incentives.test.ts",
    ]);
    const loyalty = rows.filter((row) => row.id === "A04" && row.task === "Loyalty");
    expect(loyalty.map((row) => row.stage)).toEqual(["Delivery", "Retry", "Disconnect"]);
    for (const row of loyalty)
      expect(row.regressionFiles).toEqual(["test/service/w2c-loyalty-incentives.test.ts"]);
    const flow = rows.filter((row) => row.id === "A04" && row.task === "Shopify Flow");
    expect(flow.map((row) => row.stage)).toEqual(["Delivery", "Retry", "Disconnect"]);
    for (const row of flow) {
      expect(row.regressionFiles).toEqual(
        shopify
          ? [
              "test/api/w2c-flow-actions.test.ts",
              "test/service/incentives-inactive-tenant.test.ts",
              "test/service/w2c-flow-actions.test.ts",
            ]
          : [],
      );
      if (shopify) expect(row.localScope).toContain("No real email");
      else expect(row.localScope).toBeNull();
    }
    for (const task of ["Attentive", "Postscript", "Omnisend"]) {
      const rowsForTask = rows.filter((row) => row.id === "A04" && row.task === task);
      expect(rowsForTask.map((row) => row.regressionFiles)).toEqual([[], [], []]);
    }
    const productFeed = rows.filter((row) => row.task === "Google product feeds");
    expect(productFeed.map(({ stage, regressionFiles }) => [stage, regressionFiles])).toEqual([
      ["Acceptance", []],
      ["Correction", ["test/service/google-snapshot.test.ts"]],
      ["Removal", ["test/api/multi-product-journey.test.ts"]],
    ]);
    for (const task of ["Google seller ratings", "Walmart", "Bazaarvoice"]) {
      const entries = rows.filter((row) => row.task === task);
      expect(entries.map(({ stage, regressionFiles }) => [stage, regressionFiles])).toEqual([
        ["Acceptance", []],
        ["Correction", ["test/service/retail-syndication-delivery.test.ts"]],
        ["Removal", ["test/service/retail-syndication-delivery.test.ts"]],
      ]);
      expect(entries[0]?.localScope).toBeNull();
      expect(entries[2]?.localScope).toContain("takedown receipt");
    }
    for (const task of ["Meta", "TikTok"]) {
      const entries = rows.filter((row) => row.id === "S08" && row.task === task);
      expect(entries.map(({ stage, regressionFiles }) => [stage, regressionFiles])).toEqual([
        ["Acceptance", []],
        ["Correction", ["test/service/syndication-snapshot.test.ts"]],
        ["Removal", ["test/service/syndication-snapshot.test.ts"]],
      ]);
    }
    expect(files("Roll back writers")).toEqual(
      shopify ? ["test/service/migration-switch-recovery.test.ts"] : [],
    );
    expect(files("Explain trust indicators")).toContain(
      "packages/reviews-widgets/scripts/verify-trust.mjs",
    );
    expect(files("Label curated picks")).toEqual([]);
    expect(files("Save and resume")).toEqual([]);
    expect(files("Compare hides and deletes")).toEqual(
      vendor === "Yotpo"
        ? ["test/domain/yotpo-overlap.test.ts", "test/service/yotpo-delta.test.ts"]
        : vendor === "Judge.me"
          ? ["test/domain/vendor-overlap.test.ts", "test/service/judgeme-split-rehearsal.test.ts"]
          : ["test/domain/vendor-overlap.test.ts"],
    );
    expect(files("Transfer public Q&A")?.includes("test/api/yotpo-qa-import.test.ts")).toBe(
      vendor === "Yotpo",
    );
    expect(files("Check boundary dates")).toEqual([
      "test/domain/submission-windows.test.ts",
      "test/service/reconcile-review-ledger.test.ts",
      ...(vendor === "Judge.me" ? ["test/service/judgeme-split-rehearsal.test.ts"] : []),
    ]);
    expect(files("Read right to left")).toContain(
      "packages/reviews-widgets/scripts/verify-carousel.mjs",
    );
    expect(files("Transfer opt-outs")).toEqual(["test/api/opt-out-import.test.ts"]);
    expect(files("Show variant questions")).toContain("scripts/check-question-targets.mjs");
    expect(files("Show category questions")).toEqual([]);
    expect(files("Compare distributions")).toEqual(["test/api/custom-questions.test.ts"]);
    expect(files("Undo a bulk action")).toContain("apps/admin/test/w0d-queue-bulk.test.tsx");
    expect(files("Repeat with ratings permuted")).toContain(
      "test/service/w0d-bulk-moderation.test.ts",
    );
    expect(files("Overlap 100,001 records")).toEqual(["test/service/large-migration.test.ts"]);
    expect(files("Compare independent star counts")).toContain(
      "test/service/migration-cutover.test.ts",
    );
    expect(files("Withhold after a review during dispatch")).toContain(
      "test/service/request-early-receipt.test.ts",
    );
    expect(files("Change templates")).toEqual(["test/service/request-sequence.test.ts"]);
    expect(files("Change a reminder")).toContain("test/service/request-sequence.test.ts");
    expect(files("Stop on completion")).toContain("test/service/request-early-receipt.test.ts");
    expect(files("Pin and reorder")).toContain("scripts/check-studio-inbox.mjs");
    expect(files("Set a default")).toContain("apps/admin/test/review-migration.test.tsx");
    expect(files("Cancel an order")).toEqual(
      shopify
        ? [
            "test/service/r4-c-request-fencing.test.ts",
            "test/api/shopify-shell-bridge.test.ts",
            "test/service/requests-and-host.test.ts",
          ]
        : ["test/service/requests-and-host.test.ts", "test/api/w2b-attribution-wiring.test.ts"],
    );
    expect(files("Opt out of SMS")).toEqual([
      "test/runtime/sms-twilio-webhook.test.ts",
      "test/service/sms-requests.test.ts",
    ]);
    expect(files("Enforce quiet hours")).toEqual(["test/service/sms-requests.test.ts"]);
  }
  for (const check of localChecks) {
    for (const file of check.files) expect(statSync(file).isFile(), file).toBe(true);
    for (const task of check.tasks) {
      expect(
        matrix.some(
          (row) =>
            row.id === check.id &&
            row.task === task &&
            row.stage === (check.stage ?? "") &&
            row.localScope === check.scope,
        ),
        task,
      ).toBe(true);
    }
  }
});
