/** Mirrors `OUTBOUND_WEBHOOK_TOPICS` in src/domain/outbound-webhooks.ts; a test keeps them equal. */
export const WEBHOOK_TOPICS = [
  "review.submitted",
  "review.published",
  "review.rejected",
  "question.submitted",
  "question.published",
  "answer.published",
  "checkout.experiment_converted",
  "incentive.issued",
  "moderation.sla_breached",
  "moderation.flagged_day_3",
  "moderation.flagged_day_10",
  "moderation.abuse_reported",
] as const;

export const TOPIC_LABELS: Readonly<Record<(typeof WEBHOOK_TOPICS)[number], string>> = {
  "review.submitted": "Review submitted",
  "review.published": "Review published",
  "review.rejected": "Review rejected",
  "question.submitted": "Question submitted",
  "question.published": "Question published",
  "answer.published": "Answer published",
  "checkout.experiment_converted": "Checkout experiment converted",
  "incentive.issued": "Incentive issued",
  "moderation.sla_breached": "A decision is late",
  "moderation.flagged_day_3": "Flagged review waiting 3 days",
  "moderation.flagged_day_10": "Flagged review waiting 10 days",
  "moderation.abuse_reported": "Shoppers reported a review",
};
