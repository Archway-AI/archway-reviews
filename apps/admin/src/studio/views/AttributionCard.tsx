import type { AdminAttributionSummary } from "../../client.ts";
import { useResource, useStudio } from "../runtime.tsx";
import { Empty, Kpi, ResourceView, SectionCard } from "../ui.tsx";

export const ATTRIBUTION_DAYS = 30;
/** Cache and preload identity for the card's one request (the key names the call and its arguments). */
export const ATTRIBUTION_RESOURCE_KEY = `getAttributionSummary:{"days":${ATTRIBUTION_DAYS}}`;

export const ATTRIBUTION_METHOD_COPY =
  "Counts orders where the shopper used the reviews widget for a product they then bought, within 7 days. Revenue includes only those products' line items.";
export const VIEW_ONLY_LABEL = "Viewed reviews only (not counted as influenced)";

/** Formats minor units in `currencyCode`. An unknown code falls back to a plain amount and the code. */
export function formatMoney(cents: number, currencyCode: string): string {
  const digits = minorUnits(currencyCode);
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: currencyCode,
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(cents / 10 ** digits);
  } catch {
    return `${(cents / 10 ** digits).toFixed(digits)} ${currencyCode}`;
  }
}

/**
 * The server's ISO 4217 minor-unit table (`currencyMinorUnits` in `src/domain/attribution.ts`).
 * This bundle cannot import that module, because it pulls in `node:crypto`, so a test pins the
 * two copies together. Intl's own digits differ for some codes (AFN, ALL), so they are not used.
 */
const ZERO_DECIMAL = new Set(
  "BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF".split(" "),
);
const THREE_DECIMAL = new Set("BHD IQD JOD KWD LYD OMR TND".split(" "));

export function minorUnits(currencyCode: string): 0 | 2 | 3 {
  const code = currencyCode.toUpperCase();
  if (ZERO_DECIMAL.has(code)) return 0;
  return THREE_DECIMAL.has(code) ? 3 : 2;
}

const PERCENT = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });

/** Null for an undefined rate, so `<Kpi>` shows its unavailable mark. Never a zero. */
function formatRate(rate: number | null): string | null {
  return rate === null ? null : PERCENT.format(rate);
}

const count = (value: number) => value.toLocaleString("en-US");

function isEmpty(summary: AdminAttributionSummary): boolean {
  return (
    summary.widgetViews === 0 &&
    summary.viewingSessions === 0 &&
    summary.interactingSessions === 0 &&
    summary.influencedOrders === 0 &&
    summary.viewOnlyOrders === 0
  );
}

/** One currency shows as a total. Several show as a list, because they cannot be added. */
function revenueOf(summary: AdminAttributionSummary): {
  /** Null when there is no single total, so `<Kpi>` shows its unavailable mark. */
  readonly value: string | null;
  readonly caption: string;
  readonly showList: boolean;
} {
  if (summary.currencyCode !== null && summary.influencedRevenueCents !== null) {
    return {
      value: formatMoney(summary.influencedRevenueCents, summary.currencyCode),
      caption: "From influenced orders",
      showList: false,
    };
  }
  const showList = summary.influencedRevenueByCurrency.length > 0;
  return {
    value: null,
    caption: showList ? "Shown by currency below" : "No influenced orders yet",
    showList,
  };
}

export function AttributionSummaryView(props: { readonly summary: AdminAttributionSummary }) {
  const { summary } = props;
  const revenue = revenueOf(summary);
  const conversionCaption = `${count(summary.influencedOrders)} orders from ${count(summary.interactingSessions)} engaged sessions`;
  const interactionCaption = `${count(summary.interactingSessions)} of ${count(summary.viewingSessions)} viewing sessions`;
  return (
    <div className="min-w-0 space-y-4">
      <p className="text-xs text-ds-muted">
        Last {summary.days} days, {summary.from} to {summary.to}
      </p>
      {isEmpty(summary) ? (
        <Empty
          title="No data yet"
          description="Numbers appear once shoppers start using the reviews widget on your storefront."
        />
      ) : (
        <>
          <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
            <Kpi
              label="Influenced revenue"
              value={revenue.value}
              caption={revenue.caption}
              unavailableLabel={revenue.caption}
            />
            <Kpi
              label="Influenced orders"
              value={summary.influencedOrders}
              caption="Used the widget, then bought"
            />
            <Kpi
              label="Influenced conversion rate"
              value={formatRate(summary.influencedConversionRate)}
              caption={conversionCaption}
              unavailableLabel={conversionCaption}
            />
            <Kpi
              label="Interaction rate"
              value={formatRate(summary.interactionRate)}
              caption={interactionCaption}
              unavailableLabel={interactionCaption}
            />
            <Kpi
              label="Widget views"
              value={summary.widgetViews}
              caption={`Last ${summary.days} days`}
            />
          </div>
          {revenue.showList ? (
            <ul aria-label="Influenced revenue by currency" className="min-w-0 text-sm">
              {summary.influencedRevenueByCurrency.map((row) => (
                <li key={row.currencyCode} className="tabular-nums text-ds-foreground">
                  {row.currencyCode}: {formatMoney(row.cents, row.currencyCode)}
                </li>
              ))}
            </ul>
          ) : null}
          <dl className="flex min-w-0 flex-wrap items-baseline justify-between gap-2 rounded-ds-md border border-ds-line bg-ds-subtle px-4 py-3">
            <dt className="text-sm text-ds-muted">{VIEW_ONLY_LABEL}</dt>
            <dd className="text-sm font-medium tabular-nums text-ds-foreground">
              {count(summary.viewOnlyOrders)} {summary.viewOnlyOrders === 1 ? "order" : "orders"}
            </dd>
          </dl>
        </>
      )}
      <p className="text-xs text-ds-dim">{ATTRIBUTION_METHOD_COPY}</p>
    </div>
  );
}

/**
 * Review-influenced revenue for the last 30 days. It sits in Overview beside the moderation card
 * and loads its own resource, so a slow or failing summary never blocks the rest of the page.
 */
export function AttributionCard() {
  const { client } = useStudio();
  // `async` turns a missing method or a synchronous throw into a rejection the card can show.
  const resource = useResource(ATTRIBUTION_RESOURCE_KEY, async () =>
    client.getAttributionSummary({ days: ATTRIBUTION_DAYS }),
  );
  return (
    <SectionCard
      title="Review-influenced revenue"
      description="Orders from shoppers who used the reviews widget on the product they bought."
    >
      <ResourceView resource={resource} label="review-influenced revenue">
        {(summary) => <AttributionSummaryView summary={summary} />}
      </ResourceView>
    </SectionCard>
  );
}
