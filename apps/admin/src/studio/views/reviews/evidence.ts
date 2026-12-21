import {
  checkEvidence,
  type Evidence,
  type EvidenceContext,
  type EvidenceError,
  type EvidenceKind,
  MAX_NOTE_CHARS,
  MIN_NOTE_CHARS,
  REASON_INFO,
  type RejectionReason,
} from "../../../../../../src/domain/reasons.ts";
import type { FlagCheck } from "../../../../../../src/domain/screening.ts";

export const REASON_LABELS: Readonly<Record<RejectionReason, string>> = {
  personal_info: "Personal information",
  abusive_or_obscene: "Abusive or obscene language",
  unrelated: "Unrelated to the product or store",
  spam_or_advertising: "Spam or advertising",
  fake: "Fake review",
  confidential: "Confidential information",
  discriminatory: "Discriminatory content",
};

export const FLAG_CHECK_LABELS: Readonly<Record<FlagCheck, string>> = {
  profanity: "Profanity",
  personal_info: "Personal information",
  spam_links: "Spam or links",
  duplicate: "Possible duplicate",
};

export const EVIDENCE_KIND_LABELS: Readonly<Record<EvidenceKind, string>> = {
  flag: "Screening flag",
  span: "Quote from the review",
  note: "Moderator note",
};

const ERROR_COPY: Readonly<Record<EvidenceError, string>> = {
  evidence_kind_not_allowed: "This kind of evidence isn't accepted for the reason you chose.",
  flag_not_found: "Choose a screening flag from the list.",
  flag_check_mismatch: "That flag doesn't match the reason you chose.",
  flag_cleared: "That flag was cleared, so it can't back a rejection.",
  quote_not_in_review: "Paste a quote that appears word for word in the review.",
  note_too_short: `Write at least ${MIN_NOTE_CHARS} characters so the decision is easy to audit.`,
  note_too_long: `Keep the note to ${MAX_NOTE_CHARS} characters or fewer.`,
};

export interface FlagOption {
  readonly id: string;
  readonly check: FlagCheck;
  readonly status: "open" | "cleared" | "upheld";
  readonly span?: string | null;
}

export interface EvidenceDraft {
  readonly flagId: string;
  readonly quote: string;
  readonly note: string;
}

export const EMPTY_DRAFT: EvidenceDraft = { flagId: "", quote: "", note: "" };

export function allowedEvidenceKinds(reason: RejectionReason): readonly EvidenceKind[] {
  const info = REASON_INFO[reason];
  return [
    ...(info.flagChecks.length > 0 ? (["flag"] as const) : []),
    ...(info.allowSpan ? (["span"] as const) : []),
    ...(info.allowNote ? (["note"] as const) : []),
  ];
}

export function selectableFlags(
  reason: RejectionReason,
  flags: readonly FlagOption[],
): readonly FlagOption[] {
  const { flagChecks } = REASON_INFO[reason];
  return flags.filter((flag) => flag.status !== "cleared" && flagChecks.includes(flag.check));
}

export function buildEvidence(kind: EvidenceKind, draft: EvidenceDraft): Evidence {
  if (kind === "flag") return { kind, flagId: draft.flagId };
  if (kind === "span") return { kind, quote: draft.quote };
  return { kind, text: draft.note };
}

export function evidenceContext(
  title: string | null,
  body: string,
  flags: readonly FlagOption[],
): EvidenceContext {
  return {
    text: `${title ?? ""}\n${body}`,
    flags: flags.map(({ id, check, status }) => ({ id, check, status })),
  };
}

/** Plain-language reason the evidence is not yet valid, or null when the server would accept it. */
export function evidenceIssue(
  reason: RejectionReason,
  evidence: Evidence,
  context: EvidenceContext,
): string | null {
  const result = checkEvidence(reason, evidence, context);
  return result.ok ? null : ERROR_COPY[result.error];
}
