import type { ReplyLintRule } from "../../../../../../src/domain/reply-lint.ts";
import { ReviewsAdminApiError } from "../../../client.ts";

export const LINT_COPY: Readonly<Record<ReplyLintRule, string>> = {
  legal_threat: "This reply mentions legal action. Replies can't threaten a reviewer.",
  public_accusation: "This reply accuses the reviewer of lying or fraud. Keep it factual.",
  conditional_incentive:
    "This reply offers something in return for changing or removing a review. That isn't allowed.",
};

/** Copy for the `detail.reason` of a refused reply or answer edit. */
const REASON_COPY: Readonly<Record<string, string>> = {
  reply_lint_blocked: "This text breaks the reply rules. Change it and try again.",
  reply_emailed_immutable: "Email replies can't be edited. Check delivery in reply history.",
  reply_email_unconfirmed:
    "Email status is unconfirmed. Refresh reply history before showing this reply.",
  reply_not_delivered:
    "The email failed, so nothing was sent and the reply was not saved. The address may be wrong, the buyer may have unsubscribed, or the mail service may be busy or down.",
  answer_body_not_editable:
    "Only store answers can be edited. You can still hide or publish this one.",
};

const isLintRule = (rule: unknown): rule is ReplyLintRule =>
  typeof rule === "string" && Object.hasOwn(LINT_COPY, rule);

/** What to tell the person when the server refused an edit's text, or null for other errors. */
export function contentErrorCopy(error: unknown): readonly string[] | null {
  if (!(error instanceof ReviewsAdminApiError)) return null;
  const detail = error.detail as { readonly reason?: unknown; readonly hits?: unknown } | null;
  const reason = typeof detail?.reason === "string" ? detail.reason : "";
  if (!Object.hasOwn(REASON_COPY, reason)) return null;
  const hits = Array.isArray(detail?.hits) ? detail.hits : [];
  const rules = [
    ...new Set(hits.map((hit: { readonly rule?: unknown } | null) => hit?.rule).filter(isLintRule)),
  ];
  return rules.length > 0 ? rules.map((rule) => LINT_COPY[rule]) : [REASON_COPY[reason] as string];
}
