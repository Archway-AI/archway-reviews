import type { ReactNode } from "react";
import { Badge } from "@archwayai/ui";
import type { AdminSetupStatus } from "../../../client.ts";
import { useStudio } from "../../runtime.tsx";
import { setupProgress } from "../../setup.ts";
import { ResourceView, SectionCard, useStoreTime } from "../../ui.tsx";
import { SetupChecklistCard } from "../SetupChecklist.tsx";

function Row(props: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-ds-muted">{props.label}</dt>
      <dd className="text-sm font-medium text-ds-foreground [overflow-wrap:anywhere]">
        {props.children}
      </dd>
    </div>
  );
}

export function HostSummaryCard(props: { readonly status: AdminSetupStatus }) {
  const formatTime = useStoreTime();
  const { host, metafieldSync } = props.status;
  return (
    <SectionCard
      title="Connected store"
      description="Where Reviews is installed and how product ratings sync."
      badge={
        <Badge tone={host.connected ? "ok" : "warn"}>
          {host.connected ? "Connected" : "Not connected"}
        </Badge>
      }
    >
      <dl className="grid min-w-0 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <Row label="Platform">{host.kind === "shopify" ? "Shopify" : "Archway Commerce"}</Row>
        <Row label="Shop domain">{host.shopDomain ?? "-"}</Row>
        <Row label="Storefront URL">{host.storefrontBaseUrl ?? "-"}</Row>
        <Row label="Metafield sync">{metafieldSync.enabled ? "On" : "Off"}</Row>
        <Row label="Products synced">
          <span className="tabular-nums">{metafieldSync.syncedProducts}</span>
        </Row>
        <Row label="Waiting to sync">
          <span className="tabular-nums">{metafieldSync.pendingProducts}</span>
        </Row>
        <Row label="Failed to sync">
          <span className="tabular-nums">{metafieldSync.failedProducts}</span>
        </Row>
        <Row label="Last synced">{formatTime(metafieldSync.lastSyncedAt)}</Row>
      </dl>
    </SectionCard>
  );
}

export function SetupPanel() {
  const { setup, session, confirmedSteps, setStepConfirmed, navigate } = useStudio();
  return (
    <ResourceView resource={setup} label="setup progress">
      {(status) => (
        <>
          <SetupChecklistCard
            progress={setupProgress(
              status,
              confirmedSteps,
              session.shopifyApiKey,
              session.publicApiUrl,
            )}
            hideSettingsRoutes
            onToggleManual={setStepConfirmed}
            onOpenRoute={(target) => navigate(target.route, { tab: target.tab ?? null })}
          />
          <HostSummaryCard status={status} />
        </>
      )}
    </ResourceView>
  );
}
