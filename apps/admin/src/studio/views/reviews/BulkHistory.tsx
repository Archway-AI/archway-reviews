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
import type { BulkIntent, BulkReceipt, BulkTarget } from "./BulkModeration.tsx";
import { REASON_LABELS } from "./evidence.ts";

type HistoryTarget = BulkTarget & { readonly decisionId?: string };

function matchingHistory(
  { reviewId, entries }: AdminReviewTimeline,
  row: HistoryTarget,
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
        !d.id ||
        (row.decisionId !== undefined && d.id !== row.decisionId) ||
        d.commandId !== `${commandId}:${row.reviewId}` ||
        d.action !== intent.action ||
        d.reason !== (intent.action === "reject" ? intent.reason : null)
      )
        return null;
    } else if (d.action !== "revert" || d.revertsDecisionId !== result[0]?.id) return null;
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
  row: HistoryTarget;
  trigger: HTMLButtonElement;
  commandId: string;
  intent: BulkIntent;
  onClose: (receipt?: BulkReceipt) => void;
}) {
  const { client } = useStudio();
  const formatTime = useStoreTime();
  const [notice] = useState(() => trigger.closest<HTMLElement>("[data-bulk-outcome]"));
  const [records, setRecords] = useState<AdminDecisionRecord[] | null>();
  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    const lookup =
      row.decisionId === undefined ? { batchId: commandId } : { decisionId: row.decisionId };
    void client.getReviewTimeline(row.reviewId, { ...lookup, signal }).then(
      (timeline) => {
        if (!signal.aborted) setRecords(matchingHistory(timeline, row, commandId, intent));
      },
      () => {
        if (!signal.aborted) setRecords(null);
      },
    );
    return () => controller.abort();
  }, [client, commandId, intent, row]);

  const close = () => {
    const decision = records?.[0];
    if (row.decisionId !== undefined || !decision) return onClose();
    onClose({
      reviewId: row.reviewId,
      expectedRevision: row.expectedRevision,
      label: row.label,
      decisionId: decision.id,
      canUndo: false,
      ...(records?.[1] ? { returned: "reversed" as const } : {}),
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent
        className="max-h-[90dvh] w-[calc(100%-1.5rem)] overflow-y-auto [overflow-wrap:anywhere]"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (trigger.isConnected) trigger.focus();
          else notice?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle className="pr-7">Decision history</DialogTitle>
          <DialogDescription>
            Review <Mono>{row.reviewId}</Mono>
          </DialogDescription>
        </DialogHeader>
        <dl className="flex flex-wrap gap-6 text-sm">
          <div>
            <dt className="text-[13px] text-ds-muted">Version</dt>
            <dd>{row.expectedRevision}</dd>
          </div>
          <div>
            <dt className="text-[13px] text-ds-muted">Requested action</dt>
            <dd>{intent.action === "publish" ? "Publish" : "Reject"}</dd>
          </div>
        </dl>
        {records === undefined ? (
          <p role="status">Checking decision history…</p>
        ) : records === null ? (
          <p role="alert" className="rounded-ds-md border border-ds-warning p-3 text-sm">
            <strong>No verified receipt.</strong> We couldn’t confirm this decision. Close this
            window and check again.
          </p>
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
          <Button variant="secondary" onClick={close}>
            Done
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
