import { restrictedReplies, saveReplyRestrictions } from "../store/import-reply-restrictions.ts";
import { confirmImportPurchases, importPurchaseEvidence } from "../store/import-evidence.ts";
import {
  confirmPublicReply,
  hasImportDisclosure,
  importReplyPermission,
  importedReplyShown,
  importRowConflict,
  type ImportReplyPermission,
} from "../domain/csv-vendors.ts";
import { detectLanguage } from "../domain/locales.ts";
import {
  MAX_IMPORTED_REPLY_CHARS,
  importableReply,
  unreadRecordReason,
  type ReplyDiscardReason,
} from "../domain/csv-preview-shared.ts";
import { importOutcome } from "../domain/import-status.ts";
import { createHash, randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type pg from "pg";
import {
  bodyHash,
  hasControlChars,
  parseAuthorDisplayName,
  parseImportedContent,
  type ReviewContent,
} from "../domain/content.ts";
import type { Clock } from "../domain/deadline.ts";
import { emailHmac } from "../domain/email.ts";
import { ReviewError } from "../domain/errors.ts";
import {
  csvRecords,
  deriveImportKey,
  importKeyWindow,
  normalizeJudgemeRecord,
  normalizeOkendoRecord,
  normalizePowerReviewsRecord,
  normalizeTrustpilotRecord,
  normalizeYotpoRecord,
  parsePowerReviewsXml,
  productMatchKeys,
  type CsvRecordNormalizer,
  withRecordLanguage,
  type ImportedAttribute,
  type ImportRowChunkStream,
  type ImportSource,
  type NormalizedImportRow,
} from "../domain/import-key.ts";
import {
  normalizeJunipRecord,
  normalizeKlaviyoRecord,
  normalizeLooxRecord,
  normalizeReviewsIoRecord,
} from "../domain/importers-expanded.ts";
import type { Keyring } from "../domain/keyring.ts";
import { cleanProductName, newestProductNames, type NamedProduct } from "../domain/product-name.ts";
import { lintMerchantReply } from "../domain/reply-lint.ts";
import { parseCustomQuestionCreate, questionLimitReason } from "../domain/custom-questions.ts";
import {
  isChoiceList,
  validateReviewAttributes,
  type ReviewAttribute,
} from "../domain/review-attributes.ts";
import {
  heldBackAs,
  placementConflicts,
  placementOf,
  publicationTransition,
  type HeldBackAs,
  type PublicationState,
} from "../domain/publication.ts";
import {
  runScreening,
  screeningTransition,
  type FlagCheck,
  type ScreeningState,
} from "../domain/screening.ts";
import { validateHttpsMediaUrl } from "../domain/ssrf.ts";
import {
  batchByCountAndBytes,
  replayableCsv,
  streamCsvRecords,
} from "../domain/streaming-import.ts";
import { applyStoreRatingSummaryDelta, refreshStoreRatingSummary } from "../store/checkout-cro.ts";
import { requiredRow, withTenantTransaction } from "../store/db.ts";
import { enqueueMany, type EnqueueOutboxInput } from "../store/outbox.ts";
import { saveProductNames } from "../store/product-names.ts";
import {
  countCustomQuestions,
  insertCustomQuestion,
  lockCustomQuestions,
} from "../store/custom-questions.ts";
import { holdBackMany } from "../store/reviews.ts";
import { activePolicy, assertTenantActive } from "../store/tenants.ts";
import {
  batchTombstoneHits,
  lockImportTombstones,
  type BatchTombstoneHits,
} from "../store/tombstones.ts";
import type { ReviewCore } from "./review-core.ts";

const IMPORT_TX_CHUNK_SIZE = 500;
const IMPORT_ROWS_PER_TICK = 100;
const IMPORT_STREAM_CHUNK_BYTES = 4 * 1024 * 1024;
const VERIFY_ORDER_CONCURRENCY = 16;
const MAX_IMPORT_REPORT_DETAILS = 500;
// One distinct restriction per row of the largest supported overlap comparison.
const MAX_STREAM_REPLY_RESTRICTIONS = 150_000;
// Four full 500 × 500 batches of additional reference / variant pairs.
// Ordinary per-slice checks and existing database references remain mandatory.
const MAX_CSV_REPLY_CHECKS = 4 * IMPORT_TX_CHUNK_SIZE ** 2;
const possibleEmailOnly = /email[ _-]?only/i;

export const CSV_IMPORT_FORMATS = {
  judgeme_csv: {
    source: "import_judgeme",
    hashScope: "judgeme",
    normalize: normalizeJudgemeRecord,
  },
  okendo_csv: {
    source: "import_okendo",
    hashScope: "okendo",
    normalize: normalizeOkendoRecord,
  },
  trustpilot_csv: {
    source: "import_trustpilot",
    hashScope: "trustpilot",
    normalize: normalizeTrustpilotRecord,
  },
  yotpo_csv: {
    source: "import_yotpo",
    hashScope: "yotpo",
    normalize: normalizeYotpoRecord,
  },
  powerreviews_csv: {
    source: "import_powerreviews",
    hashScope: "powerreviews",
    normalize: normalizePowerReviewsRecord,
  },
  loox_csv: {
    source: "import_loox",
    hashScope: "loox",
    normalize: normalizeLooxRecord,
  },
  junip_csv: {
    source: "import_junip",
    hashScope: "junip",
    normalize: normalizeJunipRecord,
  },
  klaviyo_csv: {
    source: "import_klaviyo",
    hashScope: "klaviyo",
    normalize: normalizeKlaviyoRecord,
  },
  reviewsio_csv: {
    source: "import_reviewsio",
    hashScope: "reviewsio",
    normalize: normalizeReviewsIoRecord,
  },
} as const satisfies Record<
  string,
  {
    readonly source: ImportSource;
    readonly hashScope: string;
    readonly normalize: CsvRecordNormalizer;
  }
>;
export type CsvImportFormat = keyof typeof CSV_IMPORT_FORMATS;

/** The format's record reader, with the reply confirmation a person gave. */
function csvNormalizer(format: CsvImportFormat, options?: ImportOptions): CsvRecordNormalizer {
  const { normalize } = CSV_IMPORT_FORMATS[format];
  return options?.confirmPublicReplies
    ? (record) => confirmPublicReply(normalize(record), record)
    : normalize;
}

function csvBatchHash(format: CsvImportFormat, fileSha256: string, part?: ImportPart): string {
  return part?.fileId
    ? sha256Hex(
        `${format}:file:${part.fileId}:${part.offset}:${part.rows}:${part.of}:${fileSha256}`,
      )
    : sha256Hex(`${format}:${fileSha256}`);
}

/**
 * The hashes of a CSV export held as text, in the shape `importCsvStream` takes. `fileHash` is the
 * SHA-256 of the text. `legacyFileHashes` holds the batch hash that whole-file imports stored
 * before they shared one hash with the stream, so a file imported then is still refused.
 */
export function csvImportHashes(
  format: CsvImportFormat,
  csvText: string,
): { readonly fileHash: string; readonly legacyFileHashes: readonly string[] } {
  return {
    fileHash: sha256Hex(csvText),
    legacyFileHashes: [sha256Hex(`${CSV_IMPORT_FORMATS[format].hashScope}:${csvText}`)],
  };
}

function validReplyText(reply: string): boolean {
  return reply.length <= MAX_IMPORTED_REPLY_CHARS && !hasControlChars(reply, true);
}

export interface CsvStreamImportInput {
  readonly source: CsvImportFormat;
  readonly chunks: AsyncIterable<Uint8Array | string> | Iterable<Uint8Array | string>;
  /**
   * Hex SHA-256 of the whole export, computed by the caller. Re-sending it is refused, whether
   * the file went in before as a stream or whole.
   */
  readonly fileHash: string;
  /** Earlier batch hashes of the same export, from `csvImportHashes`. Each is refused too. */
  readonly legacyFileHashes?: readonly string[];
  /** Records parsed per batch, 1 to 500. Only one batch of records is held at a time. */
  readonly batchSize?: number;
  readonly part?: ImportPart | undefined;
  /** See `ImportOptions`. The admin API forwards `confirmPublicReplies` from the request body. */
  readonly confirmPublicReplies?: boolean;
}

export interface ImportOptions {
  /**
   * A person confirmed that the old app showed its replies. Native Judge.me and Okendo exports
   * name no reply permission, so without this their replies import as private. A permission
   * column that is not public, an email-only mark or a saved restriction still keeps one private.
   */
  readonly confirmPublicReplies?: boolean;
}

/** What an export names a product by. */
export interface ProductRef {
  readonly productId: string | null;
  readonly handle: string | null;
  readonly sku: string | null;
}

/** A product the store's catalog knows. */
export interface ResolvedProductRef {
  readonly productId: string;
  readonly productTitle: string | null;
  readonly productUrl: string | null;
}

export interface ImportReport {
  readonly batchId: string;
  readonly source: ImportSource;
  readonly counts: {
    readonly total: number;
    readonly created: number;
    readonly publishedOnImport: number;
    readonly queuedForModeration: number;
    readonly merged: number;
    readonly remoderationOpened: number;
    readonly tombstoneSkipped: number;
    readonly unmapped: number;
    /** Merged rows that share a review with a different ID from the same source. */
    readonly conflicts: number;
    /**
     * Usable picture links in the file. This run copies none, `ImportPictures` does that after it.
     * Absent in older batches.
     */
    readonly mediaNotImported?: number;
  };
  readonly unmapped: readonly { readonly rowIndex: number; readonly reason: string }[];
  readonly conflicts: readonly { readonly rowIndex: number; readonly reason: string }[];
  readonly rejectedMediaUrls: readonly string[];
}

/** Stars are counts of published reviews by rating, one star first, across the store. */
type StarCounts = readonly [number, number, number, number, number];

export interface ReconciliationReport {
  readonly sourceRows: number;
  /** Rows that created or matched a review. */
  readonly acceptedRows: number;
  readonly created: number;
  readonly merged: number;
  /** Rows that matched a review an earlier row of this run created. */
  readonly duplicates: number;
  readonly remoderationOpened: number;
  /** New reviews by where they landed. */
  readonly published: number;
  readonly pending: number;
  readonly held: number;
  readonly starsBefore: StarCounts;
  readonly starsAfter: StarCounts;
  /** New reviews the old app marked verified, confirmed against an order, and not confirmed. */
  readonly verifiedClaimed: number;
  readonly verifiedConfirmed: number;
  readonly verifiedUnmatched: number;
  /** Replies this run stored, by whether the storefront shows them. */
  readonly repliesPublic: number;
  readonly repliesPrivate: number;
  readonly repliesDiscarded: {
    readonly total: number;
    readonly rows: readonly { readonly rowIndex: number; readonly reason: ReplyDiscardReason }[];
  };
  /** Picture and video links in the file. This run copies none of them. */
  readonly mediaLinksFound: number;
  /** New reviews with an incentive or affiliation disclosure that import kept offline. */
  readonly disclosuresHeld: number;
  readonly unmappedCount: number;
  /**
   * Rows refused: unreadable, or matched to a review of another product. The run's `unmapped`.
   * Absent in reports stored before round 7.
   */
  readonly rejected?: number;
  /** Rows left out because their review was erased. The run's `tombstoneSkipped`. Absent before round 7. */
  readonly skipped?: number;
}

/** What an import run reports: the `ImportReport` plus two counts the Studio does not read yet. */
export interface ImportRunReport extends ImportReport {
  readonly counts: ImportReport["counts"] & {
    /**
     * Re-moderation items this run opened or replaced for reviews whose status, rating, text or
     * reply changed in an overlapping export. The same as `remoderationOpened`.
     */
    readonly conflictsOpened: number;
    /** Video links in the file. Videos are not copied. */
    readonly videosNotImported: number;
    /** Old replies left out because today's rules refuse them. Their reviews came in. */
    readonly repliesDropped: number;
  }; /** The run's before and after, for a person to check and download. The admin API returns it. */
  readonly reconciliationReport: ReconciliationReport;
}

export interface ImportPicturesReport {
  /** The row to go on from, or null once every row was looked at. */
  readonly next: number | null;
  readonly added: number;
  /** The other app's server answered, and said no. */
  readonly refused: number;
  /** Source visibility withheld the row from a published review. */
  readonly withheldRows?: number;
  /** Existing counts met the request or reached the cap. Individual files were not checked. */
  readonly unverifiedRows?: number;
  /** Gone, broken, too large, no longer attachable, or more than a review holds. */
  readonly failed: number;
}

/** Where one request belongs in a longer file. Counted in records below the header. */
export interface ImportPart {
  readonly offset: number;
  readonly rows: number;
  /** Records in the whole file. */
  readonly of: number;
  /**
   * Hex SHA-256 of the whole original file. Present on multipart uploads from Studio so parts
   * from competing same-length files never cross-merge and >50-part files retrieve completely.
   */
  readonly fileId?: string;
}

/** One import a person ran, as kept in `import_batch`. Counts exist only once it completed. */
export interface ImportHistoryEntry {
  readonly batchId: string;
  readonly source: Exclude<ImportSource, "shop_app">;
  readonly status: "running" | "failed" | "completed";
  readonly counts: ImportReport["counts"] | null;
  /** Absent for a file that came in one piece. */
  readonly part?: ImportPart | null;
  readonly startedAt: Date;
  readonly finishedAt: Date | null;
}

/** An import history entry with its stored report. The Studio client checks only the entry. */
export interface ImportHistoryRecord extends ImportHistoryEntry {
  /** The batch's file hash, so a resumed multipart upload can match the parts already done. */
  readonly fileHash: string;
  /**
   * The reconciliation report the run returned, as stored when it completed, so a person can
   * download it again later. Null while running, after a failure, and for runs before 0076.
   */
  readonly reconciliationReport: ReconciliationReport | null;
}

const IMPORT_HISTORY_LIMIT = 50;
const IMPORT_FILE_PARTS_LIMIT = 500;
const IMPORT_HISTORY_MAX_ROWS = 1_000;
const IMPORT_FILE_ID_HEX = /^[0-9a-f]{64}$/;
/** A run this old lost its server, so the same file may be tried again. */
const IMPORT_ABANDONED_MS = 15 * 60_000;

/** One imported row's purchase claim, checked against the host's orders. */
export interface OrderMatchClaim {
  readonly productId: string;
  /** The review date. The order must have been fulfilled by then. */
  readonly writtenAt: Date;
  /** The order the row names, if any. Then only that order counts. */
  readonly orderId: string | null;
}

export interface ImportServiceDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly keyring: Keyring;
  readonly core: Pick<ReviewCore, "tombstoneHits">;
  /** Resolves an imported product identifier / handle / SKU to the tenant's canonical `productId`, or `null` if unmapped. */
  readonly resolveProductId: (row: {
    readonly productId: string | null;
    readonly handle: string | null;
    readonly sku: string | null;
  }) => string | null;
  /**
   * Optional host order lookup for re-verifying imported purchase claims (§7.2). Called once per
   * address with that address's dated claims that no stored order answers. Answers each claim by
   * position, or one boolean for all of them.
   */
  readonly verifyOrderMatch?: (input: {
    readonly tenantId: string;
    readonly email: string;
    readonly claims: readonly OrderMatchClaim[];
  }) => Promise<boolean | readonly boolean[]>;
  /** Retained key IDs (for checking erasure tombstones & matches across key rotations). */
  readonly retainedKeyIds?: (tenantId: string) => readonly string[];
  /**
   * Looks products up in the store's catalog, one call per slice of rows. Answers by position,
   * null for a product the store lacks. When set, it replaces `resolveProductId`.
   */
  readonly resolveProductRefs?: (
    tenantId: string,
    refs: readonly ProductRef[],
  ) => Promise<readonly (ResolvedProductRef | null)[]>;
}

export interface PreviewRow {
  readonly row: number;
  readonly action: "create" | "hold" | "merge" | "reject" | "skip";
  readonly reason: string;
  readonly productId: string | null;
  readonly sourceVariantId: string | null;
  readonly privateReply: boolean;
  readonly rating: number | null;
}
export interface ImportPreview {
  id: string;
  rows: readonly PreviewRow[];
}
export interface ImportService {
  previewCsv?(
    tenantId: string,
    source: CsvImportFormat,
    payload: string,
    offset?: number,
    options?: ImportOptions,
  ): Promise<ImportPreview>;
  readPreview?(tenantId: string, id: string): Promise<ImportPreview | null>;
  /** The newest imports of this store. Leaves out the Shop app sync, which nobody starts by hand. */
  listImports(
    tenantId: string,
    options?: { readonly fileId?: string },
  ): Promise<readonly ImportHistoryRecord[]>;
  importJudgemeCsv(
    tenantId: string,
    csvText: string,
    options?: ImportOptions,
  ): Promise<ImportRunReport>;
  importOkendoCsv(
    tenantId: string,
    csvText: string,
    options?: ImportOptions,
  ): Promise<ImportRunReport>;
  importTrustpilotCsv(tenantId: string, csvText: string): Promise<ImportRunReport>;
  importPowerReviewsCsv(tenantId: string, csvText: string): Promise<ImportRunReport>;
  importPowerReviewsXml(tenantId: string, xmlText: string): Promise<ImportRunReport>;
  importYotpoCsv(tenantId: string, csvText: string): Promise<ImportRunReport>;
  importLooxCsv(tenantId: string, csvText: string): Promise<ImportRunReport>;
  importJunipCsv(tenantId: string, csvText: string): Promise<ImportRunReport>;
  importKlaviyoCsv(tenantId: string, csvText: string): Promise<ImportRunReport>;
  importReviewsIoCsv(tenantId: string, csvText: string): Promise<ImportRunReport>;
  /** Parses a CSV export incrementally from `chunks`. */
  importCsvStream(tenantId: string, input: CsvStreamImportInput): Promise<ImportRunReport>;
  importNormalizedRows(
    tenantId: string,
    input: {
      readonly source: ImportSource;
      readonly fileHash: string;
      readonly rows: readonly NormalizedImportRow[];
      readonly existingRefMode?: ExistingRefMode;
    },
  ): Promise<ImportRunReport>;
  /**
   * Streams bounded chunks of normalized rows through the same idempotent, tombstone-aware,
   * rating-blind pipeline without requiring the full export to be materialized at once.
   */
  importNormalizedStream(
    tenantId: string,
    input: {
      readonly source: ImportSource;
      readonly fileHash: string;
      readonly chunks: ImportRowChunkStream;
      readonly existingRefMode?: ExistingRefMode;
    },
  ): Promise<ImportRunReport>;
}

/**
 * The default, `remoderate`, fills a missing reply and opens a moderation item if the
 * publication states disagree. `noop` skips both steps but can fill a missing order ID.
 */
export type ExistingRefMode = "remoderate" | "noop";

function catalogKey(value: string | null | undefined) {
  return value && /^[a-z0-9_:/.-]{1,160}$/i.test(value) ? value : null;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function productHashKey(productId: string | null, hash: string): string {
  return `${productId === null ? "\x01null" : `\x02${productId}`}\0${hash}`;
}

/** What tells one imported review from another. `index` stands in for a writer without a name. */
export function importKeyInput(
  row: Pick<NormalizedImportRow, "authorEmail" | "authorName" | "submittedAt"> &
    Partial<Pick<NormalizedImportRow, "source" | "sourceId" | "ratingOnly">>,
  productId: string | null,
  body: string,
  index: number,
) {
  return {
    // Empty bodies provide no evidence of a cross-vendor match. Never collapse
    // a buyer's distinct star-only ratings just because they came on the same day.
    emailOrName:
      row.ratingOnly && row.sourceId
        ? "rating:" + sha256Hex(JSON.stringify([row.source, row.sourceId]))
        : row.authorEmail?.trim() || row.authorName?.trim() || `anon-${index}`,
    productMatchKey: productId ?? "store",
    submittedAt: row.submittedAt,
    body,
  };
}

// A scope belongs to one canonical review and reply digest. All accepted
// references can identify it, but only the same text can supply a variant.
interface ReplyScope {
  readonly aliases: ReadonlySet<string>;
  readonly variants: ReadonlySet<string | null>;
  readonly checks: number;
}

interface CsvReplyGuard {
  // A future score conflict can withhold an insert, but only its own
  // transaction may save a durable restriction for the rejected source.
  readonly scoreHolds: Set<number>;
  hasPrivateScoreConflict?: boolean;
  readonly scopes: Map<number, ReplyScope>;
  readonly inserted: Set<string>;
  checks: number;
  plan?: () => Promise<void>;
  /** Source CSV records rejected during normalization before reaching `processSlice`. */
  unreadCount: number;
  readonly unreadRows: { readonly rowIndex: number; readonly reason: string }[];
}

function csvReplyGuard(): CsvReplyGuard {
  return {
    scopes: new Map(),
    inserted: new Set(),
    scoreHolds: new Set(),
    checks: 0,
    unreadCount: 0,
    unreadRows: [],
  };
}

function countReplyChecks(current: number, additional: number) {
  if (current + additional > MAX_CSV_REPLY_CHECKS)
    throw new ReviewError("invalid_content", {
      reason: "too_many_reply_permission_checks",
      limit: MAX_CSV_REPLY_CHECKS,
      action:
        "Reconcile duplicate review IDs and reply variants before retrying. Keep aliases for each review together.",
    });
  return current + additional;
}

interface PreparedRow {
  readonly index: number;
  readonly row: NormalizedImportRow;
  readonly parsedContent: ReviewContent;
  readonly resolvedProductId: string | null;
  readonly bodySha256: string;
  readonly importKey: string;
  readonly keyCandidates: readonly string[];
  verifiedOrder: boolean;
}

/** The catalog's current title outranks the name an old record carried. */
function namedProducts(
  { row, resolvedProductId: productId }: PreparedRow,
  catalog: SliceCatalog,
  now: Date,
): NamedProduct[] {
  if (!productId) return [];
  const known = catalog.product(productId);
  if (known) return [{ productId, ...known, namedAt: now }];
  const name = row.productName;
  return name ? [{ productId, name, namedAt: row.submittedAt }] : [];
}

/** A row's purchase claim, for checking against stored orders. An undated row abstains. */
function purchaseClaim(prep: PreparedRow) {
  return {
    item: prep,
    productId: prep.resolvedProductId,
    email: prep.row.authorEmail,
    orderId: prep.row.orderId,
    writtenAt: prep.row.submittedAt.getTime() > 0 ? prep.row.submittedAt.toISOString() : null,
  };
}

/** How one slice of rows finds its products. */
interface SliceCatalog {
  resolve(ref: ProductRef): string | null;
  /** The catalog's name and storefront URL for a product it found. */
  product(productId: string): { name: string; productUrl: string | null } | null;
}

const productRefKey = (ref: ProductRef) => JSON.stringify([ref.productId, ref.handle, ref.sku]);

function productRef(row: NormalizedImportRow): ProductRef {
  return { productId: row.productId, handle: row.productHandle, sku: row.sku };
}

/** One catalog call for the slice's distinct product references. */
export async function sliceCatalog(
  deps: Pick<ImportServiceDeps, "resolveProductId" | "resolveProductRefs">,
  tenantId: string,
  rows: readonly NormalizedImportRow[],
): Promise<SliceCatalog> {
  const lookup = deps.resolveProductRefs;
  if (!lookup) return { resolve: deps.resolveProductId, product: () => null };
  const refs = new Map<string, ProductRef>();
  for (const row of rows) {
    if (row.subjectKind !== "product") continue;
    const ref = productRef(row);
    refs.set(productRefKey(ref), ref);
  }
  const asked = [...refs.values()];
  const answers = asked.length ? await lookup(tenantId, asked) : [];
  if (answers.length !== asked.length)
    throw new Error("resolveProductRefs must answer every reference, in order");
  const found = new Map(asked.map((ref, i) => [productRefKey(ref), answers[i] ?? null]));
  const products = new Map<string, { name: string; productUrl: string | null }>();
  for (const answer of answers) {
    const name = cleanProductName(answer?.productTitle);
    if (answer && name) products.set(answer.productId, { name, productUrl: answer.productUrl });
  }
  return {
    resolve: (ref) => found.get(productRefKey(ref))?.productId ?? null,
    product: (productId) => products.get(productId) ?? null,
  };
}

interface MatchedReview {
  readonly variantId: string | null;
  readonly id: string;
  readonly state: string;
  readonly productId: string | null;
}

interface NewRowPlan {
  readonly prep: PreparedRow;
  readonly reviewId: string;
  readonly state: PublicationState;
  readonly publishedRevision: number | null;
  readonly publishedRating: number | null;
  readonly publishedAt: Date | null;
  readonly submittedAt: Date;
  readonly authorEmailHmac: string | null;
  readonly authorEmailKeyId: string | null;
}

function prepareImportRow(
  deps: ImportServiceDeps,
  tenantId: string,
  retainedKeys: readonly string[],
  sliceRow: NormalizedImportRow,
  i: number,
  catalog: SliceCatalog,
):
  | PreparedRow
  | "invalid_content"
  | "product_unmatched"
  | NonNullable<ReturnType<typeof importRowConflict>> {
  const { keyring } = deps;
  const conflict = importRowConflict(sliceRow);
  if (conflict) return conflict;
  const parsedContent = parseImportedContent(sliceRow);
  const parsedName = parseAuthorDisplayName(sliceRow.authorName);
  if (!parsedContent.ok || !parsedName.ok) {
    return "invalid_content";
  }
  // An old reply that today's rules refuse is left behind. The review still comes in.
  const reply = importableReply(sliceRow.replyBody);
  const replyBody = reply.kind === "ready" ? reply.body : null;
  const row: NormalizedImportRow = { ...sliceRow, authorName: parsedName.value, replyBody };
  let resolvedProductId: string | null = null;
  if (row.subjectKind === "product") {
    resolvedProductId = catalog.resolve(productRef(row));
    if (!resolvedProductId) {
      return "product_unmatched";
    }
  }
  const bodySha256 = bodyHash(parsedContent.value.body);
  const keyInput = importKeyInput(row, resolvedProductId, parsedContent.value.body, i);
  const { importKey } = deriveImportKey(keyring, tenantId, keyInput, { bodySha256 });
  const keyCandidates = productMatchKeys(row.source, keyInput.productMatchKey).flatMap((key) =>
    importKeyWindow(keyring, tenantId, { ...keyInput, productMatchKey: key }, retainedKeys, {
      bodySha256,
    }),
  );
  return {
    row,
    parsedContent: parsedContent.value,
    resolvedProductId,
    bodySha256,
    importKey,
    keyCandidates,
    index: i,
    verifiedOrder: false,
  };
}

type MatchInput = Pick<PreparedRow, "row" | "resolvedProductId" | "keyCandidates"> & {
  readonly index?: number;
};

// A rejected score or a legacy reply blocked by newer rules can withdraw
// an exact import. Neither can supply new content, evidence or an identity.
function privateReplyVeto(
  catalog: SliceCatalog,
  row: NormalizedImportRow,
  reason: string,
): MatchInput | null {
  if (reason !== "score_conflict" && reason !== "invalid_content") return null;
  const replyBody = row.replyBody?.trim();
  if (
    !row.sourceId ||
    !replyBody ||
    row.replyIsPublic ||
    row.productConflict ||
    row.variantConflict ||
    !validReplyText(replyBody) ||
    (reason === "invalid_content" && lintMerchantReply(replyBody).clean)
  )
    return null;
  const resolvedProductId = row.subjectKind === "product" ? catalog.resolve(productRef(row)) : null;
  if (row.subjectKind === "product" && !resolvedProductId) return null;
  return { row: { ...row, replyBody }, resolvedProductId, keyCandidates: [] };
}

function matchesVeto(prep: MatchInput, match: MatchedReview) {
  return match.state !== "erased" && mappingConflict(prep, match) === null;
}

// A restriction on a variant cannot supply that variant to a different reply.
function scopedWithoutVariant(row: NormalizedImportRow, match: MatchedReview) {
  return row.replyEmailOnly && row.variantId && !match.variantId;
}

function replyCandidate(prep: MatchInput, match: MatchedReview, guard?: CsvReplyGuard) {
  const scoped = scopedWithoutVariant(prep.row, match);
  return {
    id: match.id,
    source: prep.row.source,
    sourceId: prep.row.sourceId,
    productId: match.productId,
    variantId: scoped ? null : (match.variantId ?? prep.row.variantId ?? null),
    scope:
      prep.index === undefined || guard?.inserted.has(match.id)
        ? undefined
        : guard?.scopes.get(prep.index),
    digest: !scoped && prep.row.replyBody ? sha256Hex(prep.row.replyBody) : null,
  };
}

async function loadImportMatches(
  db: pg.PoolClient,
  tenantId: string,
  live: readonly MatchInput[],
  existingByRef = new Map<string, MatchedReview>(),
  existingByKey = new Map<string, MatchedReview>(),
) {
  const liveRefs: { source: string; sourceId: string }[] = [];
  const liveRefSeen = new Set<string>();
  const liveKeySet = new Set<string>();
  for (const item of live) {
    for (const key of item.keyCandidates) liveKeySet.add(key);
    if (item.row.sourceId) {
      const rk = `${item.row.source}\0${item.row.sourceId}`;
      if (!liveRefSeen.has(rk)) {
        liveRefSeen.add(rk);
        liveRefs.push({ source: item.row.source, sourceId: item.row.sourceId });
      }
    }
  }

  if (liveRefs.length > 0) {
    const byRef = await db.query<{
      source: string;
      sourceId: string;
      id: string;
      state: string;
      productId: string | null;
      variantId: string | null;
    }>(
      // Before the first ANALYZE, joining reviews ahead of the ID filter can scan
      // all of a tenant's references once per existing review, even on a miss.
      `with hits as materialized (
         select ref.review_id, ref.source, ref.source_id
         from review_external_ref ref
         join unnest($2::text[], $3::text[]) as q(source, source_id)
           on ref.source = q.source and ref.source_id = q.source_id
         where ref.tenant_id = $1
       ), matched as materialized (
         select id, state, product_id, variant_id from review
         where tenant_id = $1 and id = any(array(select review_id from hits))
       )
       select h.source, h.source_id as "sourceId", r.id, r.state::text,
              r.product_id as "productId", r.variant_id as "variantId"
       from hits h join matched r on r.id = h.review_id`,
      [tenantId, liveRefs.map((r) => r.source), liveRefs.map((r) => r.sourceId)],
    );
    for (const row of byRef.rows) {
      existingByRef.set(`${row.source}\0${row.sourceId}`, {
        id: row.id,
        state: row.state,
        productId: row.productId,
        variantId: row.variantId,
      });
    }
  }

  const liveKeys = [...liveKeySet];
  if (liveKeys.length > 0) {
    const byKey = await db.query<{
      importKey: string;
      id: string;
      state: string;
      productId: string | null;
      variantId: string | null;
    }>(
      `select import_key as "importKey", id, state::text, product_id as "productId",variant_id as "variantId"
             from review
             where tenant_id = $1 and import_key = any($2::text[])`,
      [tenantId, liveKeys],
    );
    for (const row of byKey.rows) {
      existingByKey.set(row.importKey, {
        id: row.id,
        state: row.state,
        productId: row.productId,
        variantId: row.variantId,
      });
    }
  }

  return { existingByRef, existingByKey };
}
// The first erasure transaction removes the review from circulation. Final
// tombstones are written later, after cache purges and deliveries drain.
function awaitingScrub(
  item: PreparedRow,
  refs: Map<string, MatchedReview>,
  keys: Map<string, MatchedReview>,
) {
  return (
    (item.row.sourceId &&
      refs.get(`${item.row.source}\0${item.row.sourceId}`)?.state === "erased") ||
    item.keyCandidates.some((key) => keys.get(key)?.state === "erased")
  );
}

// Match only the legacy aliases recognized by the import-key lookup. Keep
// the stored product for both erasure and imported reply permissions.
function sameImportProduct(
  source: NormalizedImportRow["source"],
  incoming: string | null,
  stored: string | null,
) {
  return (
    stored === incoming ||
    (stored !== null && incoming !== null && productMatchKeys(source, incoming).includes(stored))
  );
}

function mappingConflict(item: MatchInput, match: MatchedReview) {
  if (!sameImportProduct(item.row.source, item.resolvedProductId, match.productId))
    return "product_conflict";
  if (item.row.variantId && match.variantId && item.row.variantId !== match.variantId)
    return "variant_conflict";
  return null;
}

function matchImportRow(
  item: PreparedRow,
  existingByRef: Map<string, MatchedReview>,
  existingByKey: Map<string, MatchedReview>,
) {
  let matched: MatchedReview | undefined;
  if (item.row.sourceId) {
    matched = existingByRef.get(`${item.row.source}\0${item.row.sourceId}`);
  }
  if (!matched) {
    for (const candidate of item.keyCandidates) {
      matched = existingByKey.get(candidate);
      if (matched) break;
    }
  }
  return matched;
}

/**
 * What a matched review shows now: its state, disclosures, newest reply, and the text and rating
 * of its approved revision. That is the published one when the review has one, so a buyer's edit
 * that waits for moderation or was rejected is never what an export is compared against.
 */
interface LiveReview {
  readonly state: PublicationState;
  readonly heldBackAs: HeldBackAs | null;
  readonly currentRevision: number;
  readonly updatedAt: Date;
  readonly rating: number | null;
  readonly title: string | null;
  readonly body: string | null;
  readonly incentiveDisclosed: boolean;
  readonly incentiveKind: string | null;
  /** The incentive is an offer of this store's own program: its kind outranks the export's. */
  readonly incentiveOffer: boolean;
  readonly affiliation: "none" | "employee" | "affiliated";
  readonly replyId: string | null;
  readonly replyBody: string | null;
  readonly replyEditedAt: Date | null;
  /** True when the live reply was written, edited or emailed by a person rather than an import. */
  readonly replyPreserved: boolean;
  /** Latest moderation decision timestamp on this review, if any. */
  readonly latestDecisionAt: Date | null;
  /** The review's re-moderation items that are not superseded: at most one open, any resolved. */
  readonly items: readonly StoredItem[];
}

/**
 * How an overlapping export's row differs from the review it matched. Null when it does not.
 * The `incoming*` fields are the item's identity: two exports with equal ones are one conflict.
 */
export interface ExportRevisionDiff {
  readonly conflictKind: "status" | "rating" | "content" | "reply" | "multiple";
  readonly statusBefore: string;
  readonly statusAfter: string;
  /** The review's revision the comparison read. Accepting against a later one is refused. */
  readonly expectedReviewRevision: number;
  /** Each incoming value is set only for the part that changed. */
  readonly incomingRating: number | null;
  readonly incomingTitle: string | null;
  readonly incomingBody: string | null;
  readonly incomingReplyBody: string | null;
  readonly incomingReplyPermission: ImportReplyPermission | null;
  /** True only when the import's own rule would show this reply. */
  readonly incomingReplyPublic: boolean | null;
  readonly incomingReplyPostedAt: Date | null;
  /** The reply the incoming one would replace, and its edit mark, as the comparison read them. */
  readonly targetReplyId: string | null;
  readonly targetReplyEditedAt: Date | null;
  /** Set only when the export adds or changes a disclosure. It never removes one. */
  readonly incomingIncentiveDisclosed: boolean | null;
  readonly incomingIncentiveKind: string | null;
  readonly incomingAffiliation: "none" | "employee" | "affiliated" | null;
}

/**
 * Compares a matched review with the export's row. A changed place (published, waiting or held),
 * rating, text, merchant reply, a new disclosure or a different kind of incentive is a conflict a
 * person resolves. The import never applies it itself. A disclosure the export drops is not a
 * conflict: accepting never removes one. See `placementConflicts` for the places.
 */
export function exportRevisionDiff(
  live: LiveReview,
  incoming: Pick<PreparedRow, "row" | "parsedContent">,
  options: { readonly statusOnly?: boolean; readonly replyShown?: boolean } = {},
): ExportRevisionDiff | null {
  const { row, parsedContent } = incoming;
  const compare = options.statusOnly !== true;
  const status = placementConflicts(
    placementOf(live.state, live.heldBackAs),
    importOutcome(row.sourceStatus),
  );
  const rating = compare && live.rating !== parsedContent.rating;
  const content =
    compare &&
    ((live.title ?? "") !== (parsedContent.title ?? "") ||
      (live.body ?? "") !== parsedContent.body);
  const reply =
    compare &&
    !!row.replyBody &&
    live.replyBody !== null &&
    live.replyBody.trim() !== row.replyBody.trim();
  const incentive =
    compare &&
    !!row.incentiveKind &&
    (!live.incentiveDisclosed ||
      (!live.incentiveOffer && live.incentiveKind !== row.incentiveKind));
  const affiliation = compare && !!row.affiliation && row.affiliation !== live.affiliation;
  const disclosure = incentive || affiliation;
  const changed = [
    status && ("status" as const),
    rating && ("rating" as const),
    content && ("content" as const),
    reply && ("reply" as const),
    // The kind check allows no `disclosure`. A disclosure decides whether a review may show.
    disclosure && ("status" as const),
  ].filter((kind) => kind !== false);
  if (changed.length === 0) return null;
  return {
    conflictKind: changed.length > 1 ? "multiple" : changed[0]!,
    statusBefore: live.state,
    statusAfter: row.sourceStatus,
    expectedReviewRevision: live.currentRevision,
    incomingRating: rating ? parsedContent.rating : null,
    incomingTitle: content ? parsedContent.title : null,
    incomingBody: content ? parsedContent.body : null,
    incomingReplyBody: reply ? row.replyBody : null,
    incomingReplyPermission: reply ? importReplyPermission(row) : null,
    incomingReplyPublic: reply ? options.replyShown === true : null,
    incomingReplyPostedAt: reply ? row.replyDate : null,
    targetReplyId: reply ? live.replyId : null,
    targetReplyEditedAt: reply ? live.replyEditedAt : null,
    incomingIncentiveDisclosed: disclosure ? incentive || live.incentiveDisclosed : null,
    incomingIncentiveKind: incentive ? row.incentiveKind! : null,
    incomingAffiliation: disclosure ? (affiliation ? row.affiliation! : live.affiliation) : null,
  };
}

/**
 * The caller holds every review's row lock, and resolving or erasing an item takes that lock
 * first, so the items read with the review cannot change before the import writes.
 */
async function liveReviews(
  db: pg.PoolClient,
  tenantId: string,
  reviewIds: readonly string[],
): Promise<Map<string, LiveReview>> {
  if (reviewIds.length === 0) return new Map();
  const { rows } = await db.query<LiveReview & { id: string }>(
    `select r.id, r.state::text as state, r.held_back_as as "heldBackAs",
       r.current_revision as "currentRevision", r.updated_at as "updatedAt",
       v.rating, v.title, v.body,
       coalesce((r.incentive->>'disclosed')::boolean, false) as "incentiveDisclosed",
       r.incentive->>'kind' as "incentiveKind", r.incentive ? 'offerRef' as "incentiveOffer",
       r.affiliation::text as affiliation,
       p.id as "replyId", p.body as "replyBody", p.edited_at as "replyEditedAt",
       (p.id is not null and not (p.author_id = 'import' and not p.emailed and p.edited_at is null)) as "replyPreserved",
       (select max(d.at) from decision d
        where d.tenant_id = r.tenant_id and d.review_id = r.id) as "latestDecisionAt",
       m.items
     from review r
     join review_revision v on v.tenant_id = r.tenant_id and v.review_id = r.id
       and v.n = coalesce(r.published_revision, r.current_revision)
     left join lateral (
       select id, body, edited_at, author_id, emailed from reply
       where tenant_id = r.tenant_id and review_id = r.id
       order by posted_at desc, id desc limit 1
     ) p on true
     cross join lateral (
       select coalesce(json_agg(json_build_object(
         'id', m.id, 'resolved', m.resolved_at is not null,
         'resolution', m.resolution, 'resolvedAt', m.resolved_at,
         'statusBefore', m.source_status_before,
         'expectedReviewRevision', m.expected_review_revision,
         'targetReplyId', m.target_reply_id,
         'targetReplyEditedAt', m.target_reply_edited_at,
         'conflictKind', m.conflict_kind, 'statusAfter', m.source_status_after,
         'incomingRating', m.incoming_rating, 'incomingTitle', m.incoming_title,
         'incomingBody', m.incoming_body, 'incomingReplyBody', m.incoming_reply_body,
         'incomingReplyPermission', m.incoming_reply_permission,
         'incomingReplyPublic', m.incoming_reply_public,
         'incomingIncentiveDisclosed', m.incoming_incentive_disclosed,
         'incomingIncentiveKind', m.incoming_incentive_kind,
         'incomingAffiliation', m.incoming_affiliation
       ) order by m.id), '[]') as items
       from remoderation_item m
       where m.tenant_id = r.tenant_id and m.review_id = r.id and m.superseded_at is null
     ) m
     where r.tenant_id = $1 and r.id = any($2::uuid[])`,
    [tenantId, reviewIds],
  );
  return new Map(rows.map(({ id, ...live }) => [id, live]));
}

/** The fields that make two re-moderation items the same conflict. */
const ITEM_IDENTITY = [
  "conflictKind",
  "statusAfter",
  "incomingRating",
  "incomingTitle",
  "incomingBody",
  "incomingReplyBody",
  "incomingReplyPermission",
  "incomingReplyPublic",
  "incomingIncentiveDisclosed",
  "incomingIncentiveKind",
  "incomingAffiliation",
] as const satisfies readonly (keyof ExportRevisionDiff)[];

type ItemIdentity = Pick<ExportRevisionDiff, (typeof ITEM_IDENTITY)[number]>;
type StoredItem = ItemIdentity & {
  readonly id: string;
  readonly resolved: boolean;
  readonly resolution: "keep_existing" | "accept_incoming" | "hold_offline" | null;
  readonly resolvedAt: string | null;
  readonly statusBefore: string;
  readonly expectedReviewRevision: number | null;
  readonly targetReplyId: string | null;
  readonly targetReplyEditedAt: string | null;
};

const sameConflict = (a: ItemIdentity, b: ItemIdentity) =>
  ITEM_IDENTITY.every((key) => a[key] === b[key]);

const toEpochMs = (value: Date | string | null | undefined): number | null => {
  if (value == null) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

/**
 * True only when `item` records a person's decision for this exact difference against the review's
 * current live state. Historical `accept_incoming` decisions never suppress a later conflict after
 * the review changed back (except for an untouched human reply preserved ahead of an import reply);
 * `hold_offline` never suppresses a review that is `published` again; and `keep_existing` suppresses
 * only while state, revision, reply target and review modification timestamps stay unchanged.
 */
function resolvedItemSuppressesDiff(
  live: LiveReview,
  item: StoredItem,
  diff: ExportRevisionDiff,
): boolean {
  if (!item.resolved || !sameConflict(item, diff)) return false;
  const resolvedAtMs = toEpochMs(item.resolvedAt);
  const updatedAtMs = toEpochMs(live.updatedAt);
  const decisionAtMs = toEpochMs(live.latestDecisionAt);
  if (
    resolvedAtMs !== null &&
    ((updatedAtMs !== null && updatedAtMs > resolvedAtMs) ||
      (decisionAtMs !== null && decisionAtMs > resolvedAtMs))
  ) {
    return false;
  }
  const laterMutatingResolution =
    resolvedAtMs !== null &&
    live.items.some((other) => {
      if (!other.resolved || other.id === item.id) return false;
      if (other.resolution !== "accept_incoming" && other.resolution !== "hold_offline") {
        return false;
      }
      const otherMs = toEpochMs(other.resolvedAt);
      return otherMs !== null && otherMs > resolvedAtMs;
    });
  if (laterMutatingResolution) return false;

  const sameReplyTarget =
    item.targetReplyId === diff.targetReplyId &&
    toEpochMs(item.targetReplyEditedAt) === toEpochMs(diff.targetReplyEditedAt);

  if (item.resolution === "accept_incoming") {
    return item.conflictKind === "reply" && live.replyPreserved && sameReplyTarget;
  }
  if (item.resolution === "hold_offline") {
    if (live.state === "published") return false;
  } else if (item.resolution !== "keep_existing") {
    return false;
  }

  if (item.statusBefore !== diff.statusBefore) return false;
  if (item.expectedReviewRevision === null) {
    if (live.currentRevision !== 1) return false;
  } else if (item.expectedReviewRevision !== diff.expectedReviewRevision) {
    return false;
  }
  if (diff.incomingReplyBody !== null || item.incomingReplyBody !== null) {
    if (!sameReplyTarget) return false;
  }
  return true;
}

/**
 * Brings each compared review's re-moderation items in line with this export. Items never change
 * once written. An open item equal to the export's difference stays. A different one is
 * superseded, and a new item replaces it unless a person already resolved that same difference
 * against the review's current live state. An export that matches the review again (A, then B,
 * then A) supersedes the open item and opens nothing. Returns how many items it opened.
 */
async function reconcileRemoderationItems(
  db: pg.PoolClient,
  tenantId: string,
  batchId: string,
  now: Date,
  compared: ReadonlyMap<
    string,
    { readonly diff: ExportRevisionDiff | null; readonly live: LiveReview }
  >,
): Promise<number> {
  const superseded: { id: string; reviewId: string }[] = [];
  const opened: [string, ExportRevisionDiff][] = [];
  for (const [reviewId, { diff, live }] of compared) {
    const { items } = live;
    const open = items.find((item) => !item.resolved);
    if (diff && open && sameConflict(open, diff)) continue;
    if (open) superseded.push({ id: open.id, reviewId });
    if (diff && !items.some((item) => resolvedItemSuppressesDiff(live, item, diff)))
      opened.push([reviewId, diff]);
  }
  // Release the one-open-item index first, then add each replacement and point the old item at it.
  if (superseded.length > 0)
    await db.query(
      `update remoderation_item set superseded_at = $3 where tenant_id = $1 and id = any($2::uuid[])`,
      [tenantId, superseded.map((item) => item.id), now],
    );
  if (opened.length === 0) return 0;
  const replaced = new Map(superseded.map((item) => [item.reviewId, item.id]));
  const { rows } = await db.query<{ n: number }>(
    `with u as (
       select * from unnest($4::uuid[], $5::text[], $6::text[], $7::text[], $8::int[],
         $9::smallint[], $10::text[], $11::text[], $12::text[], $13::text[], $14::boolean[],
         $15::timestamptz[], $16::uuid[], $17::timestamptz[], $18::boolean[], $19::text[],
         $20::text[], $21::uuid[])
         with ordinality as u(review_id, conflict_kind, status_before, status_after, revision,
           rating, title, body, reply_body, reply_permission, reply_public, reply_posted_at,
           target_reply_id, target_reply_edited_at, incentive_disclosed, incentive_kind,
           affiliation, replaces, ord)
     ), inserted as (
       insert into remoderation_item
         (tenant_id, review_id, import_batch_id, created_at, conflict_kind, source_status_before,
          source_status_after, expected_review_revision, incoming_rating, incoming_title,
          incoming_body, incoming_reply_body, incoming_reply_permission, incoming_reply_public,
          incoming_reply_posted_at, target_reply_id, target_reply_edited_at,
          incoming_incentive_disclosed, incoming_incentive_kind, incoming_affiliation)
       select $1, u.review_id, $2, $3, u.conflict_kind, u.status_before, u.status_after,
         u.revision, u.rating, u.title, u.body, u.reply_body, u.reply_permission, u.reply_public,
         u.reply_posted_at, u.target_reply_id, u.target_reply_edited_at, u.incentive_disclosed,
         u.incentive_kind, u.affiliation
       from u order by u.ord
       returning id, review_id
     ), linked as (
       update remoderation_item m set superseded_by = i.id
       from inserted i join u on u.review_id = i.review_id
       where m.tenant_id = $1 and m.id = u.replaces
     )
     select count(*)::int as n from inserted`,
    [
      tenantId,
      batchId,
      now,
      opened.map(([id]) => id),
      opened.map(([, d]) => d.conflictKind),
      opened.map(([, d]) => d.statusBefore),
      opened.map(([, d]) => d.statusAfter),
      opened.map(([, d]) => d.expectedReviewRevision),
      opened.map(([, d]) => d.incomingRating),
      opened.map(([, d]) => d.incomingTitle),
      opened.map(([, d]) => d.incomingBody),
      opened.map(([, d]) => d.incomingReplyBody),
      opened.map(([, d]) => d.incomingReplyPermission),
      opened.map(([, d]) => d.incomingReplyPublic),
      opened.map(([, d]) => d.incomingReplyPostedAt),
      opened.map(([, d]) => d.targetReplyId),
      opened.map(([, d]) => d.targetReplyEditedAt),
      opened.map(([, d]) => d.incomingIncentiveDisclosed),
      opened.map(([, d]) => d.incomingIncentiveKind),
      opened.map(([, d]) => d.incomingAffiliation),
      opened.map(([id]) => replaced.get(id) ?? null),
    ],
  );
  return rows[0]?.n ?? 0;
}

/** Published reviews by star rating across the store, one star first, for tenant `$1`. */
const PUBLISHED_STARS = `(select array[
    count(*) filter (where published_rating = 1), count(*) filter (where published_rating = 2),
    count(*) filter (where published_rating = 3), count(*) filter (where published_rating = 4),
    count(*) filter (where published_rating = 5)]::int[]
  from review where tenant_id = $1 and state = 'published')`;

/** Answers the one `review_attribute` rule accepts. A bad answer is left out, not its review. */
function storableAttributes(attributes: readonly ImportedAttribute[] = []): ReviewAttribute[] {
  return attributes.flatMap((attribute) => {
    try {
      return validateReviewAttributes([attribute]);
    } catch {
      return [];
    }
  });
}

/** The question a set of imported answers can stand for: a scale, or the choices buyers made. */
function importedQuestionShape(values: readonly string[], scale: boolean) {
  if (scale) return { kind: "scale_1_5", lowLabel: "Low", midLabel: "Medium", highLabel: "High" };
  const picks = new Map<string, string>();
  let multi = false;
  for (const value of values) {
    const list = isChoiceList(value) ? (JSON.parse(value) as string[]) : [value];
    multi ||= list.length > 1;
    for (const pick of list) picks.set(pick.trim().toLowerCase(), pick.trim());
  }
  return { kind: multi ? "multi_choice" : "single_choice", options: [...picks.values()] };
}

/**
 * Gives Studio a definition for each imported key the store has none for. It is created turned
 * off, so the review form asks nothing new. Options come from the answers stored so far, so a
 * later slice can create one an earlier slice could not. A key that fits no question, such as
 * free text, keeps its answers without a definition.
 */
async function ensureAttributeDefinitions(
  db: pg.PoolClient,
  tenantId: string,
  labels: ReadonlyMap<string, string>,
  now: Date,
) {
  if (!labels.size) return;
  await lockCustomQuestions(db, tenantId);
  const { rows } = await db.query<{ key: string; values: string[]; scale: boolean }>(
    `select k.key,
       array(select distinct a.value_text from review_attribute a
             where a.tenant_id = $1 and a.attribute_key = k.key
             order by a.value_text limit 13) as values,
       exists(select 1 from review_attribute a
              where a.tenant_id = $1 and a.attribute_key = k.key and a.numeric_scale is not null)
         as scale
     from unnest($2::text[]) as k(key)
     where not exists (select 1 from custom_question_definition d
                       where d.tenant_id = $1 and d.attribute_key = k.key)
     order by k.key`,
    [tenantId, [...labels.keys()]],
  );
  let { total } = await countCustomQuestions(db, tenantId);
  for (const { key, values, scale } of rows) {
    if (questionLimitReason({ total, enabled: 0 }, { addsQuestion: true, enablesQuestion: false }))
      return;
    const parsed = parseCustomQuestionCreate({
      attributeKey: key,
      label: labels.get(key),
      enabled: false,
      ...importedQuestionShape(values, scale),
    });
    if (!parsed.ok) continue;
    await insertCustomQuestion(db, tenantId, parsed.value, now);
    total++;
  }
}

/** Adds the imported answers each review lacks. Returns the reviews that gained one. */
async function saveImportedAttributes(
  db: pg.PoolClient,
  tenantId: string,
  targets: readonly { readonly reviewId: string; readonly row: NormalizedImportRow }[],
  now: Date,
): Promise<ReadonlySet<string>> {
  const rows = targets.flatMap(({ reviewId, row }) =>
    storableAttributes(row.customAttributes).map((attribute) => ({ reviewId, ...attribute })),
  );
  if (!rows.length) return new Set();
  const { rows: added } = await db.query<{ reviewId: string; key: string; label: string }>(
    `insert into review_attribute
       (tenant_id, review_id, attribute_key, attribute_label, value_text, numeric_scale, created_at)
     select $1, u.review_id, u.attribute_key, u.attribute_label, u.value_text, u.numeric_scale, $2
     from unnest($3::uuid[], $4::text[], $5::text[], $6::text[], $7::smallint[])
       as u(review_id, attribute_key, attribute_label, value_text, numeric_scale)
     on conflict do nothing
     returning review_id as "reviewId", attribute_key as key, attribute_label as label`,
    [
      tenantId,
      now,
      rows.map((r) => r.reviewId),
      rows.map((r) => r.attributeKey),
      rows.map((r) => r.attributeLabel),
      rows.map((r) => r.valueText),
      rows.map((r) => r.numericScale ?? null),
    ],
  );
  await ensureAttributeDefinitions(db, tenantId, new Map(added.map((a) => [a.key, a.label])), now);
  return new Set(added.map((a) => a.reviewId));
}

/** The readable rows of a CSV held as text, each marked with its place in the file. */
function indexedRows(
  csvText: string,
  source: ImportSource | undefined,
  normalize: CsvRecordNormalizer,
  guard?: CsvReplyGuard,
): NormalizedImportRow[] {
  return [...csvRecords(csvText, source ? { source } : {})].flatMap((record, csvRow) => {
    const row = normalize(record);
    if (!row) {
      if (guard && source) {
        guard.unreadCount++;
        if (guard.unreadRows.length < MAX_IMPORT_REPORT_DETAILS) {
          guard.unreadRows.push({ rowIndex: csvRow, reason: unreadRecordReason(source, record) });
        }
      }
      return [];
    }
    return [{ ...row, csvRow }];
  });
}

export function createImportService(deps: ImportServiceDeps): ImportService {
  const { pool, clock, keyring, verifyOrderMatch } = deps;

  async function runImport(
    tenantId: string,
    input: {
      readonly source: ImportSource;
      readonly fileHash: string;
      readonly legacyFileHashes?: readonly string[];
      readonly chunks: ImportRowChunkStream;
      readonly existingRefMode?: ExistingRefMode;
      readonly part?: ImportPart | undefined;
    },
    guard?: CsvReplyGuard,
  ): Promise<ImportRunReport> {
    const now = clock.now();
    const part = input.part ? { part: input.part } : {};
    const firstRow = input.part?.offset ?? 0;
    const existingRefMode = input.existingRefMode ?? "remoderate";
    // The row's place in the file, not among the rows that were readable.
    const reportRow = (row: NormalizedImportRow, ordinal: number) =>
      row.csvRow === undefined ? ordinal : firstRow + row.csvRow;

    const batch = await withTenantTransaction(pool, tenantId, async (db) => {
      await assertTenantActive(db, tenantId);
      await db.query(`select pg_advisory_xact_lock(hashtextextended($1::text || ':import', 0))`, [
        tenantId,
      ]);
      const fileHashes = [input.fileHash, ...(input.legacyFileHashes ?? [])];
      // An import that read no usable rows is not done, and neither is one whose server went away.
      // Batches whose rows passed normalization (even if rejected downstream by product_unmatched
      // or score_conflict) stay idempotent.
      await db.query(
        `update import_batch set status = 'failed'
         where tenant_id = $1 and file_hash = any($2::text[])
           and ((status = 'completed'
                 and (counts->>'total' = '0' or counts->>'noReadableRows' = 'true'))
             or (status = 'running' and created_at < $3))`,
        [tenantId, fileHashes, new Date(now.getTime() - IMPORT_ABANDONED_MS)],
      );
      const existingBatch = await db.query<{ status: string }>(
        `select status from import_batch
         where tenant_id = $1 and file_hash = any($2::text[])
           and status in ('completed', 'running')
         limit 1`,
        [tenantId, fileHashes],
      );
      if (existingBatch.rows[0]) {
        throw new ReviewError("command_conflict", {
          reason: `import_batch_already_${existingBatch.rows[0].status}`,
        });
      }

      const batchInsert = await db.query<{ id: string; starsBefore: StarCounts }>(
        `insert into import_batch (tenant_id, source, file_hash, status, counts, created_at)
         values ($1, $2, $3, 'running', $4::jsonb, $5)
         returning id, ${PUBLISHED_STARS} as "starsBefore"`,
        [tenantId, input.source, input.fileHash, JSON.stringify(part), now],
      );
      return requiredRow(batchInsert.rows);
    });
    const batchId = batch.id;

    let created = 0;
    let awaitingReviewStatistics = true;
    let firstWriter: number | null = null;
    let publishedOnImport = 0;
    let queuedForModeration = 0;
    let merged = 0;
    let conflictCount = 0;
    let remoderationOpened = 0;
    let tombstoneSkipped = 0;
    let unmappedCount = 0;
    let mediaNotImported = 0;
    let videosNotImported = 0;
    let repliesDropped = 0;
    let duplicates = 0;
    const landed = { published: 0, pending: 0, held: 0 };
    const claims = { verified: 0, confirmed: 0 };
    const storedReplies = { public: 0, private: 0 };
    let disclosuresHeld = 0;
    const discardedReplies: { rowIndex: number; reason: ReplyDiscardReason }[] = [];
    const unmapped: { rowIndex: number; reason: string }[] = [];
    const conflicts: { rowIndex: number; reason: string }[] = [];
    const rejectedMediaUrls: string[] = [];

    const retainedKeys = deps.retainedKeyIds?.(tenantId) ?? [keyring.currentKeyId(tenantId)];
    const receivedStep = publicationTransition("none", "submit", "import");
    if (!receivedStep.ok) throw new Error("import transition must be legal");
    const pubStep = publicationTransition("received", "import_published", "import");
    if (!pubStep.ok) throw new Error("import_published must be legal");
    const pendStep = publicationTransition("received", "finish_screening", "system");
    if (!pendStep.ok) throw new Error("finish_screening must be legal");
    const publishedTargetState: PublicationState = pubStep.to;
    const pendingTargetState: PublicationState = pendStep.to;

    const seenRestrictions = new Set<string>();
    /** Reviews this run created. A later row matching one is not an overlapping export. */
    const createdInRun = new Set<string>();

    async function processSlice(slice: readonly NormalizedImportRow[]): Promise<void> {
      const prepared: PreparedRow[] = [];
      const vetoes: MatchInput[] = [];
      const candidateKeySet = new Set<string>();
      const refMap = new Map<string, { source: string; sourceId: string }>();
      const catalog = await sliceCatalog(deps, tenantId, slice);

      for (const sliceRow of slice) {
        const i = firstRow + total++;
        if (i % IMPORT_ROWS_PER_TICK === 0) await setImmediate();
        const result = prepareImportRow(deps, tenantId, retainedKeys, sliceRow, i, catalog);
        if (result !== "invalid_content") {
          const row = sliceRow;
          videosNotImported += row.videoUrls?.length ?? 0;
          for (const mediaUrl of row.imageUrls) {
            const check = validateHttpsMediaUrl(mediaUrl);
            if (check.ok) mediaNotImported++;
            else if (rejectedMediaUrls.length < MAX_IMPORT_REPORT_DETAILS) {
              rejectedMediaUrls.push(mediaUrl);
            }
          }
        }
        if (typeof result === "string") {
          if (existingRefMode !== "noop") {
            const veto = privateReplyVeto(catalog, sliceRow, result);
            if (veto && sliceRow.sourceId) {
              vetoes.push(veto);
              refMap.set(`${sliceRow.source}\0${sliceRow.sourceId}`, {
                source: sliceRow.source,
                sourceId: sliceRow.sourceId,
              });
            }
          }
          unmappedCount++;
          if (unmapped.length < MAX_IMPORT_REPORT_DETAILS)
            unmapped.push({ rowIndex: reportRow(sliceRow, i), reason: result });
          continue;
        }
        const { row, keyCandidates } = result;
        const reply = importableReply(sliceRow.replyBody);
        if (reply.kind === "discarded") {
          repliesDropped++;
          if (discardedReplies.length < MAX_IMPORT_REPORT_DETAILS)
            discardedReplies.push({ rowIndex: reportRow(sliceRow, i), reason: reply.reason });
          // The refused reply can still withdraw a reply this review already shows.
          const veto =
            existingRefMode !== "noop" && privateReplyVeto(catalog, sliceRow, "invalid_content");
          if (veto && sliceRow.sourceId) vetoes.push(veto);
        }
        for (const key of keyCandidates) candidateKeySet.add(key);
        if (row.sourceId) {
          const rk = `${row.source}\0${row.sourceId}`;
          if (!refMap.has(rk)) refMap.set(rk, { source: row.source, sourceId: row.sourceId });
        }
        prepared.push(result);
      }

      if (prepared.length === 0 && !vetoes.length) return;

      const tombstoneProbe = { importKeys: [...candidateKeySet], refs: [...refMap.values()] };
      function dropTombstoned(rows: readonly PreparedRow[], hits: BatchTombstoneHits) {
        return rows.filter((item) => {
          const hit =
            (item.row.sourceId !== null &&
              hits.refs.has(`${item.row.source}\0${item.row.sourceId}`)) ||
            item.keyCandidates.some((k) => hits.importKeys.has(k));
          if (hit) tombstoneSkipped++;
          return !hit;
        });
      }
      // A preliminary read is needed only before sending identity to the host.
      // The mandatory, locked tombstone check below remains the authority for all writes.
      // Stored orders answer first, checked against the review date; the host is asked only
      // about buyers with no stored order for the product.
      let storedEvidence = new Set<PreparedRow>();
      const probed =
        verifyOrderMatch && prepared.some((p) => p.resolvedProductId && p.row.authorEmail)
          ? await withTenantTransaction(pool, tenantId, async (db) => {
              await assertTenantActive(db, tenantId);
              const { existingByRef, existingByKey } = await loadImportMatches(
                db,
                tenantId,
                prepared,
              );
              const live = dropTombstoned(
                prepared,
                await batchTombstoneHits(db, tenantId, tombstoneProbe),
              ).filter((item) => {
                if (!awaitingScrub(item, existingByRef, existingByKey)) return true;
                tombstoneSkipped++;
                return false;
              });
              const evidence = await importPurchaseEvidence(
                db,
                tenantId,
                keyring,
                live.map(purchaseClaim),
                now,
              );
              for (const item of evidence.confirmed) item.verifiedOrder = true;
              storedEvidence = evidence.evidenced;
              return live;
            })
          : prepared;

      if (probed.length === 0 && !vetoes.length) return;

      if (verifyOrderMatch) {
        // One host lookup per address in this tenant and bounded slice. An undated or
        // future-dated review cannot show the order came first, so it stays unverified.
        const checks = new Map<string, { email: string; items: PreparedRow[] }>();
        for (const item of probed) {
          const email = item.row.authorEmail?.trim().toLowerCase();
          const writtenAt = item.row.submittedAt.getTime();
          if (!item.resolvedProductId || !email || storedEvidence.has(item)) continue;
          if (writtenAt <= 0 || writtenAt > now.getTime()) continue;
          const check = checks.get(email) ?? { email, items: [] };
          check.items.push(item);
          checks.set(email, check);
        }
        const toVerify = [...checks.values()];
        let cursor = 0;
        const workers = Array.from(
          { length: Math.min(VERIFY_ORDER_CONCURRENCY, toVerify.length) },
          async () => {
            while (true) {
              const job = toVerify[cursor++];
              if (!job) break;
              const verified = await verifyOrderMatch({
                tenantId,
                email: job.email,
                claims: job.items.map((item) => ({
                  productId: item.resolvedProductId!,
                  writtenAt: item.row.submittedAt,
                  orderId: item.row.orderId ?? null,
                })),
              });
              job.items.forEach((item, i) => {
                item.verifiedOrder =
                  typeof verified === "boolean" ? verified : verified[i] === true;
              });
            }
          },
        );
        await Promise.all(workers);
      }

      const inserted: string[] = [];
      const writeSlice = async (db: pg.PoolClient) => {
        await assertTenantActive(db, tenantId);
        await db.query(`select pg_advisory_xact_lock(hashtextextended($1::text || ':import', 0))`, [
          tenantId,
        ]);

        await lockImportTombstones(db, tenantId);
        const hits = await batchTombstoneHits(db, tenantId, tombstoneProbe);
        // Release both locks before replaying a large CSV. Nothing has been
        // counted or written in this transaction, and order checks stay outside it.
        if (
          guard?.plan &&
          (hits.hasReplyRestrictions || vetoes.length || guard.hasPrivateScoreConflict) &&
          probed.some(({ row }) => row.replyIsPublic && row.replyBody)
        ) {
          const plan = guard.plan;
          delete guard.plan;
          return plan;
        }
        const live = dropTombstoned(probed, hits);
        const activeVetoes = vetoes.filter(
          ({ row }) => !hits.refs.has(`${row.source}\0${row.sourceId}`),
        );
        if (live.length === 0 && !activeVetoes.length) return;

        const { existingByRef, existingByKey } = await loadImportMatches(
          db,
          tenantId,
          activeVetoes.length ? [...live, ...activeVetoes] : live,
        );
        const candidates: ReturnType<typeof replyCandidate>[] = [];
        const newPlans: NewRowPlan[] = [];
        const merges: { readonly prep: PreparedRow; matched: MatchedReview }[] = [];

        const restrictedInputs: Pick<MatchInput, "row" | "resolvedProductId">[] = [];
        const checkReplies =
          hits.hasReplyRestrictions ||
          activeVetoes.length > 0 ||
          live.some(({ row }) => row.replyEmailOnly && row.replyBody && row.sourceId);
        const names: NamedProduct[] = [];
        for (const item of live) {
          if (awaitingScrub(item, existingByRef, existingByKey)) {
            tombstoneSkipped++;
            continue;
          }
          const matched = matchImportRow(item, existingByRef, existingByKey);
          if (matched) {
            const conflict = mappingConflict(item, matched);
            if (conflict) {
              unmappedCount++;
              if (unmapped.length < MAX_IMPORT_REPORT_DETAILS)
                unmapped.push({ rowIndex: reportRow(item.row, item.index), reason: conflict });
              continue;
            }
            if (item.row.sourceId) {
              existingByRef.set(`${item.row.source}\0${item.row.sourceId}`, matched);
            }
            if (existingRefMode !== "noop" && item.row.replyEmailOnly)
              restrictedInputs.push({ row: item.row, resolvedProductId: matched.productId });
            names.push(...namedProducts(item, catalog, now));
            merges.push({ prep: item, matched });
            if (createdInRun.has(matched.id)) duplicates++;
            continue;
          }

          const reviewId = randomUUID();
          const isPublished = item.row.sourceStatus === "published";
          const targetState: PublicationState = isPublished
            ? publishedTargetState
            : pendingTargetState;
          const submittedAt = item.row.submittedAt.getTime() > 0 ? item.row.submittedAt : now;
          const hashedEmail = item.row.authorEmail
            ? emailHmac(keyring, tenantId, item.row.authorEmail)
            : undefined;
          const plan: NewRowPlan = {
            prep: item,
            reviewId,
            state: targetState,
            publishedRevision: isPublished ? 1 : null,
            publishedRating: isPublished ? item.parsedContent.rating : null,
            publishedAt: isPublished ? now : null,
            submittedAt,
            authorEmailHmac: hashedEmail?.hmac ?? null,
            authorEmailKeyId: hashedEmail?.keyId ?? null,
          };
          names.push(...namedProducts(item, catalog, now));
          newPlans.push(plan);
          createdInRun.add(reviewId);

          const newMatch: MatchedReview = {
            id: reviewId,
            state: targetState,
            productId: item.resolvedProductId,
            variantId: item.row.variantId ?? null,
          };
          if (item.row.sourceId) {
            existingByRef.set(`${item.row.source}\0${item.row.sourceId}`, newMatch);
          }
          if (item.row.replyEmailOnly) restrictedInputs.push(item);
          if (checkReplies) candidates.push(replyCandidate(item, newMatch, guard));
          existingByKey.set(item.importKey, newMatch);
        }

        // Tombstoned rows and conflicting product mappings must not update names.
        await saveProductNames(db, tenantId, newestProductNames(names));
        // Resolve after planning so a veto can precede or follow the matching source row.
        const replyMatches: { prep: MatchInput; matched: MatchedReview }[] = activeVetoes.length
          ? [...merges]
          : merges;
        const restrictionsToSave = [];
        for (const prep of activeVetoes) {
          const match = existingByRef.get(`${prep.row.source}\0${prep.row.sourceId}`);
          if (match && !matchesVeto(prep, match)) continue;
          // Remember a specific variant without withdrawing an already public
          // unscoped reply until a valid row confirms the variant.
          if (match && (!prep.row.variantId || match.variantId))
            replyMatches.push({ prep, matched: match });
          restrictedInputs.push(
            match ? { row: prep.row, resolvedProductId: match.productId } : prep,
          );
        }
        // Remember accepted email-only rows as well as rejected row vetoes.
        // Later files may reverse permission or link a different source alias.
        for (const prep of restrictedInputs) {
          const { source, sourceId, replyBody, variantId } = prep.row;
          if (!sourceId || !replyBody) continue;
          const restriction = {
            source,
            sourceId,
            productId: prep.resolvedProductId,
            variantId: variantId ?? null,
            digest: sha256Hex(replyBody),
          };
          const key = sha256Hex(JSON.stringify(restriction));
          if (!seenRestrictions.has(key)) {
            if (seenRestrictions.size >= MAX_STREAM_REPLY_RESTRICTIONS)
              throw new ReviewError("invalid_content", { reason: "too_many_reply_restrictions" });
            seenRestrictions.add(key);
            restrictionsToSave.push(restriction);
          }
        }
        // Before the store's rating count, in the order in which a decision locks the two.
        if (replyMatches.length > 0) {
          const locked = await db.query<{ id: string; state: string }>(
            `select id, state::text from review where tenant_id = $1 and id = any($2::uuid[])
             order by id for update`,
            [tenantId, replyMatches.map(({ matched }) => matched.id)],
          );
          // A concurrent decision may have committed while we waited for the row lock.
          // In-slice creations have no stored row yet and retain their planned state.
          const states = new Map(locked.rows.map((r) => [r.id, r.state]));
          for (const merge of replyMatches) {
            const state = states.get(merge.matched.id);
            // Fail the slice if erasure began after matching and won the lock.
            if (state === "erased")
              throw new ReviewError("command_conflict", { reason: "import_erasure_in_progress" });
            if (state) merge.matched = { ...merge.matched, state };
          }
        }

        await saveReplyRestrictions(db, tenantId, restrictionsToSave);
        if (hits.hasReplyRestrictions || restrictionsToSave.length) {
          for (const { prep, matched } of replyMatches)
            candidates.push(replyCandidate(prep, matched, guard));
        }
        if (guard?.scopes.size) {
          // Non-inserting merges may encounter the same scope again in a
          // later slice. Charge those rechecks against the same upload.
          const charged = new Map<string, Set<ReplyScope>>();
          for (const { id, scope } of candidates) {
            if (!scope) continue;
            const checked = charged.get(id) ?? new Set<ReplyScope>();
            if (checked.has(scope)) continue;
            checked.add(scope);
            charged.set(id, checked);
            guard.checks = countReplyChecks(guard.checks, scope.checks);
          }
        }
        const privateBodies = await restrictedReplies(db, tenantId, candidates);
        const canShow = (id: string, { row, index }: PreparedRow) =>
          !!row.replyBody &&
          importedReplyShown({
            permission: importReplyPermission(row),
            held: guard?.scoreHolds.has(index) === true,
            restricted: privateBodies.get(id)?.has(sha256Hex(row.replyBody)) === true,
          });

        if (newPlans.length > 0) {
          if (!verifyOrderMatch) {
            const purchases = await confirmImportPurchases(
              db,
              tenantId,
              keyring,
              newPlans
                .filter(({ prep }) => prep.row.vendorVerifiedClaim)
                .map(({ prep }) => purchaseClaim(prep)),
              now,
            );
            for (const prep of purchases) prep.verifiedOrder = true;
          }
          const policy = newPlans.some((p) => p.state !== "published")
            ? await activePolicy(db, tenantId)
            : null;
          const existingProductHashes = new Set<string>();
          if (policy) {
            const hashesToCheck = [...new Set(newPlans.map((p) => p.prep.bodySha256))];
            const dupRows = await db.query<{ productId: string | null; hash: string }>(
              `select distinct r.product_id as "productId", v.body_hash as hash
               from review_revision v join review r on r.id = v.review_id
               where r.tenant_id = $1 and r.state <> 'erased' and v.body_hash = any($2::text[])`,
              [tenantId, hashesToCheck],
            );
            for (const d of dupRows.rows) {
              existingProductHashes.add(productHashKey(d.productId, d.hash));
            }
          }

          // A pooled backend may have cached tenant-wide foreign key scans.
          // Before ANALYZE, only a backend that started on an empty table gets
          // the fast path after a full slice. Other sessions retain their plans.
          if (awaitingReviewStatistics) {
            const { rows } = await db.query<{ first_writer: number | null }>(
              `select case when pg_relation_size(oid)=0 then pg_backend_pid() end as first_writer,
                case when current_setting('plan_cache_mode') = 'auto'
                  and pg_backend_pid() is distinct from $1::int
                  then set_config('plan_cache_mode', 'force_custom_plan', true) end
               from pg_catalog.pg_class
               where oid = 'public.review'::regclass and reltuples <= 0`,
              [created >= IMPORT_TX_CHUNK_SIZE ? firstWriter : null],
            );
            if (rows[0]) firstWriter ??= rows[0].first_writer;
            else awaitingReviewStatistics = false;
          }
          await db.query(
            `insert into review (
               id, tenant_id, subject_kind, product_id, variant_id, author_customer_id,
               author_display_name, author_email_hmac, author_email_key_id, order_id, line_item_id,
               language, source, collection_method, app_verification_status, verification_method,
               verified_at, incentive, affiliation, state, current_revision, published_revision,
               published_rating, submitted_at, published_at, import_key, created_at, updated_at,
               held_back_as
             )
             select
               u.id, $1::uuid, u.subject_kind::subject_kind, u.product_id, u.variant_id, null,
               u.author_display_name, u.author_email_hmac, u.author_email_key_id, u.order_id, null,
               u.language, u.source::review_source, 'unsolicited'::collection_method,
               u.verification_status::verification_status, u.verification_method::verification_method,
               u.verified_at,
               case when u.incentive_kind is null then '{"kind": "none", "disclosed": false}'::jsonb
                    else jsonb_build_object('kind', u.incentive_kind, 'disclosed', true) end,
               u.affiliation::affiliation_kind,
               u.state::publication_state, 1, u.published_revision, u.published_rating,
               u.submitted_at, u.published_at, u.import_key, u.submitted_at, $2::timestamptz,
               u.held_back_as
             from unnest(
               $3::uuid[],
               $4::text[],
               $5::text[],
               $6::text[],
               $7::text[],
               $8::text[],
               $9::text[],
               $10::text[],
               $11::text[],
               $12::timestamptz[],
               $13::text[],
               $14::int[],
               $15::smallint[],
               $16::timestamptz[],
               $17::timestamptz[],
               $18::text[],
               $19::text[],
               $20::text[],
               $21::text[], $22::text[], $23::text[], $24::text[]
             ) as u(
               id, subject_kind, product_id, author_display_name, author_email_hmac,
               author_email_key_id, source, verification_status, verification_method, verified_at,
               state, published_revision, published_rating, submitted_at, published_at, import_key,
               order_id, language, held_back_as, variant_id, affiliation, incentive_kind
             )`,
            [
              tenantId,
              now,
              newPlans.map((p) => p.reviewId),
              newPlans.map((p) => p.prep.row.subjectKind),
              newPlans.map((p) => p.prep.resolvedProductId),
              newPlans.map((p) => p.prep.row.authorName),
              newPlans.map((p) => p.authorEmailHmac),
              newPlans.map((p) => p.authorEmailKeyId),
              newPlans.map((p) => p.prep.row.source),
              newPlans.map((p) => (p.prep.verifiedOrder ? "verified_buyer" : "unverified")),
              newPlans.map((p) => (p.prep.verifiedOrder ? "order_match" : "none")),
              newPlans.map((p) => (p.prep.verifiedOrder ? now : null)),
              newPlans.map((p) => p.state),
              newPlans.map((p) => p.publishedRevision),
              newPlans.map((p) => p.publishedRating),
              newPlans.map((p) => p.submittedAt),
              newPlans.map((p) => p.publishedAt),
              newPlans.map((p) => p.prep.importKey),
              newPlans.map((p) => p.prep.row.orderId ?? null),
              newPlans.map(
                (p) =>
                  p.prep.row.language ??
                  detectLanguage(`${p.prep.row.title ?? ""}\n${p.prep.row.body}`),
              ),
              newPlans.map((p) => heldBackAs(p.prep.row.sourceStatus)),
              newPlans.map((p) => p.prep.row.variantId ?? null),
              newPlans.map((p) => p.prep.row.affiliation ?? "none"),
              newPlans.map((p) => p.prep.row.incentiveKind ?? null),
            ],
          );

          await db.query(
            `insert into review_revision (tenant_id, review_id, n, title, body, rating, body_hash, submitted_at)
             select $1::uuid, u.review_id, 1, u.title, u.body, u.rating, u.body_hash, u.submitted_at
             from unnest($2::uuid[], $3::text[], $4::text[], $5::smallint[], $6::text[], $7::timestamptz[])
               as u(review_id, title, body, rating, body_hash, submitted_at)`,
            [
              tenantId,
              newPlans.map((p) => p.reviewId),
              newPlans.map((p) => p.prep.parsedContent.title),
              newPlans.map((p) => p.prep.parsedContent.body),
              newPlans.map((p) => p.prep.parsedContent.rating),
              newPlans.map((p) => p.prep.bodySha256),
              // The deadline counts from here. A waiting review starts to wait with the import.
              newPlans.map((p) => (p.state === "pending" ? now : p.submittedAt)),
            ],
          );

          const withRef = newPlans.filter((p) => p.prep.row.sourceId !== null);
          if (withRef.length > 0) {
            await db.query(
              `insert into review_external_ref (tenant_id, review_id, source, source_id)
               select $1::uuid, u.review_id, u.source, u.source_id
               from unnest($2::uuid[], $3::text[], $4::text[]) as u(review_id, source, source_id)
               on conflict do nothing`,
              [
                tenantId,
                withRef.map((p) => p.reviewId),
                withRef.map((p) => p.prep.row.source),
                withRef.map((p) => p.prep.row.sourceId),
              ],
            );
          }

          const productPlans = newPlans.filter((p) => p.prep.row.subjectKind === "product");
          if (productPlans.length > 0) {
            await db.query(
              `insert into feed_entry (review_id, tenant_id, updated_at)
               select u.review_id, $1::uuid, $2::timestamptz
               from unnest($3::uuid[]) as u(review_id)`,
              [tenantId, now, productPlans.map((p) => p.reviewId)],
            );
          }

          const withReply = newPlans.filter((p) => Boolean(p.prep.row.replyBody));
          if (withReply.length > 0) {
            await db.query(
              `insert into reply (tenant_id, review_id, shown_on_site, emailed, body, author_id, posted_at)
               select $1::uuid, u.review_id, u.shown_on_site, false, u.body, 'import', u.posted_at
               from unnest($2::uuid[], $3::boolean[], $4::text[], $5::timestamptz[])
                 as u(review_id, shown_on_site, body, posted_at)`,
              [
                tenantId,
                withReply.map((p) => p.reviewId),
                withReply.map(({ prep, reviewId }) => {
                  const shown = canShow(reviewId, prep);
                  storedReplies[shown ? "public" : "private"]++;
                  return shown;
                }),
                withReply.map((p) => p.prep.row.replyBody),
                withReply.map((p) => p.prep.row.replyDate ?? now),
              ],
            );
            if (guard?.scopes.size) for (const p of withReply) inserted.push(p.reviewId);
          }

          await saveImportedAttributes(
            db,
            tenantId,
            newPlans.map(({ reviewId, prep }) => ({ reviewId, row: prep.row })),
            now,
          );

          const screenReviewIds: string[] = [];
          const screenStates: Exclude<ScreeningState, "not_run">[] = [];
          const flagReviewIds: string[] = [];
          const flagChecks: FlagCheck[] = [];
          const flagSpans: (string | null)[] = [];
          const publishedPlans: NewRowPlan[] = [];

          for (const plan of newPlans) {
            const lands = importOutcome(plan.prep.row.sourceStatus);
            landed[lands]++;
            if (plan.prep.row.vendorVerifiedClaim) claims.verified++;
            if (plan.prep.row.vendorVerifiedClaim && plan.prep.verifiedOrder) claims.confirmed++;
            if (lands !== "published" && (plan.prep.row.affiliation || plan.prep.row.incentiveKind))
              disclosuresHeld++;
            const hashKey = productHashKey(plan.prep.resolvedProductId, plan.prep.bodySha256);
            if (plan.state === "published") {
              screenReviewIds.push(plan.reviewId);
              screenStates.push("not_applicable");
              publishedPlans.push(plan);
              publishedOnImport++;
            } else {
              if (!policy) throw new Error("Missing screening policy for pending import");
              const dup = !plan.prep.row.ratingOnly && existingProductHashes.has(hashKey);
              const findings = runScreening(
                {
                  title: plan.prep.parsedContent.title,
                  body: plan.prep.parsedContent.body,
                  authorName: plan.prep.row.authorName,
                },
                policy.config.checks,
                { duplicate: dup },
              );
              const scCreated = screeningTransition("none", "create");
              const scDone = screeningTransition(
                scCreated.ok ? scCreated.to : "none",
                findings.length > 0 ? "finish_flagged" : "finish_clean",
              );
              if (scDone.ok && scDone.to !== "not_run" && scDone.to !== "not_applicable") {
                screenReviewIds.push(plan.reviewId);
                screenStates.push(scDone.to);
                for (const finding of findings) {
                  flagReviewIds.push(plan.reviewId);
                  flagChecks.push(finding.check);
                  flagSpans.push(finding.span);
                }
              }
              queuedForModeration++;
            }
            existingProductHashes.add(hashKey);
            created++;
          }

          if (screenReviewIds.length > 0) {
            await db.query(
              `insert into screening_result (tenant_id, review_id, revision_n, state, at)
               select $1::uuid, u.review_id, 1, u.state::screening_state, $2::timestamptz
               from unnest($3::uuid[], $4::text[]) as u(review_id, state)`,
              [tenantId, now, screenReviewIds, screenStates],
            );
          }

          if (flagReviewIds.length > 0) {
            await db.query(
              `insert into screening_flag (tenant_id, review_id, revision_n, check_kind, span, created_at)
               select $1::uuid, u.review_id, 1, u.check_kind::flag_check, u.span, $2::timestamptz
               from unnest($3::uuid[], $4::text[], $5::text[]) as u(review_id, check_kind, span)`,
              [tenantId, now, flagReviewIds, flagChecks, flagSpans],
            );
          }

          if (publishedPlans.length > 0) {
            const decRes = await db.query<{ id: string; reviewId: string }>(
              `insert into decision (
                 tenant_id, review_id, revision_n, scope, action, reason_code, evidence,
                 actor_kind, actor_id, actor_role, rule, policy_version,
                 state_before, state_after, reverts_decision_id, command_id, at
               )
               select
                 $1::uuid, u.review_id, 1, 'review'::decision_scope, 'publish'::decision_action,
                 null, null, 'import'::decision_actor_kind, null, null, null, null,
                 'received'::publication_state, $2::publication_state, null, u.command_id, $3::timestamptz
               from unnest($4::uuid[], $5::text[]) as u(review_id, command_id)
               returning id, review_id as "reviewId"`,
              [
                tenantId,
                publishedTargetState,
                now,
                publishedPlans.map((p) => p.reviewId),
                publishedPlans.map((p) => `import:${batchId}:${p.reviewId}`),
              ],
            );
            const decisionByReview = new Map<string, string>();
            for (const d of decRes.rows) decisionByReview.set(d.reviewId, d.id);
            const outboxItems: EnqueueOutboxInput[] = publishedPlans.map((p) => ({
              tenantId,
              reviewId: p.reviewId,
              productId: p.prep.resolvedProductId,
              cause: "publish",
              decisionId: decisionByReview.get(p.reviewId) ?? null,
              now,
            }));
            await enqueueMany(db, outboxItems);

            let verifiedDelta = 0;
            let ratingDelta = 0;
            let verifiedRatingDelta = 0;
            const histDelta: [number, number, number, number, number] = [0, 0, 0, 0, 0];
            for (const p of publishedPlans) {
              const rating = p.publishedRating;
              if (rating !== null && rating >= 1 && rating <= 5) {
                ratingDelta += rating;
                histDelta[rating - 1] = (histDelta[rating - 1] ?? 0) + 1;
                if (p.prep.verifiedOrder) {
                  verifiedDelta += 1;
                  verifiedRatingDelta += rating;
                }
              }
            }
            const updated = await applyStoreRatingSummaryDelta(db, {
              tenantId,
              countDelta: publishedPlans.length,
              verifiedDelta,
              ratingDelta,
              verifiedRatingDelta,
              histDelta,
              now,
            });
            if (!updated) {
              await refreshStoreRatingSummary(db, tenantId, now);
            }
          }
        }

        if (replyMatches.length > 0) {
          const mergeRefs: {
            reviewId: string;
            source: string;
            sourceId: string;
            rowIndex: number;
          }[] = [];
          const mergeHoldBacks = new Map<string, HeldBackAs>();

          for (const { prep, matched } of merges) {
            const { row } = prep;
            if (row.sourceId) {
              mergeRefs.push({
                reviewId: matched.id,
                source: row.source,
                sourceId: row.sourceId,
                rowIndex: prep.index,
              });
            }
            const mark = heldBackAs(row.sourceStatus);
            if (mark !== null && !mergeHoldBacks.has(matched.id)) {
              mergeHoldBacks.set(matched.id, mark);
            }
          }

          if (mergeRefs.length > 0) {
            // The statement sees existing links, including newly created reviews,
            // but not its own inserts. Check earlier rows of this slice separately
            // so changing the batch size cannot change which rows warn.
            const shared = await db.query<{ rowIndex: number }>(
              `with incoming as materialized (
                 select *, min(source_id) over seen <> max(source_id) over seen as multiple
                 from unnest($2::uuid[], $3::text[], $4::text[], $5::int[])
                   as u(review_id, source, source_id, row_index)
                 window seen as (partition by review_id, source order by row_index)
               ), linked as (
                 insert into review_external_ref (tenant_id, review_id, source, source_id)
                 select distinct $1::uuid, review_id, source, source_id from incoming
                 on conflict do nothing
               )
               select i.row_index as "rowIndex" from incoming i
               left join lateral (
                 select true as shared from review_external_ref ref
                 where ref.tenant_id = $1 and ref.review_id = i.review_id
                   and ref.source = i.source and ref.source_id <> i.source_id
                 limit 1
               ) prior on true
               where i.multiple or prior.shared
               order by i.row_index`,
              [
                tenantId,
                mergeRefs.map((r) => r.reviewId),
                mergeRefs.map((r) => r.source),
                mergeRefs.map((r) => r.sourceId),
                mergeRefs.map((r) => r.rowIndex),
              ],
            );
            conflictCount += shared.rows.length;
            for (const { rowIndex } of shared.rows) {
              if (conflicts.length >= MAX_IMPORT_REPORT_DETAILS) break;
              conflicts.push({ rowIndex, reason: "shared_source_review" });
            }
          }

          // One read per slice gives the merge both the reviews that already have a reply and
          // what each review shows now. It comes before this slice adds missing replies, so
          // only a reply the review already had can conflict with the export's. It also comes
          // before the export's holds: a review waiting for its deadline that the export holds
          // back stays out of the deadline sweep, and its status conflict still opens.
          const liveById =
            existingRefMode === "noop"
              ? new Map<string, LiveReview>()
              : await liveReviews(db, tenantId, [
                  ...new Set(merges.map(({ matched }) => matched.id)),
                ]);
          if (mergeHoldBacks.size > 0) {
            await holdBackMany(
              db,
              tenantId,
              [...mergeHoldBacks.entries()].map(([reviewId, as]) => ({ reviewId, as })),
            );
          }

          if (existingRefMode === "noop") {
            const orderIdBackfill = new Map<string, string>();
            for (const { prep, matched } of merges) {
              if (prep.row.orderId && !orderIdBackfill.has(matched.id)) {
                orderIdBackfill.set(matched.id, prep.row.orderId);
              }
            }
            if (orderIdBackfill.size > 0) {
              const sortedOrders = [...orderIdBackfill.entries()].toSorted(([a], [b]) =>
                a < b ? -1 : a > b ? 1 : 0,
              );
              await db.query(
                `update review r
                 set order_id = coalesce(r.order_id, u.order_id)
                 from unnest($2::uuid[], $3::text[]) as u(id, order_id)
                 where r.tenant_id = $1 and r.id = u.id
                   and r.state <> 'erased' and r.order_id is null`,
                [
                  tenantId,
                  sortedOrders.map(([id]) => id),
                  sortedOrders.map(([, orderId]) => orderId),
                ],
              );
            }
            merged += merges.length;
          } else {
            // Resolve restrictive permissions before choosing the first reply. This also
            // covers a public row followed by a private copy in the very same slice.
            const restrictions = new Map<string, MatchedReview>();
            for (const {
              prep: { row },
              matched,
            } of replyMatches) {
              if (
                row.replyBody &&
                (row.sourceId || row.replyEmailOnly) &&
                !row.replyIsPublic &&
                !scopedWithoutVariant(row, matched)
              ) {
                const bodies = privateBodies.get(matched.id) ?? new Set<string>();
                bodies.add(sha256Hex(row.replyBody));
                privateBodies.set(matched.id, bodies);
              }
              if (privateBodies.has(matched.id)) restrictions.set(matched.id, matched);
            }
            const hasReplySet = new Set(
              [...liveById].flatMap(([id, review]) => (review.replyBody === null ? [] : [id])),
            );

            const repliesToInsert: {
              readonly reviewId: string;
              readonly shownOnSite: boolean;
              readonly body: string;
              readonly postedAt: Date;
            }[] = [];
            const mergeOutboxItems: EnqueueOutboxInput[] = [];
            if (privateBodies.size) {
              const pairs = [...privateBodies].flatMap(([id, bodies]) =>
                [...bodies].map((digest) => ({ id, digest })),
              );
              // Only withdraw untouched imports. An operator's response remains theirs.
              const withdrawn = await db.query<{ id: string }>(
                `update reply r set shown_on_site=false
                 from unnest($2::uuid[],$3::text[]) as u(id, digest)
                 where r.tenant_id=$1 and r.review_id=u.id and r.author_id='import'
                 and r.shown_on_site and not r.emailed and r.edited_at is null
                 and encode(sha256(convert_to(r.body, 'UTF8')), 'hex')=u.digest
                 returning r.review_id as id`,
                [tenantId, pairs.map((p) => p.id), pairs.map((p) => p.digest)],
              );
              for (const id of new Set(withdrawn.rows.map((r) => r.id))) {
                const match = restrictions.get(id);
                if (match?.state === "published")
                  mergeOutboxItems.push({
                    tenantId,
                    reviewId: id,
                    productId: match.productId,
                    cause: "publish_revision",
                    decisionId: null,
                    now,
                  });
              }
            }
            /** The first comparison of each matched review in this slice. Null: it matches. */
            const compared = new Map<
              string,
              { readonly diff: ExportRevisionDiff | null; readonly live: LiveReview }
            >();

            for (const { prep, matched } of merges) {
              const { row } = prep;
              if (row.replyBody && !hasReplySet.has(matched.id)) {
                hasReplySet.add(matched.id);
                const shownOnSite = canShow(matched.id, prep);
                storedReplies[shownOnSite ? "public" : "private"]++;
                repliesToInsert.push({
                  reviewId: matched.id,
                  shownOnSite,
                  body: row.replyBody,
                  postedAt: row.replyDate ?? now,
                });
                if (shownOnSite && matched.state === "published") {
                  mergeOutboxItems.push({
                    tenantId,
                    reviewId: matched.id,
                    productId: matched.productId,
                    cause: "publish_revision",
                    decisionId: null,
                    now,
                  });
                }
              }
              const current = liveById.get(matched.id);
              // Two rows of one run that match one review are already a shared-source warning.
              // Only their status disagreement opens an item, as before.
              if (current && !compared.has(matched.id))
                compared.set(matched.id, {
                  diff: exportRevisionDiff(current, prep, {
                    statusOnly: createdInRun.has(matched.id),
                    replyShown: canShow(matched.id, prep),
                  }),
                  live: current,
                });
              merged++;
            }

            if (repliesToInsert.length > 0) {
              await db.query(
                `insert into reply (tenant_id, review_id, shown_on_site, emailed, body, author_id, posted_at)
                 select $1::uuid, u.review_id, u.shown_on_site, false, u.body, 'import', u.posted_at
                 from unnest($2::uuid[], $3::boolean[], $4::text[], $5::timestamptz[])
                   with ordinality as u(review_id, shown_on_site, body, posted_at, ord)
                 order by u.ord`,
                [
                  tenantId,
                  repliesToInsert.map((r) => r.reviewId),
                  repliesToInsert.map((r) => r.shownOnSite),
                  repliesToInsert.map((r) => r.body),
                  repliesToInsert.map((r) => r.postedAt),
                ],
              );
              if (guard?.scopes.size)
                for (const reply of repliesToInsert) inserted.push(reply.reviewId);
            }

            const gained = await saveImportedAttributes(
              db,
              tenantId,
              merges.map(({ prep, matched }) => ({ reviewId: matched.id, row: prep.row })),
              now,
            );
            const refreshing = new Set(mergeOutboxItems.map((item) => item.reviewId));
            for (const { matched } of merges) {
              if (!gained.has(matched.id) || matched.state !== "published") continue;
              if (refreshing.has(matched.id)) continue;
              refreshing.add(matched.id);
              mergeOutboxItems.push({
                tenantId,
                reviewId: matched.id,
                productId: matched.productId,
                cause: "publish_revision",
                decisionId: null,
                now,
              });
            }

            if (mergeOutboxItems.length > 0) {
              await enqueueMany(db, mergeOutboxItems);
            }

            remoderationOpened += await reconcileRemoderationItems(
              db,
              tenantId,
              batchId,
              now,
              compared,
            );
          }
        }
      };
      const plan = await withTenantTransaction(pool, tenantId, writeSlice);
      if (plan) {
        await plan();
        await withTenantTransaction(pool, tenantId, writeSlice);
      }
      // Only after commit can we stop adding future aliases for this review.
      // Every merge still checks current and linked IDs, and never re-shows a reply.
      for (const id of inserted) guard?.inserted.add(id);
    }

    let total = 0;
    try {
      for await (const chunk of input.chunks) {
        if (chunk.length <= IMPORT_TX_CHUNK_SIZE) {
          await processSlice(chunk);
        } else {
          for (let offset = 0; offset < chunk.length; offset += IMPORT_TX_CHUNK_SIZE) {
            await processSlice(chunk.slice(offset, offset + IMPORT_TX_CHUNK_SIZE));
          }
        }
      }

      if (guard && guard.unreadCount > 0) {
        total += guard.unreadCount;
        unmappedCount += guard.unreadCount;
        for (const dropped of guard.unreadRows) {
          if (unmapped.length >= MAX_IMPORT_REPORT_DETAILS) break;
          unmapped.push(dropped);
        }
        unmapped.sort((a, b) => a.rowIndex - b.rowIndex);
      }

      const counts = {
        total,
        created,
        publishedOnImport,
        queuedForModeration,
        merged,
        remoderationOpened,
        conflictsOpened: remoderationOpened,
        tombstoneSkipped,
        unmapped: unmappedCount,
        conflicts: conflictCount,
        mediaNotImported,
        videosNotImported,
        repliesDropped,
      };

      // Everything but the stars after, which the completing statement counts and stores with it.
      const report: Omit<ReconciliationReport, "starsAfter"> = {
        sourceRows: total,
        acceptedRows: created + merged,
        created,
        merged,
        duplicates,
        remoderationOpened,
        published: landed.published,
        pending: landed.pending,
        held: landed.held,
        starsBefore: batch.starsBefore,
        verifiedClaimed: claims.verified,
        verifiedConfirmed: claims.confirmed,
        verifiedUnmatched: claims.verified - claims.confirmed,
        repliesPublic: storedReplies.public,
        repliesPrivate: storedReplies.private,
        repliesDiscarded: { total: repliesDropped, rows: discardedReplies },
        mediaLinksFound: mediaNotImported + videosNotImported,
        disclosuresHeld,
        unmappedCount,
        rejected: unmappedCount,
        skipped: tombstoneSkipped,
      };
      const noReadableRows = Boolean(total > 0 && guard && guard.unreadCount === total);
      const starsAfter = await withTenantTransaction(pool, tenantId, async (db) => {
        const completed = await db.query<{ starsAfter: StarCounts }>(
          `update import_batch
           set status = 'completed', counts = $2::jsonb, unmapped = $3::jsonb, finished_at = $4,
             reconciliation_report = $6::jsonb || jsonb_build_object('starsAfter', s.stars)
           from (select ${PUBLISHED_STARS} as stars) s
           where tenant_id = $1 and id = $5
           returning s.stars as "starsAfter"`,
          [
            tenantId,
            JSON.stringify({
              ...counts,
              ...part,
              ...(noReadableRows ? { noReadableRows: true } : {}),
            }),
            JSON.stringify(unmapped),
            clock.now(),
            batchId,
            JSON.stringify(report),
          ],
        );
        return requiredRow(completed.rows).starsAfter;
      });
      const reconciliationReport: ReconciliationReport = { ...report, starsAfter };
      return {
        batchId,
        source: input.source,
        counts,
        unmapped,
        conflicts,
        rejectedMediaUrls,
        reconciliationReport,
      };
    } catch (error) {
      await withTenantTransaction(pool, tenantId, async (db) => {
        await db.query(
          `update import_batch set status = 'failed', finished_at = $2 where tenant_id = $1 and id = $3`,
          [tenantId, clock.now(), batchId],
        );
      });
      throw error;
    }
  }

  function importWholeCsv(
    tenantId: string,
    format: CsvImportFormat,
    csvText: string,
    chunks: ImportRowChunkStream,
    guard?: CsvReplyGuard,
  ): Promise<ImportRunReport> {
    const { fileHash, legacyFileHashes } = csvImportHashes(format, csvText);
    return runImport(
      tenantId,
      {
        source: CSV_IMPORT_FORMATS[format].source,
        fileHash: csvBatchHash(format, fileHash),
        legacyFileHashes,
        chunks,
      },
      guard,
    );
  }

  function guardedCsv(
    tenantId: string,
    format: "judgeme_csv" | "okendo_csv" | "yotpo_csv",
    csv: string,
    options?: ImportOptions,
  ) {
    const guard = csvReplyGuard();
    // A confirmation changes how records read, so it takes the path that reads records.
    if (options?.confirmPublicReplies || possibleEmailOnly.test(csv))
      return importWholeCsv(
        tenantId,
        format,
        csv,
        csvBatches(tenantId, format, [csv], guard, IMPORT_TX_CHUNK_SIZE, 0, options),
        guard,
      );
    const { source, normalize } = CSV_IMPORT_FORMATS[format];
    const rows = indexedRows(
      csv,
      source,
      (record) => withRecordLanguage(normalize(record), record),
      guard,
    );
    guard.hasPrivateScoreConflict =
      format === "yotpo_csv" &&
      rows.some((row) => row.scoreConflict && row.replyBody && !row.replyIsPublic);
    if (rows.length > IMPORT_TX_CHUNK_SIZE)
      guard.plan = async () => {
        await planCsv(tenantId, format, csv, 0, { guard });
      };
    return importWholeCsv(tenantId, format, csv, [rows], guard);
  }

  function csvBatches(
    tenantId: string,
    format: CsvImportFormat,
    chunks: CsvStreamImportInput["chunks"],
    guard: CsvReplyGuard,
    batchSize = IMPORT_TX_CHUNK_SIZE,
    offset = 0,
    options?: ImportOptions,
  ) {
    const { source } = CSV_IMPORT_FORMATS[format];
    const normalize = csvNormalizer(format, options);
    async function* normalized(): AsyncGenerator<NormalizedImportRow> {
      let records = chunks;
      const withheld = new Set<number>();
      if (format === "judgeme_csv" || format === "yotpo_csv" || format === "okendo_csv") {
        const csv = await replayableCsv(chunks);
        records = [csv];
        guard.plan = async () => {
          await planCsv(tenantId, format, csv, offset, { guard }, options);
        };
        // A dual-score Yotpo export can include a private rejected reply even
        // without an email-only column. Check the actual record before planning.
        const checkEmail = possibleEmailOnly.test(csv);
        if (checkEmail || format === "yotpo_csv") {
          for await (const { record, rowIndex, headers } of streamCsvRecords(records, { source })) {
            if (
              rowIndex === 0 &&
              !checkEmail &&
              !(
                headers.includes("review_score") &&
                headers.includes("rating") &&
                headers.includes("comment_content")
              )
            )
              break;
            if (rowIndex % IMPORT_TX_CHUNK_SIZE === 0) await setImmediate();
            if (!(record.reply || record.comment_content)) continue;
            if (!checkEmail && record.rating === record.review_score) continue;
            const row = normalize(record);
            if (row?.replyEmailOnly) {
              await planCsv(tenantId, format, csv, offset, { guard, withheld }, options);
              delete guard.plan;
              break;
            }
            if (row?.scoreConflict && row.replyBody && !row.replyIsPublic) {
              guard.hasPrivateScoreConflict = true;
              if (!checkEmail) break;
            }
          }
        }
      }
      let ordinal = offset;
      for await (const { record, rowIndex } of streamCsvRecords(records, { source })) {
        const read = withRecordLanguage(normalize(record), record);
        if (!read) {
          guard.unreadCount++;
          if (guard.unreadRows.length < MAX_IMPORT_REPORT_DETAILS) {
            guard.unreadRows.push({
              rowIndex: offset + rowIndex,
              reason: unreadRecordReason(source, record),
            });
          }
          continue;
        }
        const row = { ...read, csvRow: rowIndex };
        yield withheld.has(ordinal++)
          ? { ...row, replyIsPublic: false, replyEmailOnly: "conflict" }
          : row;
      }
      // No later slice can introduce a previously unseen reference.
      delete guard.plan;
    }
    return batchByCountAndBytes(
      normalized(),
      batchSize,
      IMPORT_STREAM_CHUNK_BYTES,
      (row) => row.body.length + (row.title?.length ?? 0) + (row.replyBody?.length ?? 0) + 256,
    );
  }

  async function planCsv(
    tenantId: string,
    source: CsvImportFormat,
    payload: string,
    offset = 0,
    preflight?: { guard: CsvReplyGuard; withheld?: Set<number> },
    options?: ImportOptions,
  ): Promise<ImportPreview> {
    if (!Object.hasOwn(CSV_IMPORT_FORMATS, source) || !Number.isSafeInteger(offset) || offset < 0)
      throw new ReviewError("invalid_command");
    const format = CSV_IMPORT_FORMATS[source];
    const normalize = csvNormalizer(source, options);
    const deferredPlan = preflight !== undefined && !preflight.withheld;
    const rows: PreviewRow[] = [];
    // Forecast restrictions across all groups in this preview, even if an alias arrives last.
    const publicReplies: (ReturnType<typeof replyCandidate> & {
      key: string;
      index: number;
      ordinal: number;
      digest: string;
    })[] = [];
    const aliases = new Map<string, Set<string>>();
    const replyVariants = new Map<string, Set<string | null>>();
    let variantCount = 0;
    let hasSavedRestrictions = false;
    const emailOnly = new Set<string>();
    const scoreRestrictions = new Map<string, Set<string | undefined>>();
    const plannedVetoes = new Set<string>();
    let sawPublic = false;
    const scoped = new Map<string, Set<string>>();
    const unlinked: {
      ref: string;
      source: NormalizedImportRow["source"];
      productId: string | null;
      digest: string;
      variantId: string | undefined;
      declared: boolean;
    }[] = [];
    function restrict(key: string, variantId: string | undefined, declared = true) {
      if (preflight && !declared) {
        const variants = scoreRestrictions.get(key) ?? new Set<string | undefined>();
        variants.add(variantId);
        scoreRestrictions.set(key, variants);
        return;
      }
      if (!variantId) {
        emailOnly.add(key);
        return;
      }
      const variants = scoped.get(key) ?? new Set<string>();
      variants.add(variantId);
      scoped.set(key, variants);
    }
    const retained = deps.retainedKeyIds?.(tenantId) ?? [keyring.currentKeyId(tenantId)];
    const refs = new Map<string, MatchedReview>(),
      keys = new Map<string, MatchedReview>();
    let normalizedIndex = offset;
    const id = randomUUID();
    const records = streamCsvRecords([payload], {
      strictColumns: !preflight,
      source: format.source,
    });
    // No writes to reviews, outbox, contacts or import_batch. Matching is a forecast.
    await withTenantTransaction(pool, tenantId, async (db) => {
      await assertTenantActive(db, tenantId);
      for await (const group of batchByCountAndBytes(
        records,
        IMPORT_TX_CHUNK_SIZE,
        IMPORT_STREAM_CHUNK_BYTES,
        (r) => Object.values(r.record).reduce((sum, v) => sum + v.length, 0) + 256,
      )) {
        // A preflight only needs the current group's display fields.
        if (preflight) rows.length = 0;
        const ready: { item: PreparedRow; index: number }[] = [];
        const vetoes: MatchInput[] = [];
        const normalizedGroup = group.map(({ record, rowIndex }) => {
          if (!deferredPlan && rowIndex >= (preflight ? MAX_STREAM_REPLY_RESTRICTIONS : 100_001))
            throw new ReviewError("invalid_command");
          return { record, rowIndex, row: withRecordLanguage(normalize(record), record) };
        });
        const catalog = await sliceCatalog(
          deps,
          tenantId,
          normalizedGroup.flatMap(({ row }) => row ?? []),
        );
        const addVeto = (veto: MatchInput) => {
          if (deferredPlan) {
            // A repeated rejected copy cannot link a new review. Keep the
            // first restriction for the later alias, including its full scope.
            const { source: vetoSource, sourceId, replyBody, variantId, replyEmailOnly } = veto.row;
            const key = sha256Hex(
              JSON.stringify([
                vetoSource,
                sourceId,
                veto.resolvedProductId,
                variantId,
                replyBody,
                replyEmailOnly,
              ]),
            );
            if (plannedVetoes.has(key)) return;
            if (plannedVetoes.size >= MAX_STREAM_REPLY_RESTRICTIONS)
              throw new ReviewError("invalid_content", { reason: "too_many_reply_restrictions" });
            plannedVetoes.add(key);
          }
          vetoes.push(veto);
        };
        for (const { record, rowIndex, row } of normalizedGroup) {
          const item = row
            ? prepareImportRow(deps, tenantId, retained, row, normalizedIndex++, catalog)
            : null;
          // Earlier rejected rows already participate in the locked slice check.
          // Only a later veto can arrive too late to protect a proposed insert.
          if (deferredPlan) {
            if (!item || typeof item === "string") {
              if (!sawPublic || item !== "score_conflict" || !row?.replyBody || row.replyIsPublic)
                continue;
            } else if (row?.replyBody && row.replyIsPublic) sawPublic = true;
          }
          const index = rows.length;
          const rating = Number(record.review_score || record.rating);
          const validRating = Number.isInteger(rating) && rating >= 1 && rating <= 5;
          rows.push({
            row: offset + rowIndex + 1,
            action: "reject",
            // The reason every preview gives a record the vendor reader drops.
            reason: unreadRecordReason(format.source, record),
            productId: catalogKey(row?.productId ?? record.product_id ?? record.productid),
            sourceVariantId: catalogKey(
              row?.variantId || record.variant_id || record.variantid || record.product_variant_id,
            ),
            privateReply: !!row?.replyBody && !row.replyIsPublic,
            rating: validRating && !row?.scoreConflict ? rating : null,
          });
          if (!row || !item) continue;
          if (typeof item === "string") {
            rows[index] = { ...rows[index]!, reason: item };
            const veto = privateReplyVeto(catalog, row, item);
            if (veto) addVeto(veto);
            continue;
          }
          if (row.replyBody?.trim() && !item.row.replyBody) {
            const veto = privateReplyVeto(catalog, row, "invalid_content");
            if (veto) addVeto(veto);
          }
          rows[index] = {
            ...rows[index]!,
            productId: catalogKey(item.resolvedProductId),
            reason: hasImportDisclosure(record)
              ? "disclosure"
              : row.visibilityUnconfirmed
                ? "unconfirmed_visibility"
                : row.ratingOnly && row.sourceStatus === "published"
                  ? "rating_only"
                  : row.sourceStatus,
          };
          ready.push({ item, index });
        }
        const items: MatchInput[] = ready.map((x) => x.item);
        items.push(...vetoes);
        if (items.length === 0) {
          await setImmediate();
          continue;
        }
        const erased = await batchTombstoneHits(db, tenantId, {
          importKeys: items.flatMap((x) => x.keyCandidates),
          refs: items.flatMap(({ row }) =>
            row.sourceId ? [{ source: row.source, sourceId: row.sourceId }] : [],
          ),
        });
        await loadImportMatches(db, tenantId, items, refs, keys);
        hasSavedRestrictions ||= erased.hasReplyRestrictions;
        const checkReplies = !preflight && vetoes.length > 0;
        const candidates: Array<ReturnType<typeof replyCandidate> & { index: number }> = [];
        for (const { item, index } of ready) {
          const { row } = item;
          const ref = row.sourceId ? row.source + "\0" + row.sourceId : null;
          const base = rows[index]!;
          if (
            awaitingScrub(item, refs, keys) ||
            (ref && erased.refs.has(ref)) ||
            item.keyCandidates.some((k) => erased.importKeys.has(k))
          ) {
            rows[index] = {
              ...base,
              action: "skip",
              reason: "erased",
              rating: null,
              productId: null,
              sourceVariantId: null,
              privateReply: false,
            };
            continue;
          }
          let match = matchImportRow(item, refs, keys);
          if (match) {
            const conflict = mappingConflict(item, match);
            rows[index] = {
              ...base,
              action: conflict ? "reject" : "merge",
              reason: conflict ?? (ref && refs.has(ref) ? "external_id" : "content_match"),
            };
            if (conflict) continue;
            if (ref) refs.set(ref, match);
          } else {
            rows[index] = {
              ...base,
              action: row.sourceStatus === "published" ? "create" : "hold",
            };
            match = {
              id: randomUUID(),
              variantId: row.variantId ?? null,
              productId: item.resolvedProductId,
              state: row.sourceStatus,
            };
            if (ref) refs.set(ref, match);
            keys.set(item.importKey, match);
          }
          if (row.sourceId && (preflight || hasSavedRestrictions)) {
            const ids = aliases.get(match.id) ?? new Set<string>();
            ids.add(row.sourceId);
            aliases.set(match.id, ids);
          }
          if (!checkReplies && !row.replyBody) continue;
          const candidate = replyCandidate(item, match);
          if (checkReplies) candidates.push({ ...candidate, index });
          if (candidate.digest && !match.variantId) {
            const key = match.id + ":" + candidate.digest;
            const values = replyVariants.get(key) ?? new Set<string | null>();
            if (!values.has(candidate.variantId)) variantCount++;
            values.add(candidate.variantId);
            replyVariants.set(key, values);
          }
          if (row.replyEmailOnly && row.replyBody) {
            restrict(
              match.id + ":" + (candidate.digest ?? sha256Hex(row.replyBody)),
              row.variantId,
            );
          } else if (row.replyIsPublic && candidate.digest) {
            publicReplies.push({
              ...candidate,
              digest: candidate.digest,
              key: match.id + ":" + candidate.digest,
              index,
              ordinal: item.index,
            });
          }
        }
        // Deferred replay only retains matches and public proposals. A large
        // number of rejected or repeated rows must not evict a previous veto.
        if (
          deferredPlan &&
          Math.max(refs.size, keys.size, publicReplies.length, variantCount) >
            MAX_STREAM_REPLY_RESTRICTIONS
        )
          throw new ReviewError("invalid_command");
        // Resolve the whole group first. A later row can link a private source
        // reference to a different source ID with the same review content.
        const pending = [];
        for (const veto of vetoes) {
          const { sourceId, replyBody, variantId } = veto.row;
          const ref = veto.row.source + "\0" + sourceId;
          const match = refs.get(ref);
          if (!replyBody || erased.refs.has(ref)) continue;
          if (!match) {
            unlinked.push({
              declared: Boolean(veto.row.replyEmailOnly),
              ref,
              source: veto.row.source,
              productId: veto.resolvedProductId,
              digest: sha256Hex(replyBody),
              variantId,
            });
            continue;
          }
          if (!matchesVeto(veto, match)) continue;
          const digest = sha256Hex(replyBody);
          restrict(match.id + ":" + digest, variantId, Boolean(veto.row.replyEmailOnly));
          pending.push({
            id: match.id,
            digest,
            variantId: variantId ?? null,
          });
        }
        const blocked = await restrictedReplies(db, tenantId, candidates, pending);
        for (const { id: reviewId, digest, index } of candidates) {
          if (digest && blocked.get(reviewId)?.has(digest))
            rows[index] = { ...rows[index]!, privateReply: true };
        }
        await setImmediate();
      }
      if (!rows.length && !deferredPlan) throw new ReviewError("invalid_content");
      // Count the cross-product without constructing it. Each distinct
      // digest needs one lookup with its own set of effective variants.
      if (preflight || hasSavedRestrictions) {
        const unique = new Map<string, (typeof publicReplies)[number]>();
        let checks = 0;
        for (const candidate of publicReplies) {
          let first = unique.get(candidate.key);
          if (!first) {
            first = { ...candidate };
            unique.set(candidate.key, first);
            const ids = aliases.get(candidate.id) ?? new Set<string>();
            const values = replyVariants.get(candidate.key) ?? new Set([candidate.variantId]);
            const extra = ids.size
              ? ids.size * values.size - (candidate.sourceId ? 1 : 0)
              : values.size - 1;
            if (extra > 0) {
              checks = countReplyChecks(checks, extra);
              first.scope = { aliases: ids, variants: values, checks: extra };
            }
          }
          if (preflight && first.scope) preflight.guard.scopes.set(candidate.ordinal, first.scope);
        }
        if (!preflight) {
          const probes = [...unique.values()];
          for (let start = 0; start < probes.length; start += IMPORT_TX_CHUNK_SIZE) {
            const batch = probes.slice(start, start + IMPORT_TX_CHUNK_SIZE);
            const blocked = await restrictedReplies(db, tenantId, batch);
            for (const candidate of batch)
              if (blocked.get(candidate.id)?.has(candidate.digest)) emailOnly.add(candidate.key);
          }
        }
      }
      // A rejected score cannot create a reference. A later accepted alias can.
      for (const veto of unlinked) {
        const match = refs.get(veto.ref);
        if (
          match &&
          match.state !== "erased" &&
          sameImportProduct(veto.source, veto.productId, match.productId) &&
          (!veto.variantId || !match.variantId || veto.variantId === match.variantId)
        )
          restrict(match.id + ":" + veto.digest, veto.variantId, veto.declared);
      }
      // A private copy can carry variant evidence for the same text. Check
      // each observed variant once, even if many source IDs repeat that text.
      const scoreHolds = new Set<string>();
      for (const [key, observed] of replyVariants) {
        const scores = scoreRestrictions.get(key);
        const marked = scoped.get(key);
        if (!scores && !marked) continue;
        for (const variant of observed) {
          if (variant && marked?.has(variant)) emailOnly.add(key);
          if (scores && (!variant || scores.has(variant))) scoreHolds.add(key);
        }
      }
      // A specific variant can hold a new unscoped reply, but cannot withdraw one
      // that was already public. Let the same store query decide both paths.
      if (scoped.size) {
        for (let start = 0; start < publicReplies.length; start += IMPORT_TX_CHUNK_SIZE) {
          const unscoped = [];
          const pending = [];
          for (const candidate of publicReplies.slice(start, start + IMPORT_TX_CHUNK_SIZE)) {
            const variants = scoped.get(candidate.key);
            if (!variants) continue;
            if (candidate.variantId && !replyVariants.get(candidate.key)?.has(null)) {
              if (variants.has(candidate.variantId)) emailOnly.add(candidate.key);
            } else {
              unscoped.push({ ...candidate, variantId: null });
              pending.push({
                id: candidate.id,
                digest: candidate.digest,
                variantId: variants.values().next().value!,
              });
            }
          }
          const blocked = await restrictedReplies(db, tenantId, unscoped, pending);
          for (const candidate of unscoped)
            if (blocked.get(candidate.id)?.has(candidate.digest)) emailOnly.add(candidate.key);
        }
      }
      // A matching sibling must also hold the first copy of that text. Only
      // new inserts use this forecast. Existing replies require a locked match.
      if (scoreRestrictions.size) {
        for (const { key, variantId } of publicReplies) {
          const variants = scoreRestrictions.get(key);
          if (variants && (!variantId || variants.has(undefined) || variants.has(variantId)))
            scoreHolds.add(key);
        }
      }
      for (const { key, index, ordinal } of publicReplies) {
        if (preflight && scoreHolds.has(key)) preflight.guard.scoreHolds.add(ordinal);
        if (!emailOnly.has(key)) continue;
        if (preflight) preflight.withheld?.add(ordinal);
        else rows[index] = { ...rows[index]!, privateReply: true };
      }
      if (preflight) return;
      await db.query(
        "insert into import_preview(tenant_id,id,source,created_at,manifest) values($1,$2,$3,$4,$5::jsonb)",
        [tenantId, id, format.source, clock.now(), JSON.stringify(rows)],
      );
    });
    return { id, rows };
  }

  return {
    listImports: (tenantId, options) =>
      withTenantTransaction(pool, tenantId, async (db) => {
        if (options?.fileId !== undefined) {
          if (!IMPORT_FILE_ID_HEX.test(options.fileId)) {
            throw new ReviewError("invalid_command", { field: "fileId" });
          }
          const { rows } = await db.query<ImportHistoryRecord>(
            `select id as "batchId", source, status::text as status, file_hash as "fileHash",
                    case when status = 'completed' then counts - 'part' end as counts,
                    counts->'part' as part,
                    created_at as "startedAt", finished_at as "finishedAt",
                    case when status = 'completed' then reconciliation_report end
                      as "reconciliationReport"
             from import_batch
             where tenant_id = $1 and source <> 'shop_app' and counts->'part'->>'fileId' = $2
             order by created_at desc, id
             limit $3`,
            [tenantId, options.fileId, IMPORT_FILE_PARTS_LIMIT],
          );
          return rows;
        }
        // Fetch the 50 most recent distinct import files/batches so a >50-part file (for example
        // 100,001 rows in 51 parts) still returns every one of its parts together.
        const { rows } = await db.query<ImportHistoryRecord>(
          `with recent_groups as (
             select coalesce(counts->'part'->>'fileId', id::text) as group_key,
                    max(created_at) as latest_at
             from import_batch
             where tenant_id = $1 and source <> 'shop_app'
             group by 1
             order by latest_at desc, group_key
             limit $2
           )
           select b.id as "batchId", b.source, b.status::text as status, b.file_hash as "fileHash",
                  case when b.status = 'completed' then b.counts - 'part' end as counts,
                  b.counts->'part' as part,
                  b.created_at as "startedAt", b.finished_at as "finishedAt",
                  case when b.status = 'completed' then b.reconciliation_report end
                    as "reconciliationReport"
           from import_batch b
           join recent_groups g
             on g.group_key = coalesce(b.counts->'part'->>'fileId', b.id::text)
           where b.tenant_id = $1 and b.source <> 'shop_app'
           order by b.created_at desc, b.id
           limit $3`,
          [tenantId, IMPORT_HISTORY_LIMIT, IMPORT_HISTORY_MAX_ROWS],
        );
        return rows;
      }),
    importJudgemeCsv: (tenantId, csvText, options) =>
      guardedCsv(tenantId, "judgeme_csv", csvText, options),
    importOkendoCsv: (tenantId, csvText, options) =>
      guardedCsv(tenantId, "okendo_csv", csvText, options),
    importTrustpilotCsv: (tenantId, csvText) => {
      const guard = csvReplyGuard();
      return importWholeCsv(
        tenantId,
        "trustpilot_csv",
        csvText,
        [indexedRows(csvText, "import_trustpilot", normalizeTrustpilotRecord, guard)],
        guard,
      );
    },
    importPowerReviewsCsv: async (tenantId, csvText) => {
      const guard = csvReplyGuard();
      return importWholeCsv(
        tenantId,
        "powerreviews_csv",
        csvText,
        [indexedRows(csvText, "import_powerreviews", normalizePowerReviewsRecord, guard)],
        guard,
      );
    },
    importPowerReviewsXml: async (tenantId, xmlText) =>
      runImport(tenantId, {
        source: "import_powerreviews",
        fileHash: sha256Hex(`powerreviews-xml:${xmlText}`),
        chunks: [parsePowerReviewsXml(xmlText)],
      }),
    importYotpoCsv: async (tenantId, csvText) => guardedCsv(tenantId, "yotpo_csv", csvText),
    importLooxCsv: async (tenantId, csvText) => {
      const guard = csvReplyGuard();
      return importWholeCsv(
        tenantId,
        "loox_csv",
        csvText,
        csvBatches(tenantId, "loox_csv", [csvText], guard),
        guard,
      );
    },
    importJunipCsv: async (tenantId, csvText) => {
      const guard = csvReplyGuard();
      return importWholeCsv(
        tenantId,
        "junip_csv",
        csvText,
        csvBatches(tenantId, "junip_csv", [csvText], guard),
        guard,
      );
    },
    importKlaviyoCsv: async (tenantId, csvText) => {
      const guard = csvReplyGuard();
      return importWholeCsv(
        tenantId,
        "klaviyo_csv",
        csvText,
        csvBatches(tenantId, "klaviyo_csv", [csvText], guard),
        guard,
      );
    },
    importReviewsIoCsv: async (tenantId, csvText) => {
      const guard = csvReplyGuard();
      return importWholeCsv(
        tenantId,
        "reviewsio_csv",
        csvText,
        csvBatches(tenantId, "reviewsio_csv", [csvText], guard),
        guard,
      );
    },
    async readPreview(tenantId, id) {
      return withTenantTransaction(pool, tenantId, async (db) => {
        await assertTenantActive(db, tenantId);
        const res = await db.query<ImportPreview>(
          "select id,manifest as rows from import_preview where tenant_id=$1 and id=$2",
          [tenantId, id],
        );
        return res.rows[0] ?? null;
      });
    },
    previewCsv: (tenantId, source, payload, offset, options) =>
      planCsv(tenantId, source, payload, offset, undefined, options),
    async importCsvStream(tenantId, input) {
      const format = Object.hasOwn(CSV_IMPORT_FORMATS, input.source)
        ? CSV_IMPORT_FORMATS[input.source]
        : undefined;
      const batchSize = input.batchSize ?? IMPORT_TX_CHUNK_SIZE;
      if (
        !format ||
        !/^[0-9a-f]{64}$/.test(input.fileHash) ||
        !Number.isSafeInteger(batchSize) ||
        batchSize < 1 ||
        batchSize > IMPORT_TX_CHUNK_SIZE
      ) {
        throw new ReviewError("invalid_command");
      }
      const guard = csvReplyGuard();
      return runImport(
        tenantId,
        {
          source: format.source,
          fileHash: csvBatchHash(input.source, input.fileHash, input.part),
          ...(!input.part?.fileId && input.legacyFileHashes
            ? { legacyFileHashes: input.legacyFileHashes }
            : {}),
          chunks: csvBatches(
            tenantId,
            input.source,
            input.chunks,
            guard,
            batchSize,
            input.part?.offset,
            { confirmPublicReplies: input.confirmPublicReplies === true },
          ),
          part: input.part,
        },
        guard,
      );
    },
    importNormalizedRows: (tenantId, input) =>
      runImport(tenantId, { ...input, chunks: [input.rows] }),
    importNormalizedStream: (tenantId, input) => runImport(tenantId, input),
  };
}
