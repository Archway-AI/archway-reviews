import { ProductPicker } from "../reviews/ProductPicker.tsx";
import { PageActions } from "@archwayai/ui/frame";
import { TriangleAlert } from "lucide-react";
import { Disclosure, Checkbox, RadioGroup } from "@archwayai/ui";
import { catalogName, useCatalogProducts } from "./products.ts";
import { ConfirmAction } from "../ConfirmAction.tsx";
import { SidePanel, DataTable } from "@archwayai/ui";
import { Badge, Button } from "@archwayai/ui";
import { type ReactNode, useState } from "react";
import {
  MAX_RECIPIENTS_PER_BATCH,
  parseRecipientCsv,
  validateRecipientBatch,
  samplingDisclosureProblem,
  type CampaignAction,
  type CampaignStatus,
  type RecipientStatus,
} from "../../../../../../src/domain/sampling.ts";
import { FREE_PRODUCT_DISCLOSURE_TEXT } from "../../../../../../src/domain/incentive-disclosure.ts";
import type { AdminSamplingCampaign, AdminSamplingRecipient } from "../../../client.ts";
import { describeError, useAction, useResource, useStudio } from "../../runtime.tsx";
import { Empty, Field, ResourceView, SectionCard, inputClass, useStoreTime } from "../../ui.tsx";
import {
  DisclosurePreview,
  MATERIAL_CONNECTION_NOTE,
  SAMPLING_DISCLOSURE_PRESETS,
  type SamplingDisclosurePreset,
} from "../disclosure-presets.tsx";

export const SAMPLING_RESOURCE_KEYS = {
  campaigns: "listSamplingCampaigns",
  recipients: "listSamplingRecipients",
} as const;

const STATUS_TONE: Readonly<Record<CampaignStatus, "ok" | "neutral" | "warn">> = {
  draft: "neutral",
  active: "ok",
  completed: "neutral",
  cancelled: "warn",
};

const RECIPIENT_LABEL: Readonly<Record<RecipientStatus, string>> = {
  enrolled: "Enrolled",
  shipped: "Shipped",
  invited: "Invited",
  submitted: "Reviewed",
  opted_out: "Opted out",
};

const DISCLOSURE_PROBLEM_COPY: Readonly<Record<string, string>> = {
  length: "The disclosure must be between 8 and 240 characters.",
  markup: "The disclosure must be plain text, with no markup or control characters.",
  rating_gated: "The disclosure must not tie anything to a positive rating or a filtered review.",
  not_neutral:
    "The disclosure must not ask for, or promise anything for, a positive or filtered review.",
  missing_free_product: "The disclosure must say the reviewer received the product free.",
};

/** The merchant-facing sentence for a disclosure lint result, or null when the text is fine. */
export function disclosureProblemCopy(text: string): string | null {
  const problem = samplingDisclosureProblem(text);
  if (problem === null) return null;
  return DISCLOSURE_PROBLEM_COPY[problem] ?? "The disclosure text is not acceptable.";
}

function InlineError(props: { readonly error: unknown }) {
  if (!props.error) return null;
  const copy = describeError(props.error);
  return (
    <p role="alert" className="text-sm text-ds-danger">
      {copy.title}. {copy.description}
    </p>
  );
}

function ButtonRow(props: { readonly children: ReactNode }) {
  return <div className="flex min-w-0 flex-wrap items-center gap-2">{props.children}</div>;
}

function percent(rate: number | null): string {
  return rate === null ? "-" : `${Math.round(rate * 100)}%`;
}

function CreateCampaignForm(props: {
  readonly onCreated: () => void;
  readonly cancel: () => void;
}) {
  const { client } = useStudio();
  const [name, setName] = useState("");
  const catalog = useCatalogProducts();
  const [products, setProducts] = useState("");
  const [delay, setDelay] = useState("7");
  const [preset, setPreset] = useState<SamplingDisclosurePreset | "custom">("standard");
  const [customText, setCustomText] = useState<string>(FREE_PRODUCT_DISCLOSURE_TEXT);
  const disclosure =
    SAMPLING_DISCLOSURE_PRESETS.find(({ id }) => id === preset)?.text ?? customText;
  const create = useAction(client.createSamplingCampaign.bind(client), {
    success: "Sampling campaign created",
    onSuccess: () => {
      setName("");
      setProducts("");
      props.onCreated();
    },
  });
  const productIds = products
    .split(/[\s,]+/)
    .map((id) => id.trim())
    .filter((id) => id !== "");
  const disclosureError = disclosureProblemCopy(disclosure);
  const delayDays = Number(delay);
  const valid =
    name.trim() !== "" &&
    productIds.length > 0 &&
    disclosureError === null &&
    Number.isInteger(delayDays);
  return (
    <SidePanel
      title="New campaign"
      onClose={() => {
        if (!create.pending) props.cancel();
      }}
      footer={
        <ButtonRow>
          <Button
            variant="primary"
            type="submit"
            form="new-campaign"
            disabled={!valid || create.disabled}
          >
            Create campaign
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={create.pending}
            onClick={props.cancel}
          >
            Cancel
          </Button>
        </ButtonRow>
      }
    >
      <form
        id="new-campaign"
        className="min-w-0 space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!valid) return;
          void create.run({
            name: name.trim(),
            productIds,
            disclosureText: disclosure,
            inviteDelayDays: delayDays,
          });
        }}
      >
        <Field label="Name">
          {(id) => (
            <input
              id={id}
              className={inputClass}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          )}
        </Field>
        <Field label="Products">
          {(id) => (
            <ProductPicker
              id={id}
              placeholder="Add product"
              pageReviews={[]}
              value={null}
              onChange={(p) => {
                if (p && !productIds.includes(p.id)) setProducts([...productIds, p.id].join("\n"));
              }}
            />
          )}
        </Field>
        {productIds.map((p, index) => (
          <div key={index} className="flex items-center justify-between">
            {catalogName(catalog, p) ?? p}
            <Button
              type="button"
              variant="ghost"
              onClick={() => setProducts(productIds.filter((_, i) => index !== i).join("\n"))}
            >
              Remove
            </Button>
          </div>
        ))}
        <details>
          <summary>For developers</summary>
          <Field label="Product IDs" hint="Enter product IDs, one per line or separated by commas.">
            {(id) => (
              <textarea
                id={id}
                rows={3}
                className={inputClass}
                value={products}
                onChange={(e) => setProducts(e.target.value)}
              />
            )}
          </Field>
        </details>
        <Field label="Days after sending before we ask" hint="0 to 60 days.">
          {(id) => (
            <input
              id={id}
              type="number"
              min={0}
              max={60}
              className={inputClass}
              value={delay}
              onChange={(e) => setDelay(e.target.value)}
            />
          )}
        </Field>
        <RadioGroup
          name="sampling-disclosure"
          legend="Free-product disclosure"
          options={[
            ...SAMPLING_DISCLOSURE_PRESETS.map(({ id, label }) => ({ value: id, label })),
            { value: "custom", label: "Custom" },
          ]}
          value={preset}
          onValueChange={(value) =>
            setPreset(SAMPLING_DISCLOSURE_PRESETS.find(({ id }) => id === value)?.id ?? "custom")
          }
        />
        {preset === "custom" ? (
          <Field
            label="Disclosure text"
            error={disclosureError}
            hint="Say the product was free. No rating is required and reviews are never filtered by rating."
          >
            {(id) => (
              <textarea
                id={id}
                rows={3}
                className={inputClass}
                value={customText}
                onChange={(e) => setCustomText(e.target.value)}
              />
            )}
          </Field>
        ) : null}
        <DisclosurePreview title="Invitation email and sample form" text={disclosure} />
        <DisclosurePreview
          title="Badge on every review from this campaign"
          text={FREE_PRODUCT_DISCLOSURE_TEXT}
        />
        <p className="text-xs text-ds-muted">{MATERIAL_CONNECTION_NOTE}</p>
        <InlineError error={create.error} />
      </form>
    </SidePanel>
  );
}

const ACTIONS_BY_STATUS: Readonly<
  Record<CampaignStatus, readonly (readonly [CampaignAction, string])[]>
> = {
  draft: [
    ["activate", "Activate"],
    ["cancel", "Cancel"],
  ],
  active: [
    ["complete", "Complete campaign"],
    ["cancel", "Cancel"],
  ],
  completed: [],
  cancelled: [],
};

function recipientLabel(person: AdminSamplingRecipient, index: number) {
  if ("name" in person && typeof person.name === "string" && person.name.trim()) return person.name;
  if ("email" in person && typeof person.email === "string" && person.email.trim())
    return person.email;
  return "Person " + (index + 1);
}
function RosterPanel(props: {
  readonly children: React.ReactNode;
  readonly cancel: React.ReactNode;
  readonly products: ReturnType<typeof useCatalogProducts>;
  readonly campaign: AdminSamplingCampaign;
  readonly onChange: () => void;
}) {
  const { client } = useStudio();
  const time = useStoreTime();
  const { campaign } = props;
  const roster = useResource(`${SAMPLING_RESOURCE_KEYS.recipients}:${campaign.id}`, () =>
    client.listSamplingRecipients(campaign.id),
  );
  const [adding, setAdding] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [paste, setPaste] = useState("");
  const [summary, setSummary] = useState<{ added: number; skipped: number } | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const refresh = () => {
    roster.reload();
    props.onChange();
  };
  const enroll = useAction(client.enrollSamplingRecipients.bind(client), {
    onSuccess: (result) => {
      const skipped = result.duplicates + result.duplicatesInBatch;
      setSummary({ added: result.enrolled, skipped });
      setPaste("");

      refresh();
    },
  });
  const ship = useAction(client.markSamplingShipped.bind(client), {
    success: "Marked as shipped",
    onSuccess: () => {
      setSelected(new Set());
      refresh();
    },
  });
  const optOut = useAction(client.optOutSamplingRecipient.bind(client), {
    success: "Recipient removed from invitations",
    onSuccess: refresh,
  });
  const rows = parseRecipientCsv(paste);
  const tooMany = rows.length > MAX_RECIPIENTS_PER_BATCH;
  const checked = validateRecipientBatch(rows, campaign.productIds);
  const problem =
    !checked.ok && checked.error.index !== undefined
      ? "Person " +
        (checked.error.index + 1) +
        ": " +
        (checked.error.field === "productId"
          ? "Choose a product in this campaign."
          : checked.error.field === "email"
            ? "Check the email address."
            : "Check the order reference.")
      : null;
  const open = campaign.status === "draft" || campaign.status === "active";
  const toggle = (id: string) =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  return (
    <SectionCard
      title={campaign.name}
      badge={
        <Badge tone={STATUS_TONE[campaign.status]}>
          {campaign.status.charAt(0).toUpperCase() + campaign.status.slice(1)}
        </Badge>
      }
      actions={
        open ? (
          <Button
            variant="secondary"
            onClick={() => {
              setSummary(null);
              setAdding(true);
            }}
          >
            Add people
          </Button>
        ) : null
      }
    >
      <p className="text-[13px] leading-[18px] text-ds-muted">
        {campaign.disclosureText}
        <span className="block">No particular rating is required.</span>
      </p>
      {adding ? (
        <SidePanel
          title="Add people"
          onClose={() => {
            if (!enroll.pending) setAdding(false);
          }}
          footer={
            <ButtonRow>
              <Button
                variant="primary"
                disabled={!checked.ok || tooMany || enroll.disabled}
                onClick={() => void enroll.run(campaign.id, rows)}
              >
                {rows.length === 0
                  ? "Add people"
                  : rows.length === 1
                    ? "Add 1 recipient"
                    : "Add " + rows.length + " recipients"}
              </Button>
              <Button
                variant="secondary"
                disabled={enroll.pending}
                onClick={() => setAdding(false)}
              >
                Cancel
              </Button>
            </ButtonRow>
          }
        >
          <p className="mb-3 text-sm">
            {campaign.name} · Every review is labelled as received free. No rating is required.
          </p>
          {summary ? (
            <p role="status" className="mb-3 rounded-ds-md border border-ds-line p-3 text-sm">
              {summary.skipped ? (
                <TriangleAlert className="mr-2 inline size-4 text-ds-danger" />
              ) : null}
              <strong>
                {summary.added} added
                {summary.skipped ? ", " + summary.skipped + " could not be added" : ""}
              </strong>{" "}
              {summary.skipped
                ? summary.skipped === 1
                  ? "Duplicate address."
                  : "Duplicate addresses."
                : null}
            </p>
          ) : null}
          <InlineError error={enroll.error} />
          {problem ? (
            <p role="alert" className="mb-3 text-sm text-ds-danger">
              {problem}
            </p>
          ) : null}
          <SectionCard title="For developers">
            <Field
              label="Recipients"
              error={tooMany ? `Add at most ${MAX_RECIPIENTS_PER_BATCH} at a time.` : null}
              hint={`Up to ${MAX_RECIPIENTS_PER_BATCH} lines. Enter the email, product ID and optional order number, separated by commas.`}
            >
              {(id) => (
                <textarea
                  id={id}
                  rows={4}
                  className={inputClass}
                  value={paste}
                  onChange={(e) => setPaste(e.target.value)}
                />
              )}
            </Field>
          </SectionCard>
        </SidePanel>
      ) : null}
      <ResourceView resource={roster} label="recipients">
        {(list: readonly AdminSamplingRecipient[]) =>
          list.length === 0 ? (
            <Empty title="No recipients yet." />
          ) : (
            <div className="min-w-0 space-y-2">
              <DataTable
                label="Recipients"
                rows={list}
                rowId={(row) => row.id}
                columns={[
                  {
                    id: "recipient",
                    label: "Person",
                    phone: "primary",
                    cell: (recipient) => (
                      <span className="flex min-w-0 items-center gap-2">
                        {selecting &&
                        campaign.status === "active" &&
                        recipient.status === "enrolled" ? (
                          <Checkbox
                            aria-label={`Select ${recipientLabel(recipient, list.indexOf(recipient))}`}
                            checked={selected.has(recipient.id)}
                            onCheckedChange={() => toggle(recipient.id)}
                          />
                        ) : null}
                        <span>
                          {recipientLabel(recipient, list.indexOf(recipient))}
                          <Disclosure className="text-xs text-ds-muted" summary="Recipient ID">
                            <code className="break-all">
                              {recipient.id} · {recipient.productId}
                            </code>
                          </Disclosure>
                        </span>
                      </span>
                    ),
                    detail: (r) =>
                      [r.orderReference, time(r.enrolledAt)].filter(Boolean).join(" · "),
                  },
                  {
                    id: "product",
                    label: "Product",
                    phone: "secondary",
                    cell: (r) => catalogName(props.products, r.productId) ?? r.productId,
                  },
                  {
                    id: "status",
                    label: "Status",
                    phone: "state",
                    cell: (r) => <Badge tone="neutral">{RECIPIENT_LABEL[r.status]}</Badge>,
                  },
                  {
                    id: "actions",
                    width: "40%",
                    label: "Action",
                    phone: "value",
                    cell: (recipient) => (
                      <span className="flex flex-wrap gap-1">
                        {recipient.status === "enrolled" && campaign.status === "active" ? (
                          <ConfirmAction
                            label="Mark shipped"
                            title="Mark 1 recipient shipped?"
                            description={`The ${campaign.inviteDelayDays}-day wait for an invitation starts today.`}
                            facts={{
                              Recipient: recipientLabel(recipient, list.indexOf(recipient)),
                              Product:
                                catalogName(props.products, recipient.productId) ??
                                recipient.productId,
                            }}
                            confirmVariant="primary"
                            disabled={ship.disabled}
                            onConfirm={() =>
                              void ship.run(campaign.id, { recipientIds: [recipient.id] })
                            }
                          />
                        ) : null}
                        {recipient.status === "enrolled" || recipient.status === "shipped" ? (
                          <ConfirmAction
                            label="Stop asking"
                            title="Stop asking this recipient?"
                            description={`Future invitations stop for ${recipientLabel(recipient, list.indexOf(recipient))} for this campaign.`}
                            triggerVariant="ghost"
                            confirmVariant="primary"
                            disabled={optOut.disabled}
                            onConfirm={() => void optOut.run(campaign.id, recipient.id)}
                          />
                        ) : null}
                      </span>
                    ),
                  },
                ]}
              />
              {campaign.status === "active" && selected.size > 0 ? (
                <ButtonRow>
                  <ConfirmAction
                    label={`Mark ${selected.size} shipped`}
                    title={`Mark ${selected.size} ${selected.size === 1 ? "recipient" : "recipients"} shipped?`}
                    description={`The ${campaign.inviteDelayDays}-day wait for an invitation starts now.`}
                    confirmLabel="Mark shipped"
                    confirmVariant="primary"
                    disabled={selected.size === 0 || ship.disabled}
                    onConfirm={() => void ship.run(campaign.id, { recipientIds: [...selected] })}
                  />
                </ButtonRow>
              ) : null}
            </div>
          )
        }
      </ResourceView>
      <InlineError error={ship.error ?? optOut.error} />
      <div className="flex flex-wrap items-center gap-2">
        {props.children}
        {campaign.status === "active" &&
        roster.status === "ready" &&
        roster.data.some((r) => r.status === "enrolled") ? (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              setSelecting(!selecting);
              setSelected(new Set());
            }}
          >
            {selecting ? "Clear selection" : "Select people"}
          </Button>
        ) : null}
      </div>
      <p className="text-[13px] text-ds-muted">
        {campaign.metrics.submitted} of {campaign.metrics.enrolled} reviewed
      </p>
      <Disclosure summary="More">
        <p>Completion · {percent(campaign.metrics.completionRate)}</p>
        <p>
          Average rating (display only) ·{" "}
          {campaign.metrics.averageRating?.toFixed(1) ?? "Not known"}
        </p>
      </Disclosure>
      {props.cancel}
    </SectionCard>
  );
}

function CampaignCard(props: {
  readonly products: ReturnType<typeof useCatalogProducts>;
  readonly campaign: AdminSamplingCampaign;
  readonly onChange: () => void;
}) {
  const { client } = useStudio();
  const { campaign } = props;

  const transition = useAction(client.transitionSamplingCampaign.bind(client), {
    success: "Campaign updated",
    onSuccess: props.onChange,
  });
  return (
    <RosterPanel
      cancel={
        ACTIONS_BY_STATUS[campaign.status].some(([a]) => a === "cancel") ? (
          <ConfirmAction
            label="Cancel campaign"
            triggerVariant="ghost"
            title="Cancel campaign?"
            cancelLabel="Keep campaign"
            confirmVariant="primary"
            description={`${campaign.name} · Future invitations stop. People already invited keep their emails. Invitations already sent cannot be recalled.`}
            facts={{ Recipients: campaign.metrics.enrolled, Invited: campaign.metrics.invited }}
            disabled={transition.disabled}
            onConfirm={() => void transition.run(campaign.id, "cancel")}
          />
        ) : null
      }
      products={props.products}
      campaign={campaign}
      onChange={props.onChange}
    >
      {" "}
      <ButtonRow>
        {ACTIONS_BY_STATUS[campaign.status].map(([action, label]) =>
          action === "cancel" ? null : (
            <Button
              key={action}
              variant="secondary"
              disabled={transition.disabled}
              onClick={() => void transition.run(campaign.id, action)}
            >
              {label}
            </Button>
          ),
        )}
      </ButtonRow>
      <InlineError error={transition.error} />
    </RosterPanel>
  );
}

export function SamplingTab() {
  const products = useCatalogProducts();
  const { client } = useStudio();
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const campaigns = useResource(SAMPLING_RESOURCE_KEYS.campaigns, () =>
    client.listSamplingCampaigns(),
  );
  return (
    <div className="min-w-0 space-y-3">
      <PageActions>
        <Button variant="secondary" onClick={() => setCreating(true)}>
          New campaign
        </Button>
      </PageActions>
      <ResourceView resource={campaigns} label="sampling campaigns">
        {(list: readonly AdminSamplingCampaign[]) =>
          list.length === 0 ? (
            <Empty title="No sampling campaigns yet." description="Create a campaign to start." />
          ) : (
            <div className="min-w-0 space-y-4">
              <div className="campaign-list tabular-nums">
                <DataTable
                  label="Campaigns"
                  rows={list}
                  rowId={(row) => row.id}
                  onOpen={(row) => setSelected(row.id)}
                  currentId={selected ?? list[0]!.id}
                  columns={[
                    {
                      id: "campaign",
                      width: "36%",
                      label: "Campaign",
                      phone: "primary",
                      cell: (row) => (
                        <span className="block truncate" title={row.name}>
                          {row.name}
                        </span>
                      ),
                      detail: (row) =>
                        (row.productIds.length === 1
                          ? (catalogName(products, row.productIds[0]!) ?? "One product")
                          : row.productIds.length + " products") +
                        " · Ask " +
                        row.inviteDelayDays +
                        " days after",
                    },
                    {
                      id: "enrolled",
                      label: "Enrolled",
                      phone: "secondary",
                      cell: (r) => r.metrics.enrolled,
                    },
                    {
                      id: "shipped",
                      label: "Sent",
                      phone: "extra",
                      cell: (r) => r.metrics.shipped,
                    },
                    {
                      id: "invited",
                      label: "Asked",
                      phone: "extra",
                      cell: (r) => r.metrics.invited,
                    },
                    {
                      id: "submitted",
                      label: "Reviewed",
                      phone: "value",
                      cell: (r) => r.metrics.submitted,
                    },
                    {
                      id: "stopped",
                      label: "Stopped",
                      phone: "extra",
                      cell: (r) => r.metrics.optedOut,
                    },
                  ]}
                />
              </div>
              {selected && !list.some((c) => c.id === selected) ? (
                <p role="status">This campaign is no longer available.</p>
              ) : null}
              {list
                .filter((c) => c.id === (selected ?? list[0]?.id))
                .map((c) => (
                  <CampaignCard
                    products={products}
                    key={c.id}
                    campaign={c}
                    onChange={campaigns.reload}
                  />
                ))}
            </div>
          )
        }
      </ResourceView>
      {creating ? (
        <CreateCampaignForm
          cancel={() => setCreating(false)}
          onCreated={() => {
            setCreating(false);
            setSelected(null);
            campaigns.reload();
          }}
        />
      ) : null}
    </div>
  );
}
