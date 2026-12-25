import { Badge, Button } from "@archwayai/ui";
import { type ReactNode, useState } from "react";
import {
  MAX_RECIPIENTS_PER_BATCH,
  parseRecipientCsv,
  samplingDisclosureProblem,
  type CampaignAction,
  type CampaignStatus,
  type RecipientStatus,
} from "../../../../../../src/domain/sampling.ts";
import { FREE_PRODUCT_DISCLOSURE_TEXT } from "../../../../../../src/domain/incentive-disclosure.ts";
import type { AdminSamplingCampaign, AdminSamplingRecipient } from "../../../client.ts";
import { describeError, useAction, useResource, useStudio } from "../../runtime.tsx";
import {
  Empty,
  Field,
  Mono,
  ResourceView,
  SectionCard,
  inputClass,
  useStoreTime,
} from "../../ui.tsx";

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

function Metrics(props: { readonly campaign: AdminSamplingCampaign }) {
  const { metrics } = props.campaign;
  const cells: readonly (readonly [string, string])[] = [
    ["Enrolled", String(metrics.enrolled)],
    ["Shipped", String(metrics.shipped)],
    ["Invited", String(metrics.invited)],
    ["Reviewed", String(metrics.submitted)],
    ["Completion", percent(metrics.completionRate)],
    [
      "Average rating (display only)",
      metrics.averageRating === null ? "-" : metrics.averageRating.toFixed(1),
    ],
  ];
  return (
    <dl className="grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-3" data-sampling-metrics="">
      {cells.map(([label, value]) => (
        <div key={label} className="min-w-0 rounded-ds-md border border-ds-line px-3 py-2">
          <dt className="text-xs text-ds-muted">{label}</dt>
          <dd className="text-base font-medium tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function CreateCampaignForm(props: { readonly onCreated: () => void }) {
  const { client } = useStudio();
  const [name, setName] = useState("");
  const [products, setProducts] = useState("");
  const [delay, setDelay] = useState("7");
  const [disclosure, setDisclosure] = useState(FREE_PRODUCT_DISCLOSURE_TEXT);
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
    <form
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
      <Field label="Campaign name">
        {(id) => (
          <input
            id={id}
            className={inputClass}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        )}
      </Field>
      <Field label="Product IDs" hint="One per line or separated by commas.">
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
      <Field label="Days after shipping before the review invitation" hint="0 to 60 days.">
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
      <Field
        label="Free product disclosure"
        error={disclosureError}
        hint="Shown beside every review from this campaign. Reviews are never filtered by rating."
      >
        {(id) => (
          <textarea
            id={id}
            rows={3}
            className={inputClass}
            value={disclosure}
            onChange={(e) => setDisclosure(e.target.value)}
          />
        )}
      </Field>
      <ButtonRow>
        <Button type="submit" disabled={!valid || create.disabled}>
          Create campaign
        </Button>
      </ButtonRow>
      <InlineError error={create.error} />
    </form>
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
    ["complete", "Complete"],
    ["cancel", "Cancel"],
  ],
  completed: [],
  cancelled: [],
};

function RosterPanel(props: {
  readonly campaign: AdminSamplingCampaign;
  readonly onChange: () => void;
}) {
  const { client } = useStudio();
  const time = useStoreTime();
  const { campaign } = props;
  const roster = useResource(`${SAMPLING_RESOURCE_KEYS.recipients}:${campaign.id}`, () =>
    client.listSamplingRecipients(campaign.id),
  );
  const [paste, setPaste] = useState("");
  const [summary, setSummary] = useState<string | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const refresh = () => {
    roster.reload();
    props.onChange();
  };
  const enroll = useAction(client.enrollSamplingRecipients.bind(client), {
    onSuccess: (result) => {
      setSummary(
        `Enrolled ${result.enrolled}. Skipped ${result.duplicates + result.duplicatesInBatch} already on the list.`,
      );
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
  const open = campaign.status === "draft" || campaign.status === "active";
  const toggle = (id: string) =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  return (
    <div className="min-w-0 space-y-3">
      {open ? (
        <div className="min-w-0 space-y-2">
          <Field
            label="Add recipients"
            error={tooMany ? `Add at most ${MAX_RECIPIENTS_PER_BATCH} at a time.` : null}
            hint="One per line: email,productId,orderReference (the order reference is optional)."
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
          <ButtonRow>
            <Button
              disabled={rows.length === 0 || tooMany || enroll.disabled}
              onClick={() => void enroll.run(campaign.id, rows)}
            >
              Add {rows.length} recipients
            </Button>
          </ButtonRow>
          {summary ? <p className="text-sm text-ds-muted">{summary}</p> : null}
          <InlineError error={enroll.error} />
        </div>
      ) : null}
      <ResourceView resource={roster} label="recipients">
        {(list: readonly AdminSamplingRecipient[]) =>
          list.length === 0 ? (
            <Empty title="No recipients yet." />
          ) : (
            <div className="min-w-0 space-y-2">
              {campaign.status === "active" ? (
                <ButtonRow>
                  <Button
                    disabled={selected.size === 0 || ship.disabled}
                    onClick={() => void ship.run(campaign.id, { recipientIds: [...selected] })}
                  >
                    Mark {selected.size} shipped
                  </Button>
                </ButtonRow>
              ) : null}
              <ul className="space-y-1">
                {list.map((recipient) => (
                  <li
                    key={recipient.id}
                    className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-sm"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      {campaign.status === "active" && recipient.status === "enrolled" ? (
                        <input
                          type="checkbox"
                          aria-label={`Select ${recipient.id}`}
                          checked={selected.has(recipient.id)}
                          onChange={() => toggle(recipient.id)}
                        />
                      ) : null}
                      <Mono>{recipient.id}</Mono>
                      <span className="text-ds-muted">{recipient.productId}</span>
                    </span>
                    <span className="flex items-center gap-2">
                      <Badge tone="neutral">{RECIPIENT_LABEL[recipient.status]}</Badge>
                      <span className="text-xs text-ds-muted">{time(recipient.enrolledAt)}</span>
                      {recipient.status === "enrolled" || recipient.status === "shipped" ? (
                        <Button
                          variant="ghost"
                          disabled={optOut.disabled}
                          onClick={() => void optOut.run(campaign.id, recipient.id)}
                        >
                          Opt out
                        </Button>
                      ) : null}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )
        }
      </ResourceView>
      <InlineError error={ship.error ?? optOut.error} />
    </div>
  );
}

function CampaignCard(props: {
  readonly campaign: AdminSamplingCampaign;
  readonly onChange: () => void;
}) {
  const { client } = useStudio();
  const { campaign } = props;
  const [open, setOpen] = useState(false);
  const transition = useAction(client.transitionSamplingCampaign.bind(client), {
    success: "Campaign updated",
    onSuccess: props.onChange,
  });
  return (
    <SectionCard
      title={campaign.name}
      description={`${campaign.productIds.length} product(s), invitation ${campaign.inviteDelayDays} days after shipping.`}
      badge={<Badge tone={STATUS_TONE[campaign.status]}>{campaign.status}</Badge>}
    >
      <Metrics campaign={campaign} />
      <p className="text-xs text-ds-muted">{campaign.disclosureText}</p>
      <ButtonRow>
        {ACTIONS_BY_STATUS[campaign.status].map(([action, label]) => (
          <Button
            key={action}
            variant={action === "cancel" ? "danger" : "primary"}
            disabled={transition.disabled}
            onClick={() => void transition.run(campaign.id, action)}
          >
            {label}
          </Button>
        ))}
        <Button variant="ghost" onClick={() => setOpen((value) => !value)}>
          {open ? "Hide recipients" : "Recipients"}
        </Button>
      </ButtonRow>
      <InlineError error={transition.error} />
      {open ? <RosterPanel campaign={campaign} onChange={props.onChange} /> : null}
    </SectionCard>
  );
}

export function SamplingTab() {
  const { client } = useStudio();
  const campaigns = useResource(SAMPLING_RESOURCE_KEYS.campaigns, () =>
    client.listSamplingCampaigns(),
  );
  return (
    <>
      <SectionCard
        title="Product sampling"
        description="Send free product, then invite each recipient to review it. Every review is labelled as received free, and no rating is ever required."
      >
        <CreateCampaignForm onCreated={campaigns.reload} />
      </SectionCard>
      <ResourceView resource={campaigns} label="sampling campaigns">
        {(list: readonly AdminSamplingCampaign[]) =>
          list.length === 0 ? (
            <Empty title="No sampling campaigns yet." description="Create one above to start." />
          ) : (
            <div className="min-w-0 space-y-3">
              {list.map((campaign) => (
                <CampaignCard key={campaign.id} campaign={campaign} onChange={campaigns.reload} />
              ))}
            </div>
          )
        }
      </ResourceView>
    </>
  );
}
