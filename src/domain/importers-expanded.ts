import { csvRecords } from "./import-key.ts";
import {
  normalizeJunipRecord,
  normalizeKlaviyoRecord,
  normalizeLooxRecord,
  normalizeReviewsIoRecord,
  type CsvRecordNormalizer,
  type NormalizedImportRow,
} from "./csv-vendors.ts";

export {
  normalizeJunipRecord,
  normalizeKlaviyoRecord,
  normalizeLooxRecord,
  normalizeReviewsIoRecord,
} from "./csv-vendors.ts";

function* streamRows(
  normalize: CsvRecordNormalizer,
  csvText: string,
  chunkSize: number,
): Generator<NormalizedImportRow[]> {
  if (!Number.isInteger(chunkSize) || chunkSize < 1) {
    throw new RangeError(`chunkSize must be a positive integer, got ${chunkSize}`);
  }
  let chunk: NormalizedImportRow[] = [];
  for (const record of csvRecords(csvText)) {
    const row = normalize(record);
    if (!row) continue;
    chunk.push(row);
    if (chunk.length >= chunkSize) {
      yield chunk;
      chunk = [];
    }
  }
  if (chunk.length > 0) yield chunk;
}

function parseRows(normalize: CsvRecordNormalizer, csvText: string): NormalizedImportRow[] {
  return [...streamRows(normalize, csvText, Number.MAX_SAFE_INTEGER)].flat();
}

export const DEFAULT_IMPORT_CHUNK_SIZE = 500;

/** Loox export (`id`, `status`, `rating`, `email`, `img`, `nickname`, `review`, `productId`, ...). */
export function parseLooxCsv(csvText: string): NormalizedImportRow[] {
  return parseRows(normalizeLooxRecord, csvText);
}

export function streamLooxCsv(
  csvText: string,
  chunkSize = DEFAULT_IMPORT_CHUNK_SIZE,
): Generator<NormalizedImportRow[]> {
  return streamRows(normalizeLooxRecord, csvText, chunkSize);
}

/** Junip export (`state`, `customer_name`, `photo_urls`, `merchant_reply`, `review_type`, ...). */
export function parseJunipCsv(csvText: string): NormalizedImportRow[] {
  return parseRows(normalizeJunipRecord, csvText);
}

export function streamJunipCsv(
  csvText: string,
  chunkSize = DEFAULT_IMPORT_CHUNK_SIZE,
): Generator<NormalizedImportRow[]> {
  return streamRows(normalizeJunipRecord, csvText, chunkSize);
}

/** Klaviyo Reviews export (`content`, `author`, `images`, `public_reply`, `review_type`, ...). */
export function parseKlaviyoCsv(csvText: string): NormalizedImportRow[] {
  return parseRows(normalizeKlaviyoRecord, csvText);
}

export function streamKlaviyoCsv(
  csvText: string,
  chunkSize = DEFAULT_IMPORT_CHUNK_SIZE,
): Generator<NormalizedImportRow[]> {
  return streamRows(normalizeKlaviyoRecord, csvText, chunkSize);
}

/** REVIEWS.io product and company review exports (`comments`, `reviewer_name`, `company_reply`, ...). */
export function parseReviewsIoCsv(csvText: string): NormalizedImportRow[] {
  return parseRows(normalizeReviewsIoRecord, csvText);
}

export function streamReviewsIoCsv(
  csvText: string,
  chunkSize = DEFAULT_IMPORT_CHUNK_SIZE,
): Generator<NormalizedImportRow[]> {
  return streamRows(normalizeReviewsIoRecord, csvText, chunkSize);
}
