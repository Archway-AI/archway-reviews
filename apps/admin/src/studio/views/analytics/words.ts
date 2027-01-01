import { formatDay } from "../../ui.tsx";
import type {
  AnalyticsRange,
  AnalyticsUnit,
  ReviewAnalytics,
} from "../../../../../../src/domain/analytics.ts";
import type { Column } from "./charts.tsx";

export const analyticsKey = (range: AnalyticsRange): string => `getAnalytics:${range}`;

/** The Studio flag does not establish how the server handled a request. */
export const SHADOW_REQUEST_NOTE = "This count does not confirm delivery.";

export const RANGE_OPTIONS = [
  { value: "30d", label: "Last 30 days" },
  { value: "90d", label: "Last 90 days" },
  { value: "12m", label: "Last 12 months" },
  { value: "all", label: "All time" },
] as const satisfies readonly { readonly value: AnalyticsRange; readonly label: string }[];

const BEFORE: Readonly<Record<Exclude<AnalyticsRange, "all">, string>> = {
  "30d": "the 30 days before",
  "90d": "the 90 days before",
  "12m": "the 12 months before",
};

/** Below this a percentage says more than the numbers do. */
const FEW = 20;

export function changeText(range: AnalyticsRange, now: number, before: number | null): string {
  if (range === "all" || before === null) return "All time";
  if (before === 0) return `None in ${BEFORE[range]}`;
  const base = `${before.toLocaleString("en-US")} in ${BEFORE[range]}`;
  const change = Math.round((now / before - 1) * 100);
  if (before < FEW || change === 0) return base;
  return `${change > 0 ? "Up" : "Down"} ${Math.abs(change).toLocaleString("en-US")}% from ${base}`;
}

export function averageText({ range, published }: ReviewAnalytics): string {
  if (range === "all") return "Published reviews";
  if (published.previousAverage === null) return `None in ${BEFORE[range]}`;
  return `${stars(published.previousAverage)} in ${BEFORE[range]}`;
}

export const stars = (average: number | null): string => average?.toFixed(1) ?? "-";

export const percent = (part: number, whole: number): string =>
  whole === 0
    ? "-"
    : part > 0 && part * 100 < whole
      ? "<1%"
      : `${Math.round((part / whole) * 100)}%`;

const date = (options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" });
const DAY = { tick: { format: formatDay }, label: { format: formatDay } };
const FORMATS: Readonly<
  Record<
    AnalyticsUnit,
    { tick: { format: (date: Date) => string }; label: { format: (date: Date) => string } }
  >
> = {
  day: DAY,
  week: DAY,
  month: { tick: date({ month: "short" }), label: date({ month: "long", year: "numeric" }) },
  year: { tick: date({ year: "numeric" }), label: date({ year: "numeric" }) },
};

const MONDAY = 1;
const DAY_MS = 86_400_000;

/** The range can start in the middle of a week. That column names the days it holds. */
function weekLabel(startAt: Date, next: Date | undefined): string {
  const label = DAY.label.format(startAt);
  if (startAt.getUTCDay() === MONDAY || !next) return `Week of ${label}`;
  const last = DAY.label.format(next.getTime() - DAY_MS);
  return last === label ? label : `${label} to ${last}`;
}

export function timelineColumns({ unit, timeline }: ReviewAnalytics): readonly Column[] {
  return timeline.map(({ startAt, count }, index) => ({
    tick: FORMATS[unit].tick.format(startAt),
    label:
      unit === "week"
        ? weekLabel(startAt, timeline[index + 1]?.startAt)
        : FORMATS[unit].label.format(startAt),
    count,
  }));
}
