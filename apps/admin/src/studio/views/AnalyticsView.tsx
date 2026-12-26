import { SelectField } from "@archwayai/ui";
import { useId, useRef, useState } from "react";
import {
  type AnalyticsRange,
  isAnalyticsRange,
  type ReviewAnalytics,
} from "../../../../../src/domain/analytics.ts";
import { ReviewsAdminApiError } from "../../client.ts";
import { useResource, useStudio } from "../runtime.tsx";
import {
  Empty,
  Kpi,
  Page,
  PageHeader,
  ResourceView,
  SampleModeBanner,
  SectionCard,
  useShellDisplay,
} from "../ui.tsx";
import { BarTable, ColumnChart } from "./analytics/charts.tsx";
import {
  averageText,
  changeText,
  percent,
  RANGE_OPTIONS,
  stars,
  timelineColumns,
} from "./analytics/words.ts";
import { productLabel } from "./reviews/product.ts";
import { SOURCE_LABELS } from "./reviews/sources.ts";

export const analyticsKey = (range: AnalyticsRange): string => `getAnalytics:${range}`;

/** In shadow mode a request counts as sent, but no customer gets it. */
export const REQUESTS_HELD_BACK = "Shadow mode holds requests back";

export function AnalyticsCards(props: {
  readonly data: ReviewAnalytics;
  readonly shadowMode: boolean;
}) {
  const { data, shadowMode } = props;
  const { received, published, requests, range } = data;
  const inPeriod = range === "all" ? "" : " in this period";
  const noneSent = `No requests sent${range === "all" ? " yet" : inPeriod}`;
  return (
    <>
      <div className="grid min-w-0 grid-cols-2 gap-3 lg:grid-cols-4">
        <Kpi
          label="Reviews received"
          value={received.count}
          caption={changeText(range, received.count, received.previous)}
        />
        <Kpi
          label="Average rating"
          value={published.average === null ? null : stars(published.average)}
          caption={averageText(data)}
          unavailableLabel={`Nothing published${inPeriod}`}
        />
        <Kpi
          label="Requests sent"
          value={requests.sent}
          caption={
            requests.sent === 0
              ? noneSent
              : shadowMode
                ? REQUESTS_HELD_BACK
                : changeText(range, requests.sent, requests.previousSent)
          }
        />
        <Kpi
          label="Requests that led to a review"
          value={requests.sent === 0 ? null : percent(requests.reviewed, requests.sent)}
          caption={`${requests.reviewed.toLocaleString("en-US")} of ${requests.sent.toLocaleString("en-US")}`}
          unavailableLabel={noneSent}
        />
      </div>
      {received.count === 0 ? (
        <Empty
          title={`No reviews${inPeriod}`}
          description={
            data.overall.count > 0 && range !== "all"
              ? "Choose a longer period to see older reviews."
              : "Import your old reviews or send your first requests."
          }
        />
      ) : (
        <SectionCard
          title="Reviews received"
          description="By the day a customer wrote them, in UTC. Includes reviews that wait for a decision."
        >
          <ColumnChart label="Reviews received" columns={timelineColumns(data)} />
          {data.undated > 0 ? (
            <p className="text-xs text-ds-muted">
              {data.undated.toLocaleString("en-US")}{" "}
              {data.undated === 1 ? "review has" : "reviews have"} no date and{" "}
              {data.undated === 1 ? "is" : "are"} not in this chart.
            </p>
          ) : null}
        </SectionCard>
      )}
      {published.count > 0 ? (
        <div className="grid min-w-0 gap-6 lg:grid-cols-2">
          <SectionCard title="Ratings" description="Published reviews only.">
            <BarTable
              names="Stars"
              values="Share"
              rows={[5, 4, 3, 2, 1].map((n) => ({
                name: n === 1 ? "1 star" : `${n} stars`,
                count: published.stars[n - 1]!,
                value: percent(published.stars[n - 1]!, published.count),
              }))}
            />
          </SectionCard>
          {data.topProducts.length > 0 ? (
            <SectionCard title="Most reviewed products" description="Published reviews only.">
              <BarTable
                names="Product"
                values="Average"
                rows={data.topProducts.map((row) => ({
                  name: productLabel(row.productId, row.productName),
                  count: row.count,
                  value: stars(row.average),
                }))}
              />
            </SectionCard>
          ) : null}
          <div className="min-w-0 lg:col-span-2">
            <SectionCard
              title="Where they come from"
              description={`${percent(published.verified, published.count)} of the published reviews are from verified buyers.`}
            >
              <BarTable
                names="Source"
                values="Average"
                rows={data.sources.map((row) => ({
                  name: SOURCE_LABELS[row.source] ?? row.source,
                  count: row.count,
                  value: stars(row.average),
                }))}
              />
            </SectionCard>
          </div>
        </div>
      ) : null}
    </>
  );
}

export function AnalyticsView() {
  const { client } = useStudio();
  const { shadowMode } = useShellDisplay();
  const period = useId();
  const [range, setRange] = useState<AnalyticsRange>("30d");
  const resource = useResource(analyticsKey(range), () => client.getAnalytics(range));
  const last = useRef<ReviewAnalytics | null>(null);
  if (resource.status === "ready") last.current = resource.data;
  const shown = resource.status === "error" ? null : last.current;
  const needsNewerServer =
    resource.status === "error" &&
    resource.error instanceof ReviewsAdminApiError &&
    resource.error.status === 404;
  return (
    <Page wide>
      <PageHeader
        title="Analytics"
        description="How many reviews you get, what people think and which requests work."
        actions={
          <div className="flex items-center gap-2">
            <label htmlFor={period} className="whitespace-nowrap text-sm text-ds-muted">
              Period
            </label>
            <SelectField
              id={period}
              value={range}
              onValueChange={(value) => {
                if (isAnalyticsRange(value)) setRange(value);
              }}
              options={RANGE_OPTIONS}
              triggerClassName="w-44"
            />
          </div>
        }
      />
      <SampleModeBanner />
      {needsNewerServer ? (
        <Empty
          title="Analytics is not available yet"
          description="The Reviews server needs its next release first."
        />
      ) : shown ? (
        <div
          aria-busy={shown.range !== range}
          className={`min-w-0 space-y-6 ${shown.range === range ? "" : "opacity-60"}`}
        >
          <AnalyticsCards data={shown} shadowMode={shadowMode} />
        </div>
      ) : (
        <ResourceView resource={resource} label="your analytics">
          {(data) => <AnalyticsCards data={data} shadowMode={shadowMode} />}
        </ResourceView>
      )}
    </Page>
  );
}
