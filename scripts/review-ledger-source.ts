import { createHash } from "node:crypto";
import { splitCsv } from "../apps/admin/src/studio/views/importing/parts.ts";
import { parseImportedContent } from "../src/domain/content.ts";
import {
  normalizeJudgemeRecord,
  normalizeOkendoRecord,
  normalizeYotpoRecord,
} from "../src/domain/csv-vendors.ts";
import { importLanguage } from "../src/domain/import-key.ts";
import { heldBackAs } from "../src/domain/publication.ts";
import { validFollowUpTags } from "../src/domain/review-follow-up.ts";
import { streamCsvRecords } from "../src/domain/streaming-import.ts";
import { isUuid } from "../src/domain/uuid.ts";
import { compareReviewExports, parseExportReceipt } from "./compare-review-exports.ts";

const normalizers = {
  yotpo: normalizeYotpoRecord,
  judgeme: normalizeJudgemeRecord,
  okendo: normalizeOkendoRecord,
};
type Vendor = keyof typeof normalizers;
export interface LedgerScope {
  tenantId: string;
  lifecycleGeneration: string;
  host: "shopify" | "commerce";
  store: string;
  account: string;
  vendor: Vendor;
  delivery: "whole" | "studio";
  baselineReceiptSha256: string;
  finalReceiptSha256: string;
  comparisonSha256: string;
}
export interface ExportFile {
  receipt: Uint8Array;
  csv: Uint8Array;
}

export function check(value: unknown): asserts value {
  if (!value) throw new Error("Invalid or unsupported reconciliation evidence");
}
function sha(input: string | Uint8Array) {
  return createHash("sha256").update(input).digest("hex");
}

// Only a merchant's explicit annotation describes private follow-up tags.
// Undefined means unspecified, null means invalid, and [] asserts no tags.
function privateTagDigest(value: string | undefined) {
  if (!value) return undefined;
  // Even 12 fully escaped 32-unit tags fit comfortably inside 4 KiB.
  if (Buffer.byteLength(value, "utf8") > 4096) return null;
  let tags: unknown;
  try {
    tags = JSON.parse(value);
  } catch {
    return null;
  }
  if (!validFollowUpTags(tags)) return null;
  // Match PostgreSQL's UTF-8 C collation, including non-BMP letters.
  tags.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return sha(JSON.stringify(tags));
}

const byteLimit = 20 * 1024 * 1024;
function read(input: ExportFile, receiptDigest: string, scope: LedgerScope) {
  check(
    input.receipt instanceof Uint8Array &&
      input.receipt.byteLength <= 4096 &&
      input.csv instanceof Uint8Array &&
      input.csv.byteLength <= byteLimit,
  );
  const receipt = Buffer.from(input.receipt);
  check(sha(receipt) === receiptDigest);
  const info = parseExportReceipt(receipt);
  check(
    info.vendor === scope.vendor &&
      info.account === scope.account &&
      info.host === scope.host &&
      info.store === scope.store,
  );
  return { info, csv: Buffer.from(input.csv) };
}

export type Batch = {
  hash: string;
  /** Optional alternate batch hash (for example fileId-scoped Studio multipart batches). */
  altHash?: string;
  offset: number;
  rows: number;
  of: number;
  multipart: boolean;
};
function parts(scope: LedgerScope, bytes: Buffer, rows: number): Batch[] {
  // Whole and legacy parts key on SHA256(format + ":" + SHA256(payload)).
  // File-scoped Studio multipart parts key on SHA256(format + ":file:" + fileId + ":" + offset + ":" + rows + ":" + of + ":" + SHA256(payload)).
  const format = scope.vendor + "_csv";
  const hash = (payload: string | Uint8Array) => sha(format + ":" + sha(payload));
  if (scope.delivery === "whole")
    return [{ hash: hash(bytes), offset: 0, of: rows, rows, multipart: false }];
  const rawFileId = sha(bytes);
  // Studio's File.text() strips a leading UTF-8 BOM before repeating headers.
  const requests = splitCsv(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  check(requests.reduce((n, part) => n + part.rows, 0) === rows);
  return requests.map((p) => ({
    hash: hash(p.payload),
    ...(p.part
      ? {
          altHash: sha(
            `${format}:file:${rawFileId}:${p.part.offset}:${p.part.rows}:${p.part.of}:${sha(p.payload)}`,
          ),
        }
      : {}),
    offset: p.part?.offset ?? 0,
    rows: p.rows,
    of: rows,
    multipart: !!p.part,
  }));
}

type Comparison = NonNullable<
  Awaited<ReturnType<typeof compareReviewExports>>["ledger"]
>["rows"][number];
export type SourceRow = {
  pair: Comparison;
  published: boolean;
  hold: string | null;
  comparable: boolean;
  content: string | null;
  subject: string | null;
  rating: number | null;
  time: number;
  language: string | null;
  unresolvedLanguage: boolean;
  privateTagDigest: string | null | undefined;
  reply: { digest: string; shown: boolean; time: number | null } | null;
};

async function index(
  vendor: Vendor,
  csv: Buffer,
  pairs: Map<number, Comparison>,
  rows: Map<string, SourceRow>,
) {
  if (!pairs.size) return;
  for await (const { rowIndex, record } of streamCsvRecords([csv], {
    source: `import_${vendor}`,
    strictColumns: true,
    maxTotalBytes: byteLimit,
  })) {
    const pair = pairs.get(rowIndex + 1);
    if (!pair) continue;
    const row = normalizers[vendor](record);
    // Sparse deletion labels are valid comparison inputs but may have no
    // importable content. The comparator already checked conflicting aliases.
    const id =
      vendor === "yotpo"
        ? record.review_id
        : vendor === "judgeme"
          ? record.id
          : record.reviewid || record.id;
    check(id);
    const key = sha(id);
    check(!rows.has(key));
    const parsed = row && parseImportedContent(row);
    const product = row?.subjectKind === "store" ? "" : row?.productId;
    const comparable = !!(
      parsed?.ok &&
      product != null &&
      !row?.scoreConflict &&
      !row?.variantConflict &&
      !row?.productConflict
    );
    const reply = row?.replyBody?.trim();
    rows.set(key, {
      pair,
      published:
        row?.sourceStatus === "published" &&
        !(pair.after === null ? pair.beforeIssues : pair.afterIssues)?.includes("deletionLabel"),
      hold: row ? heldBackAs(row.sourceStatus) : null,
      comparable,
      content: parsed?.ok ? sha(parsed.value.body + "\0" + (parsed.value.title ?? "")) : null,
      subject: product == null ? null : sha(product + "\0" + (row?.variantId ?? "")),
      rating: row?.rating ?? null,
      time: row?.submittedAt.getTime() ?? 0,
      ...importLanguage(record),
      privateTagDigest: privateTagDigest(record.archway_private_tags_json),
      reply:
        row && reply
          ? {
              digest: sha(reply),
              shown: row.replyIsPublic === true,
              time: row.replyDate?.getTime() ?? null,
            }
          : null,
    });
  }
}

export async function checkedLedger(scope: LedgerScope, baseline: ExportFile, final: ExportFile) {
  check(
    typeof scope.tenantId === "string" &&
      isUuid(scope.tenantId) &&
      typeof scope.lifecycleGeneration === "string" &&
      /^[1-9]\d{0,18}$/.test(scope.lifecycleGeneration) &&
      (scope.delivery === "studio" || scope.delivery === "whole"),
  );
  const first = read(baseline, scope.baselineReceiptSha256, scope);
  const last = read(final, scope.finalReceiptSha256, scope);
  const report = await compareReviewExports(first.info, [first.csv], last.info, [last.csv], {
    ledger: true,
  });
  // Regenerate the exact --ledger output. A new pairing, a changed issue flag
  // or even different file bytes cannot reuse an approved comparison.
  check(report.ledger && sha(JSON.stringify(report) + "\n") === scope.comparisonSha256);
  const before = new Map<number, Comparison>(),
    after = new Map<number, Comparison>();
  for (const pair of report.ledger.rows) {
    if (pair.after !== null) after.set(pair.after, pair);
    else if (pair.before !== null) before.set(pair.before, pair);
  }
  const rows = new Map<string, SourceRow>();
  await index(scope.vendor, first.csv, before, rows);
  await index(scope.vendor, last.csv, after, rows);
  check(rows.size === report.ledger.rows.length);
  return {
    rows,
    baseline: parts(scope, first.csv, report.baselineRows),
    final: parts(scope, last.csv, report.finalRows),
    source: {
      ...(report.submissionOverlap && { submissionOverlap: report.submissionOverlap }),
      baselineRows: report.baselineRows,
      finalRows: report.finalRows,
      unchanged: report.unchanged,
      changed: report.changed,
      onlyInBaseline: report.onlyInBaseline,
      onlyInFinal: report.onlyInFinal,
      unresolvedRows: report.unresolvedRows,
      ...(report.emailOnlyRows && { emailOnlyRows: report.emailOnlyRows }),
      ...(report.emailOnlyConflictRows && { emailOnlyConflictRows: report.emailOnlyConflictRows }),
      publishedToHeld: report.publishedToHeld,
      heldToPublished: report.heldToPublished,
      deletionLabels: report.deletionLabels,
    },
  };
}
