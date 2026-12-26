import { Button } from "@archwayai/ui";
import { CheckCircle2, ChevronDown, ChevronUp } from "lucide-react";
import { useState } from "react";
import type { AdminSetupStatus } from "../../client.ts";
import { type NavigateOptions, useResource, useStudio } from "../runtime.tsx";
import type { StudioRouteId } from "../routes.ts";
import {
  type ManualSetupStep,
  type SetupProgress,
  type SetupStep,
  setupProgress,
} from "../setup.ts";
import { formatCount, shouldCollapseOverviewSetup } from "../shell-chrome.ts";
import {
  Empty,
  Kpi,
  Page,
  PageHeader,
  ResourceView,
  SampleModeBanner,
  SectionCard,
  useShellDisplay,
  useStoreTime,
} from "../ui.tsx";
import { AttributionCard } from "./AttributionCard.tsx";
import { changeText, stars } from "./analytics/words.ts";
import { analyticsKey, REQUESTS_HELD_BACK } from "./AnalyticsView.tsx";
import { DecidedList } from "./reviews/DecidedTab.tsx";
import { SetupChecklistCard } from "./SetupChecklist.tsx";

type Open = (route: StudioRouteId, options?: NavigateOptions) => void;

type PublishPolicy = AdminSetupStatus["publishPolicy"];

interface AttentionItem {
  readonly text: string;
  readonly action: string;
  readonly route: StudioRouteId;
  readonly tab: string;
}

const say = (n: number, one: string, many: string) =>
  `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** What waits for a person, most pressing first. */
export function attentionItems({
  counts,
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
      action: "Open queue",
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
      action: "Open questions",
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
export function deadlineText({ decisionSlaHours, deadlineDays }: PublishPolicy): string {
  const target =
    decisionSlaHours < deadlineDays * 24
      ? `Aim to decide within ${say(decisionSlaHours, "hour", "hours")}. `
      : "";
  return `${target}A review nobody decides on goes live on its own after ${say(deadlineDays, "day", "days")}, unless your old app had held it back. Star ratings stay hidden until you decide.`;
}

export function AttentionCard(props: { readonly status: AdminSetupStatus; readonly onOpen: Open }) {
  const items = attentionItems(props.status);
  return (
    <SectionCard title="Needs you" description={deadlineText(props.status.publishPolicy)}>
      {items.length === 0 ? (
        <p className="text-sm text-ds-foreground">Nothing needs you right now.</p>
      ) : (
        <ul className="divide-y divide-ds-line">
          {items.map((item) => (
            <li
              key={item.action}
              className="flex min-w-0 flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
            >
              <span className="min-w-0 text-sm font-medium text-ds-foreground">{item.text}</span>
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
    </SectionCard>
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
    <div className="grid min-w-0 grid-cols-2 gap-3 lg:grid-cols-4">
      <Kpi label="Published reviews" value={status.counts.publishedReviews} caption="Live now" />
      <Kpi
        label="Average rating"
        value={data && data.overall.average !== null ? stars(data.overall.average) : null}
        caption="All published reviews"
        unavailableLabel={data ? "Nothing published yet" : missing}
      />
      <Kpi
        label="New in 30 days"
        value={data?.received.count}
        {...(data
          ? { caption: changeText(data.range, data.received.count, data.received.previous) }
          : {})}
        unavailableLabel={missing}
      />
      <Kpi
        label="Requests sent in 30 days"
        value={data?.requests.sent}
        {...(data
          ? {
              caption:
                data.requests.sent === 0
                  ? "None sent"
                  : shadowMode
                    ? REQUESTS_HELD_BACK
                    : `${data.requests.reviewed.toLocaleString("en-US")} led to a review`,
            }
          : {})}
        unavailableLabel={missing}
      />
    </div>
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
    <SectionCard
      title="Latest reviews"
      actions={
        <Button
          size="sm"
          variant="secondary"
          onClick={() => onOpen("reviews", { tab: "published" })}
        >
          See all reviews
        </Button>
      }
    >
      <ResourceView resource={latest} label="your latest reviews">
        {(page) =>
          page.items.length > 0 ? (
            <DecidedList items={page.items} formatTime={formatTime} />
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
    </SectionCard>
  );
}

export function OverviewSetupStrip(props: {
  readonly progress: SetupProgress;
  readonly publishedReviews: number;
  readonly shadowMode: boolean;
  readonly onToggleManual: (step: ManualSetupStep, done: boolean) => void;
  readonly onOpenRoute: (target: NonNullable<SetupStep["route"]>) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const { progress, publishedReviews, shadowMode } = props;
  const remaining = progress.total - progress.completed;
  const summaryParts = [
    publishedReviews > 0
      ? `${formatCount(publishedReviews)} published ${publishedReviews === 1 ? "review" : "reviews"}`
      : shadowMode
        ? "Shadow mode active"
        : null,
    `${progress.completed} of ${progress.total} done`,
    remaining > 0 ? `${remaining} ${remaining === 1 ? "step" : "steps"} left.` : null,
  ].filter(Boolean);

  return (
    <div
      data-overview-setup-strip=""
      data-setup-collapsed={expanded ? "false" : "true"}
      className="min-w-0 space-y-3"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-ds-md border border-ds-line bg-ds-card px-4 py-2.5 text-sm">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-ds-muted">
          <CheckCircle2 aria-hidden="true" className="size-4 shrink-0 text-ds-accent" />
          <span className="font-medium text-ds-foreground">
            {publishedReviews > 0 ? "Active store" : "Setup"}
          </span>
          <span aria-hidden="true">·</span>
          <span className="tabular-nums">{summaryParts.join(" · ")}</span>
        </div>
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={expanded}
          data-setup-toggle=""
          onClick={() => setExpanded((open) => !open)}
        >
          <span>{expanded ? "Hide setup" : "View setup"}</span>
          {expanded ? (
            <ChevronUp aria-hidden="true" className="size-3.5" />
          ) : (
            <ChevronDown aria-hidden="true" className="size-3.5" />
          )}
        </Button>
      </div>
      {expanded ? (
        <SetupChecklistCard
          progress={progress}
          onToggleManual={props.onToggleManual}
          onOpenRoute={props.onOpenRoute}
        />
      ) : null}
    </div>
  );
}

export function OverviewView() {
  const { setup, session, navigate, confirmedSteps, setStepConfirmed } = useStudio();
  const { shadowMode } = useShellDisplay();
  return (
    <Page wide>
      <PageHeader
        title="Overview"
        description="How your reviews are doing and what needs you."
        actions={
          <Button size="sm" variant="secondary" onClick={() => navigate("analytics")}>
            See analytics
          </Button>
        }
      />
      <SampleModeBanner />
      <ResourceView resource={setup} label="your overview">
        {(status) => {
          const progress = setupProgress(status, confirmedSteps, session.shopifyApiKey);
          const { publishedReviews } = status.counts;
          const setupActions = {
            progress,
            onToggleManual: setStepConfirmed,
            onOpenRoute: (target: NonNullable<SetupStep["route"]>) =>
              navigate(target.route, { tab: target.tab ?? null }),
          };
          return (
            <>
              <OverviewNumbers status={status} />
              <AttentionCard status={status} onOpen={navigate} />
              {progress.complete ? null : shouldCollapseOverviewSetup({
                  publishedReviews,
                  shadowMode,
                }) ? (
                <OverviewSetupStrip
                  {...setupActions}
                  publishedReviews={publishedReviews}
                  shadowMode={shadowMode}
                />
              ) : (
                <SetupChecklistCard {...setupActions} />
              )}
              <LatestReviews onOpen={navigate} />
              <AttributionCard />
            </>
          );
        }}
      </ResourceView>
    </Page>
  );
}
