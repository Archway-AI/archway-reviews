import type pg from "pg";
import { bodyHash, parseAuthorDisplayName, parseReviewContent } from "../domain/content.ts";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import { importKeyWindow, productMatchKeys } from "../domain/import-key.ts";
import type { Keyring } from "../domain/keyring.ts";
import { MAX_IMAGES_PER_REVIEW } from "../domain/media-upload.ts";
import type { PublicationState } from "../domain/publication.ts";
import { validateHttpsMediaUrl } from "../domain/ssrf.ts";
import { streamCsvRecords } from "../domain/streaming-import.ts";
import { withTenantTransaction } from "../store/db.ts";
import { enqueue } from "../store/outbox.ts";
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
  "resolveProductId" | "retainedKeyIds"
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
  /** The first row to look at, counted from 0 below the header. */
  readonly from: number;
}

export interface ImportPictures {
  /**
   * Copies the pictures of reviews that an import brought in. Safe to run again: a picture that a
   * review already has is not stored twice.
   */
  copyPictures(tenantId: string, input: ImportPicturesInput): Promise<ImportPicturesReport>;
}

interface SourceRef {
  readonly source: string;
  readonly sourceId: string;
}

interface FoundReview {
  readonly id: string;
  readonly pictures: number;
}

interface PictureRow {
  readonly index: number;
  readonly ref: SourceRef | null;
  readonly keys: readonly string[];
  readonly urls: readonly string[];
}

const refKey = ({ source, sourceId }: SourceRef) => `${source}\0${sourceId}`;

export function createImportPictures(deps: ImportPicturesDeps): ImportPictures {
  const { pool, keyring, clock, media, resolveProductId } = deps;
  const startFetchesForMs = deps.startFetchesForMs ?? START_FETCHES_FOR_MS;

  async function readRows(tenantId: string, input: ImportPicturesInput): Promise<PictureRow[]> {
    const { normalize } = CSV_IMPORT_FORMATS[input.source];
    const retained = deps.retainedKeyIds?.(tenantId) ?? [keyring.currentKeyId(tenantId)];
    const rows: PictureRow[] = [];
    let index = -1;
    for await (const { record } of streamCsvRecords([input.payload])) {
      index++;
      if (index < input.from) continue;
      const row = normalize(record);
      const urls = [...new Set(row?.imageUrls)].filter((url) => validateHttpsMediaUrl(url).ok);
      if (!row || urls.length === 0) continue;
      const content = parseReviewContent({ title: row.title, body: row.body, rating: row.rating });
      const name = parseAuthorDisplayName(row.authorName);
      if (!content.ok || !name.ok) continue;
      const productId =
        row.subjectKind === "product"
          ? resolveProductId({ productId: row.productId, handle: row.productHandle, sku: row.sku })
          : null;
      const { body } = content.value;
      const author = { ...row, authorName: name.value };
      const keyInput = importKeyInput(author, productId, body, index);
      // Without a name or an address the key holds the row number, which differs between parts.
      // Without a product it would be the key of a review of the store.
      const hasKey =
        Boolean(author.authorEmail?.trim() || author.authorName?.trim()) &&
        (row.subjectKind !== "product" || productId !== null);
      rows.push({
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
        `select hit.source, hit.source_id as "sourceId", hit.key, r.id,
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
    reviewId: string,
    pictures: readonly ImportedMedia[],
    generations: ReadonlyMap<string, string>,
  ) {
    const kept = new Set<string>();
    let noRoom = 0;
    try {
      await withTenantTransaction(pool, tenantId, async (db) => {
        await assertTenantActive(db, tenantId);
        const { rows: tenantRows } = await db.query<{ generation: string }>(
          `select lifecycle_generation::text as generation from tenant where id = $1`,
          [tenantId],
        );
        const currentGeneration = tenantRows[0]?.generation;
        const { rows } = await db.query<{ state: PublicationState; productId: string | null }>(
          `select state::text, product_id as "productId" from review
           where tenant_id = $1 and id = $2 and state <> 'erased' for update`,
          [tenantId, reviewId],
        );
        const review = rows[0];
        if (!review) return;
        const have = await db.query<{ sha256: string | null }>(
          `select b.sha256 from review_media m
           left join review_media_blob b on b.tenant_id = m.tenant_id and b.media_id = m.id
           where m.tenant_id = $1 and m.review_id = $2 and m.kind = 'image'`,
          [tenantId, reviewId],
        );
        const known = new Set(have.rows.map(({ sha256 }) => sha256));
        const now = clock.now();
        const published = review.state === "published";
        for (const picture of pictures) {
          const reservedGen = generations.get(picture.storageKey);
          if (reservedGen !== undefined && reservedGen !== currentGeneration) continue;
          if (known.has(picture.sha256)) continue;
          if (have.rows.length + kept.size >= MAX_IMAGES_PER_REVIEW) {
            noRoom++;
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
            noRoom++;
            continue;
          }
          known.add(picture.sha256);
          await insertSanitizedMedia(db, {
            ...picture,
            tenantId,
            reviewId,
            // A published review has no later step that would let a waiting picture go live.
            status: published ? "published" : "pending",
            now,
          });
          kept.add(picture.storageKey);
        }
        if (published && kept.size > 0) {
          await enqueue(db, {
            tenantId,
            reviewId,
            productId: review.productId,
            cause: "publish",
            decisionId: null,
            now,
          });
        }
      });
    } catch (error) {
      kept.clear();
      throw error;
    } finally {
      for (const { storageKey } of pictures) {
        if (!kept.has(storageKey)) await discardMediaBlob(deps, tenantId, storageKey);
      }
    }
    return { added: kept.size, noRoom };
  }

  return {
    async copyPictures(tenantId, input) {
      const startedAt = performance.now();
      await withTenantTransaction(pool, tenantId, (db) => assertTenantActive(db, tenantId));
      const rows = await readRows(tenantId, input);
      if (rows.length === 0) return { next: null, added: 0, refused: 0, failed: 0 };
      const reviews = await findReviews(tenantId, rows);
      const work = rows.flatMap(({ index, ref, keys, urls }) => {
        const known = [...(ref ? [refKey(ref)] : []), ...keys].find((key) => reviews.has(key));
        const review = known === undefined ? undefined : reviews.get(known);
        const wanted = urls.slice(0, MAX_IMAGES_PER_REVIEW);
        const tooMany = urls.length - wanted.length;
        return review ? [{ ...review, index, wanted, tooMany }] : [];
      });

      const report = { added: 0, refused: 0, failed: 0 };
      let at = 0;
      while (at < work.length) {
        if (at > 0 && performance.now() - startedAt >= startFetchesForMs)
          return { ...report, next: work[at]!.index };
        const slice: typeof work = [];
        for (let held = 0; at < work.length; at++) {
          const row = work[at]!;
          const missing = row.pictures < row.wanted.length ? row.wanted.length : 0;
          if (slice.length > 0 && held + missing > PICTURES_AT_ONCE) break;
          if (missing === 0) continue;
          report.failed += row.tooMany;
          held += missing;
          slice.push(row);
        }
        const generations = new Map<string, string>();
        const fetched = await Promise.all(
          slice.map(async ({ id, wanted }) => ({
            id,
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
        for (const { id, results } of fetched) {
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
            const { added, noRoom } = await attach(tenantId, id, pictures, generations);
            report.added += added;
            report.failed += noRoom;
          } catch (error) {
            problem ??= { error };
          }
        }
        if (problem) throw problem.error;
      }
      return { ...report, next: null };
    },
  };
}
