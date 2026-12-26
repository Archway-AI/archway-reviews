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
import { canonicalId } from "../../../../../../src/domain/uuid.ts";
import {
  ReviewsAdminApiError,
  type AdminBulkDecideItem,
  type AdminBulkDecideResult,
  type ReviewsAdminClient,
} from "../../../client.ts";
import { Field, inputClass } from "../../ui.tsx";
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
  readonly label: string;
}

/** What one bulk submit did, with each refused review named the way its queue row names it. */
export interface BulkOutcome {
  readonly intent: BulkIntent;
  readonly commandId: string;
  readonly succeeded: AdminBulkDecideResult["succeeded"];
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
): Promise<BulkOutcome> {
  const commandId = previous?.commandId ?? crypto.randomUUID();
  const sent = new Map(targets.map((row) => [canonicalId(row.reviewId), row]));
  let result: AdminBulkDecideResult;
  try {
    result = await client.bulkDecide({
      ...intent,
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
    intent,
    commandId,
    succeeded: [...(previous?.succeeded ?? []), ...result.succeeded],
    failed: [
      ...(previous?.failed.filter((row) => !sent.has(canonicalId(row.reviewId))) ?? []),
      ...result.failed.map(({ reviewId, code, message }) => ({
        ...sent.get(canonicalId(reviewId))!,
        code,
        message,
      })),
    ],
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
  readonly retry: readonly BulkTarget[];
  readonly disabled: boolean;
  readonly onRetry: () => void;
  readonly onDismiss: () => void;
}) {
  const { intent, succeeded, failed } = props.outcome;
  const unknown = failed.filter(({ code }) => unconfirmed(code)).length;
  const refused = failed.length - unknown;
  const retryIds = new Set(props.retry.map((row) => row.reviewId));
  return (
    <div
      role="status"
      data-bulk-outcome=""
      className="mb-4 min-w-0 space-y-2 rounded-ds-md border border-ds-line bg-ds-card p-3 text-sm [overflow-wrap:anywhere]"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <p className="font-medium text-ds-foreground">
          {succeeded.length} {intent.action === "publish" ? "published" : "rejected"}
          {refused > 0 ? `, ${refused} not applied` : ""}
          {unknown > 0 ? `, ${unknown} unconfirmed` : ""}
        </p>
        <Button size="sm" variant="ghost" disabled={props.disabled} onClick={props.onDismiss}>
          Dismiss
        </Button>
      </div>
      {failed.length > 0 ? (
        <>
          {unknown > 0 ? (
            <p className="text-ds-muted">
              Check All reviews for missing items. Only selected, unchanged reviews can be retried.
              {intent.action === "reject" ? ` Reason: ${REASON_LABELS[intent.reason]}.` : ""}
            </p>
          ) : null}
          <ul className="min-w-0 space-y-1">
            {failed.map((failure) => (
              <li key={failure.reviewId} data-bulk-failed={failure.reviewId} className="min-w-0">
                <span className="font-medium text-ds-foreground">{failure.label}</span>:{" "}
                <span className="text-ds-muted">
                  {unconfirmed(failure.code)
                    ? retryIds.has(failure.reviewId)
                      ? "Selected for retry."
                      : "Could not confirm this decision."
                    : failure.message}
                </span>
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
    </div>
  );
}

export function BulkRejectDialog(props: {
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
    <Dialog open onOpenChange={props.onOpenChange}>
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
