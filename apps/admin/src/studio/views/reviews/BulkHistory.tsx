import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@archwayai/ui";
import { useEffect, useState } from "react";
import { sameId } from "../../../../../../src/domain/uuid.ts";
import type { AdminDecisionRecord, AdminReviewTimeline } from "../../../client.ts";
import { useStudio } from "../../runtime.tsx";
import { Mono, useStoreTime } from "../../ui.tsx";
import type { BulkIntent, BulkReceipt } from "./BulkModeration.tsx";
import { REASON_LABELS } from "./evidence.ts";

function matchingHistory(
  { reviewId, entries }: AdminReviewTimeline,
  row: BulkReceipt,
  commandId: string,
  intent: BulkIntent,
): AdminDecisionRecord[] | null {
  if (!sameId(reviewId, row.reviewId) || entries.length < 1 || entries.length > 2) return null;
  const result: AdminDecisionRecord[] = [];
  for (const entry of entries) {
    if (entry.kind !== "decision") return null;
    const d = entry.decision;
    if (
      !sameId(d.reviewId, row.reviewId) ||
      d.revisionN !== row.expectedRevision ||
      d.actor.kind !== "person" ||
      d.actor.id !== null ||
      d.evidence !== null
    )
      return null;
    if (result.length === 0) {
      if (
        d.id !== row.decisionId ||
        d.commandId !== `${commandId}:${row.reviewId}` ||
        d.action !== intent.action ||
        d.reason !== (intent.action === "reject" ? intent.reason : null)
      )
        return null;
    } else if (d.action !== "revert" || d.revertsDecisionId !== row.decisionId) return null;
    result.push(d);
  }
  return result;
}

export function BulkHistory({
  row,
  trigger,
  commandId,
  intent,
  onClose,
}: {
  row: BulkReceipt;
  trigger: HTMLButtonElement;
  commandId: string;
  intent: BulkIntent;
  onClose: () => void;
}) {
  const { client } = useStudio();
  const formatTime = useStoreTime();
  const [records, setRecords] = useState<AdminDecisionRecord[] | null>();
  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    void client.getReviewTimeline(row.reviewId, { decisionId: row.decisionId, signal }).then(
      (timeline) => {
        if (!signal.aborted) setRecords(matchingHistory(timeline, row, commandId, intent));
      },
      () => {
        if (!signal.aborted) setRecords(null);
      },
    );
    return () => controller.abort();
  }, [client, commandId, intent, row]);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        className="max-h-[90dvh] w-[calc(100%-1.5rem)] overflow-y-auto [overflow-wrap:anywhere]"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          trigger.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle className="pr-7">Decision history</DialogTitle>
          <DialogDescription>
            Review <Mono>{row.reviewId}</Mono> · revision {row.expectedRevision}
          </DialogDescription>
        </DialogHeader>
        {records === undefined ? (
          <p role="status">Checking decision history…</p>
        ) : records === null ? (
          <p role="alert">We couldn’t confirm this decision. Close this window and check again.</p>
        ) : (
          <>
            <ol className="space-y-3 text-sm">
              {records.map((decision) => (
                <li key={decision.id} className="space-y-1">
                  <p className="font-medium">
                    {decision.action === "publish"
                      ? "Published"
                      : decision.action === "reject"
                        ? "Rejected"
                        : "Decision reversed"}
                    {decision.scope === "revision" ? " edit" : ""}
                    {decision.reason ? ` · ${REASON_LABELS[decision.reason]}` : ""}
                  </p>
                  <p>
                    {decision.actor.role === "lead"
                      ? "Store lead"
                      : decision.actor.role === "moderator"
                        ? "Moderator"
                        : "Team member"}{" "}
                    · {formatTime(decision.at)}
                  </p>
                  <p className="text-ds-muted">
                    Decision <Mono>{decision.id}</Mono>
                  </p>
                </li>
              ))}
            </ol>
            <p className="text-sm text-ds-muted">
              Only this decision and any reversal are shown. Check All reviews for the current
              status.
            </p>
          </>
        )}
        <div className="flex justify-end">
          <Button variant="secondary" onClick={onClose}>
            Done
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
