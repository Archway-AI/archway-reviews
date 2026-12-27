export type ReviewErrorCode =
  | "not_found"
  | "illegal_transition"
  | "actor_not_allowed"
  | "no_pending_revision"
  | "pending_media"
  | "command_conflict"
  | "invalid_command_id"
  | "invalid_content"
  | "invalid_policy"
  | "invalid_reference"
  | "decision_not_found"
  | "decision_not_revertable"
  | "review_undecided"
  | "erasure_jobs_pending"
  | "not_erased"
  | "stale_revision"
  | "group_already_exists"
  | "invalid_subject"
  | "flag_cited"
  | "plan_upgrade_required"
  | "rate_limited"
  // The AI provider failed, or its output was rejected; nothing was cached or shown.
  | "ai_unavailable"
  // Decision parse errors (see parseDecisionCommand).
  | "invalid_command"
  | "unknown_action"
  | "unknown_field"
  | "reason_required"
  | "reason_unknown"
  | "evidence_required"
  | "evidence_invalid"
  | "decision_id_required"
  | "revision_required"
  // Evidence errors (see checkEvidence).
  | "evidence_kind_not_allowed"
  | "flag_not_found"
  | "flag_check_mismatch"
  | "flag_cleared"
  | "quote_not_in_review"
  | "note_too_short"
  | "note_too_long"
  // Policy & profile errors (see parsePublishPolicy / parseProfile).
  | "policy_names_forbidden_signal"
  | "policy_invalid"
  | "profile_invalid"
  | "profile_contains_secret";

/** Every refusal the core makes. Callers branch on `code`, never on the message. */
export class ReviewError extends Error {
  readonly code: ReviewErrorCode;
  readonly detail: unknown;

  constructor(code: ReviewErrorCode, detail?: unknown) {
    super(`${code}${detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`);
    this.name = "ReviewError";
    this.code = code;
    this.detail = detail;
  }
}

/** The refusal for a tenant that is uninstalled, redacting or redacted. */
export function tenantInactiveError(): ReviewError {
  return new ReviewError("illegal_transition", { reason: "tenant_inactive" });
}

export function isTenantInactiveError(error: unknown): boolean {
  return (
    error instanceof ReviewError &&
    error.code === "illegal_transition" &&
    typeof error.detail === "object" &&
    error.detail !== null &&
    (error.detail as { reason?: unknown }).reason === "tenant_inactive"
  );
}
