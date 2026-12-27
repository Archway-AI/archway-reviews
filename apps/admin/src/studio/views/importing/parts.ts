import type {
  ImportHistoryEntry,
  ImportPart,
  ImportReport,
} from "../../../../../../src/service/importers.ts";
import { ReviewsAdminApiError } from "../../../client.ts";

/** One request must finish within the Studio's 15 seconds, so a long file goes up in parts. */
export const PART_ROWS = 2_000;
/** Quotes and line breaks can double in the request, which may hold 12 MiB. */
const PART_BYTES = 5 * 1024 * 1024;

/** Where each record ends. A quoted field may hold line breaks, so lines are not records. */
function recordEnds(text: string): number[] {
  const ends: number[] = [];
  let quoted = false;
  let filled = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') quoted = !quoted;
    if (!quoted && (ch === "\n" || ch === "\r")) {
      if (filled) ends.push(i + 1);
      filled = false;
    } else if (ch !== " " && ch !== "\ufeff") filled = true;
  }
  if (filled) ends.push(text.length);
  return ends;
}

/** Records below the header line. */
export const countCsvRows = (text: string): number => Math.max(0, recordEnds(text).length - 1);

export interface FilePart {
  readonly payload: string;
  readonly rows: number;
  /** Absent when the file goes up in one piece. */
  readonly part?: ImportPart;
}

/** A short file stays byte for byte what it was, so the server still knows it from last time. */
export function splitCsv(text: string, size = PART_ROWS, bytes = PART_BYTES): readonly FilePart[] {
  const ends = recordEnds(text);
  const of = Math.max(0, ends.length - 1);
  const encoder = new TextEncoder();
  const byteLength = (from: number, to: number) => encoder.encode(text.slice(from, to)).length;
  if (of === 0 || (of <= size && byteLength(0, text.length) <= bytes))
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
      part: { offset: first - 1, rows, of },
    });
    first = next;
    held = 0;
  };
  for (let record = 1; record <= of; record++) {
    const length = byteLength(ends[record - 1]!, ends[record]!);
    if (record > first && (record - first === size || held + length > bytes)) close(record);
    held += length;
  }
  close(ends.length);
  return parts;
}

type Counts = ImportReport["counts"];

function addCounts(a: Counts, b: Counts): Counts {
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
  };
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

export type FileImportReport = ImportReport & {
  /** Completed on an earlier run. No counts or warnings came back for these rows. */
  readonly previouslyCompletedRows?: number;
};

/** Count every finished part toward progress, but only sum the reports we received. */
export async function importParts(
  parts: readonly FilePart[],
  send: (part: FilePart) => Promise<ImportReport>,
  onDone: (rows: number) => void,
  signal?: AbortSignal,
): Promise<FileImportReport> {
  let sum: ImportReport | null = null;
  let previouslyCompletedRows = 0;
  let done = 0;
  let known: unknown;
  for (const part of parts) {
    for (let tries = 0; ; tries++) {
      signal?.throwIfAborted();
      try {
        const report = await send(part);
        sum = sum ? addReports(sum, report) : report;
      } catch (error) {
        if (stillImporting(error) && tries < RETRIES) {
          await pause(RETRY_MS, signal);
          continue;
        }
        if (!importedBefore(error)) throw error;
        known = error;
        previouslyCompletedRows += part.rows;
      }
      break;
    }
    signal?.throwIfAborted();
    done += part.rows;
    onDone(done);
  }
  if (!sum) throw known;
  return previouslyCompletedRows ? { ...sum, previouslyCompletedRows } : sum;
}

/** Whether `earlier` is the part before `later`, or a failed try at the same part. */
function belongsBefore(earlier: ImportHistoryEntry, later: ImportHistoryEntry): boolean {
  const [a, b] = [earlier.part, later.part];
  if (!a || !b || earlier.source !== later.source || a.of !== b.of) return false;
  return a.offset + a.rows === b.offset || (a.offset === b.offset && earlier.counts === null);
}

function joinParts(earlier: ImportHistoryEntry, later: ImportHistoryEntry): ImportHistoryEntry {
  const { counts: a, part: from } = earlier;
  const { counts: b, part: to } = later;
  if (!a || !from) return { ...later, startedAt: earlier.startedAt };
  if (!b || !to)
    return {
      ...earlier,
      status: later.status === "running" ? "running" : earlier.status,
      finishedAt: later.finishedAt,
    };
  return {
    ...later,
    batchId: `${earlier.batchId}, ${later.batchId}`,
    counts: addCounts(a, b),
    part: { ...from, rows: from.rows + to.rows },
    startedAt: earlier.startedAt,
  };
}

/**
 * Shows the parts of one file as the one import the person started. Newest first, as listed.
 * Another import can lie between two parts, when the person ran a file again later.
 */
export function joinImportParts(
  imports: readonly ImportHistoryEntry[],
): readonly ImportHistoryEntry[] {
  const joined: ImportHistoryEntry[] = [];
  for (const entry of imports) {
    const at = joined.findLastIndex((later) => belongsBefore(entry, later));
    if (at < 0) joined.push(entry);
    else joined[at] = joinParts(entry, joined[at]!);
  }
  return joined;
}
