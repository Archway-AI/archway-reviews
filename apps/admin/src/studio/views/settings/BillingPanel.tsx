import { Badge, Button } from "@archwayai/ui";
import type { BadgeTone } from "@archwayai/ui";
import { useRef, useState } from "react";
import type {
  AdminBillingSnapshot,
  AdminBillingSubscription,
  AdminSetupStatus,
  ReviewsAdminClient,
} from "../../../client.ts";
import { useAction, useResource, useStudio } from "../../runtime.tsx";
import { safeHttpsUrl, type StudioSession } from "../../session.ts";
import { ASK_A_LEAD, isMember } from "../../setup.ts";
import {
  Field,
  FirstRunNote,
  inputClass,
  ResourceView,
  SectionCard,
  useStoreTime,
} from "../../ui.tsx";

type Tier = AdminBillingSubscription["planTier"];
type Interval = AdminBillingSubscription["billingInterval"];
type Status = AdminBillingSubscription["status"];

const TIERS: readonly Tier[] = ["starter", "growth", "scale", "enterprise"];
const INTERVALS: readonly Interval[] = ["monthly", "annual"];

const STATUS: Readonly<Record<Status, { readonly label: string; readonly tone: BadgeTone }>> = {
  trial: { label: "Free trial", tone: "ok" },
  pending: { label: "Waiting for confirmation", tone: "warn" },
  active: { label: "Active", tone: "ok" },
  past_due: { label: "Payment past due", tone: "warn" },
  cancelled: { label: "Cancelled", tone: "err" },
  frozen: { label: "Frozen", tone: "err" },
};

const CAPABILITIES = [
  ["checkoutCro", "Checkout experiments"],
  ["productGroups", "Product groups"],
  ["qaAndAi", "Q&A and AI"],
  ["outboundWebhooks", "Outbound webhooks"],
  ["mcpAccess", "MCP access"],
  ["videoReviews", "Video reviews"],
  ["incentiveCoupons", "Incentive coupons"],
] as const;

/** Enterprise is a custom contract, so the API refuses self-service checkout for it. */
export const SALES_ONLY_TIERS: readonly Tier[] = ["enterprise"];
export const SALES_CONTACT_URL = "mailto:sales@archwayai.com";

/**
 * Where Shopify sends the merchant after approving a charge. Inside Shopify admin the return must
 * land back in the embedded app, not on a bare standalone Studio page that has lost the shop frame.
 */
export function billingReturnUrl(
  session: Pick<StudioSession, "shopifyEmbedded" | "shopifyApiKey" | "storeDomain" | "basePath">,
  origin: string,
): string {
  const prefix = session.basePath ?? "";
  if (session.shopifyEmbedded && session.shopifyApiKey) {
    return `https://${session.storeDomain}/admin/apps/${encodeURIComponent(session.shopifyApiKey)}${prefix}/settings?tab=billing`;
  }
  return `${origin}${prefix}/settings?tab=billing`;
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export function BillingSummary(props: { readonly snapshot: AdminBillingSnapshot }) {
  const formatTime = useStoreTime();
  const { subscription, entitlements } = props.snapshot;
  const status = STATUS[subscription.status];
  const channels = entitlements.capabilities.syndicationChannels;
  return (
    <SectionCard title="Current plan" badge={<Badge tone={status.tone}>{status.label}</Badge>}>
      {entitlements.inGracePeriod ? (
        <div
          role="alert"
          data-billing-grace=""
          className="min-w-0 rounded-ds-md border border-ds-line bg-ds-accent-soft p-3 text-sm"
        >
          <p className="font-medium text-ds-warning">Your payment is past due.</p>
          <p className="text-ds-muted">
            Your plan stays active for a short grace period. Update your payment method in Shopify
            to keep every feature.
          </p>
        </div>
      ) : null}
      <dl className="grid min-w-0 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="min-w-0">
          <dt className="text-xs text-ds-muted">Plan</dt>
          <dd className="text-sm font-medium text-ds-foreground">
            {capitalize(subscription.planTier)}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-ds-muted">Billing</dt>
          <dd className="text-sm font-medium text-ds-foreground">
            {capitalize(subscription.billingInterval)}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-ds-muted">Current period ends</dt>
          <dd className="text-sm font-medium text-ds-foreground">
            {formatTime(subscription.currentPeriodEnd)}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-ds-muted">Orders per month</dt>
          <dd className="text-sm font-medium tabular-nums text-ds-foreground">
            {entitlements.monthlyOrderLimit === null
              ? "No limit"
              : entitlements.monthlyOrderLimit.toLocaleString("en-US")}
          </dd>
        </div>
      </dl>
      <div className="flex min-w-0 flex-wrap gap-1.5" aria-label="Included features">
        {CAPABILITIES.map(([key, label]) => (
          <Badge key={key} tone={entitlements.capabilities[key] ? "ok" : "neutral"}>
            {label}
            {entitlements.capabilities[key] ? "" : " (not included)"}
          </Badge>
        ))}
        {channels.map((channel) => (
          <Badge key={channel} tone="ok">
            {channel} feed
          </Badge>
        ))}
      </div>
    </SectionCard>
  );
}

export function ConfirmationLink(props: { readonly url: string; readonly topLevel: boolean }) {
  const href = safeHttpsUrl(props.url);
  if (!href) return null;
  return (
    <div
      role="status"
      className="min-w-0 space-y-2 rounded-ds-md border border-ds-line bg-ds-accent-soft p-4 text-sm"
    >
      <p className="font-medium text-ds-foreground">Confirm the charge in Shopify</p>
      <p className="text-ds-muted">Your plan changes after you approve it on Shopify.</p>
      <a
        href={href}
        {...(props.topLevel ? { target: "_top" } : {})}
        rel="noopener noreferrer"
        className="inline-flex items-center rounded-ds-sm bg-ds-foreground px-3 py-1.5 text-sm font-medium text-ds-card"
      >
        Review and confirm
      </a>
    </div>
  );
}

export interface PlanSelection {
  readonly planTier: Tier;
  readonly billingInterval: Interval;
  readonly trialDays: number | null;
}

export interface PendingConfirmation {
  readonly url: string;
  readonly selection: PlanSelection;
}

export function planSelection(tier: Tier, period: Interval, trial: string): PlanSelection {
  return {
    planTier: tier,
    billingInterval: period,
    trialDays: trial === "" ? null : Number(trial),
  };
}

/** A confirmation link only authorizes the exact plan it was created for. */
export function confirmationFor(
  confirmation: PendingConfirmation | null,
  selection: PlanSelection,
): string | null {
  if (!confirmation) return null;
  const made = confirmation.selection;
  return made.planTier === selection.planTier &&
    made.billingInterval === selection.billingInterval &&
    made.trialDays === selection.trialDays
    ? confirmation.url
    : null;
}

export interface SubscribeFlow {
  readonly counter: { current: number };
  readonly setConfirmation: (confirmation: PendingConfirmation | null) => void;
  readonly create: (
    input: Parameters<ReviewsAdminClient["createBillingSubscription"]>[0],
  ) => Promise<{ readonly confirmationUrl: string }>;
}

/**
 * One subscription submit. The old confirmation is cleared immediately and only the latest request
 * may publish a result or surface an error; superseded ones are dropped silently.
 */
export async function runSubscribe(
  flow: SubscribeFlow,
  input: Parameters<ReviewsAdminClient["createBillingSubscription"]>[0],
  requested: PlanSelection,
): Promise<{ readonly confirmationUrl: string } | undefined> {
  const id = ++flow.counter.current;
  flow.setConfirmation(null);
  try {
    const result = await flow.create(input);
    if (id !== flow.counter.current) return undefined;
    flow.setConfirmation({ url: result.confirmationUrl, selection: requested });
    return result;
  } catch (error) {
    if (id !== flow.counter.current) return undefined;
    throw error;
  }
}

export function PlanForm(props: { readonly current: AdminBillingSubscription }) {
  const { client, session } = useStudio();
  const [tier, setTier] = useState<Tier>(props.current.planTier);
  const [period, setPeriod] = useState<Interval>(props.current.billingInterval);
  const [trial, setTrial] = useState("");
  const [confirmation, setConfirmation] = useState<PendingConfirmation | null>(null);
  const requestRef = useRef(0);
  const trialValid = trial === "" || (/^\d{1,2}$/.test(trial) && Number(trial) <= 30);
  const selection = planSelection(tier, period, trial);
  const confirmationUrl = confirmationFor(confirmation, selection);
  const discardConfirmation = () => {
    requestRef.current += 1;
    setConfirmation(null);
  };
  const subscribe = useAction(
    (input: Parameters<typeof client.createBillingSubscription>[0], requested: PlanSelection) =>
      runSubscribe(
        {
          counter: requestRef,
          setConfirmation,
          create: (body) => client.createBillingSubscription(body),
        },
        input,
        requested,
      ),
  );
  const salesOnly = SALES_ONLY_TIERS.includes(tier);
  const changing = props.current.status === "active" || props.current.status === "trial";
  return (
    <SectionCard
      title={changing ? "Change plan" : "Upgrade"}
      description="Pick a plan and billing period. Shopify asks you to confirm the charge."
    >
      <form
        className="min-w-0 space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!trialValid || salesOnly) return;
          void subscribe.run(
            {
              planTier: tier,
              billingInterval: period,
              returnUrl: billingReturnUrl(session, globalThis.location.origin),
              ...(trial === "" ? {} : { trialDays: Number(trial) }),
            },
            selection,
          );
        }}
      >
        <div className="grid min-w-0 gap-4 sm:grid-cols-3">
          <Field label="Plan">
            {(id) => (
              <select
                id={id}
                className={inputClass}
                value={tier}
                onChange={(e) => {
                  setTier(e.target.value as Tier);
                  discardConfirmation();
                }}
              >
                {TIERS.map((option) => (
                  <option key={option} value={option}>
                    {capitalize(option)}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label="Billing period">
            {(id) => (
              <select
                id={id}
                className={inputClass}
                value={period}
                onChange={(e) => {
                  setPeriod(e.target.value as Interval);
                  discardConfirmation();
                }}
              >
                {INTERVALS.map((option) => (
                  <option key={option} value={option}>
                    {capitalize(option)}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field
            label="Free trial days (optional)"
            hint="0 to 30."
            error={trialValid ? null : "Enter a whole number from 0 to 30."}
          >
            {(id) => (
              <input
                id={id}
                type="number"
                inputMode="numeric"
                min={0}
                max={30}
                className={`${inputClass} tabular-nums`}
                value={trial}
                onChange={(e) => {
                  setTrial(e.target.value);
                  discardConfirmation();
                }}
              />
            )}
          </Field>
        </div>
        {salesOnly ? (
          <div data-billing-contact-sales="" className="min-w-0 space-y-2 text-sm">
            <p className="text-ds-muted">
              Enterprise uses a custom contract and volume pricing, so it cannot be bought here.
            </p>
            <a
              href={SALES_CONTACT_URL}
              className="inline-flex items-center rounded-ds-sm bg-ds-foreground px-3 py-1.5 text-sm font-medium text-ds-card"
            >
              Contact sales
            </a>
          </div>
        ) : (
          <Button
            type="submit"
            variant="primary"
            size="sm"
            disabled={subscribe.disabled || !trialValid}
          >
            {subscribe.pending ? "Starting…" : changing ? "Change plan" : "Upgrade"}
          </Button>
        )}
      </form>
      {confirmationUrl ? (
        <ConfirmationLink url={confirmationUrl} topLevel={session.shopifyEmbedded} />
      ) : null}
    </SectionCard>
  );
}

/**
 * Why the plan cannot be changed from here, or null when the form can work. The charge goes through
 * the connected Shopify store, so there is none to make for Archway Commerce or before an install.
 */
function planBlock(status: AdminSetupStatus): "commerce" | "member" | "not_connected" | null {
  if (status.host.kind === "commerce") return "commerce";
  if (isMember(status)) return "member";
  return status.host.connected ? null : "not_connected";
}

/** What is true about the plan shown, and why there is no form when there is none. */
function PlanNote(props: { readonly status: AdminSetupStatus; readonly chosen: boolean }) {
  const { navigate } = useStudio();
  const block = planBlock(props.status);
  if (props.chosen && block === null) return null;
  const change = props.chosen ? "change your plan" : "choose a plan";
  const why =
    block &&
    {
      commerce: {
        title: "Your plan cannot be changed here yet",
        body: props.chosen
          ? "The plan below is the one on file."
          : "A plan cannot be changed here yet.",
      },
      member: {
        title: "Only an owner or admin can change the plan",
        body: `${ASK_A_LEAD} to ${props.status.host.connected ? change : "connect the store first"}.`,
      },
      not_connected: {
        title: "Your store is not connected",
        body: `Connect your store before you ${change}.`,
      },
    }[block];
  return (
    <FirstRunNote
      title={props.chosen && why ? why.title : "You have not chosen a plan"}
      {...(block === "not_connected"
        ? {
            action: {
              label: "Connect your store",
              onClick: () => navigate("settings", { tab: "setup" }),
            },
          }
        : {})}
    >
      {/* No saved subscription: the plan shown is the default one, not a choice. */}
      {props.chosen ? "" : "Your store is on the Starter free trial. "}
      {why ? why.body : "Choose a plan below when you are ready."}
    </FirstRunNote>
  );
}

export function BillingPanel() {
  const { client, setup } = useStudio();
  const resource = useResource("getBillingSubscription", () => client.getBillingSubscription());
  return (
    <ResourceView resource={resource} label="billing">
      {(snapshot) => (
        <>
          {setup.status === "ready" ? (
            <PlanNote status={setup.data} chosen={snapshot.subscription.updatedAt !== null} />
          ) : null}
          <BillingSummary snapshot={snapshot} />
          <ResourceView resource={setup} label="plan options">
            {(status) =>
              planBlock(status) === null ? <PlanForm current={snapshot.subscription} /> : null
            }
          </ResourceView>
        </>
      )}
    </ResourceView>
  );
}
