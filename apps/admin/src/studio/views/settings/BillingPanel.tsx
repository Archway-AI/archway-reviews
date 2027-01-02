import { Disclosure } from "@archwayai/ui";
import { TriangleAlert } from "lucide-react";
import { CHANNEL_LABELS } from "../catalog/channels.ts";
import { SidePanel } from "@archwayai/ui";
import { SelectField } from "@archwayai/ui";
import { Badge, Button } from "@archwayai/ui";
import type { BadgeTone } from "@archwayai/ui";
import { useRef, useState } from "react";
import type {
  AdminBillingSnapshot,
  AdminBillingSubscription,
  ReviewsAdminClient,
} from "../../../client.ts";
import { PLAN_CATALOG, planCyclePriceUsd } from "../../../../../../src/domain/billing.ts";
import { describeError, useAction, useResource, useStudio } from "../../runtime.tsx";
import { safeHttpsUrl, type StudioSession } from "../../session.ts";
import { Field, inputClass, ResourceView, SectionCard, useStoreTime } from "../../ui.tsx";

type Tier = AdminBillingSubscription["planTier"];
type Interval = AdminBillingSubscription["billingInterval"];
type Status = AdminBillingSubscription["status"];

const TIERS: readonly Tier[] = ["free", "starter", "growth", "scale", "enterprise"];
const INTERVALS: readonly Interval[] = ["monthly", "annual"];

const STATUS: Readonly<Record<Status, { readonly label: string; readonly tone: BadgeTone }>> = {
  unknown: { label: "Unknown status", tone: "warn" },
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

const PLAN_FEATURES: Record<Tier, string> = {
  free: "Reviews, widgets, Google feed",
  starter: "Thank-you codes",
  growth: "Video, questions, checkout, groups, Meta and TikTok",
  scale: "Everything, with agent access",
  enterprise: "Everything, on your own contract",
};

function formatPrice(monthlyPriceUsd: number | null): string {
  if (monthlyPriceUsd === null) return "Custom";
  return monthlyPriceUsd === 0 ? "$0" : `$${monthlyPriceUsd.toLocaleString("en-US")}`;
}

/** A $0 plan never opens a host charge, so it skips the confirm-in-Shopify step. */
export function isFreeTier(tier: Tier): boolean {
  return PLAN_CATALOG[tier].monthlyPriceUsd === 0;
}

type CurrentPlan = Pick<AdminBillingSubscription, "planTier" | "billingInterval" | "status">;

function isCurrentPlan(current: CurrentPlan, tier: Tier, period = current.billingInterval) {
  return (
    (current.status === "active" || current.status === "past_due") &&
    current.planTier === tier &&
    (isFreeTier(tier) || SALES_ONLY_TIERS.includes(tier) || current.billingInterval === period)
  );
}

export function PlanComparison({
  choose,
  current,
  period = "monthly",
}: {
  period?: Interval;
  choose?: (tier: Tier) => void;
  current?: CurrentPlan;
} = {}) {
  return (
    <div className="rounded-ds-md border border-ds-line p-4">
      <div className="min-w-0 overflow-x-auto">
        <table
          data-billing-comparison=""
          className="w-full min-w-0 text-left text-sm [overflow-wrap:normal] max-sm:block max-sm:[&_tbody]:block max-sm:[&_thead]:block max-sm:[&_tr]:grid max-sm:[&_tr]:grid-cols-3 max-sm:[&_td:nth-child(4)]:col-span-2 max-sm:[&_thead_th:nth-child(n+4)]:sr-only"
        >
          <thead>
            <tr className="text-xs text-ds-dim">
              <th scope="col" className="py-1 pr-3 font-normal">
                Plan
              </th>
              <th scope="col" className="py-1 pr-3 text-right font-normal">
                A month
              </th>
              <th scope="col" className="py-1 pr-3 text-right font-normal">
                Orders a month
              </th>
              <th scope="col" className="py-1 font-normal">
                What you get
              </th>
              {choose ? (
                <th scope="col">
                  <span className="sr-only">Change plan</span>
                </th>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {TIERS.map((tier) => {
              const plan = PLAN_CATALOG[tier];
              const sameTier = tier === current?.planTier;
              const upgrade = current && TIERS.indexOf(tier) > TIERS.indexOf(current.planTier);
              const sales = SALES_ONLY_TIERS.includes(tier);
              const action = () => {
                if (sales) return "Contact sales";
                if (sameTier && isCurrentPlan(current, tier)) return "Change period";
                if (sameTier && !isFreeTier(tier)) return "Subscribe";
                return upgrade ? "Upgrade" : "Switch";
              };
              return (
                <tr key={tier} data-billing-tier={tier} className="border-t border-ds-line">
                  <th scope="row" className="py-2 pr-3 font-medium text-ds-foreground">
                    {plan.name}
                  </th>
                  <td className="py-2 pr-3 text-right tabular-nums">
                    {formatPrice(
                      period === "annual" ? plan.annualMonthlyPriceUsd : plan.monthlyPriceUsd,
                    )}
                  </td>
                  <td className="py-2 pr-3 text-right tabular-nums">
                    {plan.monthlyOrderLimit === null
                      ? "No limit"
                      : plan.monthlyOrderLimit.toLocaleString("en-US")}
                  </td>
                  <td className="py-2 text-ds-foreground">{PLAN_FEATURES[tier]}</td>
                  {choose ? (
                    <td className="py-2 text-right">
                      {current && isCurrentPlan(current, tier, period) ? (
                        <span
                          aria-current="true"
                          className="inline-flex items-center gap-1.5 text-[13px] leading-[18px] text-ds-muted"
                        >
                          <span
                            aria-hidden="true"
                            className="size-1.5 rounded-full bg-ds-success"
                          />
                          Your plan
                        </span>
                      ) : (
                        <Button size="sm" variant="secondary" onClick={() => choose(tier)}>
                          {action()}
                        </Button>
                      )}
                    </td>
                  ) : null}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function BillingSummary(props: { readonly snapshot: AdminBillingSnapshot }) {
  const formatTime = useStoreTime();
  const { subscription, entitlements } = props.snapshot;
  const status = STATUS[subscription.status] ?? STATUS.unknown;
  const channels = entitlements.capabilities.syndicationChannels;
  const price = planCyclePriceUsd(subscription.planTier, subscription.billingInterval);
  return (
    <div className="space-y-3">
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
      <dl className="grid min-w-0 divide-ds-line rounded-ds-md border border-ds-line sm:grid-cols-3 sm:divide-x [&>div]:p-4 [&_dd]:text-lg">
        <div className="min-w-0">
          <dt className="text-[13px] leading-[18px] text-ds-muted">Your plan</dt>
          <dd className="text-sm font-medium text-ds-foreground">
            {capitalize(subscription.planTier)}
          </dd>
          <dd className="text-xs! text-ds-muted">
            {price === null
              ? "Custom"
              : formatPrice(price) +
                (subscription.billingInterval === "annual" ? " a year" : " a month")}
          </dd>
          <dd className="text-xs! text-ds-muted">
            {capitalize(subscription.billingInterval)} ·{" "}
            <Badge tone={status.tone}>{status.label}</Badge>
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-[13px] leading-[18px] text-ds-muted">Orders a month</dt>
          <dd className="text-sm font-medium text-ds-foreground">
            {entitlements.monthlyOrderLimit === null
              ? "No limit"
              : entitlements.monthlyOrderLimit.toLocaleString("en-US")}
          </dd>
          <dd className="text-xs! text-ds-muted">Included in your plan</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-[13px] leading-[18px] text-ds-muted">
            {subscription.status === "active" && !isFreeTier(subscription.planTier)
              ? "Renews"
              : "Current period ends"}
          </dt>
          <dd className="text-sm font-medium text-ds-foreground">
            {formatTime(subscription.currentPeriodEnd)}
          </dd>
        </div>
      </dl>
      <Disclosure summary="Included features">
        <div className="flex min-w-0 flex-wrap gap-1.5" aria-label="Included features">
          {CAPABILITIES.map(([key, label]) => (
            <Badge key={key} tone={entitlements.capabilities[key] ? "ok" : "neutral"}>
              {label}
              {entitlements.capabilities[key] ? "" : " (not included)"}
            </Badge>
          ))}
          {channels.map((channel) => (
            <Badge key={channel} tone="ok">
              {CHANNEL_LABELS[channel]} feed
            </Badge>
          ))}
        </div>
      </Disclosure>
    </div>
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

export function PlanForm(props: {
  readonly initialTier?: Tier;
  readonly initialPeriod?: Interval;
  readonly cancel?: () => void;
  readonly current: AdminBillingSubscription;
  /** Called after a switch to Free, which takes effect at once with no Shopify confirmation. */
  readonly onPlanChanged?: () => void;
}) {
  const { client, session } = useStudio();
  const [tier, setTier] = useState<Tier>(props.initialTier ?? props.current.planTier);
  const [period, setPeriod] = useState<Interval>(
    props.initialPeriod ?? props.current.billingInterval,
  );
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
  const failure = subscribe.error ? describeError(subscribe.error) : null;
  const salesOnly = SALES_ONLY_TIERS.includes(tier);
  const free = isFreeTier(tier);
  const unchanged = isCurrentPlan(props.current, tier, period);
  const outside = !session.shopifyEmbedded && !free && !salesOnly;
  return (
    <div className="flex min-h-full flex-col gap-4">
      {props.current.status === "past_due" ? (
        <p
          role="alert"
          className="flex items-center gap-2 rounded-ds-md border border-ds-line bg-ds-subtle p-3 text-sm"
        >
          <TriangleAlert aria-hidden="true" className="size-4 shrink-0 text-ds-danger" />
          <span>
            <strong>Payment is past due. </strong>Update your payment details during the grace
            period. Check your billing details in Shopify.
          </span>
        </p>
      ) : null}
      {outside ? (
        <p
          role="alert"
          className="flex items-center gap-2 rounded-ds-md border border-ds-line bg-ds-subtle p-3 text-sm"
        >
          <TriangleAlert aria-hidden="true" className="size-4 shrink-0 text-ds-warning" />
          <span>
            <strong>Shopify approval is required. </strong>
            Open Reviews from Apps in Shopify admin to change paid plans.
          </span>
        </p>
      ) : null}
      <form
        className="flex min-w-0 flex-1 flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!trialValid || salesOnly || outside || unchanged) return;
          void subscribe
            .run(
              {
                planTier: tier,
                billingInterval: period,
                returnUrl: billingReturnUrl(session, globalThis.location.origin),
                ...(trial === "" || free ? {} : { trialDays: Number(trial) }),
              },
              free ? { ...selection, trialDays: null } : selection,
            )
            .then((result) => {
              if (free && result) props.onPlanChanged?.();
            });
        }}
      >
        <div className="grid min-w-0 gap-4">
          <Field label="Plan">
            {(id) => (
              <SelectField
                id={id}
                value={tier}
                onValueChange={(v) => {
                  setTier(v as Tier);
                  discardConfirmation();
                }}
                options={TIERS.map((value) => ({ value, label: capitalize(value) }))}
              />
            )}
          </Field>
          <Field label="Billing period">
            {(id) => (
              <SelectField
                id={id}
                value={period}
                onValueChange={(v) => {
                  setPeriod(v as Interval);
                  discardConfirmation();
                }}
                options={INTERVALS.map((value) => ({ value, label: capitalize(value) }))}
              />
            )}
          </Field>
          {free ? null : (
            <Field
              label="Free trial days (optional)"
              hint="0 to 30 days."
              error={trialValid ? null : "Enter a whole number from 0 to 30."}
            >
              {(id) => (
                <input
                  id={id}
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={30}
                  placeholder="0"
                  className={`${inputClass} tabular-nums`}
                  value={trial}
                  onChange={(e) => {
                    setTrial(e.target.value);
                    discardConfirmation();
                  }}
                />
              )}
            </Field>
          )}
        </div>
        <div className="mt-auto flex flex-wrap gap-2 border-t border-ds-line pt-4">
          {failure ? (
            <p className="w-full text-sm" role="alert">
              <strong>{failure.title}. </strong>
              {failure.description}
            </p>
          ) : null}
          {unchanged && !salesOnly ? (
            <p className="w-full text-sm text-ds-muted">
              You already have this plan and billing period.
            </p>
          ) : null}
          {subscribe.blocked && !salesOnly ? (
            <p className="w-full text-sm text-ds-muted">Verify your store before changing plans.</p>
          ) : null}
          {salesOnly ? (
            <div data-billing-contact-sales="" className="min-w-0 space-y-2 text-sm">
              <p className="text-ds-muted">
                Enterprise uses a custom contract and volume pricing, so it cannot be bought here.
                {session.supportUrl ? "" : " Ask the team that runs your Studio about it."}
              </p>
              {session.supportUrl ? (
                <a
                  href={session.supportUrl}
                  rel="noopener noreferrer"
                  className="inline-flex items-center rounded-ds-sm bg-ds-foreground px-3 py-1.5 text-sm font-medium text-ds-card"
                >
                  Contact sales
                </a>
              ) : null}
            </div>
          ) : (
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={subscribe.disabled || !trialValid || outside || unchanged}
            >
              {subscribe.pending ? "Starting…" : free ? "Switch to Free" : "Continue to Shopify"}
            </Button>
          )}
          {props.cancel ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={props.cancel}
              disabled={subscribe.pending}
            >
              Cancel
            </Button>
          ) : null}
        </div>
      </form>
      {confirmationUrl && free ? (
        <p role="status" data-billing-free-done="" className="text-sm text-ds-muted">
          You are on the Free plan. Nothing is charged.
        </p>
      ) : confirmationUrl ? (
        <ConfirmationLink url={confirmationUrl} topLevel={session.shopifyEmbedded} />
      ) : null}
    </div>
  );
}

/** Self-hosted installs have no plans or charges, so there is nothing to buy or to cap. */
export function SelfHostedBilling() {
  const { session } = useStudio();
  return (
    <SectionCard
      title="Self-hosted mode — all features unlocked"
      description={`${session.brandName} runs on your own server. There are no plans, limits or charges.`}
      badge={<Badge tone="ok">Unlocked</Badge>}
    >
      <dl
        data-billing-self-hosted=""
        className="grid min-w-0 divide-ds-line rounded-ds-md border border-ds-line sm:grid-cols-2 sm:divide-x [&>div]:p-4"
      >
        <div className="min-w-0">
          <dt className="text-[13px] leading-[18px] text-ds-muted">Plan</dt>
          <dd className="text-sm font-medium text-ds-foreground">Self-hosted</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-[13px] leading-[18px] text-ds-muted">Orders a month</dt>
          <dd className="text-sm font-medium text-ds-foreground">Unlimited</dd>
        </div>
      </dl>
      <div className="flex min-w-0 flex-wrap gap-1.5" aria-label="Included features">
        {CAPABILITIES.map(([key, label]) => (
          <Badge key={key} tone="ok">
            {label}
          </Badge>
        ))}
      </div>
      {session.supportUrl ? (
        <a
          href={session.supportUrl}
          rel="noopener noreferrer"
          className="inline-flex text-sm text-ds-foreground underline"
        >
          Contact support
        </a>
      ) : null}
    </SectionCard>
  );
}

/**
 * Self-hosted when Studio's own flags say so, or when the API runs with `BILLING_MODE=disabled`,
 * so one setting on the API is enough.
 */
export function BillingPanel() {
  const { session } = useStudio();
  return session.billingEnabled ? <BillingPlans /> : <SelfHostedBilling />;
}

function BillingPlans() {
  const { client } = useStudio();
  const resource = useResource("getBillingSubscription", () => client.getBillingSubscription());
  return (
    <ResourceView resource={resource} label="billing">
      {(snapshot) =>
        snapshot.billingMode === "disabled" ? (
          <SelfHostedBilling />
        ) : (
          <BillingOptions
            key={snapshot.subscription.billingInterval}
            snapshot={snapshot}
            reload={resource.reload}
          />
        )
      }
    </ResourceView>
  );
}

function BillingOptions({
  snapshot,
  reload,
}: {
  snapshot: AdminBillingSnapshot;
  reload: () => void;
}) {
  const [period, setPeriod] = useState(snapshot.subscription.billingInterval);
  const [selected, select] = useState<Tier | null>(null);
  return (
    <>
      <BillingSummary snapshot={snapshot} />
      <div className="flex flex-wrap items-center gap-2 text-[13px] leading-[18px] text-ds-muted">
        Billing period
        {INTERVALS.map((v) => (
          <Button
            key={v}
            size="sm"
            aria-pressed={period === v}
            variant={period === v ? "secondary" : "ghost"}
            onClick={() => setPeriod(v)}
          >
            {v === "monthly" ? "Monthly" : "Yearly"}
          </Button>
        ))}
      </div>
      <PlanComparison period={period} choose={select} current={snapshot.subscription} />
      <p className="text-sm text-ds-muted">
        {period === "annual" ? "Monthly prices are billed yearly. " : ""}Paid plans ask you to
        confirm the charge before anything changes.
      </p>
      {selected ? (
        <SidePanel title="Change plan" onClose={() => select(null)}>
          <PlanForm
            cancel={() => select(null)}
            initialTier={selected}
            initialPeriod={period}
            current={snapshot.subscription}
            onPlanChanged={reload}
          />
        </SidePanel>
      ) : null}
    </>
  );
}
