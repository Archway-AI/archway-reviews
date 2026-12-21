import { Button } from "@archwayai/ui";
import type { AdminSetupStatus } from "../../client.ts";
import { type NavigateOptions, useStudio } from "../runtime.tsx";
import { setupProgress } from "../setup.ts";
import type { StudioRouteId } from "../routes.ts";
import { Kpi, Page, PageHeader, ResourceView, SampleModeBanner, SectionCard } from "../ui.tsx";
import { SetupChecklistCard } from "./SetupChecklist.tsx";

export function metafieldCoverage(
  sync: AdminSetupStatus["metafieldSync"] | null | undefined,
): { readonly percent: number; readonly synced: number; readonly total: number } | null {
  if (!sync?.enabled) return null;
  const total = sync.syncedProducts + sync.pendingProducts + sync.failedProducts;
  if (total <= 0) return null;
  return {
    percent: Math.round((sync.syncedProducts / total) * 100),
    synced: sync.syncedProducts,
    total,
  };
}

export function OverviewKpiGrid(props: { readonly status: AdminSetupStatus | null }) {
  const counts = props.status?.counts;
  const coverage = metafieldCoverage(props.status?.metafieldSync);
  return (
    <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
      <Kpi
        label="Pending blind queue"
        value={counts?.pendingModeration}
        caption="Waiting for a decision"
        unavailableLabel="Not available yet"
      />
      <Kpi
        label="Active SLA alerts"
        value={counts?.activeAlerts}
        caption="Reviews past your decision target"
        unavailableLabel="Not available yet"
      />
      <Kpi
        label="Published reviews"
        value={counts?.publishedReviews}
        caption="Live on your storefront"
        unavailableLabel="Not available yet"
      />
      <Kpi
        label="Metafield sync coverage"
        value={coverage ? `${coverage.percent}%` : null}
        {...(coverage ? { caption: `${coverage.synced} of ${coverage.total} products` } : {})}
        unavailableLabel="No products synced yet"
      />
      <Kpi
        label="Active experiments"
        value={counts?.runningExperiments}
        caption="Checkout tests running"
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
      title="FTC 16 CFR 465 moderation pulse"
      description="Moderators decide without seeing star ratings. Every rating from 1 to 5 is published if it meets the policy."
    >
      <dl className="grid min-w-0 gap-3 sm:grid-cols-3">
        <div className="min-w-0">
          <dt className="text-xs text-ds-muted">Decision target</dt>
          <dd className="text-sm font-medium tabular-nums text-ds-foreground">
            {publishPolicy.decisionSlaHours} hours
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-ds-muted">Auto-publish deadline</dt>
          <dd className="text-sm font-medium tabular-nums text-ds-foreground">
            {publishPolicy.deadlineDays} days
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-ds-muted">Questions waiting</dt>
          <dd className="text-sm font-medium tabular-nums text-ds-foreground">
            {counts.pendingQuestions}
          </dd>
        </div>
      </dl>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="primary"
          onClick={() => props.onOpen("reviews", { tab: "queue" })}
        >
          Open blind queue
        </Button>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => props.onOpen("reviews", { tab: "qa" })}
        >
          Answer questions
        </Button>
        <Button size="sm" variant="secondary" onClick={() => props.onOpen("activity")}>
          View activity
        </Button>
      </div>
    </SectionCard>
  );
}

export function OverviewView() {
  const { setup, session, navigate, confirmedSteps, setStepConfirmed } = useStudio();
  return (
    <Page>
      <PageHeader title="Overview" description={`Reviews at a glance for ${session.storeName}.`} />
      <SampleModeBanner />
      <ResourceView resource={setup} label="your overview">
        {(status) => {
          const progress = setupProgress(status, confirmedSteps, session.shopifyApiKey);
          return (
            <>
              <OverviewKpiGrid status={status} />
              {progress.complete ? null : (
                <SetupChecklistCard
                  progress={progress}
                  onToggleManual={setStepConfirmed}
                  onOpenRoute={(target) => navigate(target.route, { tab: target.tab ?? null })}
                />
              )}
              <ModerationPulseCard status={status} onOpen={navigate} />
            </>
          );
        }}
      </ResourceView>
    </Page>
  );
}
