const DAY_MS = 24 * 60 * 60 * 1000;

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
