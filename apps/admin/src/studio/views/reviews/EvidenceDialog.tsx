import { TriangleAlert } from "lucide-react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  SelectField,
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
import { useDialogFocus, Field, inputClass, SectionCard } from "../../ui.tsx";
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
  readonly detail?: string;
  readonly message: string;
  readonly action: { readonly label: string; readonly onClick: () => void } | null;
}

export interface EvidenceDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  readonly description: string;
  readonly quoteDescription?: string;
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
  const focus = useDialogFocus();
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent {...focus} className="max-h-[90dvh] w-[calc(100%-1.5rem)] overflow-y-auto">
        <EvidenceForm {...props} inDialog />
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
      <p className="min-w-0 flex-1 text-[0.8125rem] leading-[1.125rem] text-ds-muted">
        <TriangleAlert aria-hidden className="inline size-4 text-ds-danger" />{" "}
        <strong className="font-semibold text-ds-foreground">{message}</strong> {props.hold.detail}
      </p>
      {action ? (
        <Button type="button" size="sm" variant="secondary" onClick={action.onClick}>
          {action.label}
        </Button>
      ) : null}
    </div>
  );
}

export function EvidenceForm(props: EvidenceDialogProps & { readonly inDialog?: boolean }) {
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

  const quoteDescription = kind === "span" ? props.quoteDescription : undefined;
  const rule =
    reason !== "" ? (
      <p className="text-[13px] leading-[18px] text-ds-muted">
        Rule on {REASON_LABELS[reason].toLowerCase()}: 16 CFR {REASON_INFO[reason].clause}
      </p>
    ) : null;
  const choice =
    reason !== "" && kinds.length > 1 ? (
      <>
        {kind === "flag" && kinds.includes("span") ? (
          <p className="text-[13px] leading-[18px] text-ds-dim">
            To give your own proof, choose a quote from the review.
          </p>
        ) : null}
        <Field label="Evidence">
          {(id) => (
            <SelectField
              id={id}
              options={kinds.map((value) => ({ value, label: EVIDENCE_KIND_LABELS[value] }))}
              value={kind ?? ""}
              onValueChange={(value) => setKindChoice(value as EvidenceKind)}
            />
          )}
        </Field>
      </>
    ) : null;
  return (
    <form
      className="min-w-0 space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (submittable) props.onSubmit({ reason, evidence });
      }}
    >
      {props.inDialog ? (
        <DialogHeader>
          <DialogTitle>{quoteDescription ? "Reject this review?" : props.title}</DialogTitle>
          <DialogDescription>{quoteDescription ?? props.description}</DialogDescription>
        </DialogHeader>
      ) : null}
      <Field label="Reason">
        {(id) => (
          <SelectField
            id={id}
            placeholder="Choose a reason…"
            options={REJECTION_REASONS.map((value) => ({ value, label: REASON_LABELS[value] }))}
            value={reason}
            onValueChange={(value) => {
              setReason(value as RejectionReason | "");
              setKindChoice(null);
              setDraft(EMPTY_DRAFT);
            }}
          />
        )}
      </Field>
      {reason !== "personal_info" ? choice : null}
      {kind === "flag" ? (
        <Field
          label="Check that found it"
          error={touched ? issue : null}
          hint={
            flags.length === 0
              ? "No open screening flag on this review matches the reason. Pick another reason or evidence."
              : flags.find((f) => f.id === draft.flagId)?.span
                ? "Words found: " + flags.find((f) => f.id === draft.flagId)?.span
                : "Pick the automatic check that found the problem."
          }
        >
          {(id) => (
            <SelectField
              id={id}
              placeholder="Choose a flag…"
              options={flags.map((flag) => ({
                value: flag.id,
                label: `${FLAG_CHECK_LABELS[flag.check]}${flag.span ? `, "${flag.span}"` : ""}`,
              }))}
              value={draft.flagId}
              onValueChange={(flagId) => setDraft({ ...draft, flagId })}
            />
          )}
        </Field>
      ) : null}

      {reason === "personal_info" ? choice : null}
      {reason === "personal_info" ? (
        <p className="text-[13px] leading-[18px] text-ds-dim">
          The rule on sharing a person's private details applies here.
        </p>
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
                {squashedLength(draft.note)} characters, at least {MIN_NOTE_CHARS}.
              </p>
            </>
          )}
        </Field>
      ) : null}

      {kind === "flag" ? (
        rule
      ) : rule ? (
        <SectionCard title="For developers">{rule}</SectionCard>
      ) : null}
      {props.conflict ? (
        <div
          role="alert"
          data-conflict-error=""
          className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-ds-md border border-ds-line bg-ds-card p-3 text-sm"
        >
          <p className="min-w-0 flex-1 text-[0.8125rem] leading-[1.125rem] text-ds-muted">
            <TriangleAlert className="inline size-4 text-ds-danger" />{" "}
            <strong className="font-semibold text-ds-foreground">This review changed</strong> Open
            the latest review before you decide again.
          </p>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={props.conflict.reconciling}
            onClick={props.conflict.onRetry}
          >
            {props.conflict.reconciling ? "Retrying…" : "Try again"}
          </Button>
        </div>
      ) : null}
      {props.hold ? <HoldNotice hold={props.hold} /> : null}
      <DialogFooter>
        <Button type="button" variant="secondary" onClick={() => props.onOpenChange(false)}>
          {props.hold && !props.hold.action ? "Close" : "Cancel"}
        </Button>
        <Button
          type="submit"
          variant={props.hold ? "secondary" : "primary"}
          disabled={!submittable}
        >
          {props.pending ? "Saving…" : props.submitLabel}
        </Button>
      </DialogFooter>
    </form>
  );
}
