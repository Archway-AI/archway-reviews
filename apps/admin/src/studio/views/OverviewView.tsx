import { Button } from "@archwayai/ui";
import type { AdminSetupStatus } from "../../client.ts";
import { type NavigateOptions, useStudio, useTenant } from "../runtime.tsx";
import { setupProgress } from "../setup.ts";
import type { StudioRouteId } from "../routes.ts";
import { Kpi, Page, PageHeader, ResourceView, SampleModeBanner, SectionCard } from "../ui.tsx";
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
      ? `${sync.pendingProducts} waiting to sync`
      : "No products synced yet";
  return (
    <div
      className={`grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 ${showProductSync ? "lg:grid-cols-5" : "lg:grid-cols-4"}`}
    >
      <Kpi
        label="Needs decision"
        value={counts?.pendingModeration}
        caption="Ratings hidden until decided"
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
          {...(coverage ? { caption: `${coverage.synced} of ${coverage.total} synced` } : {})}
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
          Open queue
        </Button>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => props.onOpen("reviews", { tab: "qa" })}
        >
          Questions
        </Button>
        <Button size="sm" variant="secondary" onClick={() => props.onOpen("activity")}>
          Activity
        </Button>
      </div>
    </SectionCard>
  );
}

export function OverviewView() {
  const { setup, session, navigate, confirmedSteps, setStepConfirmed } = useStudio();
  const tenant = useTenant();
  const subtitle =
    (tenant.state === "verified" || tenant.state === "sample") && tenant.store.domain
      ? `Moderation, published reviews, and checkout tests for ${tenant.store.name}.`
      : "Moderation, published reviews, and checkout tests.";
  return (
    <Page>
      <PageHeader title="Overview" description={subtitle} />
      <SampleModeBanner />
      <ResourceView resource={setup} label="your overview">
        {(status) => {
          const progress = setupProgress(
            status,
            confirmedSteps,
            session.shopifyApiKey,
            session.publicApiUrl,
          );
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
