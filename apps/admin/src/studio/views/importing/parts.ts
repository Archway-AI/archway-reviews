import type {
  ImportHistoryEntry,
  ImportPart,
  ImportReport,
  ReconciliationReport,
} from "../../../../../../src/service/importers.ts";
import {
  type AdminImportFormat,
  type AdminImportHistoryEntry,
  ReviewsAdminApiError,
} from "../../../client.ts";

/** A long file goes up in parts, so each request stays well inside the Studio's 90 second upstream timeout. */
export const PART_ROWS = 2_000;
/** Quotes and line breaks can double in the request, which may hold 12 MiB. */
const PART_BYTES = 4 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;

interface ScanState {
  quoted: boolean;
  filled: boolean;
  prevQuote: boolean;
}

/**
 * The one place that knows where a record ends. A quoted field may hold line breaks, so lines are
 * not records. `state` carries over from one piece of text to the next, so a file can be read in
 * chunks. Records whose cells are all empty or whitespace (for example `,,,,,`) are skipped here
 * the same way server `csvRecords` / `streamCsvRecords` skip them, so browser row counts and
 * server `sourceRows` always agree. The last record has no line break when `state.filled` is still
 * set at the end.
 */
function scanRecords(text: string, state: ScanState, onEnd: (end: number) => void): void {
  let { quoted, filled, prevQuote } = state;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"') {
      if (prevQuote && !quoted) filled = true;
      quoted = !quoted;
      prevQuote = !quoted;
    } else if (!quoted && (ch === "\n" || ch === "\r")) {
      if (filled) onEnd(i + 1);
      filled = false;
      prevQuote = false;
    } else {
      prevQuote = false;
      // Match server csvRecords / streamCsvRecords (`cell.trim() !== ""`):
      // inside quotes, commas are content while Unicode whitespace (including \n and \u00a0) is
      // empty; outside quotes, commas separate cells and Unicode whitespace is empty.
      if (quoted ? !/^\s$/.test(ch) : ch !== "," && !/^\s$/.test(ch)) filled = true;
    }
  }
  state.quoted = quoted;
  state.filled = filled;
  state.prevQuote = prevQuote;
}

/** Where each record ends. */
function recordEnds(text: string): number[] {
  const ends: number[] = [];
  const state: ScanState = { quoted: false, filled: false, prevQuote: false };
  scanRecords(text, state, (end) => ends.push(end));
  if (state.filled) ends.push(text.length);
  return ends;
}

const encoder = new TextEncoder();
const byteLength = (text: string): number => encoder.encode(text).length;

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Streaming SHA-256 that hashes 150 MB files in 1 MiB slices and works without `crypto.subtle`. */
function createSha256() {
  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const block = new Uint8Array(64);
  const view = new DataView(block.buffer);
  const w = new Uint32Array(64);
  let blockLen = 0;
  let totalBytes = 0;

  const compress = () => {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 =
        ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^
        ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^
        (w[i - 15]! >>> 3);
      const s1 =
        ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^
        ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^
        (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = [h0, h1, h2, h3, h4, h5, h6, h7];
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  };

  return {
    update(bytes: Uint8Array) {
      totalBytes += bytes.length;
      let offset = 0;
      while (offset < bytes.length) {
        const take = Math.min(64 - blockLen, bytes.length - offset);
        block.set(bytes.subarray(offset, offset + take), blockLen);
        blockLen += take;
        offset += take;
        if (blockLen === 64) {
          compress();
          blockLen = 0;
        }
      }
    },
    hex(): string {
      const bitLen = BigInt(totalBytes) * 8n;
      block[blockLen++] = 0x80;
      if (blockLen > 56) {
        block.fill(0, blockLen, 64);
        compress();
        blockLen = 0;
      }
      block.fill(0, blockLen, 56);
      view.setUint32(56, Number((bitLen >> 32n) & 0xffffffffn), false);
      view.setUint32(60, Number(bitLen & 0xffffffffn), false);
      compress();
      return [h0, h1, h2, h3, h4, h5, h6, h7].map((n) => n.toString(16).padStart(8, "0")).join("");
    },
  };
}

/** Hex SHA-256 of the whole CSV source. Pass a `Blob` when available so raw bytes (including any BOM) hash identically at any file size. */
export async function hashCsvFile(
  source: string | Blob | LargeCsv,
  signal?: AbortSignal,
): Promise<string> {
  const hasher = createSha256();
  if (typeof source === "string") {
    signal?.throwIfAborted();
    hasher.update(encoder.encode(source));
    return hasher.hex();
  }
  const file = source instanceof Blob ? source : source.file;
  for (let start = 0; start < file.size; start += CHUNK_BYTES) {
    signal?.throwIfAborted();
    const slice = await file.slice(start, Math.min(start + CHUNK_BYTES, file.size)).arrayBuffer();
    hasher.update(new Uint8Array(slice));
  }
  signal?.throwIfAborted();
  return hasher.hex();
}

/** Records below the header line. */
export const countCsvRows = (text: string): number => Math.max(0, recordEnds(text).length - 1);

/** The file as text, one piece per chunk. A character cut by a chunk edge is joined up again. */
async function* readTextChunks(
  blob: Blob,
  chunkBytes: number,
  signal: AbortSignal | undefined,
): AsyncGenerator<string> {
  const step = Math.max(1, Math.floor(chunkBytes));
  const decoder = new TextDecoder();
  for (let start = 0; start < blob.size; start += step) {
    signal?.throwIfAborted();
    const buffer = await blob.slice(start, Math.min(start + step, blob.size)).arrayBuffer();
    const text = decoder.decode(buffer, { stream: true });
    if (text) yield text;
  }
  signal?.throwIfAborted();
  const tail = decoder.decode();
  if (tail) yield tail;
}

/** Same as `countCsvRows(await blob.text())`, without holding the file as one string. */
export async function countCsvRowsInBlob(blob: Blob, signal?: AbortSignal): Promise<number> {
  const state: ScanState = { quoted: false, filled: false, prevQuote: false };
  let records = 0;
  for await (const chunk of readTextChunks(blob, CHUNK_BYTES, signal))
    scanRecords(chunk, state, () => records++);
  if (state.filled) records++;
  return Math.max(0, records - 1);
}

/**
 * The start of the file, cut after the last whole record that fits in `maxBytes`. It always holds
 * the header record, even when that is longer.
 */
export async function readCsvHead(blob: Blob, maxBytes = 1024 * 1024): Promise<string> {
  const state: ScanState = { quoted: false, filled: false, prevQuote: false };
  let text = "";
  let recordStart = 0;
  let bytes = 0;
  let cut = 0;
  let full = false;
  const take = (end: number) => {
    if (full) return;
    const size = bytes + byteLength(text.slice(recordStart, end));
    if (cut > 0 && size > maxBytes) {
      full = true;
      return;
    }
    bytes = size;
    recordStart = end;
    cut = end;
  };
  for await (const chunk of readTextChunks(blob, CHUNK_BYTES, undefined)) {
    const base = text.length;
    text += chunk;
    scanRecords(chunk, state, (end) => take(base + end));
    if (full || (cut > 0 && bytes + byteLength(text.slice(recordStart)) > maxBytes)) break;
  }
  if (!full && state.filled) take(text.length);
  return text.slice(0, cut);
}

export interface FilePart {
  readonly payload: string;
  readonly rows: number;
  /** Absent when the file goes up in one piece. */
  readonly part?: ImportPart;
}

/** A short file stays byte for byte what it was, so the server still knows it from last time. */
export function splitCsv(
  text: string,
  size = PART_ROWS,
  bytes = PART_BYTES,
  fileId?: string,
): readonly FilePart[] {
  const ends = recordEnds(text);
  const of = Math.max(0, ends.length - 1);
  const textBytes = (from: number, to: number) => byteLength(text.slice(from, to));
  if (of === 0 || (of <= size && textBytes(0, text.length) <= bytes))
    return [{ payload: text, rows: of }];
  const headerEnd = ends[0]!;
  const parts: FilePart[] = [];
  let first = 1;
  let held = 0;
  const close = (next: number) => {
    const rows = next - first;
    parts.push({
      payload: text.slice(0, headerEnd) + text.slice(ends[first - 1], ends[next - 1]),
      rows,
      part: { offset: first - 1, rows, of, ...(fileId ? { fileId } : {}) },
    });
    first = next;
    held = 0;
  };
  for (let record = 1; record <= of; record++) {
    const length = textBytes(ends[record - 1]!, ends[record]!);
    if (record > first && (record - first === size || held + length > bytes)) close(record);
    held += length;
  }
  close(ends.length);
  return parts;
}

export interface StreamOptions {
  readonly size?: number;
  readonly bytes?: number;
  readonly chunkBytes?: number;
  readonly signal?: AbortSignal;
  readonly fileId?: string;
}

/**
 * Yields exactly the parts `splitCsv(await blob.text(), size, bytes)` returns, reading the file in
 * chunks. `of` is the row count from `countCsvRowsInBlob`. It holds about one part and one chunk.
 * A file that goes up in one piece is held whole until its end, and it is at most `bytes` long,
 * except when it has no rows.
 */
export async function* streamCsvParts(
  blob: Blob,
  of: number,
  options: StreamOptions = {},
): AsyncGenerator<FilePart> {
  const {
    size = PART_ROWS,
    bytes = PART_BYTES,
    chunkBytes = CHUNK_BYTES,
    signal,
    fileId,
  } = options;
  const state: ScanState = { quoted: false, filled: false, prevQuote: false };
  const ready: FilePart[] = [];
  let header = "";
  let records = 0;
  let pieces: string[] = [];
  let rows = 0;
  let held = 0;
  let emitted = 0;
  let total = 0;
  let single = of <= size;
  let pending = "";

  const emit = () => {
    ready.push({
      payload: header + pieces.join(""),
      rows,
      part: { offset: emitted, rows, of, ...(fileId ? { fileId } : {}) },
    });
    emitted += rows;
    pieces = [];
    rows = 0;
    held = 0;
  };
  const record = (text: string) => {
    const length = byteLength(text);
    total += length;
    if (records++ === 0) {
      header = text;
      return;
    }
    if (of !== 0 && total > bytes) single = false;
    if (rows > 0 && (rows === size || held + length > bytes)) emit();
    pieces.push(text);
    rows++;
    held += length;
  };

  for await (const chunk of readTextChunks(blob, chunkBytes, signal)) {
    let from = 0;
    scanRecords(chunk, state, (end) => {
      record(pending + chunk.slice(from, end));
      pending = "";
      from = end;
    });
    pending += chunk.slice(from);
    yield* ready.splice(0);
  }
  if (state.filled) {
    record(pending);
    pending = "";
  }
  total += byteLength(pending);
  if (of === 0 || (single && total <= bytes)) {
    yield { payload: header + pieces.join("") + pending, rows: of };
    return;
  }
  if (rows > 0) emit();
  yield* ready.splice(0);
}

/** Above this a CSV is read in slices, never held as one string. */
export const IN_MEMORY_CSV_BYTES = 20 * 1024 * 1024;

/** A CSV too large to hold as one string. `head` is its first records, for checks and detection. */
export interface LargeCsv {
  readonly file: Blob;
  readonly rows: number;
  readonly head: string;
}

/** The upload parts of a CSV held as text or streamed from a large file. Both split the same way. */
export function csvParts(
  source: string | LargeCsv,
  size = PART_ROWS,
  bytes = PART_BYTES,
  fileId?: string,
): Iterable<FilePart> | AsyncIterable<FilePart> {
  return typeof source === "string"
    ? splitCsv(source, size, bytes, fileId)
    : streamCsvParts(source.file, source.rows, { size, bytes, ...(fileId ? { fileId } : {}) });
}

type Counts = ImportReport["counts"];
type ExtendedCounts = Counts & {
  readonly conflictsOpened?: number;
  readonly videosNotImported?: number;
  readonly repliesDropped?: number;
};

function addOptionalCount(a: number | undefined, b: number | undefined): number | undefined {
  return a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
}

function addCounts(a: Counts, b: Counts): Counts {
  const ea = a as ExtendedCounts;
  const eb = b as ExtendedCounts;
  const conflictsOpened = addOptionalCount(ea.conflictsOpened, eb.conflictsOpened);
  const videosNotImported = addOptionalCount(ea.videosNotImported, eb.videosNotImported);
  const repliesDropped = addOptionalCount(ea.repliesDropped, eb.repliesDropped);
  return {
    total: a.total + b.total,
    created: a.created + b.created,
    publishedOnImport: a.publishedOnImport + b.publishedOnImport,
    queuedForModeration: a.queuedForModeration + b.queuedForModeration,
    merged: a.merged + b.merged,
    remoderationOpened: a.remoderationOpened + b.remoderationOpened,
    tombstoneSkipped: a.tombstoneSkipped + b.tombstoneSkipped,
    unmapped: a.unmapped + b.unmapped,
    conflicts: a.conflicts + b.conflicts,
    mediaNotImported: (a.mediaNotImported ?? 0) + (b.mediaNotImported ?? 0),
    ...(conflictsOpened !== undefined ? { conflictsOpened } : {}),
    ...(videosNotImported !== undefined ? { videosNotImported } : {}),
    ...(repliesDropped !== undefined ? { repliesDropped } : {}),
  } as Counts;
}

function addReports(a: ImportReport, b: ImportReport): ImportReport {
  return {
    batchId: `${a.batchId}, ${b.batchId}`,
    source: a.source,
    counts: addCounts(a.counts, b.counts),
    unmapped: [...a.unmapped, ...b.unmapped],
    conflicts: [...a.conflicts, ...b.conflicts],
    rejectedMediaUrls: [...a.rejectedMediaUrls, ...b.rejectedMediaUrls],
  };
}

const hasReason = (error: unknown, reason: string): boolean =>
  error instanceof ReviewsAdminApiError &&
  typeof error.detail === "object" &&
  error.detail !== null &&
  "reason" in error.detail &&
  error.detail.reason === reason;

export const importedBefore = (error: unknown): boolean =>
  hasReason(error, "import_batch_already_completed");

/** The server still works on this part, for example after the request for it timed out. */
export const stillImporting = (error: unknown): boolean =>
  hasReason(error, "import_batch_already_running");

const RETRY_MS = 2_000;
const RETRIES = 30;

export const pause = (ms: number, signal: AbortSignal | undefined) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    });
  });

/** The server's reconciliation report for a whole file, whatever the number of parts it went up in. */
export type FileReconciliationReport = ReconciliationReport & {
  /** One per part, in file order. */
  readonly batchIds: readonly string[];
  readonly partCount: number;
  /** Rows in parts an earlier run completed whose stored report was not found. Not covered here. */
  readonly previouslyCompletedRows?: number;
};

export type FileImportReport = ImportReport & {
  /** Completed on an earlier run. No counts or warnings came back for these rows. */
  readonly previouslyCompletedRows?: number;
  /** Absent when a part came back without one, from a server older than the report. */
  readonly reconciliationReport?: FileReconciliationReport;
  /**
   * True when the server sent reconciliation data on at least one part, yet one or more parts
   * lacked a report or failed per-part `sourceRows === part.rows` coverage. Withholds the
   * immediate download button and marks fallback summaries `incomplete: true`.
   */
  readonly reconciliationIncomplete?: true;
  /** Rows in parts whose server reconciliation report was missing or failed coverage. */
  readonly reconciliationMissingRows?: number;
};

type Fields = Readonly<Record<string, unknown>>;

const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Store-wide snapshots. The file's "before" is its first part's, its "after" its last part's. */
const SNAPSHOT_KEEPS: Readonly<Record<string, "first" | "last">> = {
  starsBefore: "first",
  starsAfter: "last",
};

/**
 * Adds a later part's report to the file's. Counts add up and lists join in file order, nested
 * groups the same way. Row numbers stay as sent: the server already numbers a part's rows from
 * the start of the file.
 */
function mergeFields(a: Fields, b: Fields): Fields {
  const merged: Record<string, unknown> = { ...a };
  for (const [key, next] of Object.entries(b)) {
    const prev = a[key];
    const keep = SNAPSHOT_KEEPS[key];
    merged[key] =
      prev === undefined || keep === "last"
        ? next
        : keep === "first"
          ? prev
          : typeof prev === "number" && typeof next === "number"
            ? prev + next
            : Array.isArray(prev) && Array.isArray(next)
              ? [...prev, ...next]
              : isFields(prev) && isFields(next)
                ? mergeFields(prev, next)
                : next;
  }
  return merged;
}

/** One part's reconciliation report, marked with its batch. Null when the server sent none. */
function markedReport(batchId: string, sent: unknown): Fields | null {
  return isFields(sent) ? { ...sent, batchIds: [batchId], partCount: 1 } : null;
}

const partReconciliation = (report: ImportReport): Fields | null =>
  markedReport(
    report.batchId,
    (report as { readonly reconciliationReport?: unknown }).reconciliationReport,
  );

/** A part an earlier run completed, as the import history keeps it. */
export type CompletedPart = Pick<
  AdminImportHistoryEntry,
  "batchId" | "source" | "reconciliationReport"
>;

const CSV_HASH_FORMAT: Readonly<Record<Exclude<AdminImportFormat, "powerreviews_xml">, string>> = {
  judgeme: "judgeme_csv",
  okendo: "okendo_csv",
  trustpilot: "trustpilot_csv",
  powerreviews_csv: "powerreviews_csv",
  yotpo: "yotpo_csv",
  loox: "loox_csv",
  junip: "junip_csv",
  klaviyo: "klaviyo_csv",
  reviewsio: "reviewsio_csv",
};

async function sha256Hex(text: string): Promise<string | null> {
  const hasher = createSha256();
  hasher.update(encoder.encode(text));
  return hasher.hex();
}

/** Matches the `file_hash` stored on `import_batch` for one uploaded CSV part. */
export async function partBatchHash(
  format: Exclude<AdminImportFormat, "powerreviews_xml">,
  payload: string,
  part?: ImportPart,
): Promise<string | null> {
  const payloadHash = await sha256Hex(payload);
  if (!payloadHash) return null;
  return part?.fileId
    ? sha256Hex(
        `${CSV_HASH_FORMAT[format]}:file:${part.fileId}:${part.offset}:${part.rows}:${part.of}:${payloadHash}`,
      )
    : sha256Hex(`${CSV_HASH_FORMAT[format]}:${payloadHash}`);
}

/**
 * The newest completed batch in `history` for this part of a file from `source`. Prefers an exact
 * `fileHash` match when both the browser and server provide hashes, and falls back to position and
 * length only when a hash is unavailable so two different same-length files are never confused.
 */
export function findCompletedPart(
  history: readonly AdminImportHistoryEntry[],
  source: AdminImportHistoryEntry["source"],
  part: ImportPart,
  batchHash?: string | null,
): CompletedPart | null {
  if (batchHash) {
    const exact = history.find(
      (entry) =>
        entry.status === "completed" &&
        entry.source === source &&
        entry.fileHash === batchHash &&
        (!part.fileId || !entry.part?.fileId || entry.part.fileId === part.fileId),
    );
    if (exact) return exact;
  }
  return (
    history.find(
      (entry) =>
        entry.status === "completed" &&
        entry.source === source &&
        (!batchHash || !entry.fileHash) &&
        (!part.fileId || !entry.part?.fileId || entry.part.fileId === part.fileId) &&
        entry.part?.offset === part.offset &&
        entry.part.rows === part.rows &&
        entry.part.of === part.of,
    ) ?? null
  );
}

const NO_COUNTS: Counts = {
  total: 0,
  created: 0,
  publishedOnImport: 0,
  queuedForModeration: 0,
  merged: 0,
  remoderationOpened: 0,
  tombstoneSkipped: 0,
  unmapped: 0,
  conflicts: 0,
};

/** True when a part's reconciliation report is complete and accounts for every source row in that CSV part. */
function coversPart(report: Fields | null, part: FilePart): boolean {
  if (!report) return false;
  if (report.incomplete === true) return false;
  if (typeof report.previouslyCompletedRows === "number" && report.previouslyCompletedRows > 0) {
    return false;
  }
  if (part.rows <= 0) return true;
  return typeof report.sourceRows === "number" && report.sourceRows === part.rows;
}

/**
 * Count every finished part toward progress, but only sum the reports we received. A part an
 * earlier run completed brings back no counts. `completedBefore` finds its stored reconciliation
 * report, so the file's report still covers every row. Every live or recovered CSV part must
 * account for all of its source rows (`sourceRows === part.rows`); an incomplete part report
 * withholds the combined report rather than emitting an apparently complete receipt. It throws
 * the server's refusal when no part ran and the file's report cannot be rebuilt whole.
 */
export async function importParts(
  parts: Iterable<FilePart> | AsyncIterable<FilePart>,
  send: (part: FilePart) => Promise<ImportReport>,
  onDone: (rows: number) => void,
  signal?: AbortSignal,
  completedBefore?: (part: ImportPart, payload: string) => Promise<CompletedPart | null>,
): Promise<FileImportReport> {
  let sum: ImportReport | null = null;
  /** Null once a part is missing its report or has incomplete source coverage. */
  let reconciliation: Fields | null | undefined;
  const addReconciliation = (next: Fields | null) => {
    reconciliation =
      reconciliation === undefined
        ? next
        : reconciliation && next && mergeFields(reconciliation, next);
  };
  let seenServerReport = false;
  let malformedServerReport = false;
  let missingReportRows = 0;
  let previouslyCompletedRows = 0;
  /** Rows of earlier parts whose complete stored report is in `reconciliation`. */
  let recoveredRows = 0;
  let recoveredSource: ImportReport["source"] | null = null;
  let done = 0;
  let known: unknown;
  for await (const part of parts) {
    for (let tries = 0; ; tries++) {
      signal?.throwIfAborted();
      try {
        const report = await send(part);
        sum = sum ? addReports(sum, report) : report;
        const rawSent = (report as { readonly reconciliationReport?: unknown })
          .reconciliationReport;
        const partRec = partReconciliation(report);
        if (rawSent !== undefined) seenServerReport = true;
        if (coversPart(partRec, part)) {
          addReconciliation(partRec);
        } else {
          if (rawSent !== undefined) malformedServerReport = true;
          missingReportRows += part.rows;
          addReconciliation(null);
        }
      } catch (error) {
        if (stillImporting(error) && tries < RETRIES) {
          await pause(RETRY_MS, signal);
          continue;
        }
        if (!importedBefore(error)) throw error;
        known = error;
        previouslyCompletedRows += part.rows;
        const earlier =
          part.part && completedBefore ? await completedBefore(part.part, part.payload) : null;
        const stored = earlier && markedReport(earlier.batchId, earlier.reconciliationReport);
        if (earlier?.reconciliationReport !== undefined && earlier.reconciliationReport !== null) {
          seenServerReport = true;
        }
        // Only a recovered report covering every source row in this part may contribute to a
        // whole-file receipt; an older partial report withholds the combined download.
        if (stored && coversPart(stored, part)) {
          recoveredRows += part.rows;
          recoveredSource = earlier.source;
          addReconciliation(stored);
        } else if (stored) {
          malformedServerReport = true;
          missingReportRows += part.rows;
          addReconciliation(null);
        } else {
          missingReportRows += part.rows;
        }
      }
      break;
    }
    signal?.throwIfAborted();
    done += part.rows;
    onDone(done);
  }
  const uncovered = previouslyCompletedRows - recoveredRows;
  if (!sum && (uncovered > 0 || !reconciliation || !recoveredSource)) throw known;
  const fullBatchId =
    reconciliation && Array.isArray(reconciliation.batchIds)
      ? (reconciliation.batchIds as readonly string[]).join(", ")
      : null;
  const file = sum
    ? fullBatchId
      ? { ...sum, batchId: fullBatchId }
      : sum
    : {
        batchId: fullBatchId!,
        source: recoveredSource!,
        counts: NO_COUNTS,
        unmapped: [],
        conflicts: [],
        rejectedMediaUrls: [],
      };
  const earlier = previouslyCompletedRows ? { previouslyCompletedRows } : {};
  const reconciliationIncomplete =
    malformedServerReport || (seenServerReport && (missingReportRows > 0 || !reconciliation));
  const { reconciliationReport: _sent, ...counted } = file as FileImportReport;
  return {
    ...counted,
    ...earlier,
    ...(reconciliationIncomplete
      ? {
          reconciliationIncomplete: true as const,
          reconciliationMissingRows: missingReportRows,
        }
      : {}),
    ...(reconciliation
      ? {
          reconciliationReport: {
            ...reconciliation,
            ...(uncovered ? { incomplete: true, previouslyCompletedRows: uncovered } : {}),
          } as FileReconciliationReport,
        }
      : {}),
  };
}

/** An import history entry, one file's parts shown as one. Its report covers all of them. */
export type JoinedImportEntry = ImportHistoryEntry & {
  /** Null when a part has none, parts are incomplete, or legacy parts are ambiguous. */
  readonly reconciliationReport?: FileReconciliationReport | null;
};

/**
 * Exact cryptographic `fileHash` lookup across any completed batch from `source`. Never matches by
 * position or length.
 */
export function findCompletedPartByHash(
  history: readonly AdminImportHistoryEntry[],
  source: AdminImportHistoryEntry["source"],
  batchHash: string | null | undefined,
): CompletedPart | null {
  if (!batchHash) return null;
  return (
    history.find(
      (entry) =>
        entry.status === "completed" && entry.source === source && entry.fileHash === batchHash,
    ) ?? null
  );
}

/** True when a single history batch carries a complete reconciliation report for its own part. */
function partReportCoversBatch(
  entry: Pick<AdminImportHistoryEntry, "part" | "counts">,
  report: FileReconciliationReport | null,
): report is FileReconciliationReport {
  if (!report) return false;
  const rec = report as unknown as Fields;
  if (rec.incomplete === true) return false;
  if (typeof rec.previouslyCompletedRows === "number" && rec.previouslyCompletedRows > 0) {
    return false;
  }
  if (
    typeof report.sourceRows !== "number" ||
    !Number.isInteger(report.sourceRows) ||
    report.sourceRows < 0
  ) {
    return false;
  }
  if (!entry.part) {
    if (
      !entry.counts ||
      typeof entry.counts.total !== "number" ||
      !Number.isInteger(entry.counts.total) ||
      entry.counts.total < 0
    ) {
      return false;
    }
    return report.sourceRows === entry.counts.total;
  }
  return report.sourceRows === entry.part.rows;
}

/**
 * Shows the parts of one file as the one import the person started. Newest first, as listed.
 * Only parts sharing an explicit `fileId` are grouped (by file identity and offset, independent of
 * retry chronology); legacy pre-`fileId` batches remain separate so interleaved or history-cutoff
 * runs never produce mixed counts or cross-file reports. Every multipart entry fails closed
 * (`reconciliationReport: null`) unless its parts cover every row from offset 0 through `part.of`
 * and every individual part's stored `sourceRows` matches its own `part.rows`.
 */
export function joinImportParts(
  imports: readonly AdminImportHistoryEntry[],
): readonly JoinedImportEntry[] {
  type PartItem = {
    readonly listed: Omit<AdminImportHistoryEntry, "reconciliationReport">;
    readonly report: FileReconciliationReport | null;
  };
  const groups: PartItem[][] = [];
  const openGroupByFile = new Map<string, number>();
  const order: (
    | { readonly kind: "single"; readonly entry: JoinedImportEntry }
    | { readonly kind: "group"; readonly index: number }
  )[] = [];

  for (const { reconciliationReport: sent, ...listed } of imports) {
    const report = markedReport(listed.batchId, sent) as FileReconciliationReport | null;
    const part = listed.part;
    if (!part?.fileId) {
      // Legacy pre-fileId multipart batches stay separate and never emit a combined download.
      // Single-part batches must also pass completeness checks before offering a download.
      order.push({
        kind: "single",
        entry: {
          ...listed,
          reconciliationReport: !part && partReportCoversBatch(listed, report) ? report : null,
        },
      });
      continue;
    }
    const key = `${listed.source}\0${part.fileId}\0${part.of}`;
    const existingIdx = openGroupByFile.get(key);
    const existingGroup = existingIdx !== undefined ? groups[existingIdx] : undefined;
    // A second completed batch at the same offset belongs to a distinct run of the same file.
    const collidesCompletedOffset =
      existingGroup !== undefined &&
      listed.counts !== null &&
      existingGroup.some(
        (item) => item.listed.counts !== null && item.listed.part!.offset === part.offset,
      );
    if (!existingGroup || collidesCompletedOffset) {
      const index = groups.length;
      groups.push([{ listed, report }]);
      openGroupByFile.set(key, index);
      order.push({ kind: "group", index });
    } else {
      existingGroup.push({ listed, report });
    }
  }

  return order.map((slot) => {
    if (slot.kind === "single") return slot.entry;
    const items = groups[slot.index]!;
    // Pick the newest completed batch per offset; keep failed/running attempts only when an offset
    // has no completed batch. Input `imports` is newest-first.
    const byOffset = new Map<
      number,
      {
        readonly listed: Omit<AdminImportHistoryEntry, "reconciliationReport">;
        readonly report: FileReconciliationReport | null;
      }
    >();
    let earliestStart = items[0]!.listed.startedAt;
    let latestFinish = items[0]!.listed.finishedAt;
    let hasRunning = false;
    for (const item of items) {
      if (item.listed.startedAt < earliestStart) earliestStart = item.listed.startedAt;
      if (item.listed.finishedAt && (!latestFinish || item.listed.finishedAt > latestFinish)) {
        latestFinish = item.listed.finishedAt;
      }
      if (item.listed.status === "running") hasRunning = true;
      const offset = item.listed.part!.offset;
      const existing = byOffset.get(offset);
      if (!existing || (existing.listed.counts === null && item.listed.counts !== null)) {
        byOffset.set(offset, item);
      }
    }

    const ordered = [...byOffset.values()].sort(
      (a, b) => a.listed.part!.offset - b.listed.part!.offset,
    );
    const completedParts = ordered.filter((item) => item.listed.counts !== null);
    if (completedParts.length === 0) {
      const newest = items[0]!;
      return {
        ...newest.listed,
        startedAt: earliestStart,
        finishedAt: latestFinish,
        reconciliationReport: null,
      };
    }

    let mergedCounts = completedParts[0]!.listed.counts!;
    let mergedRows = completedParts[0]!.listed.part!.rows;
    let contiguous = completedParts[0]!.listed.part!.offset === 0;
    let allPartsCovered = partReportCoversBatch(
      completedParts[0]!.listed,
      completedParts[0]!.report,
    );
    let mergedReport: Fields | null = allPartsCovered
      ? ({ ...completedParts[0]!.report } as Fields)
      : null;

    for (let i = 1; i < completedParts.length; i++) {
      const curr = completedParts[i]!;
      if (curr.listed.part!.offset !== mergedRows) contiguous = false;
      mergedCounts = addCounts(mergedCounts, curr.listed.counts!);
      mergedRows += curr.listed.part!.rows;
      if (!partReportCoversBatch(curr.listed, curr.report)) {
        allPartsCovered = false;
        mergedReport = null;
      } else if (mergedReport) {
        mergedReport = mergeFields(mergedReport, { ...curr.report });
      }
    }

    const firstPart = completedParts[0]!.listed.part!;
    const lastPart = completedParts.at(-1)!;
    const isComplete =
      !hasRunning &&
      ordered.length === completedParts.length &&
      contiguous &&
      mergedRows === firstPart.of &&
      allPartsCovered &&
      mergedReport !== null &&
      mergedReport.sourceRows === firstPart.of;

    return {
      ...lastPart.listed,
      status: hasRunning ? "running" : lastPart.listed.status,
      batchId: completedParts.map((item) => item.listed.batchId).join(", "),
      counts: mergedCounts,
      part: { ...firstPart, rows: mergedRows },
      startedAt: earliestStart,
      finishedAt: latestFinish,
      reconciliationReport: isComplete
        ? (mergedReport as unknown as FileReconciliationReport)
        : null,
    };
  });
}
