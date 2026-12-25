import { Button } from "@archwayai/ui";
import { CheckCircle2, ChevronDown, ChevronUp } from "lucide-react";
import { useState } from "react";
import type { AdminSetupStatus } from "../../client.ts";
import { type NavigateOptions, useStudio, useTenant } from "../runtime.tsx";
import {
  type ManualSetupStep,
  type SetupProgress,
  type SetupStep,
  setupProgress,
} from "../setup.ts";
import { formatCount, shouldCollapseOverviewSetup } from "../shell-chrome.ts";
import type { StudioRouteId } from "../routes.ts";
import {
  Kpi,
  Page,
  PageHeader,
  ResourceView,
  SampleModeBanner,
  SectionCard,
  useShellDisplay,
} from "../ui.tsx";
import { AttributionCard } from "./AttributionCard.tsx";
import { SetupChecklistCard } from "./SetupChecklist.tsx";

export function metafieldCoverage(
  sync: AdminSetupStatus["metafieldSync"] | null | undefined,
): { readonly percent: number; readonly synced: number; readonly total: number } | null {
  if (!sync?.enabled) return null;
  const total = sync.syncedProducts + sync.pendingProducts + sync.failedProducts;
  if (total <= 0 || sync.syncedProducts <= 0) return null;
  return {
    percent: Math.round((sync.syncedProducts / total) * 100),
    synced: sync.syncedProducts,
    total,
  };
}

export function OverviewKpiGrid(props: { readonly status: AdminSetupStatus | null }) {
  const counts = props.status?.counts;
  const sync = props.status?.metafieldSync;
  const showProductSync = props.status === null || props.status.host.kind === "shopify";
  const coverage = metafieldCoverage(sync);
  const syncUnavailable =
    sync?.enabled && sync.pendingProducts > 0
      ? `${formatCount(sync.pendingProducts)} waiting to sync`
      : "No products synced yet";
  return (
    <div
      className={`grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 ${showProductSync ? "lg:grid-cols-5" : "lg:grid-cols-4"}`}
    >
      <Kpi
        label="Needs decision"
        value={counts?.pendingModeration}
        caption="Ratings hidden until reviewed"
        unavailableLabel="Not available yet"
      />
      <Kpi
        label="Overdue"
        value={counts?.activeAlerts}
        caption="Past your decision target"
        unavailableLabel="Not available yet"
      />
      <Kpi
        label="Published"
        value={counts?.publishedReviews}
        caption="Live on your storefront"
        unavailableLabel="Not available yet"
      />
      {showProductSync ? (
        <Kpi
          label="Product sync"
          value={coverage ? `${coverage.percent}%` : null}
          {...(coverage
            ? {
                caption: `${formatCount(coverage.synced)} of ${formatCount(coverage.total)} synced`,
              }
            : {})}
          unavailableLabel={syncUnavailable}
        />
      ) : null}
      <Kpi
        label="Checkout tests"
        value={counts?.runningExperiments}
        caption="Running at checkout"
        unavailableLabel="Not available yet"
      />
    </div>
  );
}

export function ModerationPulseCard(props: {
  readonly status: AdminSetupStatus;
  readonly onOpen: (route: StudioRouteId, options?: NavigateOptions) => void;
}) {
  const { publishPolicy, counts } = props.status;
  return (
    <SectionCard
      title="Moderation"
      description="Moderators review text without seeing star ratings. Every honest review goes live if it meets your policy."
    >
      <dl className="grid min-w-0 gap-3 sm:grid-cols-3">
        <div className="min-w-0">
          <dt className="text-xs text-ds-muted">Decision target</dt>
          <dd className="text-sm font-medium tabular-nums text-ds-foreground">
            {publishPolicy.decisionSlaHours} hours
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-ds-muted">Auto-publish after</dt>
          <dd className="text-sm font-medium tabular-nums text-ds-foreground">
            {publishPolicy.deadlineDays} days
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-ds-muted">Questions waiting</dt>
          <dd className="text-sm font-medium tabular-nums text-ds-foreground">
            {formatCount(counts.pendingQuestions)}
          </dd>
        </div>
      </dl>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="primary"
          onClick={() => props.onOpen("reviews", { tab: "queue" })}
        >
          Needs review
        </Button>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => props.onOpen("reviews", { tab: "qa" })}
        >
          Q&A
        </Button>
        <Button size="sm" variant="secondary" onClick={() => props.onOpen("activity")}>
          Activity
        </Button>
      </div>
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
  const tenant = useTenant();
  const shellDisplay = useShellDisplay();
  const subtitle =
    tenant.state === "verified" || tenant.state === "sample"
      ? `Moderation, published reviews, and checkout tests for ${shellDisplay.storeName}.`
      : "Moderation, published reviews, and checkout tests.";
  return (
    <Page>
      <PageHeader title="Overview" description={subtitle} />
      <SampleModeBanner />
      <ResourceView resource={setup} label="your overview">
        {(status) => {
          const progress = setupProgress(status, confirmedSteps, session.shopifyApiKey);
          const collapseSetup = shouldCollapseOverviewSetup({
            publishedReviews: status.counts.publishedReviews,
            shadowMode: shellDisplay.shadowMode,
          });
          return (
            <>
              <OverviewKpiGrid status={status} />
              {progress.complete ? null : collapseSetup ? (
                <OverviewSetupStrip
                  progress={progress}
                  publishedReviews={status.counts.publishedReviews}
                  shadowMode={shellDisplay.shadowMode}
                  onToggleManual={setStepConfirmed}
                  onOpenRoute={(target) => navigate(target.route, { tab: target.tab ?? null })}
                />
              ) : (
                <SetupChecklistCard
                  progress={progress}
                  onToggleManual={setStepConfirmed}
                  onOpenRoute={(target) => navigate(target.route, { tab: target.tab ?? null })}
                />
              )}
              <ModerationPulseCard status={status} onOpen={navigate} />
              <AttributionCard />
            </>
          );
        }}
      </ResourceView>
    </Page>
  );
}
