import {
  Disclosure,
  Badge,
  Button,
  Card,
  CardHeader,
  CardDescription,
  CardContent,
} from "@archwayai/ui";

import { useEffect, useRef } from "react";
import type { AdminImportFormat } from "../../../client.ts";
import type { ImportOutcome } from "./job.ts";
import { SourceMark, sourceVendor } from "./SourceAppSelect.tsx";

const number = new Intl.NumberFormat("en-US");
const count = (n: number, one: string, many: string): string =>
  `${number.format(n)} ${n === 1 ? one : many}`;

/** `total` counts the usable picture links in the file. */
function describePictures(
  pictures: ImportOutcome["pictures"],
  total: number,
  vendor: string,
): readonly string[] {
  if (!pictures)
    return total > 0
      ? [
          `${count(total, "picture was", "pictures were")} not copied. Only a CSV file brings pictures over.`,
        ]
      : [];
  const { added, refused, failed, ended } = pictures;
  if (ended === "unsupported")
    return [
      total > 0
        ? "The pictures were not copied. The server needs its next release for that."
        : "If this file holds pictures, they were not copied. The server needs its next release for that.",
    ];
  return [
    added > 0 ? `${count(added, "picture was", "pictures were")} copied.` : null,
    pictures.withheldRows
      ? `Pictures from ${count(pictures.withheldRows, "row", "rows")} were withheld. Check source visibility before copying to a published review.`
      : null,
    pictures.unverifiedRows
      ? `${count(pictures.unverifiedRows, "row", "rows")} reached the requested count or the copy limit. Compare the files before assuming they match.`
      : null,
    ended === "refused"
      ? `${vendor} does not hand over its pictures, so copying stopped. Use Retry pictures to try once more.`
      : refused > 0
        ? `${vendor} refused ${count(refused, "picture", "pictures")}.`
        : null,
    failed > 0
      ? `${count(failed, "picture", "pictures")} could not be copied. Check the link, the review status and the limit of 5 pictures per review.`
      : null,
    ended === "stopped"
      ? "Copying pictures stopped early. Use Retry pictures to get the rest."
      : null,
  ].filter((note) => note !== null);
}

/** False when a second run of the same file has something to say about its pictures. */
export const gotEverything = (pictures: NonNullable<ImportOutcome["pictures"]>): boolean =>
  pictures.ended === "done" &&
  pictures.refused === 0 &&
  pictures.failed === 0 &&
  !pictures.unverifiedRows &&
  !pictures.withheldRows;

/** What happened to every row, in words, leaving out whatever did not happen. */
export function describeImport(
  {
    counts,
    rejectedMediaUrls,
    pictures,
    previouslyCompletedRows = 0,
  }: Pick<ImportOutcome, "counts" | "rejectedMediaUrls" | "pictures" | "previouslyCompletedRows">,
  vendor: string,
  rowsInFile: number | null,
  canCopy = false,
): { readonly title: string; readonly summary: string; readonly notes: readonly string[] } {
  const { created, publishedOnImport: published, queuedForModeration: waiting } = counts;
  const unread =
    rowsInFile === null ? 0 : Math.max(0, rowsInFile - previouslyCompletedRows - counts.total);
  const onlyPictures =
    created === 0 &&
    (counts.merged > 0 || previouslyCompletedRows > 0) &&
    (pictures?.added ?? 0) > 0;

  let summary: string;
  if (created > 0) {
    if (waiting === 0) summary = created === 1 ? "It is published." : "All of them are published.";
    else if (published === 0)
      summary = `${created === 1 ? "It waits" : "They wait"} for your decision.`;
    else
      summary = `${number.format(published)} published, ${number.format(waiting)} waiting for your decision.`;
  } else if (counts.conflicts > 0 || previouslyCompletedRows > 0) {
    summary = onlyPictures
      ? "New pictures are waiting for approval."
      : "No new reviews were created.";
  } else if (onlyPictures) {
    summary = "The reviews were already here. New pictures are waiting for approval.";
  } else if (counts.merged > 0) {
    summary = "These reviews were already here. Nothing was added twice.";
  } else {
    summary = "None of the rows could be used. The reasons are below.";
  }
  if (counts.conflicts > 0) {
    summary += ` Check the source file for ${count(counts.conflicts, "merged row", "merged rows")} where different ${vendor} review IDs point to the same review.`;
  }
  if (previouslyCompletedRows > 0) {
    summary += ` This run skipped ${count(previouslyCompletedRows, "row", "rows")} in previously completed parts. Check Activity for earlier counts and warnings.`;
  }
  const notes = [
    pictures?.added
      ? "Check reuse permission for each new picture before choosing Approve media."
      : null,
    ...describePictures(
      onlyPictures && pictures ? { ...pictures, added: 0 } : pictures,
      canCopy && !pictures ? 0 : (counts.mediaNotImported ?? 0),
      vendor,
    ),
    rejectedMediaUrls.length > 0
      ? `${count(rejectedMediaUrls.length, "picture link was", "picture links were")} blocked as unsafe.`
      : null,
    unread > 0
      ? `${count(unread, "row holds", "rows hold")} no review we could read, so ${unread === 1 ? "it was" : "they were"} left out.`
      : null,

    counts.remoderationOpened > 0
      ? `${count(counts.remoderationOpened, "review is", "reviews are")} live in one place and not in the other. Yours was kept.`
      : null,
    counts.tombstoneSkipped > 0
      ? `${count(counts.tombstoneSkipped, "review was", "reviews were")} erased here before, so ${counts.tombstoneSkipped === 1 ? "it stays" : "they stay"} out.`
      : null,
  ].filter((note) => note !== null);
  return {
    title:
      created > 0
        ? `${count(created, "review", "reviews")} imported from ${vendor}`
        : onlyPictures
          ? `${count(pictures?.added ?? 0, "picture", "pictures")} added from ${vendor}`
          : counts.conflicts > 0
            ? "Check merged reviews"
            : previouslyCompletedRows > 0
              ? "Check the earlier import"
              : counts.merged > 0
                ? "Nothing new to import"
                : "No reviews were imported",
    summary,
    notes,
  };
}

export function ImportProgress(props: {
  readonly format: AdminImportFormat;
  readonly rowsInFile: number | null;
  readonly rowsDone: number;
  readonly picturesAdded?: number;
}) {
  const share =
    props.rowsDone > 0 && props.rowsInFile ? (props.rowsDone / props.rowsInFile) * 100 : null;
  const what = props.rowsInFile === null ? "reviews" : count(props.rowsInFile, "row", "rows");
  return (
    <Card role="status" data-import-progress="">
      <CardContent className="flex flex-col items-center gap-3 px-6 py-12 text-center">
        <SourceMark format={props.format} />
        <p className="text-lg font-semibold text-ds-foreground">
          {props.picturesAdded === undefined ? `Importing ${what}` : "Copying pictures"} from{" "}
          {sourceVendor(props.format)}
        </p>
        {share === null || props.rowsInFile === null ? (
          <div aria-hidden="true" className="import-bar h-1.5 w-full max-w-xs rounded-full" />
        ) : (
          <>
            <div
              aria-hidden="true"
              className="h-1.5 w-full max-w-xs overflow-hidden rounded-full bg-ds-hover"
            >
              <div
                className="h-full rounded-full bg-ds-accent transition-[width] duration-300"
                style={{ width: `${share}%` }}
              />
            </div>
            <p className="text-sm text-ds-foreground tabular-nums">
              {number.format(props.rowsDone)} of {number.format(props.rowsInFile)}{" "}
              {props.picturesAdded === undefined
                ? "done"
                : `rows checked, ${count(props.picturesAdded, "picture", "pictures")} copied`}
            </p>
          </>
        )}
        {props.picturesAdded === undefined ? null : (
          <p className="text-sm text-ds-foreground">The reviews are in.</p>
        )}
        <p className="text-sm text-ds-muted">
          You can use the other pages meanwhile. Keep this browser tab open.
        </p>
      </CardContent>
    </Card>
  );
}

export function ImportResult(props: {
  readonly details?: React.ReactNode;
  readonly report: ImportOutcome;
  readonly format: AdminImportFormat;
  readonly rowsInFile: number | null;
  readonly onSeePublished: () => void;
  readonly onSeeQueue: () => void;
  readonly date?: string | undefined;
  readonly onAgain: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  const { counts } = props.report;
  const copy = describeImport(
    props.report,
    sourceVendor(props.format),
    props.rowsInFile,
    props.format !== "powerreviews_xml",
  );

  const hasNewPictures = (props.report.pictures?.added ?? 0) > 0;
  const hasEarlierParts = (props.report.previouslyCompletedRows ?? 0) > 0;
  const worked =
    (counts.created > 0 || hasNewPictures) && counts.conflicts === 0 && !hasEarlierParts;
  return (
    <Card data-import-result="" className="min-w-0 [overflow-wrap:anywhere]">
      <CardHeader>
        <div className="flex justify-between gap-2">
          <h2 ref={heading} tabIndex={-1} className="text-sm font-medium">
            {worked ? "Last import" : copy.title}
          </h2>
          {worked ? <Badge tone="ok">Done</Badge> : null}
        </div>
        <CardDescription>
          {props.date ? props.date + ", from " : ""}
          {sourceVendor(props.format)}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <dl className="space-y-2 text-[0.8125rem] leading-[1.125rem]">
          {[
            ["Rows in the file", props.rowsInFile ?? "—"],
            ["Published", counts.publishedOnImport],
            ["Waiting for a decision", counts.queuedForModeration],
            ["Already here", counts.merged],
            [
              "Left out",
              counts.unmapped +
                counts.tombstoneSkipped +
                Math.max(
                  0,
                  (props.rowsInFile ?? counts.total) -
                    counts.total -
                    (props.report.previouslyCompletedRows ?? 0),
                ),
            ],
          ].map(([label, value]) => (
            <div key={label} className="flex justify-between gap-3">
              <dt className="text-ds-muted">{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        {props.details}
        {!worked ? <p className="text-sm text-ds-muted">{copy.summary}</p> : null}
        {copy.notes.length > 0 ? (
          <ul data-import-notes="" className="space-y-1 text-xs text-ds-muted">
            {copy.notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          {counts.queuedForModeration > 0 ? (
            <Button variant="secondary" onClick={props.onSeeQueue}>
              Decide on {count(counts.queuedForModeration, "review", "reviews")}
            </Button>
          ) : hasNewPictures ? (
            <Button variant="secondary" onClick={props.onSeeQueue}>
              Review pending media
            </Button>
          ) : null}
          {counts.publishedOnImport > 0 || counts.merged > 0 || hasEarlierParts ? (
            <Button variant="secondary" onClick={props.onSeePublished}>
              See published reviews
            </Button>
          ) : null}
          {!hasNewPictures && counts.created === 0 && (counts.merged > 0 || hasEarlierParts) ? (
            <Button variant="secondary" onClick={props.onSeeQueue}>
              See waiting reviews
            </Button>
          ) : null}
        </div>
        <Disclosure summary="More">
          {props.report.batchId ? (
            <p className="break-all text-xs text-ds-muted">Batch ID · {props.report.batchId}</p>
          ) : null}
          {worked ? <p className="text-sm text-ds-muted">{copy.summary}</p> : null}
          <Button variant="secondary" onClick={props.onAgain}>
            Import another file
          </Button>
        </Disclosure>
      </CardContent>
    </Card>
  );
}
