import { SelectField } from "@archwayai/ui";
import { useId, useState } from "react";
import {
  type AnalyticsRange,
  type InvitedProduct,
  isAnalyticsRange,
  type RequestProduct,
  type RequestRouteCounts,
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

function RequestDownload({
  data,
  anchor,
  columns,
  rows,
}: {
  data: ReviewAnalytics;
  anchor: "outcomes" | "schedule" | "products" | "invitations" | "routes";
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
      className="rounded-ds-sm text-sm font-medium underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ds-foreground"
      href={`data:text/csv;charset=utf-8,${encodeURIComponent(csv)}`}
      download={`request-${anchor}-${data.range}.csv`}
    >
      Download request {anchor}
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
        names="Event"
        countLabel="Orders"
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

function RequestCount({
  label,
  count,
  denominator,
}: {
  label: string;
  count: number;
  denominator?: number | undefined;
}) {
  return (
    <td className="pb-2 sm:pt-2 [overflow-wrap:anywhere]">
      <span aria-hidden="true" className="block text-xs text-ds-muted sm:hidden">
        {label}
      </span>
      <span>
        {count.toLocaleString("en-US")}
        {denominator !== undefined && (
          <>
            {" "}
            <span className="text-xs text-ds-muted">({percent(count, denominator)})</span>
          </>
        )}
      </span>
    </td>
  );
}

function RequestCountsTable({
  title,
  rows,
}: {
  title: string;
  rows:
    | readonly (RequestProduct | InvitedProduct)[]
    | readonly (RequestRouteCounts & { label: string })[];
}) {
  const first = rows[0];
  const routes = first && "sent" in first;
  const extraColumn = routes ? "Sent" : first && "invited" in first ? "Invited" : null;
  const width = extraColumn ? "sm:w-24 lg:w-32" : "sm:w-32";
  return (
    <table
      aria-label={title}
      className="w-full table-fixed text-right text-sm tabular-nums max-sm:block"
    >
      <thead className="text-xs text-ds-muted max-sm:sr-only">
        <tr>
          <th scope="col" className="pb-2 text-left font-medium">
            {routes ? "Route" : "Product ID"}
          </th>
          {extraColumn && (
            <th scope="col" className={`w-20 pb-2 font-medium ${width}`}>
              {extraColumn}
            </th>
          )}
          <th scope="col" className={`w-20 pb-2 font-medium ${width}`}>
            Submitted
          </th>
          <th scope="col" className={`w-20 pb-2 font-medium ${width}`}>
            Published
          </th>
        </tr>
      </thead>
      <tbody className="max-sm:block">
        {rows.map((row) => {
          const label = "productId" in row ? row.productId : row.label;
          const invited = "invited" in row ? row.invited : undefined;
          return (
            <tr
              key={label}
              className={`border-t border-ds-line max-sm:grid max-sm:text-left ${extraColumn ? "max-sm:grid-cols-3" : "max-sm:grid-cols-2"}`}
            >
              <th
                scope="row"
                className="col-span-full py-2 text-left font-normal [overflow-wrap:anywhere]"
              >
                {label}
              </th>
              {"sent" in row && <RequestCount label="Sent" count={row.sent} />}
              {invited !== undefined && <RequestCount label="Invited" count={invited} />}
              <RequestCount
                label="Submitted"
                count={"submitted" in row ? row.submitted : row.reviewed}
                denominator={invited}
              />
              <RequestCount
                label="Published"
                count={row.published}
                denominator={"submitted" in row ? (invited ?? row.submitted) : undefined}
              />
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function RequestRoutesCard({ data }: { data: ReviewAnalytics }) {
  const routes = data.requestCohort?.routes;
  if (!routes || !data.requests.sent) return null;
  const title = "First request routes";
  const rows = [
    { key: "email", label: "Email", ...routes.email },
    { key: "klaviyo_event", label: "Klaviyo event", ...routes.klaviyoEvent },
    { key: "unclassified", label: "Unclassified", ...routes.unclassified },
  ];
  return (
    <SectionCard
      title={title}
      description="Orders whose first request was accepted in this period. Each order appears in one row. Unclassified means the receipt could not confirm the route."
      actions={
        <RequestDownload
          data={data}
          anchor="routes"
          columns={["route", "sent", "submitted", "published"]}
          rows={rows.map(({ key, sent, reviewed, published }) => [key, sent, reviewed, published])}
        />
      }
    >
      <RequestCountsTable title={title} rows={rows} />
      <p className="text-xs text-ds-muted">
        A Klaviyo event does not confirm an email was sent. SMS can share the same review link.
        These counts cannot show which message reached the buyer first or prompted a review.
      </p>
    </SectionCard>
  );
}

function RequestInvitationsCard({ data }: { data: ReviewAnalytics }) {
  const invitations = data.requestCohort?.invitations;
  const { sent } = data.requests;
  if (!invitations || !sent) return null;
  const { products, coveredOrders } = invitations;
  const title = "Products in first requests";
  const unknown = sent - coveredOrders;
  const coverage = `Selection known for ${coveredOrders.toLocaleString("en-US")} of ${sent.toLocaleString("en-US")} sent ${sent === 1 ? "order" : "orders"}. ${unknown.toLocaleString("en-US")} excluded.`;
  if (!coveredOrders) {
    return (
      <SectionCard title={title} description={coverage}>
        <p className="text-sm text-ds-muted">
          No first email has a recorded product selection. Try a different period.
        </p>
      </SectionCard>
    );
  }
  return (
    <SectionCard
      title={title}
      description={coverage}
      actions={
        <RequestDownload
          data={data}
          anchor="invitations"
          columns={[
            "sent",
            "covered_orders",
            "unknown_orders",
            "product_key",
            "invited",
            "submitted",
            "published",
          ]}
          rows={products.map(({ productId, invited, submitted, published }) => [
            sent,
            coveredOrders,
            unknown,
            `product:${productId}`,
            invited,
            submitted,
            published,
          ])}
        />
      }
    >
      <p className="text-sm text-ds-muted">
        Top 5 products by orders that included them in the first accepted request email during this
        period. An order can include several products. Reminders do not add invitations.
      </p>
      <RequestCountsTable title={title} rows={products} />
      <p className="text-xs text-ds-muted">
        Both percentages use invited orders for that product. Submitted counts orders with a review
        through a request link. Published counts those with a public review now. These numbers
        cannot show whether the email prompted a review.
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
      <RequestCountsTable title={title} rows={products} />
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
      <RequestInvitationsCard data={data} />
      <RequestRoutesCard data={data} />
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
          label="Requests followed by a review"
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
    <Page wide>
      <PageHeader
        title="Analytics"
        description="Track reviews, published ratings and activity after a request."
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
