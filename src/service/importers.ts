import { restrictedReplies, saveReplyRestrictions } from "../store/import-reply-restrictions.ts";
import { confirmImportPurchases } from "../store/import-evidence.ts";
import { hasImportDisclosure, importRowConflict } from "../domain/csv-vendors.ts";
import { detectLanguage } from "../domain/locales.ts";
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
  deriveImportKey,
  importKeyWindow,
  normalizeJudgemeRecord,
  normalizeOkendoRecord,
  normalizePowerReviewsRecord,
  normalizeTrustpilotRecord,
  normalizeYotpoRecord,
  parseJudgemeCsv,
  parseOkendoCsv,
  parseYotpoCsv,
  parsePowerReviewsCsv,
  parsePowerReviewsXml,
  parseTrustpilotCsv,
  productMatchKeys,
  type CsvRecordNormalizer,
  withRecordLanguage,
  type ImportRowChunkStream,
  type ImportSource,
  type NormalizedImportRow,
} from "../domain/import-key.ts";
import {
  normalizeJunipRecord,
  normalizeKlaviyoRecord,
  normalizeLooxRecord,
  normalizeReviewsIoRecord,
  streamJunipCsv,
  streamKlaviyoCsv,
  streamLooxCsv,
  streamReviewsIoCsv,
} from "../domain/importers-expanded.ts";
import type { Keyring } from "../domain/keyring.ts";
import { newestProductNames, type NamedProduct } from "../domain/product-name.ts";
import { lintMerchantReply } from "../domain/reply-lint.ts";
import {
  heldBackAs,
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

function csvBatchHash(format: CsvImportFormat, fileSha256: string): string {
  return sha256Hex(`${format}:${fileSha256}`);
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

const MAX_REPLY_CHARS = 5000;

function validReplyText(reply: string): boolean {
  return reply.length <= MAX_REPLY_CHARS && !hasControlChars(reply, true);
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

const IMPORT_HISTORY_LIMIT = 50;
/** A run this old lost its server, so the same file may be tried again. */
const IMPORT_ABANDONED_MS = 15 * 60_000;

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
  /** Optional host order lookup for re-verifying imported purchase claims (§7.2). */
  readonly verifyOrderMatch?: (input: {
    readonly tenantId: string;
    readonly email: string;
    readonly productId: string;
  }) => Promise<boolean>;
  /** Retained key IDs (for checking erasure tombstones & matches across key rotations). */
  readonly retainedKeyIds?: (tenantId: string) => readonly string[];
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
  ): Promise<ImportPreview>;
  readPreview?(tenantId: string, id: string): Promise<ImportPreview | null>;
  /** The newest imports of this store. Leaves out the Shop app sync, which nobody starts by hand. */
  listImports(tenantId: string): Promise<readonly ImportHistoryEntry[]>;
  importJudgemeCsv(tenantId: string, csvText: string): Promise<ImportReport>;
  importOkendoCsv(tenantId: string, csvText: string): Promise<ImportReport>;
  importTrustpilotCsv(tenantId: string, csvText: string): Promise<ImportReport>;
  importPowerReviewsCsv(tenantId: string, csvText: string): Promise<ImportReport>;
  importPowerReviewsXml(tenantId: string, xmlText: string): Promise<ImportReport>;
  importYotpoCsv(tenantId: string, csvText: string): Promise<ImportReport>;
  importLooxCsv(tenantId: string, csvText: string): Promise<ImportReport>;
  importJunipCsv(tenantId: string, csvText: string): Promise<ImportReport>;
  importKlaviyoCsv(tenantId: string, csvText: string): Promise<ImportReport>;
  importReviewsIoCsv(tenantId: string, csvText: string): Promise<ImportReport>;
  /** Parses a CSV export incrementally from `chunks`. */
  importCsvStream(tenantId: string, input: CsvStreamImportInput): Promise<ImportReport>;
  importNormalizedRows(
    tenantId: string,
    input: {
      readonly source: ImportSource;
      readonly fileHash: string;
      readonly rows: readonly NormalizedImportRow[];
      readonly existingRefMode?: ExistingRefMode;
    },
  ): Promise<ImportReport>;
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
  ): Promise<ImportReport>;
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
}

function csvReplyGuard(): CsvReplyGuard {
  return { scopes: new Map(), inserted: new Set(), scoreHolds: new Set(), checks: 0 };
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

function namedProducts({ row, resolvedProductId: productId }: PreparedRow): NamedProduct[] {
  const name = row.productName;
  return productId && name ? [{ productId, name, namedAt: row.submittedAt }] : [];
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
):
  | PreparedRow
  | "invalid_content"
  | "product_unmatched"
  | "variant_conflict"
  | "product_conflict"
  | "score_conflict" {
  const { keyring, resolveProductId } = deps;
  const conflict = importRowConflict(sliceRow);
  if (conflict) return conflict;
  const parsedContent = parseImportedContent(sliceRow);
  const parsedName = parseAuthorDisplayName(sliceRow.authorName);
  const replyBody = sliceRow.replyBody?.trim() || null;
  const replyOk =
    replyBody === null || (validReplyText(replyBody) && lintMerchantReply(replyBody).clean);
  if (!parsedContent.ok || !parsedName.ok || !replyOk) {
    return "invalid_content";
  }
  const row: NormalizedImportRow = { ...sliceRow, authorName: parsedName.value, replyBody };
  let resolvedProductId: string | null = null;
  if (row.subjectKind === "product") {
    resolvedProductId = resolveProductId({
      productId: row.productId,
      handle: row.productHandle,
      sku: row.sku,
    });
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
  deps: ImportServiceDeps,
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
  const resolvedProductId =
    row.subjectKind === "product"
      ? deps.resolveProductId({ productId: row.productId, handle: row.productHandle, sku: row.sku })
      : null;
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
  ): Promise<ImportReport> {
    const now = clock.now();
    const part = input.part ? { part: input.part } : {};
    const firstRow = input.part?.offset ?? 0;
    const existingRefMode = input.existingRefMode ?? "remoderate";

    const batchId = await withTenantTransaction(pool, tenantId, async (db) => {
      await assertTenantActive(db, tenantId);
      await db.query(`select pg_advisory_xact_lock(hashtextextended($1::text || ':import', 0))`, [
        tenantId,
      ]);
      const fileHashes = [input.fileHash, ...(input.legacyFileHashes ?? [])];
      // An import that read no reviews is not done, and neither is one whose server went away.
      await db.query(
        `update import_batch set status = 'failed'
         where tenant_id = $1 and file_hash = any($2::text[])
           and ((status = 'completed' and counts->>'total' = '0')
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

      const batchInsert = await db.query<{ id: string }>(
        `insert into import_batch (tenant_id, source, file_hash, status, counts, created_at)
         values ($1, $2, $3, 'running', $4::jsonb, $5)
         returning id`,
        [tenantId, input.source, input.fileHash, JSON.stringify(part), now],
      );
      return requiredRow(batchInsert.rows).id;
    });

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

    async function processSlice(slice: readonly NormalizedImportRow[]): Promise<void> {
      const prepared: PreparedRow[] = [];
      const vetoes: MatchInput[] = [];
      const candidateKeySet = new Set<string>();
      const refMap = new Map<string, { source: string; sourceId: string }>();

      for (const sliceRow of slice) {
        const i = firstRow + total++;
        if (i % IMPORT_ROWS_PER_TICK === 0) await setImmediate();
        const result = prepareImportRow(deps, tenantId, retainedKeys, sliceRow, i);
        if (result !== "invalid_content") {
          const row = sliceRow;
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
            const veto = privateReplyVeto(deps, sliceRow, result);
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
            unmapped.push({ rowIndex: i, reason: result });
          continue;
        }
        const { row, keyCandidates } = result;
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
              );
              return live.filter((item) => {
                if (!awaitingScrub(item, existingByRef, existingByKey)) return true;
                tombstoneSkipped++;
                return false;
              });
            })
          : prepared;

      if (probed.length === 0 && !vetoes.length) return;

      if (verifyOrderMatch) {
        // Share identical lookups only within this tenant and bounded slice.
        const checks = new Map<
          string,
          { productId: string; email: string; items: PreparedRow[] }
        >();
        for (const item of probed) {
          const productId = item.resolvedProductId;
          const email = item.row.authorEmail?.trim().toLowerCase();
          if (!productId || !email) continue;
          const key = JSON.stringify([productId, email]);
          const check = checks.get(key) ?? { productId, email, items: [] };
          check.items.push(item);
          checks.set(key, check);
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
                productId: job.productId,
              });
              for (const item of job.items) item.verifiedOrder = verified;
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
                unmapped.push({ rowIndex: item.index, reason: conflict });
              continue;
            }
            if (item.row.sourceId) {
              existingByRef.set(`${item.row.source}\0${item.row.sourceId}`, matched);
            }
            if (existingRefMode !== "noop" && item.row.replyEmailOnly)
              restrictedInputs.push({ row: item.row, resolvedProductId: matched.productId });
            names.push(...namedProducts(item));
            merges.push({ prep: item, matched });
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
          names.push(...namedProducts(item));
          newPlans.push(plan);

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
          Boolean(
            row.replyIsPublic &&
            row.replyBody &&
            !guard?.scoreHolds.has(index) &&
            !privateBodies.get(id)?.has(sha256Hex(row.replyBody)),
          );

        if (newPlans.length > 0) {
          if (!verifyOrderMatch) {
            const purchases = await confirmImportPurchases(
              db,
              tenantId,
              keyring,
              newPlans
                .filter(({ prep }) => prep.row.vendorVerifiedClaim)
                .map(({ prep }) => ({
                  item: prep,
                  productId: prep.resolvedProductId,
                  email: prep.row.authorEmail,
                  orderId: prep.row.orderId,
                  writtenAt:
                    prep.row.submittedAt.getTime() > 0 ? prep.row.submittedAt.toISOString() : null,
                })),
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
                withReply.map(({ prep, reviewId }) => canShow(reviewId, prep)),
                withReply.map((p) => p.prep.row.replyBody),
                withReply.map((p) => p.prep.row.replyDate ?? now),
              ],
            );
            if (guard?.scopes.size) for (const p of withReply) inserted.push(p.reviewId);
          }

          const screenReviewIds: string[] = [];
          const screenStates: Exclude<ScreeningState, "not_run">[] = [];
          const flagReviewIds: string[] = [];
          const flagChecks: FlagCheck[] = [];
          const flagSpans: (string | null)[] = [];
          const publishedPlans: NewRowPlan[] = [];

          for (const plan of newPlans) {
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
            const replyCandidateIds = [
              ...new Set(
                merges
                  .filter(({ prep }) => Boolean(prep.row.replyBody))
                  .map(({ matched }) => matched.id),
              ),
            ];
            const hasReplySet = new Set<string>();
            if (replyCandidateIds.length > 0) {
              const existingReplies = await db.query<{ reviewId: string }>(
                `select distinct review_id as "reviewId"
                 from reply
                 where tenant_id = $1 and review_id = any($2::uuid[])`,
                [tenantId, replyCandidateIds],
              );
              for (const row of existingReplies.rows) hasReplySet.add(row.reviewId);
            }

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
            const remoderationItems: {
              readonly reviewId: string;
              readonly statusBefore: string;
              readonly statusAfter: string;
            }[] = [];

            for (const { prep, matched } of merges) {
              const { row } = prep;
              if (row.replyBody && !hasReplySet.has(matched.id)) {
                hasReplySet.add(matched.id);
                const shownOnSite = canShow(matched.id, prep);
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
              const effectiveMatchesPublished = matched.state === "published";
              const sourceIsPublished = row.sourceStatus === "published";
              if (effectiveMatchesPublished !== sourceIsPublished) {
                remoderationItems.push({
                  reviewId: matched.id,
                  statusBefore: matched.state,
                  statusAfter: row.sourceStatus,
                });
                remoderationOpened++;
              }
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

            if (mergeOutboxItems.length > 0) {
              await enqueueMany(db, mergeOutboxItems);
            }

            if (remoderationItems.length > 0) {
              await db.query(
                `insert into remoderation_item
                   (tenant_id, review_id, import_batch_id, source_status_before, source_status_after, created_at)
                 select $1::uuid, u.review_id, $2::uuid, u.status_before, u.status_after, $3::timestamptz
                 from unnest($4::uuid[], $5::text[], $6::text[])
                   with ordinality as u(review_id, status_before, status_after, ord)
                 order by u.ord`,
                [
                  tenantId,
                  batchId,
                  now,
                  remoderationItems.map((r) => r.reviewId),
                  remoderationItems.map((r) => r.statusBefore),
                  remoderationItems.map((r) => r.statusAfter),
                ],
              );
            }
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

      const counts = {
        total,
        created,
        publishedOnImport,
        queuedForModeration,
        merged,
        remoderationOpened,
        tombstoneSkipped,
        unmapped: unmappedCount,
        conflicts: conflictCount,
        mediaNotImported,
      };

      await withTenantTransaction(pool, tenantId, async (db) => {
        await db.query(
          `update import_batch
           set status = 'completed', counts = $2::jsonb, unmapped = $3::jsonb, finished_at = $4
           where tenant_id = $1 and id = $5`,
          [
            tenantId,
            JSON.stringify({ ...counts, ...part }),
            JSON.stringify(unmapped),
            clock.now(),
            batchId,
          ],
        );
      });

      return {
        batchId,
        source: input.source,
        counts,
        unmapped,
        conflicts,
        rejectedMediaUrls,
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
  ): Promise<ImportReport> {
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
  ) {
    const parse = {
      judgeme_csv: parseJudgemeCsv,
      okendo_csv: parseOkendoCsv,
      yotpo_csv: parseYotpoCsv,
    }[format];
    const guard = csvReplyGuard();
    if (possibleEmailOnly.test(csv))
      return importWholeCsv(
        tenantId,
        format,
        csv,
        csvBatches(tenantId, format, [csv], guard),
        guard,
      );
    const rows = parse(csv);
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
  ) {
    const { normalize, source } = CSV_IMPORT_FORMATS[format];
    async function* normalized(): AsyncGenerator<NormalizedImportRow> {
      let records = chunks;
      const withheld = new Set<number>();
      if (format === "judgeme_csv" || format === "yotpo_csv" || format === "okendo_csv") {
        const csv = await replayableCsv(chunks);
        records = [csv];
        guard.plan = async () => {
          await planCsv(tenantId, format, csv, offset, { guard });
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
              await planCsv(tenantId, format, csv, offset, { guard, withheld });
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
      for await (const { record } of streamCsvRecords(records, { source })) {
        const row = withRecordLanguage(normalize(record), record);
        if (!row) continue;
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
  ): Promise<ImportPreview> {
    if (!Object.hasOwn(CSV_IMPORT_FORMATS, source) || !Number.isSafeInteger(offset) || offset < 0)
      throw new ReviewError("invalid_command");
    const format = CSV_IMPORT_FORMATS[source];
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
        for (const { record, rowIndex } of group) {
          if (!deferredPlan && rowIndex >= (preflight ? MAX_STREAM_REPLY_RESTRICTIONS : 100_001))
            throw new ReviewError("invalid_command");
          const row = withRecordLanguage(format.normalize(record), record);
          const item = row
            ? prepareImportRow(deps, tenantId, retained, row, normalizedIndex++)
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
            reason:
              validRating && !(record.body || record.review_content)
                ? "rating_only"
                : "invalid_content",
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
            const veto = privateReplyVeto(deps, row, item);
            if (veto && deferredPlan) {
              // A repeated rejected copy cannot link a new review. Keep the
              // first restriction for the later alias, including its full scope.
              const {
                source: vetoSource,
                sourceId,
                replyBody,
                variantId,
                replyEmailOnly,
              } = veto.row;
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
              if (plannedVetoes.has(key)) continue;
              if (plannedVetoes.size >= MAX_STREAM_REPLY_RESTRICTIONS)
                throw new ReviewError("invalid_content", { reason: "too_many_reply_restrictions" });
              plannedVetoes.add(key);
            }
            if (veto) vetoes.push(veto);
            continue;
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
    listImports: (tenantId) =>
      withTenantTransaction(pool, tenantId, async (db) => {
        const { rows } = await db.query<ImportHistoryEntry>(
          `select id as "batchId", source, status::text as status,
                  case when status = 'completed' then counts - 'part' end as counts,
                  counts->'part' as part,
                  created_at as "startedAt", finished_at as "finishedAt"
           from import_batch
           where tenant_id = $1 and source <> 'shop_app'
           order by created_at desc, id
           limit $2`,
          [tenantId, IMPORT_HISTORY_LIMIT],
        );
        return rows;
      }),
    importJudgemeCsv: (tenantId, csvText) => guardedCsv(tenantId, "judgeme_csv", csvText),
    importOkendoCsv: (tenantId, csvText) => guardedCsv(tenantId, "okendo_csv", csvText),
    importTrustpilotCsv: (tenantId, csvText) =>
      importWholeCsv(tenantId, "trustpilot_csv", csvText, [parseTrustpilotCsv(csvText)]),
    importPowerReviewsCsv: async (tenantId, csvText) =>
      importWholeCsv(tenantId, "powerreviews_csv", csvText, [parsePowerReviewsCsv(csvText)]),
    importPowerReviewsXml: async (tenantId, xmlText) =>
      runImport(tenantId, {
        source: "import_powerreviews",
        fileHash: sha256Hex(`powerreviews-xml:${xmlText}`),
        chunks: [parsePowerReviewsXml(xmlText)],
      }),
    importYotpoCsv: async (tenantId, csvText) => guardedCsv(tenantId, "yotpo_csv", csvText),
    importLooxCsv: async (tenantId, csvText) =>
      importWholeCsv(tenantId, "loox_csv", csvText, streamLooxCsv(csvText)),
    importJunipCsv: async (tenantId, csvText) =>
      importWholeCsv(tenantId, "junip_csv", csvText, streamJunipCsv(csvText)),
    importKlaviyoCsv: async (tenantId, csvText) =>
      importWholeCsv(tenantId, "klaviyo_csv", csvText, streamKlaviyoCsv(csvText)),
    importReviewsIoCsv: async (tenantId, csvText) =>
      importWholeCsv(tenantId, "reviewsio_csv", csvText, streamReviewsIoCsv(csvText)),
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
    previewCsv: (tenantId, source, payload, offset) => planCsv(tenantId, source, payload, offset),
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
          fileHash: csvBatchHash(input.source, input.fileHash),
          ...(input.legacyFileHashes ? { legacyFileHashes: input.legacyFileHashes } : {}),
          chunks: csvBatches(
            tenantId,
            input.source,
            input.chunks,
            guard,
            batchSize,
            input.part?.offset,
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
