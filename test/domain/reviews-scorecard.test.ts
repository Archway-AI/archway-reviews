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
    vendorReference?: { entitlement: string; family: string };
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
  expect(dimensions).toHaveLength(22);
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
    expect(files("Filter by variant")?.includes("test/domain/theme-widget-i18n.test.ts")).toBe(
      shopify,
    );
    expect(
      files("Resolve conflicting visibility")?.includes("test/service/held-back-imports.test.ts"),
    ).toBe(vendor === "Yotpo" && shopify);
    expect(files("Withdraw restricted replies")).toContain(
      "test/service/migration-cutover.test.ts",
    );
    expect(files("Inspect variant evidence")).toContain("scripts/check-fit-variants.mjs");
    expect(files("Export the same cohort")).toContain("test/store/request-cohort.test.ts");
    expect(files("Use hosted fallback")).toContain("test/api/hosted-review-form.test.ts");
    expect(files("Skip a writing prompt")).toContain("scripts/verify-request-form.mjs");
    expect(files("Retain original opinion")).toContain("test/api/w2a-hosted-form-i18n.test.ts");
    expect(files("Add media later")).toEqual([]);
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
    expect(files("Check boundary dates")).toEqual(
      vendor === "Judge.me" ? ["test/service/judgeme-split-rehearsal.test.ts"] : [],
    );
    expect(files("Read right to left")).toContain(
      "packages/reviews-widgets/scripts/verify-carousel.mjs",
    );
    expect(files("Transfer opt-outs")).toEqual(["test/api/opt-out-import.test.ts"]);
    expect(files("Show variant questions")).toContain("scripts/check-question-targets.mjs");
    expect(files("Show category questions")).toEqual([]);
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
    expect(files("Stop on completion")).toContain("test/service/request-early-receipt.test.ts");
    expect(files("Pin and reorder")).toContain("scripts/check-studio-inbox.mjs");
    expect(files("Set a default")).toContain("apps/admin/test/review-migration.test.tsx");
    expect(files("Cancel an order")).toEqual(
      shopify ? ["test/service/r4-c-request-fencing.test.ts"] : [],
    );
    expect(files("Opt out of SMS")).toEqual(
      shopify
        ? ["test/runtime/sms-twilio-webhook.test.ts", "test/service/sms-requests.test.ts"]
        : [],
    );
    expect(files("Enforce quiet hours")).toEqual(
      shopify ? ["test/service/sms-requests.test.ts"] : [],
    );
  }
  for (const check of localChecks) {
    for (const file of check.files) expect(statSync(file).isFile(), file).toBe(true);
    for (const task of check.tasks) {
      expect(
        matrix.some(
          (row) => row.id === check.id && row.task === task && row.localScope === check.scope,
        ),
        task,
      ).toBe(true);
    }
  }
});
