import type { ImportPicturesReport } from "../../../../../../src/service/importers.ts";
import { ReviewsAdminApiError } from "../../../client.ts";
import { csvParts, pause, type FilePart, type LargeCsv } from "./parts.ts";

const PICTURE_PART_ROWS = 200;
/** Quotes and line breaks can double in the request, which may hold 1 MiB. */
const PICTURE_PART_BYTES = 400 * 1024;
const RETRY_MS = 2_000;
const TRIES = 3;
/** One refusal can be a picture that is gone. This many without a single success is a closed door. */
const GIVE_UP_AFTER_REFUSED = 20;

export interface PicturesResult {
  readonly added: number;
  readonly unverifiedRows?: number;
  readonly withheldRows?: number;
  readonly refused: number;
  readonly failed: number;
  /** `unsupported` when the server is older than this page. */
  readonly ended: "done" | "refused" | "stopped" | "unsupported";
}

/**
 * Copies the pictures of a file that was imported, a few rows at a time. It never fails: the
 * reviews are in, and running the same file again gets the pictures that are missing.
 */
export async function copyPictures(
  source: string | LargeCsv,
  send: (part: FilePart, from: number) => Promise<ImportPicturesReport>,
  onProgress: (rowsDone: number, added: number) => void,
  signal: AbortSignal,
): Promise<PicturesResult> {
  let sum: Omit<PicturesResult, "ended"> = { added: 0, refused: 0, failed: 0 };
  let done = 0;
  for await (const part of csvParts(source, PICTURE_PART_ROWS, PICTURE_PART_BYTES)) {
    for (let from: number | null = 0, tries = 1; from !== null;) {
      signal.throwIfAborted();
      let report: ImportPicturesReport;
      try {
        report = await send(part, from);
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ReviewsAdminApiError && error.status === 404)
          return { ...sum, ended: "unsupported" };
        if (++tries > TRIES) return { ...sum, ended: "stopped" };
        await pause(RETRY_MS, signal);
        continue;
      }
      signal.throwIfAborted();
      const unverifiedRows = (sum.unverifiedRows ?? 0) + (report.unverifiedRows ?? 0);
      const withheldRows = (sum.withheldRows ?? 0) + (report.withheldRows ?? 0);
      sum = {
        ...(withheldRows ? { withheldRows } : {}),
        ...(unverifiedRows ? { unverifiedRows } : {}),
        added: sum.added + report.added,
        refused: sum.refused + report.refused,
        failed: sum.failed + report.failed,
      };
      if (report.next !== null && report.next <= from) return { ...sum, ended: "stopped" };
      from = report.next;
      tries = 1;
      if (sum.added === 0 && sum.refused >= GIVE_UP_AFTER_REFUSED)
        return { ...sum, ended: "refused" };
      onProgress(done + (from ?? part.rows), sum.added);
    }
    done += part.rows;
  }
  return { ...sum, ended: "done" };
}
