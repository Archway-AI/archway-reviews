import { TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { Badge, Button } from "@archwayai/ui";
import type { AdminSetupStatus } from "../../../client.ts";
import { useStudio, useTenant, tenantBlock } from "../../runtime.tsx";
import { setupProgress } from "../../setup.ts";
import { ResourceView, SectionCard, useStoreTime } from "../../ui.tsx";
import { SetupChecklistCard } from "../SetupChecklist.tsx";

function Row(props: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="flex flex-wrap justify-between gap-2 py-2">
      <dt className="text-[0.8125rem] leading-[1.125rem] text-ds-muted">{props.label}</dt>
      <dd className="text-[0.8125rem] leading-[1.125rem] text-ds-foreground [overflow-wrap:anywhere]">
        {props.children}
      </dd>
    </div>
  );
}

export function HostSummaryCard(props: {
  readonly status: AdminSetupStatus;
  readonly children?: ReactNode;
}) {
  const formatTime = useStoreTime();
  const { setup } = useStudio();
  const { host, metafieldSync } = props.status;
  return (
    <div className="space-y-4">
      <SectionCard
        title="Connected store"
        description="Where Reviews is installed"
        badge={
          <Badge tone={host.connected ? "ok" : "warn"}>
            {host.connected ? "Connected" : "Not connected"}
          </Badge>
        }
      >
        <dl className="min-w-0 divide-y divide-ds-line">
          <Row label="Platform">{host.kind === "shopify" ? "Shopify" : "Archway Commerce"}</Row>
          <Row label="Store address">{host.shopDomain ?? "Not known"}</Row>
          <Row label="Storefront">{host.storefrontBaseUrl ?? "Not known"}</Row>
        </dl>
      </SectionCard>
      {props.children}
      <SectionCard
        title="Ratings on products"
        description="For Shopify stores, your theme and search apps can read them."
      >
        <dl>
          <Row label="Status">
            <Badge
              tone={
                metafieldSync.failedProducts
                  ? "err"
                  : !metafieldSync.enabled
                    ? "idle"
                    : metafieldSync.pendingProducts
                      ? "warn"
                      : "ok"
              }
            >
              {!metafieldSync.enabled
                ? "Not used by this store"
                : metafieldSync.failedProducts
                  ? "Could not sync"
                  : metafieldSync.pendingProducts
                    ? "Waiting"
                    : "On"}
            </Badge>
          </Row>
        </dl>
        {metafieldSync.failedProducts > 0 ? (
          <p role="alert" className="text-sm text-ds-danger">
            Products that failed to sync · {metafieldSync.failedProducts}
          </p>
        ) : null}
        <details>
          <summary className="cursor-pointer text-sm text-ds-muted">More</summary>
          <dl className="divide-y divide-ds-line">
            <Row label="Products synced">
              <span className="tabular-nums">{metafieldSync.syncedProducts}</span>
            </Row>
            <Row label="Waiting">
              <span className="tabular-nums">{metafieldSync.pendingProducts}</span>
            </Row>
            <Row label="Could not sync">
              <span className="tabular-nums">{metafieldSync.failedProducts}</span>
            </Row>
            <Row label="Last synced">
              {metafieldSync.lastSyncedAt ? formatTime(metafieldSync.lastSyncedAt) : "Not known"}
            </Row>
          </dl>
          <Button size="sm" variant="secondary" onClick={setup.reload}>
            Refresh status
          </Button>
        </details>
      </SectionCard>
    </div>
  );
}

export function SetupPanel() {
  const { setup, session, confirmedSteps, setStepConfirmed, navigate } = useStudio();
  const tenant = useTenant();
  const block = tenantBlock(tenant);
  if (block)
    return (
      <SectionCard title="Connected store">
        <dl className="min-w-0">
          <Row label="Store">{session.storeName}</Row>
          <Row label="Platform">{session.shopifyEmbedded ? "Shopify" : "Not known"}</Row>
          <Row label="Store address">{session.storeDomain || "Not known"}</Row>
        </dl>
        <div
          role="alert"
          className="flex items-center gap-3 rounded-ds-md border border-ds-line bg-ds-subtle p-3 text-sm"
        >
          <TriangleAlert
            aria-hidden
            className={
              tenant.state === "verifying"
                ? "size-4 shrink-0 text-ds-warning"
                : "size-4 shrink-0 text-ds-danger"
            }
          />
          <p className="grow text-[0.8125rem] leading-[1.125rem] text-ds-muted">
            <strong className="text-sm font-medium text-ds-foreground">
              {tenant.state === "mismatch"
                ? "The stores do not match"
                : tenant.state === "verifying"
                  ? "Checking your store"
                  : "Could not confirm this store"}
            </strong>{" "}
            {tenant.state === "verifying"
              ? "Changes unlock after this check."
              : tenant.state === "mismatch"
                ? "Changes are blocked. Reload from the right Shopify store."
                : "Changes stay locked until we confirm your store."}
          </p>
          {tenant.state === "verifying" ? null : tenant.state === "mismatch" ? (
            <Button variant="secondary" onClick={() => window.location.reload()}>
              Reload
            </Button>
          ) : (
            <Button variant="secondary" onClick={setup.reload}>
              Try again
            </Button>
          )}
        </div>
        {session.shopifyEmbedded ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-ds-line py-3">
              <div>
                <p className="text-sm font-medium">Add the review block</p>
                <p className="text-[0.8125rem] leading-[1.125rem] text-ds-muted">
                  Open your Shopify theme editor
                </p>
              </div>
              <Button disabled variant="secondary">
                Open theme editor
              </Button>
            </div>
            <Button disabled variant="secondary">
              Mark done
            </Button>
          </>
        ) : null}
      </SectionCard>
    );
  return (
    <ResourceView resource={setup} label="setup progress">
      {(status) => (
        <div className="max-w-4xl space-y-5">
          <HostSummaryCard status={status}>
            <SetupChecklistCard
              progress={setupProgress(status, confirmedSteps, session.shopifyApiKey)}
              hideSettingsRoutes
              onToggleManual={setStepConfirmed}
              onOpenRoute={(target) => navigate(target.route, { tab: target.tab ?? null })}
            />
          </HostSummaryCard>
        </div>
      )}
    </ResourceView>
  );
}
