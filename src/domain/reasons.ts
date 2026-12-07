import type { FeedEvent } from "./feed.ts";
import type { FlagCheck, FlagStatus } from "./screening.ts";
import { FLAG_CHECKS } from "./screening.ts";

/**
 * Closed rejection reasons (§5.2). Each maps to a clause of 16 CFR 465.7(b); a reason with no
 * clause is not allowed. This is a design choice, not the rule's text: it keeps every rejection
 * defensible by clause. "Illegal" and "clearly false" (465.7(b)(1)(v), decision D7) are not offered.
 */
export const REJECTION_REASONS = [
  "personal_info",
  "abusive_or_obscene",
  "unrelated",
  "spam_or_advertising",
  "fake",
  "confidential",
  "discriminatory",
] as const;
export type RejectionReason = (typeof REJECTION_REASONS)[number];

export type Evidence =
  | { readonly kind: "flag"; readonly flagId: string }
  | { readonly kind: "span"; readonly quote: string }
  | { readonly kind: "note"; readonly text: string };
export type EvidenceKind = Evidence["kind"];

export const MIN_NOTE_CHARS = 20;

interface ReasonInfo {
  readonly number: number;
  readonly clause: string;
  /** Checks whose flag counts as evidence; empty means a flag is not accepted. */
  readonly flagChecks: readonly FlagCheck[];
  readonly allowSpan: boolean;
  readonly allowNote: boolean;
  /** Bulk reject is allowed only for these, each with an upheld flag of the matching check (R7a). */
  readonly bulk: boolean;
  /** What the Google feed does when a sent review is removed for this reason (§8). */
  readonly feedEvent: Extract<FeedEvent, "remove_as_spam" | "remove_withdrawn">;
}

export const REASON_INFO: Readonly<Record<RejectionReason, ReasonInfo>> = {
  personal_info: {
    number: 1,
    clause: "465.7(b)(1)(iii)",
    flagChecks: ["personal_info"],
    allowSpan: true,
    allowNote: false,
    bulk: true,
    feedEvent: "remove_withdrawn",
  },
  abusive_or_obscene: {
    number: 2,
    clause: "465.7(b)(1)(ii)",
    flagChecks: ["profanity"],
    allowSpan: true,
    allowNote: false,
    bulk: true,
    feedEvent: "remove_withdrawn",
  },
  unrelated: {
    number: 3,
    clause: "465.7(b)(3)",
    flagChecks: [],
    allowSpan: true,
    allowNote: false,
    bulk: false,
    feedEvent: "remove_as_spam",
  },
  spam_or_advertising: {
    number: 4,
    clause: "465.7(b)(3)",
    flagChecks: ["spam_links"],
    allowSpan: false,
    allowNote: false,
    bulk: true,
    feedEvent: "remove_as_spam",
  },
  fake: {
    number: 5,
    clause: "465.7(b)(2)",
    flagChecks: FLAG_CHECKS,
    allowSpan: false,
    allowNote: true,
    bulk: false,
    feedEvent: "remove_as_spam",
  },
  confidential: {
    number: 6,
    clause: "465.7(b)(1)(i)",
    flagChecks: [],
    allowSpan: true,
    allowNote: false,
    bulk: false,
    feedEvent: "remove_withdrawn",
  },
  discriminatory: {
    number: 7,
    clause: "465.7(b)(1)(iv)",
    flagChecks: [],
    allowSpan: true,
    allowNote: false,
    bulk: false,
    feedEvent: "remove_withdrawn",
  },
};

export function feedEventForRemoval(reason: RejectionReason): ReasonInfo["feedEvent"] {
  return REASON_INFO[reason].feedEvent;
}

export interface EvidenceContext {
  /** Title and body of the revision the decision is about. */
  readonly text: string;
  /** The flags on that revision. */
  readonly flags: readonly { id: string; check: FlagCheck; status: FlagStatus }[];
}

export type EvidenceError =
  | "evidence_kind_not_allowed"
  | "flag_not_found"
  | "flag_check_mismatch"
  | "flag_cleared"
  | "quote_not_in_review"
  | "note_too_short";

const squash = (text: string): string => text.replace(/\s+/g, " ").trim();

/** The server's check that a decision carries the evidence its reason requires. */
export function checkEvidence(
  reason: RejectionReason,
  evidence: Evidence,
  context: EvidenceContext,
): { readonly ok: true } | { readonly ok: false; readonly error: EvidenceError } {
  const info = REASON_INFO[reason];
  switch (evidence.kind) {
    case "flag": {
      if (info.flagChecks.length === 0) return { ok: false, error: "evidence_kind_not_allowed" };
      const flag = context.flags.find((candidate) => candidate.id === evidence.flagId);
      if (!flag) return { ok: false, error: "flag_not_found" };
      if (!info.flagChecks.includes(flag.check)) return { ok: false, error: "flag_check_mismatch" };
      if (flag.status === "cleared") return { ok: false, error: "flag_cleared" };
      return { ok: true };
    }
    case "span": {
      if (!info.allowSpan) return { ok: false, error: "evidence_kind_not_allowed" };
      const quote = squash(evidence.quote);
      if (quote === "" || !squash(context.text).includes(quote)) {
        return { ok: false, error: "quote_not_in_review" };
      }
      return { ok: true };
    }
    case "note": {
      if (!info.allowNote) return { ok: false, error: "evidence_kind_not_allowed" };
      if (squash(evidence.text).length < MIN_NOTE_CHARS) {
        return { ok: false, error: "note_too_short" };
      }
      return { ok: true };
    }
  }
}
