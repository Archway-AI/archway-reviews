import { detectLanguage } from "../domain/locales.ts";
import { createHash, randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type pg from "pg";
import {
  bodyHash,
  hasControlChars,
  parseAuthorDisplayName,
  parseReviewContent,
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
  parsePowerReviewsCsv,
  parsePowerReviewsXml,
  parseTrustpilotCsv,
  parseYotpoCsv,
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
import { batchByCountAndBytes, streamCsvRecords } from "../domain/streaming-import.ts";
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

function isImportableReply(reply: string): boolean {
  return (
    reply.length <= MAX_REPLY_CHARS &&
    !hasControlChars(reply, true) &&
    lintMerchantReply(reply).clean
  );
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
  /** Gone, broken, too large, or more than a review holds. */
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

export interface ImportService {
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

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function productHashKey(productId: string | null, hash: string): string {
  return `${productId === null ? "\x01null" : `\x02${productId}`}\0${hash}`;
}

/** What tells one imported review from another. `index` stands in for a writer without a name. */
export function importKeyInput(
  row: Pick<NormalizedImportRow, "authorEmail" | "authorName" | "submittedAt">,
  productId: string | null,
  body: string,
  index: number,
) {
  return {
    emailOrName: row.authorEmail?.trim() || row.authorName?.trim() || `anon-${index}`,
    productMatchKey: productId ?? "store",
    submittedAt: row.submittedAt,
    body,
  };
}

interface PreparedRow {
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

export function createImportService(deps: ImportServiceDeps): ImportService {
  const { pool, clock, keyring, resolveProductId, verifyOrderMatch } = deps;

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
    let publishedOnImport = 0;
    let queuedForModeration = 0;
    let merged = 0;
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

    async function processSlice(slice: readonly NormalizedImportRow[]): Promise<void> {
      const prepared: PreparedRow[] = [];
      const candidateKeySet = new Set<string>();
      const refMap = new Map<string, { source: string; sourceId: string }>();

      for (const sliceRow of slice) {
        const i = firstRow + total++;
        if (i % IMPORT_ROWS_PER_TICK === 0) await setImmediate();
        const parsedContent = parseReviewContent({
          title: sliceRow.title,
          body: sliceRow.body,
          rating: sliceRow.rating,
        });
        const parsedName = parseAuthorDisplayName(sliceRow.authorName);
        const replyBody = sliceRow.replyBody?.trim() || null;
        const replyOk = replyBody === null || isImportableReply(replyBody);
        if (!parsedContent.ok || !parsedName.ok || !replyOk) {
          unmappedCount++;
          if (unmapped.length < MAX_IMPORT_REPORT_DETAILS) {
            unmapped.push({ rowIndex: i, reason: "invalid_content" });
          }
          continue;
        }
        const row: NormalizedImportRow = { ...sliceRow, authorName: parsedName.value, replyBody };

        for (const mediaUrl of row.imageUrls) {
          const check = validateHttpsMediaUrl(mediaUrl);
          if (check.ok) mediaNotImported++;
          else if (rejectedMediaUrls.length < MAX_IMPORT_REPORT_DETAILS) {
            rejectedMediaUrls.push(mediaUrl);
          }
        }

        let resolvedProductId: string | null = null;
        if (row.subjectKind === "product") {
          resolvedProductId = resolveProductId({
            productId: row.productId,
            handle: row.productHandle,
            sku: row.sku,
          });
          if (!resolvedProductId) {
            unmappedCount++;
            if (unmapped.length < MAX_IMPORT_REPORT_DETAILS) {
              unmapped.push({ rowIndex: i, reason: "product_unmatched" });
            }
            continue;
          }
        }

        const bodySha256 = bodyHash(parsedContent.value.body);
        const keyInput = importKeyInput(row, resolvedProductId, parsedContent.value.body, i);
        const { importKey } = deriveImportKey(keyring, tenantId, keyInput, { bodySha256 });
        const keyCandidates = productMatchKeys(row.source, keyInput.productMatchKey).flatMap(
          (key) =>
            importKeyWindow(
              keyring,
              tenantId,
              { ...keyInput, productMatchKey: key },
              retainedKeys,
              {
                bodySha256,
              },
            ),
        );
        for (const key of keyCandidates) candidateKeySet.add(key);
        if (row.sourceId) {
          const rk = `${row.source}\0${row.sourceId}`;
          if (!refMap.has(rk)) refMap.set(rk, { source: row.source, sourceId: row.sourceId });
        }
        prepared.push({
          row,
          parsedContent: parsedContent.value,
          resolvedProductId,
          bodySha256,
          importKey,
          keyCandidates,
          verifiedOrder: false,
        });
      }

      if (prepared.length === 0) return;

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
      const probed = dropTombstoned(
        prepared,
        await withTenantTransaction(pool, tenantId, (db) =>
          batchTombstoneHits(db, tenantId, tombstoneProbe),
        ),
      );

      if (probed.length === 0) return;

      if (verifyOrderMatch) {
        const toVerify = probed.flatMap((item) => {
          const { resolvedProductId: productId, row } = item;
          const { authorEmail } = row;
          return productId && authorEmail ? [{ item, productId, authorEmail }] : [];
        });
        let cursor = 0;
        const workers = Array.from(
          { length: Math.min(VERIFY_ORDER_CONCURRENCY, toVerify.length) },
          async () => {
            while (true) {
              const job = toVerify[cursor++];
              if (!job) break;
              job.item.verifiedOrder = await verifyOrderMatch({
                tenantId,
                email: job.authorEmail.trim().toLowerCase(),
                productId: job.productId,
              });
            }
          },
        );
        await Promise.all(workers);
      }

      await withTenantTransaction(pool, tenantId, async (db) => {
        await assertTenantActive(db, tenantId);
        await db.query(`select pg_advisory_xact_lock(hashtextextended($1::text || ':import', 0))`, [
          tenantId,
        ]);

        await lockImportTombstones(db, tenantId);
        // Every row names its product, also one that only merges into a stored review below.
        await saveProductNames(db, tenantId, newestProductNames(probed.flatMap(namedProducts)));
        const live = dropTombstoned(probed, await batchTombstoneHits(db, tenantId, tombstoneProbe));
        if (live.length === 0) return;

        const existingByRef = new Map<string, MatchedReview>();
        const existingByKey = new Map<string, MatchedReview>();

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
          }>(
            `select ref.source, ref.source_id as "sourceId", r.id, r.state::text, r.product_id as "productId"
             from review_external_ref ref
             join unnest($2::text[], $3::text[]) as q(source, source_id)
               on ref.source = q.source and ref.source_id = q.source_id
             join review r on r.tenant_id = ref.tenant_id and r.id = ref.review_id
             where ref.tenant_id = $1`,
            [tenantId, liveRefs.map((r) => r.source), liveRefs.map((r) => r.sourceId)],
          );
          for (const row of byRef.rows) {
            existingByRef.set(`${row.source}\0${row.sourceId}`, {
              id: row.id,
              state: row.state,
              productId: row.productId,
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
          }>(
            `select import_key as "importKey", id, state::text, product_id as "productId"
             from review
             where tenant_id = $1 and import_key = any($2::text[])`,
            [tenantId, liveKeys],
          );
          for (const row of byKey.rows) {
            existingByKey.set(row.importKey, {
              id: row.id,
              state: row.state,
              productId: row.productId,
            });
          }
        }

        const newPlans: NewRowPlan[] = [];
        const merges: { readonly prep: PreparedRow; readonly matched: MatchedReview }[] = [];

        for (const item of live) {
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
          if (matched) {
            if (item.row.sourceId) {
              existingByRef.set(`${item.row.source}\0${item.row.sourceId}`, matched);
            }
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
          newPlans.push(plan);

          const newMatch: MatchedReview = {
            id: reviewId,
            state: targetState,
            productId: item.resolvedProductId,
          };
          if (item.row.sourceId) {
            existingByRef.set(`${item.row.source}\0${item.row.sourceId}`, newMatch);
          }
          existingByKey.set(item.importKey, newMatch);
        }

        // Before the store's rating count, in the order in which a decision locks the two.
        if (merges.length > 0) {
          await db.query(
            `select 1 from review where tenant_id = $1 and id = any($2::uuid[])
             order by id for update`,
            [tenantId, merges.map(({ matched }) => matched.id)],
          );
        }

        if (newPlans.length > 0) {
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
               u.id, $1::uuid, u.subject_kind::subject_kind, u.product_id, null, null,
               u.author_display_name, u.author_email_hmac, u.author_email_key_id, u.order_id, null,
               u.language, u.source::review_source, 'unsolicited'::collection_method,
               u.verification_status::verification_status, u.verification_method::verification_method,
               u.verified_at, '{"kind": "none", "disclosed": false}'::jsonb, 'none'::affiliation_kind,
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
               $21::text[]
             ) as u(
               id, subject_kind, product_id, author_display_name, author_email_hmac,
               author_email_key_id, source, verification_status, verification_method, verified_at,
               state, published_revision, published_rating, submitted_at, published_at, import_key,
               order_id, language, held_back_as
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
                withReply.map((p) => p.prep.row.replyIsPublic),
                withReply.map((p) => p.prep.row.replyBody),
                withReply.map((p) => p.prep.row.replyDate ?? now),
              ],
            );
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
              const dup = existingProductHashes.has(hashKey);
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

        if (merges.length > 0) {
          const mergeRefs: { reviewId: string; source: string; sourceId: string }[] = [];
          const mergeRefSeen = new Set<string>();
          const mergeHoldBacks = new Map<string, HeldBackAs>();

          for (const { prep, matched } of merges) {
            const { row } = prep;
            if (row.sourceId) {
              const refKey = `${row.source}\0${row.sourceId}`;
              if (!mergeRefSeen.has(refKey)) {
                mergeRefSeen.add(refKey);
                mergeRefs.push({
                  reviewId: matched.id,
                  source: row.source,
                  sourceId: row.sourceId,
                });
              }
            }
            const mark = heldBackAs(row.sourceStatus);
            if (mark !== null && !mergeHoldBacks.has(matched.id)) {
              mergeHoldBacks.set(matched.id, mark);
            }
          }

          if (mergeRefs.length > 0) {
            await db.query(
              `insert into review_external_ref (tenant_id, review_id, source, source_id)
               select $1::uuid, u.review_id, u.source, u.source_id
               from unnest($2::uuid[], $3::text[], $4::text[]) as u(review_id, source, source_id)
               on conflict do nothing`,
              [
                tenantId,
                mergeRefs.map((r) => r.reviewId),
                mergeRefs.map((r) => r.source),
                mergeRefs.map((r) => r.sourceId),
              ],
            );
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
            const remoderationItems: {
              readonly reviewId: string;
              readonly statusBefore: string;
              readonly statusAfter: string;
            }[] = [];

            for (const { prep, matched } of merges) {
              const { row } = prep;
              if (row.replyBody && !hasReplySet.has(matched.id)) {
                hasReplySet.add(matched.id);
                repliesToInsert.push({
                  reviewId: matched.id,
                  shownOnSite: row.replyIsPublic,
                  body: row.replyBody,
                  postedAt: row.replyDate ?? now,
                });
                if (row.replyIsPublic && matched.state === "published") {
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
      });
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
        conflicts: conflicts.length,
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
  ): Promise<ImportReport> {
    const { fileHash, legacyFileHashes } = csvImportHashes(format, csvText);
    return runImport(tenantId, {
      source: CSV_IMPORT_FORMATS[format].source,
      fileHash: csvBatchHash(format, fileHash),
      legacyFileHashes,
      chunks,
    });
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
    importJudgemeCsv: (tenantId, csvText) =>
      importWholeCsv(tenantId, "judgeme_csv", csvText, [parseJudgemeCsv(csvText)]),
    importOkendoCsv: (tenantId, csvText) =>
      importWholeCsv(tenantId, "okendo_csv", csvText, [parseOkendoCsv(csvText)]),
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
    importYotpoCsv: async (tenantId, csvText) =>
      importWholeCsv(tenantId, "yotpo_csv", csvText, [parseYotpoCsv(csvText)]),
    importLooxCsv: async (tenantId, csvText) =>
      importWholeCsv(tenantId, "loox_csv", csvText, streamLooxCsv(csvText)),
    importJunipCsv: async (tenantId, csvText) =>
      importWholeCsv(tenantId, "junip_csv", csvText, streamJunipCsv(csvText)),
    importKlaviyoCsv: async (tenantId, csvText) =>
      importWholeCsv(tenantId, "klaviyo_csv", csvText, streamKlaviyoCsv(csvText)),
    importReviewsIoCsv: async (tenantId, csvText) =>
      importWholeCsv(tenantId, "reviewsio_csv", csvText, streamReviewsIoCsv(csvText)),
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
      const { normalize } = format;
      async function* normalized(): AsyncGenerator<NormalizedImportRow> {
        for await (const { record } of streamCsvRecords(input.chunks)) {
          const row = withRecordLanguage(normalize(record), record);
          if (row) yield row;
        }
      }
      return runImport(tenantId, {
        source: format.source,
        fileHash: csvBatchHash(input.source, input.fileHash),
        ...(input.legacyFileHashes ? { legacyFileHashes: input.legacyFileHashes } : {}),
        chunks: batchByCountAndBytes(
          normalized(),
          batchSize,
          IMPORT_STREAM_CHUNK_BYTES,
          (row) => row.body.length + (row.title?.length ?? 0) + (row.replyBody?.length ?? 0) + 256,
        ),
        part: input.part,
      });
    },
    importNormalizedRows: (tenantId, input) =>
      runImport(tenantId, { ...input, chunks: [input.rows] }),
    importNormalizedStream: (tenantId, input) => runImport(tenantId, input),
  };
}
