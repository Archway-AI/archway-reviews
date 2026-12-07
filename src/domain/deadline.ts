const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Which moment starts the 14 days for a pending item. The core reads this one name, so the rule
 * can change in one place.
 *
 * `current_revision_submission` (chosen, review finding B2; Mike to confirm): the clock runs from
 * the submission of the revision that is waiting, so an edit restarts it and a person always has
 * the full window with the text that would go live. The cost is that a reviewer who keeps editing
 * can keep a review pending. That delay is the reviewer's own, not the merchant's suppression.
 *
 * The alternative is "publish only a revision that has waited 14 days": keep the original clock,
 * and at the deadline publish the newest revision that has itself waited the full window. It
 * avoids the reviewer-controlled delay but can publish text the reviewer has since removed, such
 * as their own personal information. To switch, change `deadlineSince` and the candidate query in
 * `src/store/reads.ts`, and the tests in test/service/deadline.test.ts that name this constant.
 */
export const DEADLINE_CLOCK = "current_revision_submission";

/** The instant the deadline counts from: the submission of the revision waiting for a decision. */
export function deadlineSince(waiting: { readonly revisionSubmittedAt: Date }): Date {
  return waiting.revisionSubmittedAt;
}

/** D8: a pending review, or a pending revision, is decided by `days` after it was submitted. */
export function deadlineAt(submittedAt: Date, days: number): Date {
  return new Date(submittedAt.getTime() + days * DAY_MS);
}

/** True from the deadline instant on. */
export function isOverdue(submittedAt: Date, now: Date, days: number): boolean {
  return now.getTime() >= deadlineAt(submittedAt, days).getTime();
}

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };
