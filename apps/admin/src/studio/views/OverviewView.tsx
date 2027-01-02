import { formatCount } from "../shell-chrome.ts";
import { useShellDisplay } from "../ui.tsx";
import { MetricStrip, Button, Card, CardTitle } from "@archwayai/ui";
import type { AdminSetupStatus } from "../../client.ts";
import { type NavigateOptions, useResource, useStudio } from "../runtime.tsx";
import type { StudioRouteId } from "../routes.ts";
import { setupProgress } from "../setup.ts";
import { Empty, Page, PageHeader, ResourceView, useStoreTime } from "../ui.tsx";
import { AttributionCard } from "./AttributionCard.tsx";
import { FEW_REVIEWS, QuickLinksCard } from "./QuickLinksCard.tsx";
import { changeText, stars } from "./analytics/words.ts";
import { analyticsKey, REQUESTS_HELD_BACK } from "./analytics/words.ts";
import { DecidedList } from "./reviews/DecidedList.tsx";

type Open = (route: StudioRouteId, options?: NavigateOptions) => void;

type PublishPolicy = AdminSetupStatus["publishPolicy"];

interface AttentionItem {
  readonly text: string;
  readonly detail?: string;
  readonly action: string;
  readonly route: StudioRouteId;
  readonly tab: string;
}

const say = (n: number, one: string, many: string) =>
  `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** What waits for a person, most pressing first. */
export function attentionItems({
  counts,
  publishPolicy,
  host,
  metafieldSync,
}: AdminSetupStatus): readonly AttentionItem[] {
  const items: AttentionItem[] = [];
  const late =
    counts.activeAlerts > 0 ? `, ${say(counts.activeAlerts, "is", "are")} past your target` : "";
  if (counts.pendingModeration > 0)
    items.push({
      text: `${say(
        counts.pendingModeration,
        "review waits for your decision",
        "reviews wait for your decision",
      )}${late}`,
      detail: deadlineText(publishPolicy),
      action: "Review",
      route: "reviews",
      tab: "queue",
    });
  if (counts.pendingQuestions > 0)
    items.push({
      text: say(
        counts.pendingQuestions,
        "question waits for an answer",
        "questions wait for an answer",
      ),
      action: "Answer",
      route: "reviews",
      tab: "qa",
    });
  if (host.kind === "shopify" && metafieldSync.enabled && metafieldSync.failedProducts > 0)
    items.push({
      text: `Shopify did not take the rating of ${say(metafieldSync.failedProducts, "product", "products")}`,
      action: "Check widgets",
      route: "widgets",
      tab: "display",
    });
  return items;
}

/** The deadline publishes a flagged review too, and it counts from the last edit. */
export function deadlineText({
  decisionSlaHours,
  deadlineDays,
  autoPublishClean,
}: PublishPolicy): string {
  const target =
    decisionSlaHours < deadlineDays * 24
      ? `Aim to decide within ${say(decisionSlaHours, "hour", "hours")}. `
      : "";
  const clean = autoPublishClean ? "Reviews that pass all checks go live immediately. " : "";
  return `${target}${clean}A review nobody decides on goes live on its own after ${say(deadlineDays, "day", "days")}, unless your old app had held it back. Star ratings stay hidden until you decide.`;
}

export function oldestPending(dates: readonly Date[], expected: number) {
  if (!dates.length || dates.length !== expected) return null;
  const time = Math.min(...dates.map((date) => date.getTime()));
  return Number.isFinite(time) ? new Date(time) : null;
}
function OldestPending({ questions, count }: { questions: boolean; count: number }) {
  const { client } = useStudio();
  const format = useStoreTime();
  const pending = useResource("oldest-pending:" + String(questions) + ":" + count, async () =>
    questions
      ? (await client.listQaQueue({ state: "pending", limit: 50 })).map((q) => q.submittedAt)
      : (await client.getModerationQueue()).map((i) => i.review.pending.submittedAt),
  );
  const oldest =
    pending.status === "ready" && !pending.stale ? oldestPending(pending.data, count) : null;
  return (
    <span className="block text-xs font-normal text-ds-muted">
      {oldest ? "Oldest from " + format(oldest) : "Oldest date · Not known"}
    </span>
  );
}
export function AttentionCard(props: {
  readonly remaining?: number;
  readonly status: AdminSetupStatus;
  readonly onOpen: Open;
}) {
  const items = [...attentionItems(props.status)];
  if (props.remaining)
    items.push({
      text: say(props.remaining, "setup step is left", "setup steps are left"),
      action: "Open",
      route: "settings",
      tab: "setup",
    });
  return (
    <Card className="min-w-0 divide-y divide-ds-line">
      <CardTitle className="px-4 py-2 text-xs font-medium text-ds-muted">Needs you</CardTitle>
      {items.length === 0 ? (
        <p className="px-4 py-3 text-sm text-ds-foreground">Nothing needs you right now.</p>
      ) : (
        <ul className="divide-y divide-ds-line">
          {items.map((item) => (
            <li
              key={item.action}
              className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-4 py-3"
            >
              <span className="min-w-0 text-sm font-medium text-ds-foreground">
                {item.text}
                {item.tab === "queue" || item.tab === "qa" ? (
                  <OldestPending
                    questions={item.tab === "qa"}
                    count={
                      item.tab === "qa"
                        ? props.status.counts.pendingQuestions
                        : props.status.counts.pendingModeration
                    }
                  />
                ) : null}
                {item.detail ? (
                  <span className="mt-1 block text-xs font-normal text-ds-muted">
                    {item.detail}
                  </span>
                ) : null}
              </span>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => props.onOpen(item.route, { tab: item.tab })}
              >
                {item.action}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

/** Three of the four numbers come from analytics, which an older server does not have. */
export function OverviewNumbers({ status }: { readonly status: AdminSetupStatus }) {
  const { client } = useStudio();
  const { shadowMode } = useShellDisplay();

  const analytics = useResource(analyticsKey("30d"), async () => client.getAnalytics("30d"));
  const data = analytics.status === "ready" ? analytics.data : null;
  const missing = analytics.status === "loading" ? "Loading…" : "Not available yet";
  return (
    <MetricStrip
      label="Store reviews"
      items={[
        {
          label: "Published reviews",
          value: formatCount(status.counts.publishedReviews),
          caption: "Live now",
        },
        {
          label: "Average rating",
          value: data
            ? data.overall.average === null
              ? "Nothing published yet"
              : stars(data.overall.average)
            : missing,
          caption: "All published reviews",
        },
        {
          label: "New in 30 days",
          value: data ? formatCount(data.received.count) : missing,
          caption: data
            ? changeText(data.range, data.received.count, data.received.previous)
            : undefined,
        },
        {
          label: "Requests sent, 30 days",
          value: data ? formatCount(data.requests.sent) : missing,
          caption: data
            ? data.requests.sent === 0
              ? "None sent"
              : shadowMode
                ? REQUESTS_HELD_BACK
                : `${formatCount(data.requests.reviewed)} led to a review`
            : undefined,
        },
      ]}
    />
  );
}

const LATEST = 3;

function LatestReviews({ onOpen }: { readonly onOpen: Open }) {
  const { client } = useStudio();
  const formatTime = useStoreTime();
  const latest = useResource("listDecidedReviews:latest", async () =>
    client.listDecidedReviews({ state: "published", limit: LATEST }),
  );
  return (
    <ResourceView resource={latest} label="your latest reviews">
      {(page) =>
        page.items.length > 0 ? (
          <DecidedList latest view="table" items={page.items} formatTime={formatTime} />
        ) : (
          <div className="space-y-3">
            <Empty
              title="No published reviews yet"
              description="Bring reviews over from the app you used before, or send your first requests."
            />
            <div className="flex flex-wrap justify-center gap-2">
              <Button size="sm" onClick={() => onOpen("catalog", { tab: "importers" })}>
                Import reviews
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => onOpen("collect", { tab: "requests" })}
              >
                Set up requests
              </Button>
            </div>
          </div>
        )
      }
    </ResourceView>
  );
}
export function OverviewView() {
  const { setup, session, navigate, confirmedSteps } = useStudio();

  return (
    <Page wide>
      <PageHeader
        title="Overview"
        description="How your reviews are doing and what needs you."
        actions={
          <>
            <Button size="sm" variant="secondary" onClick={() => navigate("collect")}>
              Request reviews
            </Button>
          </>
        }
      />

      <ResourceView resource={setup} label="your overview">
        {(status) => {
          const progress = setupProgress(status, confirmedSteps, session.shopifyApiKey);
          const remaining = progress.total - progress.completed;
          const fewReviews = status.counts.publishedReviews < FEW_REVIEWS;
          return (
            <>
              <OverviewNumbers status={status} />
              <AttentionCard status={status} onOpen={navigate} remaining={remaining} />
              {fewReviews || remaining > 0 ? (
                <QuickLinksCard status={status} showImport={fewReviews} />
              ) : null}
              <LatestReviews onOpen={navigate} />
              <AttributionCard />
            </>
          );
        }}
      </ResourceView>
    </Page>
  );
}
