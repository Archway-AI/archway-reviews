import { MetricStrip } from "@archwayai/ui";
import { useState } from "react";
import {
  type AnalyticsRange,
  isAnalyticsRange,
  type ReviewAnalytics,
} from "../../../../../src/domain/analytics.ts";
import { ReviewsAdminApiError } from "../../client.ts";
import { useResource, useStudio } from "../runtime.tsx";
import {
  ToolbarSelect,
  Empty,
  Page,
  PageHeader,
  ResourceView,
  SectionCard,
  useShellDisplay,
} from "../ui.tsx";
import { BarTable, ColumnChart } from "./analytics/charts.tsx";
import {
  analyticsKey,
  SHADOW_REQUEST_NOTE,
  averageText,
  changeText,
  percent,
  RANGE_OPTIONS,
  stars,
  timelineColumns,
} from "./analytics/words.ts";
import { productLabel } from "./reviews/product.ts";
import { SOURCE_LABELS } from "./reviews/sources.ts";

function RequestDownload({
  data,
  anchor,
  columns,
  rows,
}: {
  data: ReviewAnalytics;
  anchor: "outcomes" | "schedule" | "products";
  columns: readonly string[];
  rows: readonly (readonly (string | number)[])[];
}) {
  if (!data.requestCohort) return null;
  const start = anchor === "schedule" ? "first_due_from_utc" : "first_send_from_utc";
  const interval = [
    data.range,
    data.sinceAt?.toISOString() ?? "",
    data.requestCohort.measuredAt.toISOString(),
  ];
  const csv =
    [["period", start, "through_utc", ...columns], ...rows.map((row) => [...interval, ...row])]
      .map((row) => row.join(","))
      .join("\r\n") + "\r\n";
  return (
    <a
      aria-label={`Download request ${anchor} CSV`}
      className="inline-flex min-h-8 items-center rounded-ds-sm border border-ds-line px-3 text-[13px] font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ds-foreground"
      href={`data:text/csv;charset=utf-8,${encodeURIComponent(csv)}`}
      download={`request-${anchor}-${data.range}.csv`}
    >
      Download CSV
    </a>
  );
}

function RequestTable({
  data,
  anchor,
  rows,
  description,
  note,
}: {
  data: ReviewAnalytics;
  anchor: "outcomes" | "schedule";
  rows: readonly { name: string; count: number }[];
  description: string;
  note: string;
}) {
  const total = rows[0]?.count;
  if (!total || !data.requestCohort) return null;
  const { measuredAt } = data.requestCohort;
  return (
    <SectionCard
      title={anchor === "outcomes" ? "Request outcomes" : "Request schedule"}
      description={description}
      actions={
        <RequestDownload
          data={data}
          anchor={anchor}
          columns={rows.map(({ name }) => name.toLowerCase().replaceAll(" ", "_"))}
          rows={[rows.map(({ count }) => count)]}
        />
      }
    >
      <BarTable
        names="Step"
        barLabel="Orders"
        countLabel="Count"
        values="Share"
        rows={rows.map((row) => ({ ...row, value: percent(row.count, total) }))}
      />
      <p className="mt-3 text-xs text-ds-muted">{note}</p>
      <p className="mt-2 text-xs text-ds-muted">
        Through {measuredAt.toISOString().slice(0, 19).replace("T", " ")} UTC
      </p>
    </SectionCard>
  );
}

function RequestProducts({ data }: { data: ReviewAnalytics }) {
  const products = data.requestCohort?.products;
  if (!products?.length || !data.requests.reviewed) return null;
  const title = "Products reviewed after a request";
  return (
    <SectionCard
      title={title}
      description="Top 5 products by orders with a review submitted through a request link. The period follows the first request sent for each order."
      actions={
        <RequestDownload
          data={data}
          anchor="products"
          columns={["product_key", "submitted", "published"]}
          rows={products.map(({ productId, submitted, published }) => [
            `product:${productId}`,
            submitted,
            published,
          ])}
        />
      }
    >
      <table
        aria-label={title}
        className="w-full table-fixed text-right text-sm tabular-nums max-sm:block"
      >
        <thead className="text-xs text-ds-muted max-sm:sr-only">
          <tr>
            <th scope="col" className="pb-2 text-left font-medium">
              Product
            </th>
            <th scope="col" className="w-20 pb-2 font-medium sm:w-32">
              Submitted
            </th>
            <th scope="col" className="w-20 pb-2 font-medium sm:w-32">
              Published
            </th>
          </tr>
        </thead>
        <tbody className="max-sm:block">
          {products.map(({ productId, submitted, published }) => (
            <tr
              key={productId}
              className="border-t border-ds-line max-sm:grid max-sm:grid-cols-2 max-sm:text-left"
            >
              <th
                scope="row"
                className="col-span-2 py-2 text-left font-normal [overflow-wrap:anywhere]"
              >
                {data.topProducts
                  .find((product) => product.productId === productId)
                  ?.productName?.trim() || productId}
              </th>
              <td className="pb-2 sm:pt-2 [overflow-wrap:anywhere]">
                <span aria-hidden="true" className="block text-xs text-ds-muted sm:hidden">
                  Submitted
                </span>
                <span>{submitted.toLocaleString("en-US")}</span>
              </td>
              <td className="pb-2 sm:pt-2 [overflow-wrap:anywhere]">
                <span aria-hidden="true" className="block text-xs text-ds-muted sm:hidden">
                  Published
                </span>
                <span>
                  {published.toLocaleString("en-US")}{" "}
                  <span className="text-xs text-ds-muted">({percent(published, submitted)})</span>
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-xs text-ds-muted">
        Each order counts once per product and can appear in several rows. Published shows how many
        of those orders have a public review now. These counts cannot tell which products appeared
        in the invitation or which message prompted a review.
      </p>
    </SectionCard>
  );
}

function RequestOutcomes({ data }: { data: ReviewAnalytics }) {
  if (!data.requestCohort) return null;
  const { schedule, delivered, opened, clicked, bounced, published } = data.requestCohort;
  const { sent, reviewed } = data.requests;
  return (
    <>
      {schedule && (
        <RequestTable
          data={data}
          anchor="schedule"
          rows={[
            { name: "Due", count: schedule.due },
            { name: "Sent", count: schedule.sent },
            { name: "Unconfirmed", count: schedule.unconfirmed },
            { name: "Skipped", count: schedule.skipped },
            { name: "Failed", count: schedule.failed },
            { name: "Sent late", count: schedule.late },
          ]}
          description="First requests due in this period. Orders without a scheduled time are excluded."
          note="Unconfirmed orders have no final send result. A cancellation during dispatch can appear as skipped even if a message went out. Late sends count toward the sent total."
        />
      )}
      <RequestTable
        data={data}
        anchor="outcomes"
        rows={[
          { name: "Sent", count: sent },
          { name: "Delivered", count: delivered },
          { name: "Opened", count: opened },
          { name: "Clicked", count: clicked },
          { name: "Submitted", count: reviewed },
          { name: "Published", count: published },
          { name: "Bounced", count: bounced },
        ]}
        description="Each order counts once per row. The period follows the first send and includes later reminders. Orders without a sent request are excluded."
        note="Delivery, open, click and bounce reports can be missing. An order can have both a bounce and a delivery. Published counts submitted orders with a public product review from a request link."
      />
      <RequestProducts data={data} />
    </>
  );
}

export function AnalyticsCards(props: {
  readonly data: ReviewAnalytics;
  readonly shadowMode: boolean;
}) {
  const { data, shadowMode } = props;
  const { received, published, requests, range } = data;
  const inPeriod = range === "all" ? "" : " in this period";
  const noneSent = `No requests ${shadowMode ? "marked sent" : "sent"}${range === "all" ? " yet" : inPeriod}`;
  return (
    <>
      <MetricStrip
        label="Store reviews for the selected period"
        items={[
          {
            label: "Reviews received",
            value: received.count.toLocaleString("en-US"),
            caption: changeText(range, received.count, received.previous),
          },
          {
            label: "Average rating",
            value:
              published.average === null
                ? `Nothing published${inPeriod}`
                : stars(published.average),
            caption: range === "all" ? "Published only" : "Published only · " + averageText(data),
          },
          {
            label: shadowMode ? "Requests marked sent" : "Requests sent",
            value: requests.sent.toLocaleString("en-US"),
            caption:
              requests.sent === 0
                ? noneSent
                : shadowMode
                  ? SHADOW_REQUEST_NOTE
                  : changeText(range, requests.sent, requests.previousSent),
          },
          {
            label: "Requests that led to a review",
            value: requests.reviewed.toLocaleString("en-US"),
            caption: requests.sent === 0 ? noneSent : percent(requests.reviewed, requests.sent),
          },
        ]}
      />
      <div className="grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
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
            description="By the day they were written, with those that wait. Dates in UTC."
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
          <>
            <SectionCard title="Ratings" description="Published reviews only.">
              <BarTable
                compact
                names="Stars"
                values="Share"
                rows={[5, 4, 3, 2, 1].map((n) => ({
                  name: n === 1 ? "1 star ★" : `${n} stars ★`,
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
            <div className="min-w-0">
              <SectionCard
                title="Where they come from"
                description={`${percent(published.verified, published.count)} of the published reviews are from verified buyers.`}
              >
                <BarTable
                  compact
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
          </>
        ) : null}
      </div>
      <RequestOutcomes data={data} />
    </>
  );
}

export function AnalyticsView() {
  const { client } = useStudio();
  const { shadowMode } = useShellDisplay();

  const [range, setRange] = useState<AnalyticsRange>("30d");
  const resource = useResource(analyticsKey(range), () => client.getAnalytics(range));
  const needsNewerServer =
    resource.status === "error" &&
    resource.error instanceof ReviewsAdminApiError &&
    resource.error.status === 404;
  return (
    <Page wide>
      <PageHeader
        title="Reports"
        description="How many reviews you get, what people think and which requests work."
        actions={
          <div className="flex items-center gap-2">
            <ToolbarSelect
              label="Period"
              value={range}
              onValueChange={(value) => {
                if (isAnalyticsRange(value)) setRange(value);
              }}
              options={RANGE_OPTIONS}
              className="w-44"
            />
          </div>
        }
      />

      {needsNewerServer ? (
        <Empty
          title="Analytics is not available yet"
          description="The Reviews server needs its next release first."
        />
      ) : (
        <>
          <ResourceView
            resource={resource}
            label="your analytics"
            failureTitle="Reports did not load."
          >
            {(data) => <AnalyticsCards data={data} shadowMode={shadowMode} />}
          </ResourceView>
          {resource.status === "error" ? (
            <MetricStrip
              label="Store reviews for the selected period"
              items={[
                "Reviews received",
                "Average rating",
                shadowMode ? "Requests marked sent" : "Requests sent",
                "Requests that led to a review",
              ].map((label) => ({
                label,
                value: "—",
                ...(label === "Average rating" ? { caption: "Published only" } : {}),
              }))}
            />
          ) : null}
          {resource.status === "error" ? (
            <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
              {[
                "Reviews received",
                "Ratings",
                "Most reviewed products",
                "Where they come from",
              ].map((title) => (
                <SectionCard
                  key={title}
                  title={title}
                  actions={
                    title === "Most reviewed products" ? (
                      <div className="flex gap-6 text-xs text-ds-dim">
                        <span>Reviews</span>
                        <span>Average</span>
                      </div>
                    ) : undefined
                  }
                  description={
                    title === "Ratings"
                      ? "Published reviews"
                      : title === "Reviews received"
                        ? "By the day they were written, with those that wait"
                        : undefined
                  }
                >
                  {title === "Where they come from" ? (
                    <dl className="divide-y divide-ds-line text-[13px] leading-[18px] text-ds-muted">
                      {["Requests", "Product page", "QR codes"].map((source) => (
                        <div key={source} className="flex justify-between py-2">
                          <dt>{source}</dt>
                          <dd>—</dd>
                        </div>
                      ))}
                    </dl>
                  ) : title === "Most reviewed products" ? null : (
                    <p className="text-[13px] leading-[18px] text-ds-muted">
                      {title === "Reviews received" ? "Chart unavailable" : "Ratings unavailable"}
                    </p>
                  )}
                </SectionCard>
              ))}
            </div>
          ) : null}
        </>
      )}
    </Page>
  );
}
