/** Read-only operator preflight. Inputs are local. No tenant writes or external calls. */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { isRecord } from "../src/domain/policy.ts";
import { fieldCount, readBounded, writeReport } from "./migration-files.ts";
import {
  explicitImportStatus,
  importMapping,
  replyPermission,
  normalizeYotpoRecord,
  normalizeJudgemeRecord,
  normalizeOkendoRecord,
} from "../src/domain/csv-vendors.ts";
import { isSafeKey } from "../src/domain/safe-key.ts";
import { parseStrictIsoTimestamp } from "../src/domain/strict-iso-timestamp.ts";
import { streamCsvRecords } from "../src/domain/streaming-import.ts";

export type Bytes = Iterable<Uint8Array> | AsyncIterable<Uint8Array>;
const maxRows = 150_000;
const maxBytes = 128 * 1024 * 1024;
function requireInput(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}
function timestamp(text: unknown) {
  requireInput(
    typeof text === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(text),
    "Expected UTC seconds",
  );
  const ms = Date.parse(text);
  requireInput(
    Number.isFinite(ms) && new Date(ms).toISOString() === text.slice(0, -1) + ".000Z",
    "Invalid date",
  );
  return ms;
}
const vendors = {
  yotpo: { name: "Yotpo", normalize: normalizeYotpoRecord },
  judgeme: { name: "Judge.me", normalize: normalizeJudgemeRecord },
  okendo: { name: "Okendo", normalize: normalizeOkendoRecord },
} as const;
type Vendor = keyof typeof vendors;

function receipt(value: unknown, legacyYotpo: boolean) {
  requireInput(
    value !== null && typeof value === "object" && !Array.isArray(value),
    "Expected a receipt",
  );
  const {
    store,
    account,
    host,
    rows,
    from,
    through,
    windowBasis,
    sha256,
    vendor = legacyYotpo ? "yotpo" : undefined,
  } = value as Record<string, unknown>;
  requireInput(
    vendor === "yotpo" || (!legacyYotpo && (vendor === "judgeme" || vendor === "okendo")),
    "Invalid export vendor",
  );
  requireInput(
    windowBasis === undefined || (!legacyYotpo && windowBasis === "submittedAt"),
    "Unknown export window basis",
  );
  requireInput(
    typeof store === "string" &&
      isSafeKey(store) &&
      typeof account === "string" &&
      isSafeKey(account) &&
      (host === "shopify" || host === "commerce"),
    "Invalid scope",
  );
  requireInput(
    typeof rows === "number" && Number.isSafeInteger(rows) && rows > 0 && rows <= maxRows,
    "Invalid independent row count",
  );
  requireInput(typeof sha256 === "string" && /^[a-f0-9]{64}$/.test(sha256), "Invalid file digest");
  return {
    vendor,
    store,
    account,
    host,
    rows,
    windowBasis,
    sha256,
    from: timestamp(from),
    through: timestamp(through),
  } as const;
}

// Unknown flags and contradictions must remain visible even if both exports agree.
function uncertainVisibility(vendor: Vendor, record: Record<string, string>) {
  if (vendor !== "yotpo") {
    if (record.published || record.review_status) return true;
    if (!record.curated) return false;
    return (
      vendor !== "judgeme" ||
      (!!record.status && record.status.toLowerCase() !== record.curated.toLowerCase())
    );
  }
  if (record.curated) return true;
  const { published, status, review_status: reviewStatus } = record;
  if (status && reviewStatus && status.toLowerCase() !== reviewStatus.toLowerCase()) return true;
  if (!published) return false;
  const positive = /^(true|t|yes|y|1)$/i.test(published);
  if (!positive && !/^(false|f|no|n|0)$/i.test(published)) return true;
  if (!status && !reviewStatus) return false;
  const supplied = explicitImportStatus(reviewStatus || status);
  return !supplied || positive !== (supplied === "published");
}

function reviewId(vendor: Vendor, record: Record<string, string>) {
  const id =
    vendor === "yotpo"
      ? record.review_id
      : vendor === "judgeme"
        ? record.id
        : record.reviewid || record.id;
  for (const alias of [record.id, record.reviewid, record.review_id]) {
    requireInput(!alias || alias === id, "Conflicting review IDs");
  }
  return id;
}

type Snapshot = ReturnType<typeof receipt>;
// Only check original submission dates when both receipts explicitly use them.
// Updated-since exports can legitimately include older reviews.
const timeColumns = {
  judgeme: ["review_date", "date"],
  okendo: ["datecreated", "date_created"],
  yotpo: ["review_creation_date", "date", "created_at"],
};
function submissionTime(record: Record<string, string>, expected: Snapshot, issues: string[]) {
  let time: number | undefined;
  for (const column of timeColumns[expected.vendor]) {
    const value = record[column];
    if (!value) continue;
    const instant = parseStrictIsoTimestamp(value)?.getTime();
    if (instant === undefined || instant <= 0) {
      issues.push("invalidSubmission");
      return;
    }
    if (time !== undefined && instant !== time) {
      issues.push("conflictingSubmission");
      return;
    }
    time = instant;
  }
  if (time === undefined) issues.push("missingSubmission");
  else if (time < expected.from || time >= expected.through) issues.push("outsideWindow");
  else return time;
}

async function* readRows(file: Bytes, expected: Snapshot) {
  const digest = createHash("sha256");
  async function* measured() {
    for await (const chunk of file) {
      digest.update(chunk);
      yield chunk;
    }
  }
  const { vendor } = expected;
  const { normalize } = vendors[vendor];
  let count = 0;
  let columns: string[] = [];
  let schema = "";
  let unsupportedDeletionFields: string[] = [];
  for await (const { headers, record } of streamCsvRecords(measured(), {
    source: `import_${vendor}`,
    strictColumns: true,
    maxTotalBytes: maxBytes,
  })) {
    if (!count) {
      columns = Object.keys(record).toSorted();
      unsupportedDeletionFields = columns.filter((key) =>
        /^(?:is_?)?(?:deleted|removed)(?:_?at)?$/.test(key),
      );
      requireInput(
        headers.every((name) => name.length <= 128),
        "Oversized column name",
      );
      schema = createHash("sha256").update(JSON.stringify(headers.toSorted())).digest("hex");
      requireInput(
        !columns.includes("") &&
          (columns.includes("body") || (vendor === "yotpo" && columns.includes("review_content"))),
        "Expected review content column",
      );
    }
    count++;
    requireInput(count <= expected.rows, "Extra rows");
    const id = reviewId(vendor, record);
    requireInput(id && isSafeKey(id), "Expected stable review ID");
    // The CSV reader recognizes status labels, not canonical tombstone fields.
    for (const key of unsupportedDeletionFields) {
      const field = record[key];
      requireInput(!field || /^(false|no|0)$/i.test(field), "Unsupported deletion field");
    }
    const secondary =
      vendor === "yotpo" ? record.review_status : vendor === "judgeme" ? record.curated : undefined;
    const deletionLabel = [secondary, record.status].some((s) =>
      /^(deleted|removed)$/i.test(s ?? ""),
    );
    const normalized = normalize(record);
    // Explicit removal rows can have a cleared body and rating.
    requireInput(
      normalized || (deletionLabel && !record.review_score && !record.rating),
      "Unrecognized row",
    );
    const issues: string[] = [];
    const reply = vendor === "yotpo" ? record.comment_content : record.reply;
    if (normalized?.scoreConflict) issues.push("score");
    if (reply) {
      const permission = replyPermission(vendor, record);
      if (permission === "unconfirmed") issues.push("replyPermission");
      if (permission === "email_only") issues.push("emailOnly");
      if (permission === "email_conflict") issues.push("emailOnlyConflict");
    }
    if (uncertainVisibility(vendor, record) || normalized?.visibilityUnconfirmed)
      issues.push("visibility");
    const mapping = normalized ?? importMapping(`import_${vendor}`, record);
    if (mapping.productConflict) issues.push("product");
    if (mapping.variantConflict) issues.push("variant");
    const submittedAt = expected.windowBasis ? submissionTime(record, expected, issues) : undefined;
    const unresolved = issues.length > 0;
    if (deletionLabel) issues.push("deletionLabel");
    // Manual-review flags are independent of the status the CSV normalizer projects.
    const published = normalized?.sourceStatus === "published" && !deletionLabel;
    // Compare every trimmed field, including information the importer cannot carry.
    const fingerprint = createHash("sha256")
      .update(schema)
      .update(JSON.stringify(columns.map((k) => record[k])))
      .digest("hex");
    // Do not retain substring views of the decoded CSV or any raw IDs in the index.
    const key = createHash("sha256").update(id).digest("hex");
    yield {
      key,
      position: count,
      fingerprint,
      published,
      deletionLabel,
      unresolved,
      submittedAt,
      issues: issues.length ? issues : undefined,
    };
  }
  requireInput(
    count === expected.rows && digest.digest("hex") === expected.sha256,
    "File did not match receipt",
  );
}

type Position = {
  submittedAt: number | undefined;
  position: number;
  fingerprint: string;
  published: boolean;
  issues: string[] | undefined;
};
type Comparison = {
  before: number | null;
  after: number | null;
  reason: "onlyInBaseline" | "onlyInFinal" | "changed" | "unchanged";
  visibility?: "publishedToHeld" | "heldToPublished";
  submissionIssue?: "changedTime" | "missingFromBaseline" | "missingFromFinal";
  beforeIssues?: string[];
  afterIssues?: string[];
};

export async function compareReviewExports(
  firstReceipt: unknown,
  first: Bytes,
  lastReceipt: unknown,
  last: Bytes,
  { legacyYotpo = false, ledger = false }: { legacyYotpo?: boolean; ledger?: boolean } = {},
) {
  const a = receipt(firstReceipt, legacyYotpo);
  const b = receipt(lastReceipt, legacyYotpo);
  requireInput(
    a.vendor === b.vendor &&
      a.store === b.store &&
      a.account === b.account &&
      a.host === b.host &&
      a.windowBasis === b.windowBasis,
    "Different export scopes",
  );
  const overlapHours = (a.through - Math.max(a.from, b.from)) / 3_600_000;
  requireInput(
    b.through > a.through && overlapHours >= 24,
    "Need a later export covering at least the final 24 hours",
  );
  const submissionOverlap = a.windowBasis
    ? { paired: 0, changedTime: 0, missingFromBaseline: 0, missingFromFinal: 0, uncheckedRows: 0 }
    : undefined;
  const baseline = new Map<string, Position>();
  const rows: Comparison[] | undefined = ledger ? [] : undefined;
  let unresolvedRows = 0;
  let emailOnlyRows = 0;
  let emailOnlyConflictRows = 0;
  function countIssues(row: { unresolved: boolean; issues: string[] | undefined }) {
    if (!row.unresolved) return;
    unresolvedRows++;
    if (row.issues?.includes("emailOnly")) emailOnlyRows++;
    if (row.issues?.includes("emailOnlyConflict")) emailOnlyConflictRows++;
  }
  for await (const row of readRows(first, a)) {
    requireInput(!baseline.has(row.key), "Repeated review ID");
    const { position, fingerprint, published, issues, submittedAt } = row;
    baseline.set(row.key, { position, fingerprint, published, issues, submittedAt });
    countIssues(row);
  }
  const seen = new Set<string>();
  const totals = {
    onlyInBaseline: 0,
    onlyInFinal: 0,
    changed: 0,
    unchanged: 0,
    publishedToHeld: 0,
    heldToPublished: 0,
    deletionLabels: 0,
  };
  const examples: { before: number | null; after: number | null; reason: string }[] = [];
  function checkSubmission(prior?: Position, current?: Position): Comparison["submissionIssue"] {
    if (!submissionOverlap) return;
    if (prior && prior.submittedAt === undefined) submissionOverlap.uncheckedRows++;
    if (current && current.submittedAt === undefined) submissionOverlap.uncheckedRows++;
    if (prior && current) {
      if (prior.submittedAt === undefined || current.submittedAt === undefined) return;
      if (prior.submittedAt !== current.submittedAt) return "changedTime";
      submissionOverlap.paired++;
    } else {
      // Only rows within their own window have a time. An unpaired row
      // requires a counterpart only if the other file covers its instant.
      const time = prior?.submittedAt ?? current?.submittedAt;
      const other = prior ? b : a;
      if (time !== undefined && time >= other.from && time < other.through)
        return prior ? "missingFromFinal" : "missingFromBaseline";
    }
  }

  function account(reason: Comparison["reason"], prior?: Position, current?: Position) {
    const before = prior?.position ?? null,
      after = current?.position ?? null;
    totals[reason]++;
    const submissionIssue = checkSubmission(prior, current);
    if (submissionIssue && submissionOverlap) submissionOverlap[submissionIssue]++;
    if (reason !== "unchanged" && examples.length < 25) examples.push({ before, after, reason });
    const visibility =
      prior && current && prior.published !== current.published
        ? prior.published
          ? "publishedToHeld"
          : "heldToPublished"
        : undefined;
    if (visibility) totals[visibility]++;
    rows?.push({
      before,
      after,
      reason,
      ...(visibility ? { visibility } : {}),
      ...(submissionIssue && { submissionIssue }),
      ...(prior?.issues ? { beforeIssues: prior.issues } : {}),
      ...(current?.issues ? { afterIssues: current.issues } : {}),
    });
  }
  for await (const row of readRows(last, b)) {
    requireInput(!seen.has(row.key), "Repeated review ID");
    seen.add(row.key);
    countIssues(row);
    if (row.deletionLabel) totals.deletionLabels++;
    const prior = baseline.get(row.key);
    if (!prior) {
      account("onlyInFinal", undefined, row);
      continue;
    }
    baseline.delete(row.key);
    account(prior.fingerprint === row.fingerprint ? "unchanged" : "changed", prior, row);
  }
  for (const row of baseline.values()) account("onlyInBaseline", row);
  const needsReview = !!(
    totals.changed ||
    totals.onlyInFinal ||
    totals.onlyInBaseline ||
    totals.deletionLabels ||
    unresolvedRows
  );
  return {
    scope: `Declared ${vendors[a.vendor].name} CSV windows and normalized source statuses only`,
    coverageVerified: false,
    overlapHours,
    ...(submissionOverlap && { submissionOverlap }),
    baselineRows: a.rows,
    finalRows: b.rows,
    ...totals,
    unresolvedRows,
    ...(emailOnlyRows && { emailOnlyRows }),
    ...(emailOnlyConflictRows && { emailOnlyConflictRows }),
    needsReview,
    examples,
    ...(rows
      ? {
          ledger: {
            version: 1,
            vendor: a.vendor,
            baselineSha256: a.sha256,
            finalSha256: b.sha256,
            rows,
          },
        }
      : {}),
  };
}

export function parseExportReceipt(bytes: Uint8Array) {
  requireInput(bytes.byteLength <= 4096, "Oversized receipt");
  const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const value: unknown = JSON.parse(json);
  requireInput(isRecord(value), "Invalid receipt");
  const expected =
    (Object.hasOwn(value, "vendor") ? 8 : 7) + (Object.hasOwn(value, "windowBasis") ? 1 : 0);
  requireInput(
    Object.keys(value).length === expected && fieldCount(json) === expected,
    "Ambiguous receipt",
  );
  return value;
}

async function* localFile(path: string) {
  const meta = await stat(path);
  requireInput(meta.isFile() && meta.size <= maxBytes, "Invalid export");
  yield* createReadStream(path);
}
export async function runComparison(legacyYotpo = false) {
  const ledger = !legacyYotpo && process.argv[2] === "--ledger";
  const [firstReceipt, first, lastReceipt, last, ...rest] = process.argv.slice(ledger ? 3 : 2);
  if (!firstReceipt || !first || !lastReceipt || !last || rest.length) {
    console.error(
      `Usage: node scripts/compare-${legacyYotpo ? "yotpo" : "review"}-exports.ts${legacyYotpo ? "" : " [--ledger]"} first.json first.csv final.json final.csv`,
    );
    process.exitCode = 2;
  } else {
    try {
      const report = await compareReviewExports(
        parseExportReceipt(readBounded(firstReceipt, 4096)),
        localFile(first),
        parseExportReceipt(readBounded(lastReceipt, 4096)),
        localFile(last),
        { legacyYotpo, ledger },
      );
      if (report.needsReview) process.exitCode = 1;
      writeReport(report, ledger);
    } catch {
      console.error(
        "Unable to compare. Check receipt scope, UTC overlap, digests, counts, CSV shape and unique review IDs.",
      );
      process.exitCode = 2;
    }
  }
}

if (import.meta.main) await runComparison();
