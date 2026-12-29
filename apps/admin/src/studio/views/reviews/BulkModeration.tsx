import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogFooter,
  DialogTitle,
} from "@archwayai/ui";
import { useState } from "react";
import {
  REASON_INFO,
  REJECTION_REASONS,
  type RejectionReason,
} from "../../../../../../src/domain/reasons.ts";
import type { ModerationItem } from "../../../../../../src/domain/views.ts";
import { canonicalId, sameId } from "../../../../../../src/domain/uuid.ts";
import {
  ReviewsAdminApiError,
  type AdminBulkDecideItem,
  type AdminBulkDecideResult,
  type ReviewsAdminClient,
} from "../../../client.ts";
import { useAction, useStudio } from "../../runtime.tsx";
import { Field, inputClass, Mono } from "../../ui.tsx";
import { BulkHistory } from "./BulkHistory.tsx";
import { FLAG_CHECK_LABELS, REASON_LABELS, selectableFlags } from "./evidence.ts";

/** Mirrors MAX_BULK_ITEMS in src/service/bulk-moderation.ts (kept local so the browser bundle skips server code). */
export const MAX_BULK_SELECTION = 50;

/** Reasons a bulk reject accepts: only those a screening flag can prove on its own. */
export const BULK_REASONS: readonly RejectionReason[] = REJECTION_REASONS.filter(
  (reason) => REASON_INFO[reason].bulk,
);

export type BulkIntent =
  { readonly action: "publish" } | { readonly action: "reject"; readonly reason: RejectionReason };

export interface BulkTarget extends AdminBulkDecideItem {
  readonly title?: string;
  readonly label: string;
}

export type BulkReceipt = BulkTarget & {
  readonly decisionId: string;
  readonly canUndo: boolean;
  readonly returned?: "undone" | "queued" | "reversed";
};

/** What one bulk submit did, with each refused review named the way its queue row names it. */
export interface BulkOutcome {
  readonly intent: BulkIntent;
  readonly commandId: string;
  readonly succeeded: readonly BulkReceipt[];
  readonly failed: readonly (BulkTarget & { readonly code: string; readonly message: string })[];
}

export function unconfirmed(code: string) {
  return code === "internal_error" || code === "unconfirmed";
}

export async function submitBulk(
  client: ReviewsAdminClient,
  intent: BulkIntent,
  targets: readonly BulkTarget[],
  previous?: BulkOutcome,
  recovery?: "off_page",
): Promise<{ outcome: BulkOutcome; decided: ReadonlySet<string> }> {
  const commandId = previous?.commandId ?? crypto.randomUUID();
  const sent = new Map(targets.map((row) => [canonicalId(row.reviewId), row]));
  let result: AdminBulkDecideResult;
  try {
    result = await client.bulkDecide({
      ...intent,
      ...(recovery === "off_page" && intent.action === "publish"
        ? { requireNoPendingMedia: true as const }
        : {}),
      commandId,
      items: targets.map(({ reviewId, expectedRevision }) => ({ reviewId, expectedRevision })),
    });
  } catch (error) {
    if (error instanceof ReviewsAdminApiError && error.status >= 400 && error.status < 500)
      throw error;
    result = {
      succeeded: [],
      failed: targets.map(({ reviewId }) => ({ reviewId, code: "unconfirmed", message: "" })),
    };
  }
  return {
    decided: new Set(result.succeeded.map(({ reviewId }) => canonicalId(reviewId))),
    outcome: {
      intent,
      commandId,
      succeeded: [
        ...(previous?.succeeded ?? []),
        ...result.succeeded.map(({ reviewId, decision }) => ({
          ...sent.get(canonicalId(reviewId))!,
          decisionId: decision.id,
          canUndo:
            intent.action === "reject" &&
            decision.action === "reject" &&
            decision.scope === "review" &&
            decision.stateBefore === "pending" &&
            decision.stateAfter === "rejected",
        })),
      ],
      failed: [
        ...(previous?.failed.filter((row) => !sent.has(canonicalId(row.reviewId))) ?? []),
        ...result.failed.map(({ reviewId, code, message }) => ({
          ...sent.get(canonicalId(reviewId))!,
          code,
          message,
        })),
      ],
    },
  };
}

const reviewCount = (n: number): string => (n === 1 ? "1 review" : `${n} reviews`);

export const reviewLabel = (item: ModerationItem): string =>
  `${item.review.authorDisplayName ?? "Anonymous"} · revision ${item.review.pending.n}`;

export function BulkBar(props: {
  readonly selected: number;
  readonly onPage: number;
  readonly capped: boolean;
  readonly pending: boolean;
  readonly disabled: boolean;
  readonly onSelectAll: (all: boolean) => void;
  readonly onPublish: () => void;
  readonly onReject: (reason: RejectionReason | "") => void;
  readonly onClear: () => void;
}) {
  const [reason, setReason] = useState<RejectionReason | "">("");
  const all = props.selected > 0 && props.selected === Math.min(props.onPage, MAX_BULK_SELECTION);
  return (
    <div
      data-bulk-bar=""
      className={`${props.selected ? "" : "hidden sm:block"} sticky top-0 z-10 mb-4 min-w-0 space-y-2 rounded-ds-md border border-ds-line bg-ds-card p-3`}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <label className="flex flex-wrap items-center gap-2 text-sm text-ds-foreground">
          <Checkbox
            checked={all ? true : props.selected > 0 ? "indeterminate" : false}
            disabled={props.pending || props.onPage === 0}
            onCheckedChange={() => props.onSelectAll(!all)}
            aria-label="Select all on page"
          />
          {props.selected ? (
            <>
              <span className="font-medium">{props.selected} selected</span>
              <span className="text-[13px] text-ds-dim">
                Up to {MAX_BULK_SELECTION} reviews at a time.
              </span>
            </>
          ) : (
            "Select all on page"
          )}
        </label>
        {props.selected > 0 ? (
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="secondary"
              disabled={props.disabled || props.pending}
              onClick={props.onPublish}
            >
              {props.pending ? "Saving…" : `Publish selected (${props.selected})`}
            </Button>
            <label className="flex items-center gap-2 rounded-ds-md border border-ds-line px-3 text-[13px] text-ds-dim">
              Reason
              <select
                aria-label="Reason"
                className="h-8 min-w-0 max-w-44 bg-ds-card font-medium text-ds-foreground"
                disabled={props.disabled || props.pending}
                value={reason}
                onChange={(event) => setReason(event.target.value as RejectionReason | "")}
              >
                <option value="">Choose a reason…</option>
                {BULK_REASONS.map((value) => (
                  <option key={value} value={value}>
                    {REASON_LABELS[value]}
                  </option>
                ))}
              </select>
            </label>
            <Button
              size="sm"
              variant="primary"
              disabled={props.disabled || props.pending}
              onClick={() => props.onReject(reason)}
            >
              {reason
                ? "Reject " + reviewCount(props.selected)
                : "Reject selected (" + props.selected + ")"}
            </Button>
            <Button size="sm" variant="ghost" disabled={props.pending} onClick={props.onClear}>
              Clear
            </Button>
          </div>
        ) : null}
      </div>
      {props.selected > 0 ? (
        <p className="text-[13px] leading-[18px] text-ds-dim">
          Reject selected reviews only when a check found proof for the selected reason.
        </p>
      ) : null}
      {props.capped ? (
        <p role="status" data-bulk-cap="" className="text-xs text-ds-muted">
          You can select up to {MAX_BULK_SELECTION} reviews at a time. Decide these first, then
          select more.
        </p>
      ) : null}
    </div>
  );
}

export function BulkOutcomeNotice(props: {
  readonly outcome: BulkOutcome;
  readonly selected: ReadonlySet<string>;
  readonly retry: readonly BulkTarget[];
  readonly disabled: boolean;
  readonly offPage: ReadonlySet<string>;
  readonly onCheck: (row: BulkTarget, trigger: HTMLButtonElement) => void;
  readonly onAttachments: (reviewId: string) => void;
  readonly onRetry: () => void;
  readonly onConfirm: (receipt: BulkReceipt) => void;
  readonly onUndo: (decisionId: string) => void;
  readonly onRefresh?: () => void;
  readonly onDismiss: () => void;
}) {
  const { intent, succeeded, failed } = props.outcome;
  const [targetId, setTargetId] = useState<string>();
  const [history, setHistory] = useState<{ row: BulkTarget; trigger: HTMLButtonElement }>();
  const target = succeeded.find(
    (row) => row.canUndo && row.decisionId === targetId && !row.returned,
  );
  const undone = succeeded.filter((row) => row.returned === "undone").length;
  const unknown = failed.filter(({ code }) => unconfirmed(code)).length;
  const refused = failed.length - unknown;
  const retryIds = new Set(props.retry.map((row) => row.reviewId));
  return (
    <div
      role="status"
      data-bulk-outcome=""
      tabIndex={-1}
      className="mb-4 min-w-0 space-y-2 rounded-ds-md border border-ds-line bg-ds-card p-3 text-sm [overflow-wrap:anywhere]"
    >
      <p className="text-xs text-ds-muted">Decision receipts · Current status may have changed</p>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <p className="font-medium text-ds-foreground">
          {succeeded.length} {intent.action === "publish" ? "published" : "rejected"}
          {refused > 0 ? `, ${refused} could not be decided` : ""}
          {unknown > 0 ? `, ${unknown} unconfirmed` : ""}
          {undone > 0 ? `, ${undone} undone` : ""}
        </p>
        <Button size="sm" variant="ghost" disabled={props.disabled} onClick={props.onDismiss}>
          Dismiss
        </Button>
      </div>
      <div className="overflow-x-auto rounded-ds-md border border-ds-line">
        <table className="w-full text-left text-sm [&_td]:p-2 [&_th]:p-2 [&_th]:font-medium [&_tr]:border-b [&_tr]:border-ds-line">
          <thead>
            <tr>
              <th>Review</th>
              <th>Result</th>
              <th>Detail</th>
            </tr>
          </thead>
          <tbody>
            {succeeded.map((row) => (
              <tr key={row.reviewId}>
                <td>{row.title || row.label}</td>
                <td>
                  <Badge tone="ok">{intent.action === "publish" ? "Published" : "Rejected"}</Badge>
                </td>
                <td>
                  {row.returned
                    ? "Status changed"
                    : intent.action === "publish"
                      ? "Published on your store"
                      : "Kept off your store"}
                </td>
              </tr>
            ))}
            {failed.map((row) => (
              <tr key={row.reviewId}>
                <td>{row.title || row.label}</td>
                <td>
                  <Badge tone="err">{unconfirmed(row.code) ? "Unconfirmed" : "Skipped"}</Badge>
                </td>
                <td>{unconfirmed(row.code) ? "Check the decision receipt." : row.message}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {failed.length > 0 && failed.every((row) => props.selected.has(canonicalId(row.reviewId))) ? (
        <p className="text-[13px] leading-[18px] text-ds-muted">
          These reviews stay selected so you can check them.
        </p>
      ) : null}
      {props.onRefresh ? (
        <Button size="sm" variant="secondary" disabled={props.disabled} onClick={props.onRefresh}>
          Refresh Waiting
        </Button>
      ) : null}
      {failed.length > 0 ? (
        <>
          {unknown > 0 ? (
            <p className="text-ds-muted">
              Find a receipt to check whether a decision went through. Retry selected reviews only
              if the revision is unchanged. Check reviews outside this page one at a time.
              {intent.action === "reject" ? ` Reason: ${REASON_LABELS[intent.reason]}.` : ""}
            </p>
          ) : null}
          <ul className="min-w-0 space-y-1">
            {failed.map((failure) => (
              <li
                key={failure.reviewId}
                data-bulk-failed={failure.reviewId}
                className={
                  !unconfirmed(failure.code) &&
                  failure.code !== "pending_media" &&
                  !props.offPage.has(failure.reviewId)
                    ? "sr-only"
                    : "min-w-0 space-y-2 border-b border-ds-line py-2 [&_button]:block"
                }
              >
                <span className="font-medium text-ds-foreground">{failure.label}</span> ·{" "}
                <Mono>{failure.reviewId}</Mono>:{" "}
                <span className="text-ds-muted">
                  {unconfirmed(failure.code)
                    ? retryIds.has(failure.reviewId)
                      ? "Selected for retry."
                      : "Could not confirm this decision."
                    : failure.message}
                </span>
                {unconfirmed(failure.code) ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={props.disabled}
                    aria-label={`Find receipt for ${failure.label}, ${failure.reviewId}`}
                    onClick={(event) => setHistory({ row: failure, trigger: event.currentTarget })}
                  >
                    Find receipt
                  </Button>
                ) : null}
                {failure.code === "pending_media" ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={props.disabled}
                    aria-label={`Review attachments in queue for ${failure.label}, ${failure.reviewId}`}
                    onClick={() => props.onAttachments(failure.reviewId)}
                  >
                    Review attachments in queue
                  </Button>
                ) : props.offPage.has(failure.reviewId) ? (
                  <Button
                    data-check-decision=""
                    size="sm"
                    variant="secondary"
                    disabled={props.disabled}
                    aria-label={`Check review for ${failure.label}, ${failure.reviewId}`}
                    onClick={(event) => props.onCheck(failure, event.currentTarget)}
                  >
                    Check review
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
          {retryIds.size > 0 ? (
            <Button size="sm" variant="secondary" disabled={props.disabled} onClick={props.onRetry}>
              Retry {intent.action === "publish" ? "publishing" : "rejecting"} ({retryIds.size})
            </Button>
          ) : null}
        </>
      ) : null}
      {succeeded.length > 0 ? (
        <details>
          <summary className="cursor-pointer font-medium">
            {intent.action === "reject" ? "Review rejections" : "Review publications"}
          </summary>
          <ul className="mt-2 space-y-2">
            {succeeded.map((row) => (
              <li key={row.reviewId} className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0">
                  {row.label} · <Mono>{row.reviewId}</Mono>
                  {!row.returned && (
                    <span className="block text-[13px] text-ds-muted">
                      {intent.action === "reject" ? "Rejected" : "Published"} · Version{" "}
                      {row.expectedRevision}
                    </span>
                  )}
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    aria-label={`Check history for ${row.label}, ${row.reviewId}`}
                    onClick={(event) => setHistory({ row, trigger: event.currentTarget })}
                  >
                    Check history
                  </Button>
                  {row.returned ? (
                    <span>
                      {row.returned === "undone"
                        ? "Rejection undone"
                        : row.returned === "reversed"
                          ? "Decision reversed"
                          : "Back in queue"}
                    </span>
                  ) : row.canUndo ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={props.disabled}
                      aria-label={`Undo rejection for ${row.label}, ${row.reviewId}`}
                      onClick={() => setTargetId(row.decisionId)}
                    >
                      Undo rejection
                    </Button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {history ? (
        <BulkHistory
          {...history}
          commandId={props.outcome.commandId}
          intent={intent}
          onClose={(receipt) => {
            setHistory(undefined);
            if (receipt) props.onConfirm(receipt);
          }}
        />
      ) : null}
      {target ? (
        <UndoRejection
          target={target}
          disabled={props.disabled}
          onCancel={() => setTargetId(undefined)}
          onUndo={() => {
            props.onUndo(target.decisionId);
            setTargetId(undefined);
          }}
        />
      ) : null}
    </div>
  );
}

function UndoRejection({
  target,
  disabled,
  onCancel,
  onUndo,
}: {
  target: BulkReceipt;
  disabled: boolean;
  onCancel: () => void;
  onUndo: () => void;
}) {
  const { client } = useStudio();
  const undo = useAction(
    async () => {
      const commandId = `undo-bulk:${target.decisionId}`;
      const result = await client.decideReview(target.reviewId, {
        decision: { action: "revert", decisionId: target.decisionId },
        commandId,
      });
      if (
        result.action !== "revert" ||
        result.commandId !== commandId ||
        !sameId(result.reviewId, target.reviewId) ||
        result.revertsDecisionId !== target.decisionId ||
        result.revisionN !== target.expectedRevision ||
        result.stateBefore !== "rejected" ||
        result.stateAfter !== "pending"
      ) {
        throw new ReviewsAdminApiError(
          200,
          "invalid_response",
          "Could not confirm that the rejection was undone.",
        );
      }
    },
    { onSuccess: onUndo },
  );
  const changed =
    undo.error instanceof ReviewsAdminApiError && [404, 409].includes(undo.error.status);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !undo.pending) onCancel();
      }}
    >
      <DialogContent className="max-h-[90dvh] w-[calc(100%-1.5rem)] overflow-y-auto sm:max-w-[640px] [overflow-wrap:anywhere]">
        <DialogHeader>
          <DialogTitle>Undo this rejection?</DialogTitle>
          <DialogDescription>
            {target.label} returns to Needs review. The review may publish automatically if its
            deadline has passed.
          </DialogDescription>
        </DialogHeader>
        <p className="text-sm text-ds-muted">
          Review <Mono>{target.reviewId}</Mono>
        </p>
        {undo.error ? (
          <p role="alert" className="text-sm">
            {changed
              ? "This decision is no longer available. Check All reviews."
              : "Could not confirm the undo. Check the queue or try again."}
          </p>
        ) : null}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" disabled={undo.pending} onClick={onCancel}>
            {undo.error ? "Close" : "Keep rejection"}
          </Button>
          <Button
            variant="secondary"
            disabled={disabled || undo.disabled || changed}
            onClick={() => void undo.run()}
          >
            {undo.pending ? "Saving…" : "Return to queue"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function BulkRejectDialog(props: {
  readonly initialReason: RejectionReason | "";
  readonly onOpenChange: (open: boolean) => void;
  readonly items: readonly ModerationItem[];
  readonly pending: boolean;
  readonly disabled: boolean;
  readonly onSubmit: (reason: RejectionReason) => void;
}) {
  const [reason, setReason] = useState<RejectionReason | "">(props.initialReason);
  const backed =
    reason === ""
      ? 0
      : props.items.filter((item) => selectableFlags(reason, item.review.pending.flags).length > 0)
          .length;
  const remaining = props.items.length - backed;
  return (
    <Dialog open onOpenChange={props.onOpenChange}>
      <DialogContent className="max-h-[90dvh] w-[calc(100%-1.5rem)] overflow-y-auto sm:max-w-[640px]">
        <DialogHeader>
          <DialogTitle>Reject selected reviews?</DialogTitle>
          <DialogDescription>
            Each review must have a screening flag that matches the reason. Reviews without one are
            not rejected and are listed after you submit.
          </DialogDescription>
        </DialogHeader>
        <form
          className="min-w-0 space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (reason !== "" && backed > 0 && !props.pending && !props.disabled)
              props.onSubmit(reason);
          }}
        >
          <Field
            label="Reason"
            hint="Only reasons a screening flag can prove are available for group decisions."
          >
            {(id) => (
              <select
                id={id}
                className={inputClass}
                value={reason}
                onChange={(event) => setReason(event.target.value as RejectionReason | "")}
              >
                <option value="">Choose a reason…</option>
                {BULK_REASONS.map((value) => (
                  <option key={value} value={value}>
                    {REASON_LABELS[value]}
                  </option>
                ))}
              </select>
            )}
          </Field>
          {reason !== "" ? (
            <>
              <div className="overflow-hidden rounded-ds-md border border-ds-line">
                <table className="w-full table-fixed text-left text-sm [overflow-wrap:anywhere] [&_td]:px-4 [&_td]:py-3 [&_th]:px-4 [&_th]:py-2 [&_th]:font-normal">
                  <thead className="text-xs text-ds-dim">
                    <tr>
                      <th className="w-3/5">Review</th>
                      <th>Evidence</th>
                    </tr>
                  </thead>
                  <tbody>
                    {props.items.map(({ review }) => {
                      const flags = selectableFlags(reason, review.pending.flags);
                      return (
                        <tr key={review.id} className="border-t border-ds-line">
                          <td>{review.pending.title || review.pending.body}</td>
                          <td>
                            {flags.length
                              ? flags.map((f) => (
                                  <div key={f.id}>
                                    {FLAG_CHECK_LABELS[f.check]}
                                    {f.span ? " · " + f.span : ""}
                                  </div>
                                ))
                              : "No matching flag"}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <p
                data-bulk-backed=""
                className="text-[13px] leading-[18px] text-ds-muted tabular-nums"
              >
                {props.items.length === 1
                  ? backed === 1
                    ? "This review has a matching flag."
                    : "This review has no matching flag. It stays in Waiting."
                  : `${backed} of ${reviewCount(props.items.length)} ${backed === 1 ? "has" : "have"} a matching flag.`}
                {props.items.length > 1 && remaining > 0
                  ? ` ${remaining} ${remaining === 1 ? "stays" : "stay"} in the queue.`
                  : null}
              </p>
            </>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => props.onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="danger"
              disabled={backed === 0 || props.pending || props.disabled}
            >
              {props.pending
                ? "Saving…"
                : reason !== "" && backed === 0
                  ? "Nothing to reject"
                  : `Reject ${reviewCount(reason === "" ? props.items.length : backed)}`}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
