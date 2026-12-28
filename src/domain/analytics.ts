export const ANALYTICS_RANGES = ["30d", "90d", "12m", "all"] as const;
export type AnalyticsRange = (typeof ANALYTICS_RANGES)[number];
export type AnalyticsUnit = "day" | "week" | "month" | "year";

/** Distinct orders with a signed product review after the first accepted request. */
export interface RequestProduct {
  readonly productId: string;
  readonly submitted: number;
  readonly published: number;
}

/** First accepted email selections, with signed reviews for the same order and product. */
export interface InvitedProduct extends RequestProduct {
  readonly invited: number;
}

export interface RequestInvitations {
  /** Distinct sent orders with a complete first-email selection. */
  readonly coveredOrders: number;
  /** At most five products ranked by invited orders, including those without reviews. */
  readonly products: readonly InvitedProduct[];
}

/** Orders by first accepted mail route. A response can follow a reminder or a shared SMS link. */
export interface RequestRouteCounts {
  readonly sent: number;
  readonly reviewed: number;
  readonly published: number;
}

export interface RatingCount {
  readonly count: number;
  readonly average: number | null;
}

/**
 * Counts by the day a review was written, in UTC. Every rating comes from published reviews and
 * their published text only, so nothing tells how many stars a waiting review has (16 CFR 465).
 */
export interface ReviewAnalytics {
  readonly range: AnalyticsRange;
  /** Null for all time. */
  readonly sinceAt: Date | null;
  readonly unit: AnalyticsUnit;
  /** Every review that was not erased, also the ones that wait for a decision. */
  readonly received: { readonly count: number; readonly previous: number | null };
  readonly published: RatingCount & {
    readonly previousAverage: number | null;
    readonly verified: number;
    /** From one star to five. */
    readonly stars: readonly [number, number, number, number, number];
  };
  /** Every published review, whatever the range. */
  readonly overall: RatingCount;
  /** Orders that got a first request, and how many of them led to a review. */
  readonly requests: {
    readonly sent: number;
    readonly reviewed: number;
    readonly previousSent: number | null;
  };
  /** Distinct orders by first send, including evidence from reminders. Older servers omit it. */
  readonly requestCohort?: {
    readonly measuredAt: Date;
    /** Top five by submitted orders. An order can appear under several products. */
    readonly products?: readonly RequestProduct[];
    /** Absent from older reports. A missing selection never implies zero invitations. */
    readonly invitations?: RequestInvitations;
    /** Each sent order belongs to one route. Older servers omit this breakdown. */
    readonly routes?: {
      readonly email: RequestRouteCounts;
      readonly klaviyoEvent: RequestRouteCounts;
      readonly unclassified: RequestRouteCounts;
    };
    /** Separate denominator of dated first requests due within this window. */
    readonly schedule?: {
      readonly due: number;
      readonly sent: number;
      readonly late: number;
      readonly unconfirmed: number;
      readonly skipped: number;
      readonly failed: number;
    };
    readonly delivered: number;
    readonly opened: number;
    readonly clicked: number;
    readonly bounced: number;
    readonly published: number;
  };
  readonly timeline: readonly { readonly startAt: Date; readonly count: number }[];
  /** Received reviews whose file did not say when they were written. */
  readonly undated: number;
  readonly sources: readonly (RatingCount & { readonly source: string })[];
  /** `productName` is null until an import brought a name for the product. */
  readonly topProducts: readonly (RatingCount & {
    readonly productId: string;
    readonly productName: string | null;
  })[];
}

export const isAnalyticsRange = (value: unknown): value is AnalyticsRange =>
  (ANALYTICS_RANGES as readonly unknown[]).includes(value);

export interface AnalyticsWindow {
  readonly since: Date;
  readonly previousSince: Date;
  readonly previousUntil: Date;
}

/**
 * The range starts on a UTC day and ends now, so its last day is not over yet. The range before it
 * ends at the same point of its own last day, or every morning would look like a drop.
 */
export function analyticsWindow(range: AnalyticsRange, now: Date): AnalyticsWindow | null {
  if (range === "all") return null;
  const [year, month, day] = [now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()];
  const timeOfDay = now.getTime() - Date.UTC(year, month, day);
  if (range === "12m") {
    const since = Date.UTC(year, month - 11, 1);
    return {
      since: new Date(since),
      previousSince: new Date(Date.UTC(year, month - 23, 1)),
      // A year before February 29 is March 1, which belongs to the range itself.
      previousUntil: new Date(Math.min(Date.UTC(year - 1, month, day) + timeOfDay, since)),
    };
  }
  const days = range === "30d" ? 30 : 90;
  return {
    since: new Date(Date.UTC(year, month, day - days + 1)),
    previousSince: new Date(Date.UTC(year, month, day - 2 * days + 1)),
    previousUntil: new Date(Date.UTC(year, month, day - days) + timeOfDay),
  };
}
