import { Badge, Button, Switch } from "@archwayai/ui";
import { ArrowDown, ArrowUp } from "lucide-react";
import { type Dispatch, useId, useReducer, useState } from "react";
import {
  CHECKOUT_BLOCK_SLOTS,
  MAX_STATIC_CHECKOUT_BLOCKS,
} from "../../../../../src/domain/checkout-cro-spec.ts";
import type {
  CheckoutBlockSlot,
  CheckoutCroConfig,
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
import { BlockFields, SelectField } from "./cro/BlockEditor.tsx";
import { type CroDraftAction, croDraftReducer, sameConfig, sortConfig } from "./cro/draft.ts";
import { ExperimentForm } from "./cro/ExperimentForm.tsx";
import { LifecycleActions } from "./cro/Lifecycle.tsx";
import {
  BLOCK_TYPE_LABELS,
  BLOCK_TYPES,
  type BlockType,
  describeBlock,
  newBlockSpec,
  newExperiment,
  nextId,
  slotLabel,
  STATUS_LABELS,
} from "./cro/model.ts";
import { DraftReview } from "./cro/PlanReview.tsx";
import { blockCountProblem, blockErrors, hasFieldErrors } from "./cro/validate.ts";

export const CHECKOUT_EXTENSION = "archway-checkout-social-proof";

export function experimentLiftKey(experimentId: string): string {
  return `getExperimentLift:${JSON.stringify(experimentId)}`;
}

export function groupBlocksBySlot(blocks: readonly StaticCheckoutBlockEntry[]): readonly {
  readonly slot: CheckoutBlockSlot;
  readonly label: string;
  readonly blocks: readonly StaticCheckoutBlockEntry[];
}[] {
  return CHECKOUT_BLOCK_SLOTS.map((slot) => ({
    slot,
    label: slotLabel(slot),
    blocks: blocks.filter((block) => block.slot === slot).toSorted((a, b) => a.order - b.order),
  }));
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

function BlockRow(props: {
  readonly entry: StaticCheckoutBlockEntry;
  readonly position: number;
  readonly count: number;
  readonly editing: boolean;
  readonly onToggleEdit: () => void;
  readonly dispatch: Dispatch<CroDraftAction>;
}) {
  const { entry, dispatch } = props;
  const info = describeBlock(entry.block);
  const errors = blockErrors(entry.block);
  const name = info.kind.toLowerCase();
  return (
    <li
      data-checkout-block=""
      data-block-id={entry.id}
      className="min-w-0 space-y-3 rounded-ds-sm border border-ds-line bg-ds-subtle px-3 py-2 text-sm"
    >
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-medium text-ds-foreground">{info.kind}</p>
          <p className="text-ds-muted [overflow-wrap:anywhere]">{info.detail}</p>
        </div>
        <div className="flex items-center gap-2">
          {hasFieldErrors(errors) ? <Badge tone="warn">Needs attention</Badge> : null}
          <Switch
            checked={entry.enabled}
            aria-label={`Show ${name} at checkout`}
            onCheckedChange={(enabled) => dispatch({ type: "toggleBlock", id: entry.id, enabled })}
          />
        </div>
      </div>
      <div className="flex min-w-0 flex-wrap gap-1">
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Move ${name} up`}
          disabled={props.position === 0}
          onClick={() => dispatch({ type: "moveBlock", id: entry.id, direction: "up" })}
        >
          <ArrowUp aria-hidden="true" className="size-3.5" />
        </Button>
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Move ${name} down`}
          disabled={props.position === props.count - 1}
          onClick={() => dispatch({ type: "moveBlock", id: entry.id, direction: "down" })}
        >
          <ArrowDown aria-hidden="true" className="size-3.5" />
        </Button>
        <Button
          size="sm"
          variant="secondary"
          aria-expanded={props.editing}
          onClick={props.onToggleEdit}
        >
          {props.editing ? "Done" : "Edit"}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => dispatch({ type: "removeBlock", id: entry.id })}
        >
          Delete
        </Button>
      </div>
      {props.editing ? (
        <BlockFields
          block={entry.block}
          errors={errors}
          onChange={(block) => dispatch({ type: "updateBlock", id: entry.id, block })}
        />
      ) : null}
    </li>
  );
}

const BLOCK_TYPE_OPTIONS = BLOCK_TYPES.map((type) => ({
  value: type,
  label: BLOCK_TYPE_LABELS[type],
}));

function SlotGroup(props: {
  readonly slot: CheckoutBlockSlot;
  readonly label: string;
  readonly blocks: readonly StaticCheckoutBlockEntry[];
  readonly allIds: readonly string[];
  readonly full: boolean;
  readonly editing: string | null;
  readonly setEditing: (id: string | null) => void;
  readonly dispatch: Dispatch<CroDraftAction>;
}) {
  const [type, setType] = useState<BlockType>("trust_grid");
  const count = props.blocks.length;
  return (
    <SectionCard
      title={props.label}
      badge={<Badge tone="neutral">{count === 1 ? "1 block" : `${count} blocks`}</Badge>}
    >
      <div data-checkout-slot={props.slot} className="min-w-0 space-y-3">
        {count === 0 ? (
          <p className="text-sm text-ds-muted">No blocks here yet.</p>
        ) : (
          <ol className="min-w-0 space-y-2">
            {props.blocks.map((entry, position) => (
              <BlockRow
                key={entry.id}
                entry={entry}
                position={position}
                count={count}
                editing={props.editing === entry.id}
                onToggleEdit={() => props.setEditing(props.editing === entry.id ? null : entry.id)}
                dispatch={props.dispatch}
              />
            ))}
          </ol>
        )}
        <div className="flex min-w-0 flex-wrap items-end gap-2">
          <div className="min-w-0 sm:w-56">
            <SelectField
              label="New block"
              value={type}
              options={BLOCK_TYPE_OPTIONS}
              onChange={setType}
            />
          </div>
          <Button
            size="sm"
            variant="secondary"
            disabled={props.full}
            onClick={() => {
              const id = nextId(type.replaceAll("_", "-"), props.allIds);
              props.dispatch({ type: "addBlock", id, slot: props.slot, block: newBlockSpec(type) });
              props.setEditing(id);
            }}
          >
            Add block
          </Button>
        </div>
      </div>
    </SectionCard>
  );
}

function BlocksTab(props: {
  readonly draft: CheckoutCroConfig;
  readonly dispatch: Dispatch<CroDraftAction>;
}) {
  const { session } = useStudio();
  const [editing, setEditing] = useState<string | null>(null);
  const countProblem = blockCountProblem(props.draft);
  const allIds = props.draft.blocks.map((b) => b.id);
  return (
    <>
      <SectionCard
        title="Checkout blocks"
        description="Blocks shown at each checkout step. Edits stay unsaved until you review and apply them."
      >
        {countProblem ? (
          <p role="alert" className="text-sm text-ds-danger">
            {countProblem}
          </p>
        ) : null}
        <div className="grid min-w-0 gap-4 lg:grid-cols-2">
          {groupBlocksBySlot(props.draft.blocks).map((group) => (
            <SlotGroup
              key={group.slot}
              slot={group.slot}
              label={group.label}
              blocks={group.blocks}
              allIds={allIds}
              full={props.draft.blocks.length >= MAX_STATIC_CHECKOUT_BLOCKS}
              editing={editing}
              setEditing={setEditing}
              dispatch={props.dispatch}
            />
          ))}
        </div>
      </SectionCard>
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

function variantShows(variant: CheckoutCroExperimentConfig["variants"][number]): string {
  if (variant.isHoldout) return "Nothing (holdout)";
  return variant.blocks.map((b) => describeBlock(b.block).kind).join(", ") || "No block chosen";
}

function ExperimentSummary(props: {
  readonly experiment: CheckoutCroExperimentConfig;
  readonly applied: boolean;
}) {
  const { experiment } = props;
  return (
    <div data-experiment-summary="" className="min-w-0 space-y-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="font-medium text-ds-foreground">{experiment.name}</span>
        <Badge tone={experiment.status === "running" ? "ok" : "neutral"}>
          {STATUS_LABELS[experiment.status]}
        </Badge>
        {props.applied ? null : <Badge tone="warn">Not applied yet</Badge>}
      </div>
      <ul className="min-w-0 space-y-1.5 text-sm">
        {experiment.variants.map((variant) => (
          <li
            key={variant.variantKey}
            data-variant-row={variant.variantKey}
            className="flex min-w-0 flex-wrap items-center gap-2 rounded-ds-sm border border-ds-line bg-ds-card px-3 py-2"
          >
            <span className="font-mono text-xs">{variant.variantKey}</span>
            <span className="text-ds-muted tabular-nums">{variant.weight}%</span>
            <span className="min-w-0 text-ds-muted">{variantShows(variant)}</span>
            {experiment.winnerVariantKey === variant.variantKey ? (
              <Badge tone="ok">Winner</Badge>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ExperimentsTab(props: {
  readonly exported: ProfileExport;
  readonly draft: CheckoutCroConfig;
  readonly dirty: boolean;
  readonly dispatch: Dispatch<CroDraftAction>;
}) {
  const { exported, draft, dispatch } = props;
  const [selected, setSelected] = useState<string | null>(null);
  const [form, setForm] = useState<{
    readonly experiment: CheckoutCroExperimentConfig;
    readonly isNew: boolean;
  } | null>(null);
  const ids = draft.experiments.map((e) => e.experimentId);
  if (form)
    return (
      <ExperimentForm
        initial={form.experiment}
        isNew={form.isNew}
        blocks={draft.blocks}
        takenIds={ids.filter((id) => form.isNew || id !== form.experiment.experimentId)}
        onSave={(experiment) => {
          dispatch({
            type: "upsertExperiment",
            experiment,
            ...(form.isNew ? {} : { replaces: form.experiment.experimentId }),
          });
          setSelected(experiment.experimentId);
          setForm(null);
        }}
        onCancel={() => setForm(null)}
      />
    );
  const newButton = (
    <Button
      size="sm"
      variant="primary"
      onClick={() => setForm({ experiment: newExperiment(ids), isNew: true })}
    >
      New experiment
    </Button>
  );
  const current =
    draft.experiments.find((experiment) => experiment.experimentId === selected) ??
    draft.experiments[0];
  if (!current)
    return (
      <>
        <Empty
          title="No experiments yet"
          description="Experiments split shoppers between checkout blocks and measure which one brings more orders."
        />
        <div>{newButton}</div>
      </>
    );
  const live = exported.profile.checkoutCro.experiments.find(
    (experiment) => experiment.experimentId === current.experimentId,
  );
  return (
    <>
      <SectionCard
        title="Experiments"
        description={`Shown ${slotLabel(current.slot).toLowerCase()}.`}
        actions={newButton}
      >
        <ExperimentSwitcher
          experiments={draft.experiments}
          value={current.experimentId}
          onChange={setSelected}
        />
        <ExperimentSummary experiment={current} applied={live !== undefined} />
        {current.status === "draft" ? (
          <div className="flex min-w-0 flex-wrap gap-2">
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setForm({ experiment: current, isNew: false })}
            >
              Edit
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() =>
                dispatch({ type: "removeExperiment", experimentId: current.experimentId })
              }
            >
              Delete
            </Button>
          </div>
        ) : null}
        <LifecycleActions
          key={current.experimentId}
          exported={exported}
          experimentId={current.experimentId}
          locked={props.dirty}
        />
      </SectionCard>
      {live && live.status !== "draft" ? (
        <>
          <ExperimentLift key={live.experimentId} experimentId={live.experimentId} />
          <BayesianExplainer />
        </>
      ) : null}
    </>
  );
}

/** Holds the one draft both tabs edit. It remounts on a new profile version, so it starts fresh. */
function CroEditor(props: { readonly exported: ProfileExport }) {
  const live = props.exported.profile.checkoutCro;
  const [draft, dispatch] = useReducer(croDraftReducer, live, sortConfig);
  const dirty = !sameConfig(draft, live);
  return (
    <>
      <DraftReview
        exported={props.exported}
        draft={draft}
        onDiscard={() => dispatch({ type: "reset", config: sortConfig(live) })}
      />
      <RouteTabs
        panels={{
          experiments: (
            <ExperimentsTab
              exported={props.exported}
              draft={draft}
              dirty={dirty}
              dispatch={dispatch}
            />
          ),
          blocks: <BlocksTab draft={draft} dispatch={dispatch} />,
        }}
      />
    </>
  );
}

export function CroView() {
  const exported = useProfileExport();
  return (
    <Page>
      <PageHeader
        title="Checkout CRO"
        description="Test review blocks at checkout and measure conversion lift."
      />
      <ResourceView resource={exported} label="checkout settings">
        {(data) => <CroEditor key={data.version} exported={data} />}
      </ResourceView>
    </Page>
  );
}
