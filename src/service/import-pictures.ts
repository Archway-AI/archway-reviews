import type pg from "pg";
import { bodyHash, parseAuthorDisplayName, parseImportedContent } from "../domain/content.ts";
import { importRowConflict } from "../domain/csv-vendors.ts";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import {
  importKeyWindow,
  productMatchKeys,
  okendoProductId,
  type NormalizedImportRow,
} from "../domain/import-key.ts";
import type { Keyring } from "../domain/keyring.ts";
import { MAX_IMAGES_PER_REVIEW } from "../domain/media-upload.ts";
import type { PublicationState } from "../domain/publication.ts";
import { validateHttpsMediaUrl } from "../domain/ssrf.ts";
import { streamCsvRecords } from "../domain/streaming-import.ts";
import { withTenantTransaction } from "../store/db.ts";
import { enqueueMany, type EnqueueOutboxInput } from "../store/outbox.ts";
import { insertSanitizedMedia } from "../store/requests.ts";
import { assertTenantActive } from "../store/tenants.ts";
import {
  MediaImportError,
  type ImportedMedia,
  type RemoteMediaImporter,
} from "./catalog-and-media-import.ts";
import {
  CSV_IMPORT_FORMATS,
  importKeyInput,
  sliceCatalog,
  type CsvImportFormat,
  type ImportPicturesReport,
  type ImportServiceDeps,
} from "./importers.ts";
import {
  clearMediaUploadIntentInTx,
  discardMediaBlob,
  reserveMediaUploadIntent,
  type DeleteMediaBlob,
} from "./media-storage.ts";

/** Pictures fetched at once. Each can take 10 MB of memory. */
const PICTURES_AT_ONCE = 6;
/** No new fetch starts this long after the request came in. The Studio waits 15 seconds. */
const START_FETCHES_FOR_MS = 5_000;
/** The longest a single fetch may take, for the same reason. */
export const PICTURE_FETCH_TIMEOUT_MS = 5_000;
const REFUSED = new Set(["401", "403", "429", "451"]);

export interface ImportPicturesDeps extends Pick<
  ImportServiceDeps,
  "resolveProductId" | "resolveProductRefs" | "retainedKeyIds"
> {
  readonly pool: pg.Pool;
  readonly keyring: Keyring;
  readonly clock: Clock;
  readonly media: RemoteMediaImporter;
  readonly deleteMediaBlob?: DeleteMediaBlob;
  readonly startFetchesForMs?: number;
}

export interface ImportPicturesInput {
  readonly source: CsvImportFormat;
  /** Rows of an export below its header line. */
  readonly payload: string;
  /** The first row to look at, counted from 0 below the header. Same as `startIndex`. */
  readonly from?: number;
  /** The first row to look at. Pass the `nextIndex` of the last report to resume. Wins over `from`. */
  readonly startIndex?: number;
  /**
   * Copies of a review that is already published go live at once, because the export marks the
   * review public. Set false to hold them as pending for a person to approve. Default true. A
   * review that is not published always keeps its copies pending.
   */
  readonly publishApprovedMedia?: boolean;
}

export interface ImportPicturesResult extends ImportPicturesReport {
  /** Same value as `next`: the row to resume from, or null once every row was looked at. */
  readonly nextIndex: number | null;
}

export interface ImportPictures {
  /**
   * Copies the pictures of reviews that an import brought in. Safe to run again: a picture that a
   * review already has is not stored twice.
   */
  copyPictures(tenantId: string, input: ImportPicturesInput): Promise<ImportPicturesResult>;
}

interface SourceRef {
  readonly source: string;
  readonly sourceId: string;
}

interface PictureTarget {
  readonly productId: string | null;
  readonly variantId: string | null;
  readonly state: PublicationState;
}
interface FoundReview extends PictureTarget {
  readonly id: string;
  readonly pictures: number;
}

interface PictureRow {
  readonly productId: string | null;
  readonly variantId: string | null;
  readonly source: CsvImportFormat;
  readonly publicAtSource: boolean;
  readonly index: number;
  readonly ref: SourceRef | null;
  readonly keys: readonly string[];
  readonly urls: readonly string[];
}

// A prior association by external ID does not authorize moving photos onto another product.
function matchesTarget(row: PictureRow, target: PictureTarget) {
  const productId =
    row.source === "okendo_csv" && target.productId
      ? okendoProductId(target.productId)
      : target.productId;
  return row.productId === productId && (!row.variantId || row.variantId === target.variantId);
}

const refKey = ({ source, sourceId }: SourceRef) => `${source}\0${sourceId}`;

export function createImportPictures(deps: ImportPicturesDeps): ImportPictures {
  const { pool, keyring, clock, media } = deps;
  const startFetchesForMs = deps.startFetchesForMs ?? START_FETCHES_FOR_MS;

  async function readRows(
    tenantId: string,
    input: ImportPicturesInput,
    startIndex: number,
  ): Promise<PictureRow[]> {
    const { normalize, source } = CSV_IMPORT_FORMATS[input.source];
    const retained = deps.retainedKeyIds?.(tenantId) ?? [keyring.currentKeyId(tenantId)];
    const read: { readonly row: NormalizedImportRow; readonly index: number; urls: string[] }[] =
      [];
    let at = -1;
    for await (const { record } of streamCsvRecords([input.payload], {
      strictColumns: true,
      source,
    })) {
      at++;
      const row = normalize(record);
      if (!row || importRowConflict(row)) continue;
      // The cursor limits transfers, never visibility evidence. Even a held row
      // with an expired or missing URL can contradict a public sibling.
      const urls =
        at < startIndex
          ? []
          : [...new Set(row.imageUrls)].filter((url) => validateHttpsMediaUrl(url).ok);
      if (urls.length === 0 && row.sourceStatus === "published") continue;
      read.push({ row, index: at, urls });
    }
    // The same lookup the review import used, so a Shopify store's products are found here too.
    const catalog = await sliceCatalog(
      deps,
      tenantId,
      read.map(({ row }) => row),
    );
    const rows: PictureRow[] = [];
    for (const { row, index, urls } of read) {
      const content = parseImportedContent(row);
      const name = parseAuthorDisplayName(row.authorName);
      if (!content.ok || !name.ok) continue;
      const productId =
        row.subjectKind === "product"
          ? catalog.resolve({ productId: row.productId, handle: row.productHandle, sku: row.sku })
          : null;
      if (row.subjectKind === "product" && !productId) continue;
      const { body } = content.value;
      const author = { ...row, authorName: name.value };
      const keyInput = importKeyInput(author, productId, body, index);
      // Without a name or an address the key holds the row number, which differs between parts.
      // Without a product it would be the key of a review of the store.
      const hasKey =
        Boolean(author.authorEmail?.trim() || author.authorName?.trim()) &&
        (row.subjectKind !== "product" || productId !== null);
      rows.push({
        productId,
        variantId: row.variantId ?? null,
        publicAtSource: row.sourceStatus === "published",
        source: input.source,
        index,
        ref: row.sourceId ? { source: row.source, sourceId: row.sourceId } : null,
        keys: hasKey
          ? productMatchKeys(row.source, keyInput.productMatchKey).flatMap((productMatchKey) =>
              importKeyWindow(keyring, tenantId, { ...keyInput, productMatchKey }, retained, {
                bodySha256: bodyHash(body),
              }),
            )
          : [],
        urls,
      });
    }
    return rows;
  }

  /** Imported reviews by reference and by key, with how many pictures each has. */
  async function findReviews(
    tenantId: string,
    rows: readonly PictureRow[],
  ): Promise<ReadonlyMap<string, FoundReview>> {
    const refs = rows.flatMap(({ ref }) => (ref ? [ref] : []));
    const { rows: found } = await withTenantTransaction(pool, tenantId, (db) =>
      db.query<
        FoundReview & { source: string | null; sourceId: string | null; key: string | null }
      >(
        `select hit.source, hit.source_id as "sourceId", hit.key, r.id, r.product_id as "productId",r.variant_id as "variantId",r.state::text,
           (select count(*)::int from review_media m
             where m.tenant_id = $1 and m.review_id = r.id and m.kind = 'image') as pictures
         from (
           select ref.source, ref.source_id, null as key, ref.review_id
           from review_external_ref ref
           join unnest($2::text[], $3::text[]) as q(source, source_id)
             on ref.source = q.source and ref.source_id = q.source_id
           where ref.tenant_id = $1
           union all
           select null, null, import_key, id from review
           where tenant_id = $1 and import_key = any($4::text[])
         ) hit
         join review r on r.tenant_id = $1 and r.id = hit.review_id and r.state <> 'erased'`,
        [
          tenantId,
          refs.map(({ source }) => source),
          refs.map(({ sourceId }) => sourceId),
          rows.flatMap(({ keys }) => keys),
        ],
      ),
    );
    return new Map(
      found.map(({ source, sourceId, key, ...review }) => [
        key ?? refKey({ source: source!, sourceId: sourceId! }),
        review,
      ]),
    );
  }

  /** Attaches what was fetched, and drops what the review has already or cannot hold. */
  async function attach(
    tenantId: string,
    target: FoundReview,
    pictures: readonly ImportedMedia[],
    generations: ReadonlyMap<string, string>,
    publishApproved: boolean,
  ) {
    const reviewId = target.id;
    const kept = new Set<string>();
    const published: EnqueueOutboxInput[] = [];
    let failed = 0;
    try {
      await withTenantTransaction(pool, tenantId, async (db) => {
        await assertTenantActive(db, tenantId);
        const { rows: tenantRows } = await db.query<{ generation: string }>(
          `select lifecycle_generation::text as generation from tenant where id = $1`,
          [tenantId],
        );
        const currentGeneration = tenantRows[0]?.generation;
        const { rows } = await db.query<PictureTarget>(
          `select state::text, product_id as "productId",variant_id as "variantId" from review
           where tenant_id = $1 and id = $2 and state <> 'erased' for update`,
          [tenantId, reviewId],
        );
        const review = rows[0];
        // A text decision during the fetch cannot authorize releasing the photos.
        if (
          !review ||
          review.productId !== target.productId ||
          review.variantId !== target.variantId ||
          (review.state === "published" && target.state !== "published")
        ) {
          failed += pictures.length;
          return;
        }
        const have = await db.query<{ sha256: string | null }>(
          `select b.sha256 from review_media m
           left join review_media_blob b on b.tenant_id = m.tenant_id and b.media_id = m.id
           where m.tenant_id = $1 and m.review_id = $2 and m.kind = 'image'`,
          [tenantId, reviewId],
        );
        const known = new Set(have.rows.map(({ sha256 }) => sha256));
        const now = clock.now();
        for (const picture of pictures) {
          const reservedGen = generations.get(picture.storageKey);
          if (reservedGen !== undefined && reservedGen !== currentGeneration) {
            failed++;
            continue;
          }
          if (known.has(picture.sha256)) continue;
          if (have.rows.length + kept.size >= MAX_IMAGES_PER_REVIEW) {
            failed++;
            continue;
          }
          // Atomically claim the live upload intent BEFORE attaching `review_media`: if the intent
          // already expired or was reconciled into `media_deletion_outbox`, refuse to attach so no
          // review can reference a blob scheduled for deletion.
          const intentClaimed = await clearMediaUploadIntentInTx(
            db,
            tenantId,
            picture.storageKey,
            now,
          );
          if (!intentClaimed) {
            failed++;
            continue;
          }
          known.add(picture.sha256);
          // copyPictures withholds a published review whose export rows disagree on visibility,
          // so a picture that reaches this point has only public rows behind it.
          const goLive = publishApproved && review.state === "published";
          const { mediaId } = await insertSanitizedMedia(db, {
            ...picture,
            tenantId,
            reviewId,
            // Otherwise only an explicit decision on this image can publish it and queue refreshes.
            requiresMediaApproval: !goLive,
            status: goLive ? "published" : "pending",
            now,
          });
          if (goLive)
            published.push({
              tenantId,
              reviewId,
              productId: review.productId,
              mediaId,
              cause: "publish",
              decisionId: null,
              now,
            });
          kept.add(picture.storageKey);
        }
        // The same refreshes a person's media approval queues: purge caches, sync the widget.
        await enqueueMany(db, published);
      });
    } catch (error) {
      kept.clear();
      throw error;
    } finally {
      for (const { storageKey } of pictures) {
        if (!kept.has(storageKey)) await discardMediaBlob(deps, tenantId, storageKey);
      }
    }
    return { added: kept.size, failed };
  }

  return {
    async copyPictures(tenantId, input) {
      const startedAt = performance.now();
      await withTenantTransaction(pool, tenantId, (db) => assertTenantActive(db, tenantId));
      const startIndex = input.startIndex ?? input.from ?? 0;
      if (!Number.isSafeInteger(startIndex) || startIndex < 0)
        throw new ReviewError("invalid_command", { field: "startIndex" });
      const publishApproved = input.publishApprovedMedia ?? true;
      const rows = await readRows(tenantId, input, startIndex);
      if (!rows.some(({ urls }) => urls.length))
        return { next: null, nextIndex: null, added: 0, refused: 0, failed: 0 };
      const reviews = await findReviews(tenantId, rows);
      // Resolve all visibility signals before scheduling any fetch. Different
      // vendor references and fallback keys can identify the same review.
      const heldReviews = new Set<string>();
      const work = rows.flatMap((origin) => {
        const { index, ref, keys, urls } = origin;
        const known = [...(ref ? [refKey(ref)] : []), ...keys].find((key) => reviews.has(key));
        const review = known === undefined ? undefined : reviews.get(known);
        if (!review || !matchesTarget(origin, review)) return [];
        if (!origin.publicAtSource) heldReviews.add(review.id);
        if (!urls.length) return [];
        const wanted = urls.slice(0, MAX_IMAGES_PER_REVIEW);
        const tooMany = urls.length - wanted.length;
        return [{ review, index, wanted, tooMany }];
      });
      const report: {
        added: number;
        refused: number;
        failed: number;
        unverifiedRows?: number;
        withheldRows?: number;
      } = {
        added: 0,
        refused: 0,
        failed: 0,
      };
      let at = 0;
      while (at < work.length) {
        if (at > 0 && performance.now() - startedAt >= startFetchesForMs)
          return { ...report, next: work[at]!.index, nextIndex: work[at]!.index };
        const slice: typeof work = [];
        for (let held = 0; at < work.length; at++) {
          const row = work[at]!;
          if (row.review.state === "published" && heldReviews.has(row.review.id)) {
            report.withheldRows = (report.withheldRows ?? 0) + 1;
            continue;
          }
          const missing = row.review.pictures < row.wanted.length ? row.wanted.length : 0;
          if (slice.length > 0 && held + missing > PICTURES_AT_ONCE) break;
          report.failed += row.tooMany;
          if (missing === 0) {
            report.unverifiedRows = (report.unverifiedRows ?? 0) + 1;
            continue;
          }
          held += missing;
          slice.push(row);
        }
        const generations = new Map<string, string>();
        const fetched = await Promise.all(
          slice.map(async ({ review, wanted }) => ({
            review,
            results: await Promise.allSettled(
              wanted.map((rawUrl) =>
                media.importFromUrl({
                  tenantId,
                  rawUrl,
                  beforeUpload: async (storageKey) => {
                    const reserved = await reserveMediaUploadIntent(deps, tenantId, storageKey);
                    if (!reserved) return false;
                    generations.set(storageKey, reserved.lifecycleGeneration);
                    return true;
                  },
                  onPutError: async (storageKey) => {
                    await discardMediaBlob(deps, tenantId, storageKey);
                  },
                }),
              ),
            ),
          })),
        );
        let problem: { readonly error: unknown } | undefined;
        for (const { review, results } of fetched) {
          const pictures: ImportedMedia[] = [];
          for (const result of results) {
            if (result.status === "fulfilled") pictures.push(result.value);
            else if (
              result.reason instanceof MediaImportError &&
              result.reason.code === "tenant_inactive"
            )
              problem ??= {
                error: new ReviewError("illegal_transition", { reason: "tenant_inactive" }),
              };
            else if (
              result.reason instanceof MediaImportError &&
              result.reason.code === "http_error" &&
              REFUSED.has(result.reason.reason ?? "")
            )
              report.refused++;
            else report.failed++;
          }
          if (pictures.length === 0) continue;
          try {
            const { added, failed } = await attach(
              tenantId,
              review,
              pictures,
              generations,
              publishApproved,
            );
            report.added += added;
            report.failed += failed;
          } catch (error) {
            problem ??= { error };
          }
        }
        if (problem) throw problem.error;
      }
      return { ...report, next: null, nextIndex: null };
    },
  };
}
