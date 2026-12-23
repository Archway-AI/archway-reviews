import type { ImportHistoryEntry, ImportReport } from "../../../../../../src/service/importers.ts";
import { ReviewsAdminApiError } from "../../../client.ts";

/** One request must finish within the Studio's 15 seconds, so a long file goes up in parts. */
export const PART_ROWS = 2_000;

/** Parts of one file follow each other at once; two files a person picks do not. */
const SAME_FILE_GAP_MS = 60_000;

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
}

/** A short file stays byte for byte what it was, so the server still knows it from last time. */
export function splitCsv(text: string, size = PART_ROWS): readonly FilePart[] {
  const ends = recordEnds(text);
  const rows = Math.max(0, ends.length - 1);
  if (rows <= size) return [{ payload: text, rows }];
  const header = text.slice(0, ends[0]);
  const parts: FilePart[] = [];
  for (let first = 1; first < ends.length; first += size) {
    const last = Math.min(first + size, ends.length) - 1;
    parts.push({
      payload: header + text.slice(ends[first - 1], ends[last]),
      rows: last - first + 1,
    });
  }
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
  const later = <T extends { readonly rowIndex: number }>(row: T): T => ({
    ...row,
    rowIndex: row.rowIndex + a.counts.total,
  });
  return {
    batchId: `${a.batchId}, ${b.batchId}`,
    source: a.source,
    counts: addCounts(a.counts, b.counts),
    unmapped: [...a.unmapped, ...b.unmapped.map(later)],
    conflicts: [...a.conflicts, ...b.conflicts.map(later)],
    rejectedMediaUrls: [...a.rejectedMediaUrls, ...b.rejectedMediaUrls],
  };
}

export const importedBefore = (error: unknown): boolean =>
  error instanceof ReviewsAdminApiError &&
  typeof error.detail === "object" &&
  error.detail !== null &&
  "reason" in error.detail &&
  error.detail.reason === "import_batch_already_completed";

/**
 * Sends the parts one after another. A part that is already in counts as reviews that were here,
 * so running a file again after a failure goes on from where it stopped.
 */
export async function importParts(
  parts: readonly FilePart[],
  send: (payload: string) => Promise<ImportReport>,
  onDone: (rows: number) => void,
): Promise<ImportReport> {
  let sum: ImportReport | null = null;
  let here = 0;
  let done = 0;
  let known: unknown;
  for (const part of parts) {
    try {
      const report = await send(part.payload);
      sum = sum ? addReports(sum, report) : report;
    } catch (error) {
      if (!importedBefore(error)) throw error;
      known = error;
      here += part.rows;
    }
    done += part.rows;
    onDone(done);
  }
  if (!sum) throw known;
  return here === 0
    ? sum
    : {
        ...sum,
        counts: { ...sum.counts, total: sum.counts.total + here, merged: sum.counts.merged + here },
      };
}

/** Shows the parts of one file as the one import the person started. Newest first, as listed. */
export function joinImportParts(
  imports: readonly ImportHistoryEntry[],
): readonly ImportHistoryEntry[] {
  const joined: ImportHistoryEntry[] = [];
  for (const entry of imports) {
    const next = joined.at(-1);
    if (
      next?.counts &&
      entry.counts &&
      next.source === entry.source &&
      entry.finishedAt &&
      Math.abs(next.startedAt.getTime() - entry.finishedAt.getTime()) < SAME_FILE_GAP_MS
    )
      joined[joined.length - 1] = {
        ...next,
        batchId: `${entry.batchId}, ${next.batchId}`,
        counts: addCounts(entry.counts, next.counts),
        startedAt: entry.startedAt,
      };
    else joined.push(entry);
  }
  return joined;
}
