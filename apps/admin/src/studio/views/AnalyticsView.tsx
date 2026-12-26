import { SelectField } from "@archwayai/ui";
import { useId, useState } from "react";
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
  analyticsKey,
  REQUESTS_HELD_BACK,
  averageText,
  changeText,
  percent,
  RANGE_OPTIONS,
  stars,
  timelineColumns,
} from "./analytics/words.ts";
import { productLabel } from "./reviews/product.ts";
import { SOURCE_LABELS } from "./reviews/sources.ts";

function RequestOutcomes({ data }: { data: ReviewAnalytics }) {
  const results = data.requestCohort;
  const { sent, reviewed } = data.requests;
  if (!results || sent === 0) return null;
  const { delivered, opened, clicked, bounced, published, measuredAt } = results;
  const rows = [
    { name: "Sent", count: sent },
    { name: "Delivered", count: delivered },
    { name: "Opened", count: opened },
    { name: "Clicked", count: clicked },
    { name: "Submitted", count: reviewed },
    { name: "Published", count: published },
    { name: "Bounced", count: bounced },
  ];
  const csv =
    [
      [
        "period",
        "first_send_from_utc",
        "through_utc",
        ...rows.map(({ name }) => name.toLowerCase()),
      ],
      [
        data.range,
        data.sinceAt?.toISOString() ?? "",
        measuredAt.toISOString(),
        ...rows.map(({ count }) => count),
      ],
    ]
      .map((row) => row.join(","))
      .join("\r\n") + "\r\n";
  return (
    <SectionCard
      title="Request outcomes"
      description="Each order counts once per row. The period follows the first send and includes later reminders. Orders without a sent request are excluded."
      actions={
        <a
          className="rounded-ds-sm text-sm font-medium underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ds-foreground"
          href={`data:text/csv;charset=utf-8,${encodeURIComponent(csv)}`}
          download={`request-outcomes-${data.range}.csv`}
        >
          Download request outcomes
        </a>
      }
    >
      <BarTable
        names="Event"
        countLabel="Orders"
        values="Share"
        rows={rows.map((row) => ({ ...row, value: percent(row.count, sent) }))}
      />
      <p className="mt-3 text-xs text-ds-muted">
        Delivery, open and click reports can be missing. An order can have both a bounce and a
        delivery. Published counts submitted orders with a public product review from a request
        link.
      </p>
      <p className="mt-2 text-xs text-ds-muted">
        Through {measuredAt.toISOString().slice(0, 19).replace("T", " ")} UTC
      </p>
    </SectionCard>
  );
}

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
      <RequestOutcomes data={data} />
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
  const needsNewerServer =
    resource.status === "error" &&
    resource.error instanceof ReviewsAdminApiError &&
    resource.error.status === 404;
  return (
    <Page>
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
      ) : (
        <ResourceView resource={resource} label="your analytics">
          {(data) => (
            <div className="min-w-0 space-y-6">
              <AnalyticsCards data={data} shadowMode={shadowMode} />
            </div>
          )}
        </ResourceView>
      )}
    </Page>
  );
}
