import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@archwayai/ui";
import { useState } from "react";
import {
  type Evidence,
  type EvidenceKind,
  MAX_NOTE_CHARS,
  MIN_NOTE_CHARS,
  REASON_INFO,
  REJECTION_REASONS,
  type RejectionReason,
} from "../../../../../../src/domain/reasons.ts";
import { Field, inputClass } from "../../ui.tsx";
import {
  allowedEvidenceKinds,
  buildEvidence,
  EMPTY_DRAFT,
  EVIDENCE_KIND_LABELS,
  type EvidenceDraft,
  evidenceContext,
  evidenceIssue,
  FLAG_CHECK_LABELS,
  type FlagOption,
  REASON_LABELS,
  selectableFlags,
} from "./evidence.ts";

export interface EvidenceSubmission {
  readonly reason: RejectionReason;
  readonly evidence: Evidence;
}

/** Why a decision can't be submitted right now, and the one step that moves the operator on. */
export interface DecisionHold {
  readonly message: string;
  readonly action: { readonly label: string; readonly onClick: () => void } | null;
}

export interface EvidenceDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  readonly description: string;
  readonly submitLabel: string;
  readonly reviewTitle: string | null;
  readonly reviewBody: string;
  /** Empty when screening flags are not available for this review. */
  readonly flags: readonly FlagOption[];
  readonly pending: boolean;
  /** Blocks submit without the pending label, for example while the store is unverified. */
  readonly disabled?: boolean;
  readonly onSubmit: (submission: EvidenceSubmission) => void;
  /** A lost decision race whose review could not be reloaded, retried without leaving the dialog. */
  readonly conflict?: { readonly reconciling: boolean; readonly onRetry: () => void } | null;
  /** Submit stays blocked while set, for example until a changed target is refreshed. */
  readonly hold?: DecisionHold | null;
}

const squashedLength = (text: string): number => text.replace(/\s+/g, " ").trim().length;

export function EvidenceDialog(props: EvidenceDialogProps) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent className="max-h-[90dvh] w-[calc(100%-1.5rem)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{props.title}</DialogTitle>
          <DialogDescription>{props.description}</DialogDescription>
        </DialogHeader>
        {props.conflict ? (
          <div
            role="alert"
            data-conflict-error=""
            className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-ds-md border border-ds-line bg-ds-card p-3 text-sm"
          >
            <p className="min-w-0 text-ds-foreground">
              We couldn't reload this review. It may have been reviewed or changed.
            </p>
            <Button
              size="sm"
              variant="secondary"
              disabled={props.conflict.reconciling}
              onClick={props.conflict.onRetry}
            >
              {props.conflict.reconciling ? "Retrying…" : "Retry"}
            </Button>
          </div>
        ) : null}
        {props.hold ? <HoldNotice hold={props.hold} /> : null}
        <EvidenceForm {...props} />
      </DialogContent>
    </Dialog>
  );
}

export function HoldNotice(props: { readonly hold: DecisionHold }) {
  const { message, action } = props.hold;
  return (
    <div
      role="alert"
      data-decision-hold=""
      className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-ds-md border border-ds-line bg-ds-card p-3 text-sm"
    >
      <p className="min-w-0 text-ds-foreground">{message}</p>
      {action ? (
        <Button size="sm" variant="secondary" onClick={action.onClick}>
          {action.label}
        </Button>
      ) : null}
    </div>
  );
}

export function EvidenceForm(props: EvidenceDialogProps) {
  const [reason, setReason] = useState<RejectionReason | "">("");
  const [kindChoice, setKindChoice] = useState<EvidenceKind | null>(null);
  const [draft, setDraft] = useState<EvidenceDraft>(EMPTY_DRAFT);

  const kinds = reason === "" ? [] : allowedEvidenceKinds(reason);
  const kind = kindChoice !== null && kinds.includes(kindChoice) ? kindChoice : (kinds[0] ?? null);
  const flags = reason === "" ? [] : selectableFlags(reason, props.flags);
  const evidence = kind === null ? null : buildEvidence(kind, draft);
  const issue =
    reason === "" || evidence === null
      ? null
      : evidenceIssue(
          reason,
          evidence,
          evidenceContext(props.reviewTitle, props.reviewBody, props.flags),
        );
  const valid = reason !== "" && evidence !== null && issue === null;
  const submittable = valid && !props.pending && props.disabled !== true && !props.hold;
  const touched =
    kind === "flag"
      ? draft.flagId !== ""
      : kind === "span"
        ? draft.quote !== ""
        : draft.note !== "";

  return (
    <form
      className="min-w-0 space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (submittable) props.onSubmit({ reason, evidence });
      }}
    >
      <Field label="Reason">
        {(id) => (
          <select
            id={id}
            className={inputClass}
            value={reason}
            onChange={(event) => {
              setReason(event.target.value as RejectionReason | "");
              setKindChoice(null);
              setDraft(EMPTY_DRAFT);
            }}
          >
            <option value="">Choose a reason…</option>
            {REJECTION_REASONS.map((value) => (
              <option key={value} value={value}>
                {REASON_LABELS[value]}
              </option>
            ))}
          </select>
        )}
      </Field>
      {reason !== "" ? (
        <p className="font-mono text-xs text-ds-dim">16 CFR {REASON_INFO[reason].clause}</p>
      ) : null}

      {reason !== "" && kinds.length > 1 ? (
        <Field label="Evidence">
          {(id) => (
            <select
              id={id}
              className={inputClass}
              value={kind ?? ""}
              onChange={(event) => setKindChoice(event.target.value as EvidenceKind)}
            >
              {kinds.map((value) => (
                <option key={value} value={value}>
                  {EVIDENCE_KIND_LABELS[value]}
                </option>
              ))}
            </select>
          )}
        </Field>
      ) : null}

      {kind === "flag" ? (
        <Field
          label="Screening flag"
          error={touched ? issue : null}
          hint={
            flags.length === 0
              ? "No open screening flag on this review matches the reason. Pick another reason or evidence."
              : "Pick the automatic check that found the problem."
          }
        >
          {(id) => (
            <select
              id={id}
              className={inputClass}
              value={draft.flagId}
              onChange={(event) => setDraft({ ...draft, flagId: event.target.value })}
            >
              <option value="">Choose a flag…</option>
              {flags.map((flag) => (
                <option key={flag.id} value={flag.id}>
                  {FLAG_CHECK_LABELS[flag.check]}
                  {flag.span ? `, "${flag.span}"` : ""}
                </option>
              ))}
            </select>
          )}
        </Field>
      ) : null}

      {kind === "span" ? (
        <Field
          label="Quote from the review"
          error={touched ? issue : null}
          hint="Copy the exact words that break the rule."
        >
          {(id) => (
            <input
              id={id}
              className={inputClass}
              value={draft.quote}
              onChange={(event) => setDraft({ ...draft, quote: event.target.value })}
            />
          )}
        </Field>
      ) : null}

      {kind === "note" ? (
        <Field label="Moderator note" error={touched ? issue : null}>
          {(id) => (
            <>
              <textarea
                id={id}
                rows={4}
                maxLength={MAX_NOTE_CHARS}
                className={inputClass}
                value={draft.note}
                onChange={(event) => setDraft({ ...draft, note: event.target.value })}
              />
              <p className="text-xs tabular-nums text-ds-muted" aria-live="polite">
                {squashedLength(draft.note)}/{MIN_NOTE_CHARS} characters
              </p>
            </>
          )}
        </Field>
      ) : null}

      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" onClick={() => props.onOpenChange(false)}>
          Cancel
        </Button>
        <Button type="submit" variant="danger" disabled={!submittable}>
          {props.pending ? "Saving…" : props.submitLabel}
        </Button>
      </div>
    </form>
  );
}
