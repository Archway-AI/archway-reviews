import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@archwayai/ui";
import { useState } from "react";
import {
  REASON_INFO,
  REJECTION_REASONS,
  type RejectionReason,
} from "../../../../../../src/domain/reasons.ts";
import type { ModerationItem } from "../../../../../../src/domain/views.ts";
import { Field, inputClass } from "../../ui.tsx";
import { FLAG_CHECK_LABELS, REASON_LABELS, selectableFlags } from "./evidence.ts";

/** Mirrors MAX_BULK_ITEMS in src/service/bulk-moderation.ts (kept local so the browser bundle skips server code). */
export const MAX_BULK_SELECTION = 50;

/** Reasons a bulk reject accepts: only those a screening flag can prove on its own. */
export const BULK_REASONS: readonly RejectionReason[] = REJECTION_REASONS.filter(
  (reason) => REASON_INFO[reason].bulk,
);

export type BulkAction = "publish" | "reject";

/** What one bulk submit did, with each refused review named the way its queue row names it. */
export interface BulkOutcome {
  readonly action: BulkAction;
  readonly succeeded: number;
  readonly failed: readonly {
    readonly reviewId: string;
    readonly label: string;
    readonly message: string;
  }[];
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
  readonly onReject: () => void;
  readonly onClear: () => void;
}) {
  const all = props.selected > 0 && props.selected === Math.min(props.onPage, MAX_BULK_SELECTION);
  return (
    <div
      data-bulk-bar=""
      className="sticky top-0 z-10 mb-4 min-w-0 space-y-2 rounded-ds-md border border-ds-line bg-ds-card p-3"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <label className="flex items-center gap-2 text-sm text-ds-foreground">
          <Checkbox
            checked={all ? true : props.selected > 0 ? "indeterminate" : false}
            disabled={props.pending || props.onPage === 0}
            onCheckedChange={() => props.onSelectAll(!all)}
            aria-label="Select all on page"
          />
          Select all on page
        </label>
        {props.selected > 0 ? (
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="primary"
              disabled={props.disabled || props.pending}
              onClick={props.onPublish}
            >
              {props.pending ? "Saving…" : `Publish selected (${props.selected})`}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={props.disabled || props.pending}
              onClick={props.onReject}
            >
              Reject selected ({props.selected})
            </Button>
            <Button size="sm" variant="ghost" disabled={props.pending} onClick={props.onClear}>
              Clear
            </Button>
          </div>
        ) : null}
      </div>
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
  readonly onDismiss: () => void;
}) {
  const { action, succeeded, failed } = props.outcome;
  return (
    <div
      role="status"
      data-bulk-outcome=""
      className="mb-4 min-w-0 space-y-2 rounded-ds-md border border-ds-line bg-ds-card p-3 text-sm"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <p className="font-medium text-ds-foreground">
          {succeeded} {action === "publish" ? "published" : "rejected"}
          {failed.length > 0 ? `, ${failed.length} not applied` : ""}
        </p>
        <Button size="sm" variant="ghost" onClick={props.onDismiss}>
          Dismiss
        </Button>
      </div>
      {failed.length > 0 ? (
        <>
          <p className="text-ds-muted">These reviews stay selected so you can check them.</p>
          <ul className="min-w-0 space-y-1">
            {failed.map((failure) => (
              <li key={failure.reviewId} data-bulk-failed={failure.reviewId} className="min-w-0">
                <span className="font-medium text-ds-foreground">{failure.label}</span>:{" "}
                <span className="text-ds-muted">{failure.message}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}

export function BulkRejectDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly items: readonly ModerationItem[];
  readonly pending: boolean;
  readonly disabled: boolean;
  readonly onSubmit: (reason: RejectionReason) => void;
}) {
  const [reason, setReason] = useState<RejectionReason | "">("");
  const backed =
    reason === ""
      ? 0
      : props.items.filter((item) => selectableFlags(reason, item.review.pending.flags).length > 0)
          .length;
  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        if (!open) setReason("");
        props.onOpenChange(open);
      }}
    >
      <DialogContent className="max-h-[90dvh] w-[calc(100%-1.5rem)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Reject {reviewCount(props.items.length)}</DialogTitle>
          <DialogDescription>
            Each review must have a screening flag that matches the reason. Reviews without one are
            not rejected and are listed after you submit.
          </DialogDescription>
        </DialogHeader>
        <form
          className="min-w-0 space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (reason !== "" && !props.pending && !props.disabled) props.onSubmit(reason);
          }}
        >
          <Field
            label="Reason"
            hint="Only reasons a screening flag can prove are offered for many reviews at once."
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
            <p data-bulk-backed="" className="text-sm text-ds-muted tabular-nums">
              Needs a{" "}
              {REASON_INFO[reason].flagChecks.map((check) => FLAG_CHECK_LABELS[check]).join(" or ")}{" "}
              flag. {backed} of {reviewCount(props.items.length)} selected have one.
            </p>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => props.onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="danger"
              disabled={reason === "" || props.pending || props.disabled}
            >
              {props.pending ? "Saving…" : `Reject ${reviewCount(props.items.length)}`}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
