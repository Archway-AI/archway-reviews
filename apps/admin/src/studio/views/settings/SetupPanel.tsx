import { TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { Badge, Button } from "@archwayai/ui";
import type { AdminSetupStatus } from "../../../client.ts";
import {
  describeError,
  useAction,
  useLeadOnly,
  useStudio,
  useTenant,
  tenantBlock,
} from "../../runtime.tsx";
import { type HostConnection, hostHealth, reconnectLabel, setupProgress } from "../../setup.ts";
import { Mono, ResourceView, SectionCard, useStoreTime } from "../../ui.tsx";
import { BackfillCard } from "./BackfillCard.tsx";
import { CutoverCard } from "./CutoverCard.tsx";
import { SetupChecklistCard } from "../SetupChecklist.tsx";
import { QuickLinksCard } from "../QuickLinksCard.tsx";
import { RoleBadge } from "../LeadOnlyNotice.tsx";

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

/** A host that is not Shopify is Archway Commerce inside the suite, and a standalone store outside it. */
export function platformLabel(kind: AdminSetupStatus["host"]["kind"], archway: boolean): string {
  if (kind === "shopify") return "Shopify";
  return archway ? "Archway Commerce" : "Standalone";
}

const CONNECTION_BADGE: Readonly<
  Record<HostConnection, { readonly tone: "ok" | "warn" | "err"; readonly label: string }>
> = {
  connected: { tone: "ok", label: "Connected" },
  needs_reconnect: { tone: "err", label: "Needs reconnect" },
  not_installed: { tone: "warn", label: "Not installed" },
};

function YesNo(props: { readonly yes: boolean; readonly no: string }) {
  return <Badge tone={props.yes ? "ok" : "err"}>{props.yes ? "Yes" : props.no}</Badge>;
}

/** An installed app whose token does not work. Never says the store is connected. */
function ReconnectNotice(props: {
  readonly host: AdminSetupStatus["host"];
  readonly error: string | null;
}) {
  const { client, setup } = useStudio();
  const reconnect = useAction(
    async () => {
      try {
        return await client.reconnectHost();
      } catch (error) {
        // The failed exchange updates the stored reason; show the new one.
        setup.reload();
        throw error;
      }
    },
    { success: "Store reconnected", errorShownInline: () => true },
  );
  const failure = reconnect.error ? describeError(reconnect.error) : null;
  const label = reconnectLabel(props.host.kind);
  return (
    <div
      role="alert"
      data-host-reconnect=""
      className="space-y-2 rounded-ds-md border border-ds-line bg-ds-subtle p-3"
    >
      <p className="flex items-start gap-2 text-sm font-medium text-ds-foreground">
        <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-ds-danger" />
        Authorization failed. Archway cannot read orders or sync ratings for{" "}
        {props.host.shopDomain ?? "this store"}.
      </p>
      <p className="text-[0.8125rem] leading-[1.125rem] text-ds-muted">
        {props.error
          ? `The store refused access: ${props.error.replace(/[.\s]+$/, "")}.`
          : "The app is installed, but its access token does not work."}{" "}
        {label} asks the store for access again.
      </p>
      <Button
        variant="secondary"
        disabled={reconnect.disabled}
        onClick={() => void reconnect.run()}
      >
        {reconnect.pending ? "Reconnecting…" : label}
      </Button>
      {failure ? (
        <p className="text-sm text-ds-danger">
          <strong className="font-medium">Reconnect did not work.</strong> {failure.description}
        </p>
      ) : null}
    </div>
  );
}

/** What the store cannot do while the scope behind a capability is missing. */
const CAPABILITY_FEATURE = {
  orders: "review requests from orders",
  metafields: "storefront star ratings",
  discounts: "review incentives",
} as const;

function unavailableFeatures(host: AdminSetupStatus["host"]): readonly string[] {
  const capabilities = host.capabilityScopes;
  if (!capabilities) return [];
  return (Object.keys(CAPABILITY_FEATURE) as (keyof typeof CAPABILITY_FEATURE)[])
    .filter((capability) => capabilities[capability] === false)
    .map((capability) => CAPABILITY_FEATURE[capability]);
}

/** Shopify scopes the app asks for that the store has not granted. Nothing when none are missing. */
function MissingScopesNotice(props: { readonly host: AdminSetupStatus["host"] }) {
  const missing = props.host.missingScopes ?? [];
  if (missing.length === 0) return null;
  const features = unavailableFeatures(props.host);
  return (
    <div
      role="alert"
      data-missing-scopes=""
      className="space-y-2 rounded-ds-md border border-ds-line bg-ds-subtle p-3"
    >
      <p className="flex items-start gap-2 text-sm font-medium text-ds-foreground">
        <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-ds-warning" />
        <span>
          Shopify has not granted {missing.length === 1 ? "this scope" : "these scopes"}, and full
          functionality needs {missing.length === 1 ? "it" : "them"}:{" "}
          <span className="inline-flex flex-wrap gap-1" data-missing-scope-list="">
            {missing.map((scope) => (
              <Mono key={scope}>{scope}</Mono>
            ))}
          </span>
        </span>
      </p>
      {features.length > 0 ? (
        <p className="text-[0.8125rem] leading-[1.125rem] text-ds-muted" data-missing-features="">
          Until then Archway cannot offer {features.join(", ")}.
        </p>
      ) : null}
      <p className="text-[0.8125rem] leading-[1.125rem] text-ds-muted">
        To grant {missing.length === 1 ? "it" : "them"}, open the app in Shopify admin and approve
        the updated access request.
      </p>
    </div>
  );
}

const count = new Intl.NumberFormat("en-US");

const products = (n: number): string => `${count.format(n)} ${n === 1 ? "product" : "products"}`;

/**
 * Storefront metafield refresh jobs still queued. Nothing once the queue is empty. A job walks the
 * catalog and queues a metafield write per product. The product counts are the newest job's.
 */
function MetafieldRefreshProgress(props: {
  readonly progress: AdminSetupStatus["metafieldSync"]["refreshProgress"];
}) {
  const progress = props.progress;
  if (!progress || progress.pendingJobs <= 0) return null;
  const jobs =
    progress.pendingJobs === 1
      ? "1 refresh job in progress"
      : `${count.format(progress.pendingJobs)} refresh jobs queued`;
  return (
    <p
      role="status"
      data-metafield-refresh=""
      className="text-[0.8125rem] leading-[1.125rem] text-ds-muted"
    >
      {`Refreshing storefront metafields: ${jobs}.`}
      {progress.processedProducts > 0
        ? ` ${products(progress.processedProducts)} queued for metafield sync so far.`
        : ""}
      {progress.failedProducts > 0
        ? ` ${products(progress.failedProducts)} could not be queued.`
        : ""}
    </p>
  );
}

export function HostSummaryCard(props: {
  readonly status: AdminSetupStatus;
  readonly children?: ReactNode;
}) {
  const formatTime = useStoreTime();
  const { setup, session } = useStudio();
  const { role } = useLeadOnly();
  const { host, metafieldSync } = props.status;
  const health = hostHealth(host);
  const badge = CONNECTION_BADGE[health.connection];
  return (
    <div className="grid min-w-0 max-w-4xl items-start gap-5">
      <div className="min-w-0 space-y-4">
        <SectionCard
          title="Connected store"
          description="Where Reviews is installed"
          badge={
            <Badge tone={badge.tone} data-host-connection={health.connection}>
              {badge.label}
            </Badge>
          }
        >
          {health.connection === "needs_reconnect" ? (
            <ReconnectNotice host={host} error={health.error} />
          ) : null}
          <MissingScopesNotice host={host} />
          <dl className="min-w-0 divide-y divide-ds-line">
            <Row label="Platform">
              {platformLabel(host.kind, session.archwayIntegrationsEnabled)}
            </Row>
            <Row label="Store address">{host.shopDomain ?? "Not known"}</Row>
            <Row label="Storefront">{host.storefrontBaseUrl ?? "Not known"}</Row>
            <Row label="Installed">
              <YesNo yes={health.installed} no="No" />
            </Row>
            <Row label="Authorized">
              <YesNo yes={health.authorized && health.error === null} no="Failed" />
            </Row>
            {host.kind === "shopify" ? (
              <Row label="Scopes granted">
                {health.scopesGranted === null ? (
                  "Not reported"
                ) : health.scopesGranted.length === 0 ? (
                  <Badge tone="err">None</Badge>
                ) : (
                  <span className="flex flex-wrap justify-end gap-1" data-host-scopes="">
                    {health.scopesGranted.map((scope) => (
                      <Mono key={scope}>{scope}</Mono>
                    ))}
                  </span>
                )}
              </Row>
            ) : null}
            {host.kind === "shopify" ? (
              <Row label="Metafield sync">
                <Badge tone={metafieldSync.enabled ? "ok" : "warn"}>
                  {metafieldSync.enabled ? "On" : "Off, migration mode"}
                </Badge>
              </Row>
            ) : null}
            {role ? (
              <Row label="Signed in as">
                <RoleBadge role={role} />
              </Row>
            ) : null}
          </dl>
        </SectionCard>
        {host.kind === "shopify" ? <CutoverCard status={props.status} /> : null}
        {props.children}
      </div>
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
        <MetafieldRefreshProgress progress={metafieldSync.refreshProgress} />

        <dl className="divide-y divide-ds-line">
          <Row label="Products synced">
            <span className="tabular-nums">{metafieldSync.syncedProducts}</span>
          </Row>
          <Row label="Waiting for Shopify write">
            <span className="tabular-nums">{metafieldSync.pendingProducts}</span>
          </Row>
          <Row label="Could not sync">
            <span className="tabular-nums">{metafieldSync.failedProducts}</span>
          </Row>
          <Row label="Last synced">
            {metafieldSync.lastSyncedAt ? formatTime(metafieldSync.lastSyncedAt) : "Not known"}
          </Row>
        </dl>
        <Button size="sm" variant="ghost" onClick={setup.reload}>
          Refresh status
        </Button>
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
        <div className="min-w-0 space-y-5">
          <HostSummaryCard status={status}>
            <SetupChecklistCard
              progress={setupProgress(status, confirmedSteps, session.shopifyApiKey)}
              hideSettingsRoutes
              onToggleManual={setStepConfirmed}
              onOpenRoute={(target) => navigate(target.route, { tab: target.tab ?? null })}
            />
            {status.host.kind === "shopify" ? <BackfillCard /> : null}
            <QuickLinksCard status={status} showImport />
          </HostSummaryCard>
        </div>
      )}
    </ResourceView>
  );
}
