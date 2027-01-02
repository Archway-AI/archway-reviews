import { ConfirmAction } from "./ConfirmAction.tsx";
import { PageActions } from "@archwayai/ui/frame";
import { variantName } from "./cro/model.ts";
import { DraftGuard } from "../DraftGuard.tsx";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  CardTitle,
  DataTable,
  SidePanel,
  Switch,
} from "@archwayai/ui";
import { GripVertical, Trash2, TriangleAlert } from "lucide-react";
import { type Dispatch, type ReactNode, useReducer, useRef, useState } from "react";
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
import type { CheckoutLiftReport } from "../../../../../src/domain/cro-stats.ts";
import { CheckoutCroLiftDashboard } from "../../index.tsx";
import { useAction, useResource, useStudio } from "../runtime.tsx";
import {
  CopyField,
  Empty,
  Page,
  PageHeader,
  ResourceView,
  RouteTabs,
  SectionCard,
} from "../ui.tsx";
import { PLACEHOLDER_API_ORIGIN, checkExtensionApiUrl, extensionApiBase } from "../session.ts";
import { useProfileExport } from "./profile-edit.tsx";
import { BlockFields } from "./cro/BlockEditor.tsx";
import { type CroDraftAction, croDraftReducer, sameConfig, sortConfig } from "./cro/draft.ts";
import { ExperimentForm } from "./cro/ExperimentForm.tsx";
import { LifecycleActions } from "./cro/Lifecycle.tsx";
import {
  BLOCK_TYPE_LABELS,
  BLOCK_TYPES,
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

export { describeBlock } from "./cro/model.ts";

/**
 * The checkout extension only calls URLs its own validator accepts: HTTPS, no userinfo, query or
 * fragment, and an origin its build pins (`allowedOrigins`), or any public HTTPS address when it
 * pins none. The guide shows a URL only when that same validator accepts it, fallback included.
 */
export function CheckoutEditorGuide(props: {
  readonly publicApiUrl: string | null;
  readonly allowedOrigins?: readonly string[];
}) {
  const allowed = props.allowedOrigins ?? [];
  const api = extensionApiBase(props.publicApiUrl, allowed);
  const checked = props.publicApiUrl ? checkExtensionApiUrl(props.publicApiUrl, allowed) : null;
  const originMismatch =
    checked !== null && !checked.ok && checked.reason.includes("not one the extension accepts");
  const allowedList =
    allowed.length > 0 ? (
      <>
        Allowed: <span className="font-mono">{allowed.join(", ")}</span>.{" "}
      </>
    ) : null;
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
        <li>Paste the Reviews address into the API base URL field and save.</li>
      </ol>
      {api.value ? <CopyField label="Reviews address" value={api.value} mono={false} /> : null}
      {!api.value || (checked && !checked.ok) ? (
        <div
          role="alert"
          data-checkout-origin-warning=""
          className="min-w-0 rounded-ds-md border border-ds-warning bg-ds-card p-3 text-sm [overflow-wrap:anywhere]"
        >
          <p className="font-medium text-ds-foreground">
            {props.publicApiUrl
              ? "API URL not accepted by checkout block"
              : "Public API address not set"}
          </p>
          <p className="mt-0.5 text-xs text-ds-muted">
            {props.publicApiUrl ? (
              <>
                {checked && !checked.ok && !originMismatch ? `${checked.reason} ` : ""}
                {allowedList}Current URL (<span className="font-mono">{props.publicApiUrl}</span>)
                is blocked
                {api.value ? "; use the URL above instead." : "."}{" "}
              </>
            ) : (
              <>
                {allowedList}Set <span className="font-mono">REVIEWS_PUBLIC_API_URL</span> to this
                deployment&apos;s public HTTPS API address, for example{" "}
                <span className="font-mono">{PLACEHOLDER_API_ORIGIN}</span>.{" "}
              </>
            )}
          </p>
          {allowed.length > 0 ? (
            <p className="mt-2 text-[13px] leading-[18px] text-ds-muted">
              Add a custom origin to <span className="font-mono">allowedOrigins</span> in the
              extension build to use it.
            </p>
          ) : null}
        </div>
      ) : null}
    </SectionCard>
  );
}

function BlockRow(props: {
  readonly entry: StaticCheckoutBlockEntry;
  readonly drag: { current: string | null };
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
      onDragOver={(event) => {
        if (props.drag.current) event.preventDefault();
      }}
      onDrop={(event) => {
        const id = props.drag.current;
        if (!id) return;
        event.preventDefault();
        props.drag.current = null;
        dispatch({ type: "placeBlock", id, target: entry.id });
      }}
      data-block-id={entry.id}
      className={`min-w-0 space-y-3 px-4 py-2.5 text-sm ${props.editing ? "bg-ds-subtle" : ""}`}
    >
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <button
          type="button"
          className="self-center cursor-grab text-ds-dim disabled:cursor-default disabled:opacity-50"
          disabled={props.count < 2}
          draggable={props.count > 1}
          aria-label={`Reorder ${name} by dragging or using the up and down arrow keys`}
          title="Drag or use the up and down arrow keys"
          onDragStart={(event) => {
            props.drag.current = entry.id;
            event.dataTransfer.effectAllowed = "move";
            event.dataTransfer.setData("text/plain", name);
          }}
          onDragEnd={() => {
            props.drag.current = null;
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowUp" || event.key === "ArrowDown") {
              event.preventDefault();
              dispatch({
                type: "moveBlock",
                id: entry.id,
                direction: event.key === "ArrowUp" ? "up" : "down",
              });
            }
          }}
        >
          <GripVertical className="size-4" />
        </button>
        <div className="min-w-0 flex-1">
          <p className="font-medium text-ds-foreground">{info.kind}</p>
          <p className="text-[13px] leading-[18px] text-ds-muted [overflow-wrap:anywhere]">
            {entry.block.type === "trust_grid"
              ? `${entry.block.items.length} ${entry.block.items.length === 1 ? "item" : "items"} in ${entry.block.columns === 2 ? "two columns" : "one column"}`
              : info.detail}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {hasFieldErrors(errors) ? <Badge tone="warn">Needs attention</Badge> : null}
          <Switch
            checked={entry.enabled}
            aria-label={`Show ${name} at checkout`}
            onCheckedChange={(enabled) => dispatch({ type: "toggleBlock", id: entry.id, enabled })}
          />
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={props.editing}
            onClick={props.onToggleEdit}
          >
            Edit
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => dispatch({ type: "removeBlock", id: entry.id })}
          >
            <Trash2 className="size-4" />
            <span className="sr-only">Delete</span>
          </Button>
        </div>
      </div>
      {props.editing ? (
        <SidePanel
          title={info.kind}
          onClose={props.onToggleEdit}
          footer={
            <div className="flex gap-2">
              <Button variant="primary" onClick={props.onToggleEdit}>
                Done
              </Button>
              <Button
                variant="ghost"
                onClick={() => dispatch({ type: "removeBlock", id: entry.id })}
              >
                Remove
              </Button>
            </div>
          }
        >
          <div className="mb-4 flex flex-wrap items-center gap-1 text-sm">
            <label className="mr-2 flex items-center gap-2">
              Show at checkout
              <Switch
                checked={entry.enabled}
                onCheckedChange={(enabled) =>
                  dispatch({ type: "toggleBlock", id: entry.id, enabled })
                }
              />
            </label>
            <Button
              size="sm"
              variant="secondary"
              className="px-1.5"
              aria-label={`Move ${name} up`}
              disabled={props.position === 0}
              onClick={() => dispatch({ type: "moveBlock", id: entry.id, direction: "up" })}
            >
              Move up
            </Button>
            <Button
              size="sm"
              variant="secondary"
              className="px-1.5"
              aria-label={`Move ${name} down`}
              disabled={props.position === props.count - 1}
              onClick={() => dispatch({ type: "moveBlock", id: entry.id, direction: "down" })}
            >
              Move down
            </Button>
          </div>
          {entry.block.type === "rating_banner" ? (
            <section
              aria-label="Shopper preview"
              className="mb-5 rounded-ds-md border border-ds-line p-3 text-center text-sm [overflow-wrap:anywhere]"
            >
              <div
                aria-hidden="true"
                className="rounded-ds-sm py-1"
                style={{
                  backgroundColor: errors.backgroundColor ? undefined : entry.block.backgroundColor,
                  color: errors.starColor ? undefined : entry.block.starColor,
                }}
              >
                {entry.block.starStyle === "stars"
                  ? "★★★★★"
                  : [1, 2, 3, 4, 5].map((star) => (
                      <span key={star} className="mx-px inline-block size-5 border">
                        ★
                      </span>
                    ))}
              </div>
              {info.detail}
            </section>
          ) : null}
          {entry.block.type === "callout_banner" ||
          entry.block.type === "quote_card" ||
          entry.block.type === "trust_grid" ? (
            <section
              className="mb-5 space-y-2 border-b border-ds-line pb-4 text-sm [overflow-wrap:anywhere]"
              aria-label="Shopper preview"
            >
              <h3 className="font-medium">Preview</h3>
              {entry.block.type === "callout_banner" ? (
                <div className="rounded-ds-sm border border-ds-line p-3">
                  <strong>{entry.block.title}</strong>
                  <p>{entry.block.body}</p>
                </div>
              ) : entry.block.type === "trust_grid" ? (
                <div
                  className={entry.block.columns === 2 ? "grid grid-cols-2 gap-3" : "grid gap-3"}
                >
                  {entry.block.heading ? (
                    <strong className="col-span-full">{entry.block.heading}</strong>
                  ) : null}
                  {entry.block.items.map((item, i) => (
                    <div key={i}>
                      <strong>{item.title}</strong>
                      <p>{item.subtitle}</p>
                    </div>
                  ))}
                </div>
              ) : (
                <p role="status" className="rounded-ds-md border border-ds-warning p-3 text-left">
                  <TriangleAlert className="inline size-4 text-ds-warning" /> There is no eligible
                  quote. The quote is hidden when no review meets these settings.
                </p>
              )}
            </section>
          ) : null}
          <BlockFields
            block={entry.block}
            errors={errors}
            onChange={(block) => dispatch({ type: "updateBlock", id: entry.id, block })}
          />
        </SidePanel>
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
  const [choosing, setChoosing] = useState(false);
  const drag = useRef<string | null>(null);
  const count = props.blocks.length;
  return (
    <div data-checkout-slot={props.slot}>
      <Card className="min-w-0">
        <CardHeader className="flex-row items-center justify-between gap-2">
          <CardTitle>{props.label}</CardTitle>
          <Button
            size="sm"
            variant="ghost"
            disabled={props.full}
            aria-expanded={choosing}
            onClick={() => setChoosing(!choosing)}
          >
            Add block
          </Button>
        </CardHeader>
        {choosing ? (
          <div className="flex flex-wrap gap-2 px-4 py-3">
            {BLOCK_TYPE_OPTIONS.map(({ value: type, label }) => (
              <Button
                key={type}
                variant="secondary"
                size="sm"
                disabled={props.full}
                onClick={() => {
                  const id = nextId(type.replaceAll("_", "-"), props.allIds);
                  props.dispatch({
                    type: "addBlock",
                    id,
                    slot: props.slot,
                    block: newBlockSpec(type),
                  });
                  props.setEditing(id);
                  setChoosing(false);
                }}
              >
                {label}
              </Button>
            ))}
          </div>
        ) : null}{" "}
        {count === 0 ? (
          <p className="px-4 py-3 text-[13px] leading-[18px] text-ds-dim">No blocks here</p>
        ) : (
          <ol className="min-w-0 divide-y divide-ds-line">
            {props.blocks.map((entry, position) => (
              <BlockRow
                drag={drag}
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
      </Card>
    </div>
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
      {countProblem ? (
        <p role="alert" className="text-sm text-ds-danger">
          {countProblem}
        </p>
      ) : null}
      <div className="grid min-w-0 gap-3">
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
      <CheckoutEditorGuide
        publicApiUrl={session.publicApiUrl}
        allowedOrigins={session.checkoutAllowedOrigins}
      />
    </>
  );
}

function ExperimentLift(props: {
  readonly controls: ReactNode;
  readonly end: ReactNode;
  readonly experiment: CheckoutCroExperimentConfig;
  readonly name: string;
  readonly experimentId: string;
}) {
  const { client } = useStudio();
  const report = useResource<CheckoutLiftReport>(experimentLiftKey(props.experimentId), () =>
    client.getExperimentLift(props.experimentId),
  );
  const refresh = useAction(() => client.refreshExperimentRollups(), {
    success: (result) => `Rollups refreshed (${result.upsertedRows} rows updated).`,
  });
  return (
    <>
      {report.status !== "ready" ? (
        <div className="flex justify-between">
          {props.controls}
          {props.end}
        </div>
      ) : null}
      <ResourceView resource={report} label="experiment results">
        {(data) => (
          <div className="grid min-w-0 grid-cols-1 gap-4">
            <SectionCard title="Result">
              {data.variants
                .filter((v) => v.variantKey !== data.controlVariantKey)
                .map((v) => (
                  <div key={v.variantKey} className="space-y-1 text-sm">
                    {v.sessions &&
                    v.liftVsControl &&
                    data.variants.some(
                      (c) => c.variantKey === data.controlVariantKey && c.sessions > 0,
                    ) ? (
                      <>
                        <p className="font-medium">
                          {variantName(v.variantKey)},{" "}
                          {(v.liftVsControl.bayesianProbToBeatControl * 100).toFixed(1)}% likely
                          better
                        </p>
                        <Badge tone={v.liftVsControl.isStatisticallySignificant ? "ok" : "neutral"}>
                          {v.liftVsControl.isStatisticallySignificant
                            ? "Significant"
                            : "Collecting"}
                        </Badge>
                        <progress
                          className="w-full accent-(--ds-chart-teal) [&::-webkit-progress-value]:bg-(--ds-chart-teal)"
                          aria-label={variantName(v.variantKey)}
                          max={1}
                          value={v.liftVsControl.bayesianProbToBeatControl}
                        />
                      </>
                    ) : (
                      <p>{variantName(v.variantKey)} · Not enough data yet.</p>
                    )}
                  </div>
                ))}
              <p data-bayesian-note="" className="text-[13px] leading-[18px] text-ds-muted">
                The probability estimates how likely each variant is to beat the control based on
                orders so far. Wait for enough orders before picking a winner.
              </p>
              {props.end}
            </SectionCard>
            <ExperimentSummary
              experiment={props.experiment}
              applied
              report={data}
              controls={props.controls}
            />
            <CheckoutCroLiftDashboard
              name={props.name}
              report={data}
              {...(refresh.blocked ? {} : { onRefreshRollups: () => void refresh.run() })}
            />
          </div>
        )}
      </ResourceView>
    </>
  );
}

export function ExperimentSwitcher(props: {
  readonly experiments: readonly CheckoutCroExperimentConfig[];
  readonly value: string;
  readonly onChange?: (id: string) => void;
}) {
  return (
    <DataTable
      label="Experiments"
      rows={props.experiments}
      rowId={(row) => row.experimentId}
      currentId={props.value}
      {...(props.onChange
        ? { onOpen: (row: CheckoutCroExperimentConfig) => props.onChange?.(row.experimentId) }
        : {})}
      rowLabel={(row) => row.name + " (" + STATUS_LABELS[row.status] + ")"}
      columns={[
        {
          id: "name",
          label: "Experiment",
          phone: "primary",
          cell: (row) => <span className="font-medium">{row.name}</span>,
        },
        { id: "slot", label: "Where", phone: "secondary", cell: (row) => slotLabel(row.slot) },
        {
          id: "state",
          label: "Status",
          phone: "state",
          cell: (row) => (
            <Badge tone={row.status === "running" ? "ok" : "idle"}>
              {STATUS_LABELS[row.status]}
            </Badge>
          ),
        },
        // The experiment config carries no exposure count. Sessions and orders live in the lift report.
        {
          id: "best",
          label: "Best so far",
          phone: "value",
          cell: (row) => (row.winnerVariantKey ? variantName(row.winnerVariantKey) : "—"),
        },
      ]}
    />
  );
}

function variantShows(variant: CheckoutCroExperimentConfig["variants"][number]): string {
  if (variant.isHoldout) return "Shows nothing, to compare";
  return (
    variant.blocks
      .map((b) => describeBlock(b.block).detail || describeBlock(b.block).kind)
      .join(", ") || "No block chosen"
  );
}

function ExperimentSummary(props: {
  readonly experiment: CheckoutCroExperimentConfig;
  readonly applied: boolean;
  readonly controls?: ReactNode;
  readonly report?: CheckoutLiftReport;
}) {
  const { experiment } = props;
  return (
    <div data-experiment-summary="" className="min-w-0 space-y-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="font-medium text-ds-foreground">{experiment.name}</span>
        <Badge tone={experiment.status === "running" ? "ok" : "idle"}>
          {STATUS_LABELS[experiment.status]}
        </Badge>
        {props.applied ? null : <Badge tone="warn">Not applied yet</Badge>}
        <div className="ml-auto">{props.controls}</div>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm [&_td:not(:first-child)]:whitespace-nowrap [&_td:not(:first-child)]:pl-2 [&_th]:whitespace-nowrap [&_th]:pl-2">
          <thead className="text-xs text-ds-dim [&_th]:font-normal">
            <tr>
              <th>Variant</th>
              <th className="text-right">Share</th>
              <th className="text-right">Sessions</th>
              <th className="text-right">Orders</th>
              <th className="text-right">Order rate</th>
            </tr>
          </thead>
          <tbody>
            {experiment.variants.map((variant) => (
              <tr
                key={variant.variantKey}
                data-variant-row={variant.variantKey}
                className="border-t border-ds-line"
              >
                <td className="py-2">
                  <span>{variantName(variant.variantKey)}</span>{" "}
                  {experiment.winnerVariantKey === variant.variantKey ? (
                    <Badge tone="ok">Winner</Badge>
                  ) : null}
                  {variantShows(variant) !== variantName(variant.variantKey) ? (
                    <div className="text-[0.8125rem] text-ds-muted">{variantShows(variant)}</div>
                  ) : null}
                </td>
                <td className="text-right tabular-nums">{variant.weight}%</td>
                {(() => {
                  const row = props.report?.variants.find(
                    (v) => v.variantKey === variant.variantKey,
                  );
                  return (
                    <>
                      <td className="text-right">
                        {row?.sessions?.toLocaleString("en-US") ?? "—"}
                      </td>
                      <td className="text-right">{row?.orders ?? "—"}</td>
                      <td className="text-right">
                        {row?.sessions ? (100 * row.completionRate).toFixed(1) + "%" : "—"}
                      </td>
                    </>
                  );
                })()}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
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
  const [formVersion, setFormVersion] = useState(0);
  const startNew = () => {
    setFormVersion((version) => version + 1);
    setForm({ experiment: newExperiment(ids), isNew: true });
  };
  const newButton = form ? (
    <ConfirmAction
      label="New experiment"
      title="Start a new experiment?"
      description="Unsaved edits in this form will be lost."
      confirmLabel="Start new experiment"
      confirmVariant="primary"
      disabled={false}
      onConfirm={startNew}
    />
  ) : (
    <Button size="sm" variant="ink" onClick={startNew}>
      New experiment
    </Button>
  );
  if (form)
    return (
      <>
        <PageActions>{newButton}</PageActions>
        {draft.experiments.length ? (
          <ExperimentSwitcher
            experiments={draft.experiments}
            value={form.experiment.experimentId}
          />
        ) : null}
        <ExperimentForm
          key={formVersion}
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
      </>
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
      <PageActions>{newButton}</PageActions>{" "}
      <ExperimentSwitcher
        experiments={draft.experiments}
        value={current.experimentId}
        onChange={setSelected}
      />
      <div className="min-w-0 space-y-3 rounded-ds-md border border-ds-line bg-ds-card p-4">
        {live && live.status !== "draft" ? (
          <LifecycleActions
            key={live.experimentId}
            exported={exported}
            experimentId={live.experimentId}
            locked={props.dirty}
            layout={(controls, end) => (
              <ExperimentLift
                controls={controls}
                end={end}
                experiment={live}
                name={live.name}
                key={live.experimentId}
                experimentId={live.experimentId}
              />
            )}
          />
        ) : (
          <ExperimentSummary experiment={current} applied={live !== undefined} />
        )}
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
              <Trash2 className="size-4" />
              <span className="sr-only">Delete</span>
            </Button>
          </div>
        ) : null}
        {!live || live.status === "draft" ? (
          <LifecycleActions
            key={current.experimentId}
            exported={exported}
            experimentId={current.experimentId}
            locked={props.dirty}
          />
        ) : null}
      </div>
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
      <DraftGuard
        dirty={dirty}
        discard={() => dispatch({ type: "reset", config: sortConfig(live) })}
      />
      <RouteTabs
        notice={
          <DraftReview
            exported={props.exported}
            draft={draft}
            onDiscard={() => dispatch({ type: "reset", config: sortConfig(live) })}
          />
        }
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
      <PageHeader title="Checkout" />
      <ResourceView resource={exported} label="checkout settings">
        {(data) => <CroEditor key={data.version} exported={data} />}
      </ResourceView>
    </Page>
  );
}
