import { Badge } from "@archwayai/ui";
import { useId, useState } from "react";
import type {
  CheckoutCroBlockSpec,
  CheckoutCroExperimentConfig,
  ProfileExport,
  StaticCheckoutBlockEntry,
} from "../../../../../src/domain/reviews-profile.ts";
import type { ExperimentLiftReport } from "../../../../../src/domain/cro-stats.ts";
import { CheckoutCroLiftDashboard } from "../../index.tsx";
import { useAction, useResource, useStudio } from "../runtime.tsx";
import {
  CopyField,
  Empty,
  inputClass,
  Page,
  PageHeader,
  ResourceView,
  RouteTabs,
  SectionCard,
} from "../ui.tsx";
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
      return { kind: "Rating banner", detail: block.labelTemplate };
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
  return (
    <SectionCard
      title="Shopify Plus checkout editor setup"
      description="Checkout blocks need Shopify Plus. Other plans can use the thank-you and order status blocks."
    >
      <ol className="min-w-0 list-decimal space-y-1.5 pl-5 text-sm text-ds-muted">
        <li>In Shopify, open Settings, then Checkout, then Customize.</li>
        <li>
          Choose Add app block and pick{" "}
          <span className="font-mono text-xs break-all">{CHECKOUT_EXTENSION}</span>.
        </li>
        <li>
          Place it in a slot above, then paste the API base URL below into the block settings.
        </li>
        <li>Save and open a test checkout to see the block.</li>
      </ol>
      {api.value ? <CopyField label="API base URL" value={api.value} /> : null}
      {!api.value || (checked && !checked.ok) ? (
        <div
          role="alert"
          data-checkout-origin-warning=""
          className="min-w-0 rounded-ds-md border border-ds-warning bg-ds-card p-3 text-sm [overflow-wrap:anywhere]"
        >
          <p className="font-medium text-ds-foreground">
            Your API URL isn't one the checkout extension accepts
          </p>
          <p className="mt-0.5 text-xs text-ds-muted">
            {props.publicApiUrl ? (
              <>
                Your public API URL <span className="font-mono">{props.publicApiUrl}</span> cannot
                be used. {checked && !checked.ok ? checked.reason : ""}
              </>
            ) : (
              "No API URL is set that the extension can use."
            )}{" "}
            The shipped checkout extension only calls{" "}
            <span className="font-mono">{allowed.join(", ")}</span>, over HTTPS, with no username,
            query string or fragment.{" "}
            {api.value
              ? "Paste the URL above. "
              : "None of those origins is usable, so there is no URL to paste. "}
            To use a custom origin, deploy an extension build whose{" "}
            <span className="font-mono">allowedOrigins</span> lists it; otherwise the block stays
            empty.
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
            description="What shoppers see at each point in checkout. To change blocks, edit your config in Settings, then Advanced config."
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
        The percentage next to each variant is the chance it beats the control, based on the orders
        seen so far. A high number means strong evidence. A middling number means we are still
        collecting data. It is a probability, not a promise, so wait for it to settle before you
        pick a winner.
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
      <select
        id={id}
        className={`${inputClass} sm:max-w-sm`}
        value={props.value}
        onChange={(event) => props.onChange(event.currentTarget.value)}
      >
        {props.experiments.map((experiment) => (
          <option key={experiment.experimentId} value={experiment.experimentId}>
            {experiment.name} ({STATUS_LABELS[experiment.status]})
          </option>
        ))}
      </select>
    </div>
  );
}

function ExperimentsPanel(props: { readonly experiments: readonly CheckoutCroExperimentConfig[] }) {
  const [selected, setSelected] = useState<string | null>(null);
  const current =
    props.experiments.find((experiment) => experiment.experimentId === selected) ??
    props.experiments[0];
  if (!current)
    return (
      <Empty
        title="No experiments yet"
        description="Experiments compare checkout blocks against a control. Add one in your config, and its results appear here."
      />
    );
  return (
    <>
      <SectionCard
        title="Experiments"
        description={`Where it runs: ${CHECKOUT_SLOT_LABELS[current.slot] ?? current.slot}.`}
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
        description="Test social proof at checkout and see what it does to orders."
      />
      <RouteTabs panels={{ experiments: <ExperimentsTab />, blocks: <BlocksTab /> }} />
    </Page>
  );
}
