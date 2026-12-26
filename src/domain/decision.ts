import type { RuleName } from "./actor.ts";
import type { PublicationState } from "./publication.ts";
import { type Evidence, REJECTION_REASONS, type RejectionReason } from "./reasons.ts";
import { err, ok, type Result } from "./result.ts";

/**
 * The moderation command. It has no rating and no sentiment field, by type (§5.3): rating-blind
 * moderation. The parser refuses any field it does not know, so one cannot ride along at runtime.
 *
 * A publish, reject or unpublish names the revision the person read. The server refuses it when
 * that is no longer the revision the command would act on, so no edit goes live unread (§2.2).
 * A revert and a change of reason name the decision they act on.
 */
export type DecisionCommand =
  | { readonly action: "publish"; readonly revision: number }
  | {
      readonly action: "reject";
      readonly revision: number;
      readonly reason: RejectionReason;
      readonly evidence: Evidence;
    }
  | {
      readonly action: "unpublish";
      readonly revision: number;
      readonly reason: RejectionReason;
      readonly evidence: Evidence;
    }
  | { readonly action: "revert"; readonly decisionId: string }
  /**
   * Corrects the reason of the review's effective reject or unpublish in one transaction. It is a
   * revert and a new reject (or unpublish), so the review never passes through the state before
   * the first decision, where a deadline sweep could publish it.
   */
  | {
      readonly action: "change_reason";
      readonly decisionId: string;
      readonly reason: RejectionReason;
      readonly evidence: Evidence;
    };

/** What the decision log stores. A change of reason is logged as its revert and its new decision. */
export type DecisionAction = "publish" | "reject" | "unpublish" | "revert";

export type DecisionLookup =
  | { readonly decisionId: string; readonly batchId?: never }
  | { readonly batchId: string; readonly decisionId?: never };

export type DecisionParseError = {
  readonly code:
    | "invalid_command"
    | "unknown_action"
    | "unknown_field"
    | "reason_required"
    | "reason_unknown"
    | "evidence_required"
    | "evidence_invalid"
    | "decision_id_required"
    | "revision_required";
  readonly field: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function onlyKeys(input: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  return Object.keys(input).find((key) => !allowed.includes(key));
}

function parseEvidence(input: unknown): Evidence | undefined {
  if (!isRecord(input)) return undefined;
  if (input.kind === "flag" && typeof input.flagId === "string" && input.flagId !== "") {
    return onlyKeys(input, ["kind", "flagId"]) === undefined
      ? { kind: "flag", flagId: input.flagId }
      : undefined;
  }
  if (input.kind === "span" && typeof input.quote === "string") {
    return onlyKeys(input, ["kind", "quote"]) === undefined
      ? { kind: "span", quote: input.quote }
      : undefined;
  }
  if (input.kind === "note" && typeof input.text === "string") {
    return onlyKeys(input, ["kind", "text"]) === undefined
      ? { kind: "note", text: input.text }
      : undefined;
  }
  return undefined;
}

const isRevision = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1;

function parseReasonAndEvidence(
  input: Record<string, unknown>,
): Result<{ reason: RejectionReason; evidence: Evidence }, DecisionParseError> {
  if (input.reason === undefined) return err({ code: "reason_required", field: "reason" });
  const reason = REJECTION_REASONS.find((candidate) => candidate === input.reason);
  if (reason === undefined) return err({ code: "reason_unknown", field: "reason" });
  if (input.evidence === undefined) return err({ code: "evidence_required", field: "evidence" });
  const evidence = parseEvidence(input.evidence);
  if (evidence === undefined) return err({ code: "evidence_invalid", field: "evidence" });
  return ok({ reason, evidence });
}

/** The boundary: raw input in, a typed command or a coded refusal out. */
export function parseDecisionCommand(input: unknown): Result<DecisionCommand, DecisionParseError> {
  if (!isRecord(input)) return err({ code: "invalid_command", field: "" });
  const action = input.action;
  if (action === "publish") {
    const extra = onlyKeys(input, ["action", "revision"]);
    if (extra !== undefined) return err({ code: "unknown_field", field: extra });
    if (!isRevision(input.revision)) return err({ code: "revision_required", field: "revision" });
    return ok({ action, revision: input.revision });
  }
  if (action === "revert") {
    const extra = onlyKeys(input, ["action", "decisionId"]);
    if (extra !== undefined) return err({ code: "unknown_field", field: extra });
    if (typeof input.decisionId !== "string" || input.decisionId === "") {
      return err({ code: "decision_id_required", field: "decisionId" });
    }
    return ok({ action, decisionId: input.decisionId });
  }
  if (action === "reject" || action === "unpublish") {
    const extra = onlyKeys(input, ["action", "revision", "reason", "evidence"]);
    if (extra !== undefined) return err({ code: "unknown_field", field: extra });
    const parsed = parseReasonAndEvidence(input);
    if (!parsed.ok) return parsed;
    if (!isRevision(input.revision)) return err({ code: "revision_required", field: "revision" });
    return ok({ action, revision: input.revision, ...parsed.value });
  }
  if (action === "change_reason") {
    const extra = onlyKeys(input, ["action", "decisionId", "reason", "evidence"]);
    if (extra !== undefined) return err({ code: "unknown_field", field: extra });
    if (typeof input.decisionId !== "string" || input.decisionId === "") {
      return err({ code: "decision_id_required", field: "decisionId" });
    }
    const parsed = parseReasonAndEvidence(input);
    if (!parsed.ok) return parsed;
    return ok({ action, decisionId: input.decisionId, ...parsed.value });
  }
  return err({ code: "unknown_action", field: "action" });
}

/** One row of the append-only decision log, as the core returns it. It carries no rating. */
export interface DecisionRecord {
  readonly id: string;
  readonly reviewId: string;
  readonly revisionN: number;
  /** `revision` when the decision is about a pending edit of a published review. */
  readonly scope: "review" | "revision";
  readonly action: DecisionAction;
  readonly reason: RejectionReason | null;
  readonly evidence: unknown;
  readonly actor: {
    readonly kind: "person" | "rule" | "import";
    readonly id: string | null;
    readonly role: string | null;
    readonly rule: RuleName | null;
    readonly policyVersion: number | null;
  };
  readonly stateBefore: PublicationState;
  readonly stateAfter: PublicationState;
  readonly revertsDecisionId: string | null;
  readonly commandId: string;
  readonly at: Date;
}
