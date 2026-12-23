import { Badge, EmptyState, SelectField } from "@archwayai/ui";
import { useId, useState } from "react";
import type {
  CheckoutCroBlockSpec,
  CheckoutCroExperimentConfig,
  ProfileExport,
  StaticCheckoutBlockEntry,
} from "../../../../../src/domain/reviews-profile.ts";
import { formatReviewCount } from "../../../../../src/domain/checkout-cro-spec.ts";
import type { ExperimentLiftReport } from "../../../../../src/domain/cro-stats.ts";
import { CheckoutCroLiftDashboard } from "../../index.tsx";
import { useAction, useResource, useStudio } from "../runtime.tsx";
import { CopyField, Page, PageHeader, ResourceView, RouteTabs, SectionCard } from "../ui.tsx";
import { validateExtensionBaseUrl } from "../../../../../extensions/shared/api-base-url.ts";
import { CHECKOUT_CANONICAL_API_ORIGIN, extensionApiBase } from "../session.ts";
import { useProfileExport } from "./profile-edit.tsx";

export const EXPERIMENTS_KEY = "listExperiments";
export const CHECKOUT_EXTENSION = "archway-checkout-social-proof";

export function experimentLiftKey(experimentId: string): string {
  return `getExperimentLift:${JSON.stringify(experimentId)}`;
}

export const CHECKOUT_SLOT_LABELS: Readonly<Record<string, string>> = {
  before_express_checkout: "Above express checkout",
  after_order_summary: "Below the order summary",
  before_pay_button: "Above the pay button",
  thank_you_after_details: "Thank-you page, after order details",
  order_status_after_details: "Order status page, after order details",
};

export const MAIN_CHECKOUT_SLOTS = [
  "before_express_checkout",
  "after_order_summary",
  "before_pay_button",
] as const;

const STATUS_LABELS: Readonly<Record<CheckoutCroExperimentConfig["status"], string>> = {
  draft: "Draft",
  running: "Running",
  paused: "Paused",
  concluded: "Concluded",
};

export function groupBlocksBySlot(blocks: readonly StaticCheckoutBlockEntry[]): readonly {
  readonly slot: string;
  readonly label: string;
  readonly blocks: readonly StaticCheckoutBlockEntry[];
}[] {
  const slots = [
    ...MAIN_CHECKOUT_SLOTS,
    ...Object.keys(CHECKOUT_SLOT_LABELS).filter(
      (slot) =>
        !(MAIN_CHECKOUT_SLOTS as readonly string[]).includes(slot) &&
        blocks.some((b) => b.slot === slot),
    ),
  ];
  return slots.map((slot) => ({
    slot,
    label: CHECKOUT_SLOT_LABELS[slot] ?? slot,
    blocks: blocks.filter((block) => block.slot === slot).toSorted((a, b) => a.order - b.order),
  }));
}

export function describeBlock(block: CheckoutCroBlockSpec): {
  readonly kind: string;
  readonly detail: string;
} {
  switch (block.type) {
    case "rating_banner":
      return {
        kind: "Rating banner",
        detail: `For example "${block.labelTemplate
          .replaceAll("{score}", "4.8")
          .replaceAll(
            "{count}",
            formatReviewCount(
              Math.max(120, block.minReviewsToShow),
              block.countFormat,
              block.countFloorStep,
            ),
          )}"`,
      };
    case "trust_grid":
      return {
        kind: "Trust grid",
        detail: block.items.map((item) => item.title).join(", ") || "No items",
      };
    case "quote_card":
      return {
        kind: "Review quote",
        detail:
          block.matchMode === "cart_product_first"
            ? "Quotes a review of a product in the cart"
            : "Quotes a top review from the store",
      };
    case "callout_banner":
      return { kind: "Callout", detail: block.title };
    case "control_holdout":
      return {
        kind: "Control holdout",
        detail: "Shows nothing, to measure the effect of the other blocks",
      };
  }
}

export function CheckoutBlocksBySlot(props: {
  readonly blocks: readonly StaticCheckoutBlockEntry[];
}) {
  const groups = groupBlocksBySlot(props.blocks);
  return (
    <div className="grid min-w-0 gap-4 lg:grid-cols-3">
      {groups.map((group) => (
        <SectionCard
          key={group.slot}
          title={group.label}
          badge={
            <Badge tone="neutral">
              {group.blocks.length === 1 ? "1 block" : `${group.blocks.length} blocks`}
            </Badge>
          }
        >
          <div data-checkout-slot={group.slot} className="min-w-0 space-y-2">
            {group.blocks.length === 0 ? (
              <p className="text-sm text-ds-muted">No blocks here yet.</p>
            ) : (
              <ol className="min-w-0 space-y-2">
                {group.blocks.map((entry) => {
                  const info = describeBlock(entry.block);
                  return (
                    <li
                      key={entry.id}
                      data-checkout-block=""
                      className="min-w-0 space-y-1 rounded-ds-sm border border-ds-line bg-ds-subtle px-3 py-2 text-sm"
                    >
                      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                        <span className="font-medium text-ds-foreground">{info.kind}</span>
                        <Badge tone={entry.enabled ? "ok" : "neutral"}>
                          {entry.enabled ? "On" : "Off"}
                        </Badge>
                      </div>
                      <p className="text-ds-muted [overflow-wrap:anywhere]">{info.detail}</p>
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
        </SectionCard>
      ))}
    </div>
  );
}

/**
 * The checkout extension only calls URLs its own validator accepts: HTTPS, no userinfo, query or
 * fragment, and an origin compiled into its build (`allowedOrigins`, else the canonical API
 * origin). The guide shows a URL only when that same validator accepts it, fallback included.
 */
export function CheckoutEditorGuide(props: {
  readonly publicApiUrl: string | null;
  readonly allowedOrigins?: readonly string[];
}) {
  const allowed = props.allowedOrigins ?? [CHECKOUT_CANONICAL_API_ORIGIN];
  const api = extensionApiBase(props.publicApiUrl, allowed);
  const checked = props.publicApiUrl
    ? validateExtensionBaseUrl(props.publicApiUrl, { allowedOrigins: allowed })
    : null;
  const originMismatch =
    checked !== null && !checked.ok && checked.reason.includes("not one the extension accepts");
  return (
    <SectionCard
      title="Shopify Plus checkout editor setup"
      description="Checkout blocks require Shopify Plus. Other plans can use thank-you and order status blocks."
    >
      <ol className="min-w-0 list-decimal space-y-1.5 pl-5 text-sm text-ds-muted">
        <li>Open Shopify Settings, Checkout, then Customize.</li>
        <li>
          Add the <span className="font-mono text-xs break-all">{CHECKOUT_EXTENSION}</span> app
          block to a slot above.
        </li>
        <li>Paste the API base URL into the block settings and save.</li>
      </ol>
      {api.value ? <CopyField label="API base URL" value={api.value} /> : null}
      {!api.value || (checked && !checked.ok) ? (
        <div
          role="alert"
          data-checkout-origin-warning=""
          className="min-w-0 rounded-ds-md border border-ds-warning bg-ds-card p-3 text-sm [overflow-wrap:anywhere]"
        >
          <p className="font-medium text-ds-foreground">API URL not accepted by checkout block</p>
          <p className="mt-0.5 text-xs text-ds-muted">
            {props.publicApiUrl ? (
              <>
                {checked && !checked.ok && !originMismatch ? `${checked.reason} ` : ""}
                Allowed: <span className="font-mono">{allowed.join(", ")}</span>. Current URL (
                <span className="font-mono">{props.publicApiUrl}</span>) is blocked
                {api.value ? "; use the URL above instead." : "."}{" "}
              </>
            ) : (
              <>
                Allowed: <span className="font-mono">{allowed.join(", ")}</span>. No valid HTTPS API
                origin is configured for this block.{" "}
              </>
            )}
            Add a custom origin to <span className="font-mono">allowedOrigins</span> in the
            extension build to use it.
          </p>
        </div>
      ) : null}
    </SectionCard>
  );
}

function BlocksTab() {
  const { session } = useStudio();
  const exported = useProfileExport();
  return (
    <>
      <ResourceView resource={exported} label="checkout blocks">
        {(data: ProfileExport) => (
          <SectionCard
            title="Checkout blocks"
            description="Blocks shown at each checkout step. Edit them in Settings under Config."
          >
            <CheckoutBlocksBySlot blocks={data.profile.checkoutCro.blocks} />
          </SectionCard>
        )}
      </ResourceView>
      <CheckoutEditorGuide
        publicApiUrl={session.publicApiUrl}
        allowedOrigins={session.checkoutAllowedOrigins}
      />
    </>
  );
}

export function BayesianExplainer() {
  return (
    <div
      data-bayesian-note=""
      className="min-w-0 rounded-ds-md border border-ds-line bg-ds-subtle p-3 text-sm text-ds-muted"
    >
      <p className="font-medium text-ds-foreground">How to read the probability</p>
      <p className="mt-1">
        The percentage next to each variant is the chance it beats the control based on orders so
        far. Wait for enough orders before picking a winner.
      </p>
    </div>
  );
}

function ExperimentLift(props: { readonly experimentId: string }) {
  const { client } = useStudio();
  const report = useResource<ExperimentLiftReport>(experimentLiftKey(props.experimentId), () =>
    client.getExperimentLift(props.experimentId),
  );
  const refresh = useAction(() => client.refreshExperimentRollups(), {
    success: (result) => `Rollups refreshed (${result.upsertedRows} rows updated).`,
  });
  return (
    <ResourceView resource={report} label="experiment results">
      {(data) => (
        <CheckoutCroLiftDashboard
          report={data}
          {...(refresh.blocked ? {} : { onRefreshRollups: () => void refresh.run() })}
        />
      )}
    </ResourceView>
  );
}

export function ExperimentSwitcher(props: {
  readonly experiments: readonly CheckoutCroExperimentConfig[];
  readonly value: string;
  readonly onChange: (id: string) => void;
}) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <label htmlFor={id} className="text-[0.8125rem] font-medium text-ds-foreground">
        Experiment
      </label>
      <SelectField
        id={id}
        triggerClassName="sm:max-w-sm"
        options={props.experiments.map((experiment) => ({
          value: experiment.experimentId,
          label: `${experiment.name} (${STATUS_LABELS[experiment.status]})`,
        }))}
        value={props.value}
        onValueChange={props.onChange}
      />
    </div>
  );
}

function ExperimentsPanel(props: { readonly experiments: readonly CheckoutCroExperimentConfig[] }) {
  const { navigate } = useStudio();
  const [selected, setSelected] = useState<string | null>(null);
  const current =
    props.experiments.find((experiment) => experiment.experimentId === selected) ??
    props.experiments[0];
  if (!current)
    return (
      <EmptyState
        className="min-w-0"
        title="No experiments yet"
        description="An experiment shows different checkout blocks to different shoppers and compares what they buy. You add one in the config file of this store."
        primaryLabel="Open config"
        onPrimary={() => navigate("settings", { tab: "config" })}
      />
    );
  return (
    <>
      <SectionCard
        title="Experiments"
        description={`Shown ${(CHECKOUT_SLOT_LABELS[current.slot] ?? current.slot).toLowerCase()}.`}
      >
        <ExperimentSwitcher
          experiments={props.experiments}
          value={current.experimentId}
          onChange={setSelected}
        />
      </SectionCard>
      <ExperimentLift key={current.experimentId} experimentId={current.experimentId} />
      <BayesianExplainer />
    </>
  );
}

function ExperimentsTab() {
  const { client } = useStudio();
  const experiments = useResource<readonly CheckoutCroExperimentConfig[]>(EXPERIMENTS_KEY, () =>
    client.listExperiments(),
  );
  return (
    <ResourceView resource={experiments} label="experiments">
      {(data) => <ExperimentsPanel experiments={data} />}
    </ResourceView>
  );
}

export function CroView() {
  return (
    <Page>
      <PageHeader
        title="Checkout CRO"
        description="Test review blocks at checkout and measure conversion lift."
      />
      <RouteTabs panels={{ experiments: <ExperimentsTab />, blocks: <BlocksTab /> }} />
    </Page>
  );
}
