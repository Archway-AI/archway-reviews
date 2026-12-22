import { Badge, Switch } from "@archwayai/ui";
import { Scale } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { disclosureProblem } from "../../../../../src/domain/incentive-disclosure.ts";
import { isSupportedCurrencyCode } from "../../../../../src/domain/incentive-program.ts";
import type {
  ProfileExport,
  RequestPolicyConfig,
} from "../../../../../src/domain/reviews-profile.ts";
import type {
  AdminIncentiveIssuance,
  AdminIncentiveProgram,
  AdminIncentiveProgramInput,
  RequestHealthSnapshot,
} from "../../client.ts";
import { RequestHealthCard } from "../../index.tsx";
import { useAction, useResource, useStudio } from "../runtime.tsx";
import { ASK_A_LEAD, emailsReviewRequests, isMember } from "../setup.ts";
import {
  ApplyApproval,
  Empty,
  Field,
  FirstRunNote,
  inputClass,
  Page,
  PageHeader,
  ResourceView,
  RouteTabs,
  SectionCard,
  useStoreTime,
} from "../ui.tsx";
import {
  type FieldErrors,
  hasErrors,
  ProfileApplyFlow,
  useProfileExport,
  validateRequestPolicy,
} from "./profile-edit.tsx";

export const REQUEST_HEALTH_KEY = "getRequestHealth";
export const INCENTIVE_PROGRAM_KEY = "getIncentiveProgram";
export const INCENTIVE_ISSUANCES_KEY = "listIncentiveIssuances";

export const EQUAL_REWARD_NOTICE = "Every reviewer gets the same reward whatever their rating.";

function ToggleField(props: {
  readonly label: string;
  readonly description: string;
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex min-w-0 items-start justify-between gap-3">
      <div className="min-w-0">
        <label htmlFor={id} className="text-sm font-medium text-ds-foreground">
          {props.label}
        </label>
        <p className="text-xs text-ds-muted">{props.description}</p>
      </div>
      <Switch id={id} checked={props.checked} onCheckedChange={props.onChange} />
    </div>
  );
}

function NumberField(props: {
  readonly label: string;
  readonly hint: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly error: string | undefined;
  readonly onChange: (value: number) => void;
}) {
  return (
    <Field label={props.label} hint={props.hint} error={props.error ?? null}>
      {(id) => (
        <input
          id={id}
          type="number"
          inputMode="numeric"
          min={props.min}
          max={props.max}
          className={`${inputClass} tabular-nums`}
          value={Number.isFinite(props.value) ? props.value : ""}
          onChange={(event) => props.onChange(event.currentTarget.valueAsNumber)}
        />
      )}
    </Field>
  );
}

function SelectField<T extends string>(props: {
  readonly label: string;
  readonly hint?: string;
  readonly value: T;
  readonly options: readonly { readonly value: T; readonly label: string }[];
  readonly onChange: (value: T) => void;
}) {
  return (
    <Field label={props.label} hint={props.hint ?? ""}>
      {(id) => (
        <select
          id={id}
          className={inputClass}
          value={props.value}
          onChange={(event) => props.onChange(event.currentTarget.value as T)}
        >
          {props.options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      )}
    </Field>
  );
}

function ExcludedProductsField(props: {
  readonly value: readonly string[];
  readonly onChange: (value: readonly string[]) => void;
}) {
  const [text, setText] = useState(props.value.join("\n"));
  return (
    <Field
      label="Products left out"
      hint="One product ID per line. Customers who bought only these get no request."
    >
      {(id) => (
        <textarea
          id={id}
          rows={3}
          className={`${inputClass} font-mono text-xs`}
          value={text}
          onChange={(event) => {
            setText(event.currentTarget.value);
            props.onChange(
              event.currentTarget.value
                .split(/[\s,]+/)
                .map((entry) => entry.trim())
                .filter(Boolean),
            );
          }}
        />
      )}
    </Field>
  );
}

const SENDER_OPTIONS = [
  { value: "capture", label: "Test mode, no emails sent" },
  { value: "campaigns", label: "Archway Campaigns" },
  { value: "ses_tenant", label: "Amazon SES" },
  { value: "resend", label: "Resend" },
  { value: "klaviyo_event", label: "Klaviyo event" },
] as const satisfies readonly {
  readonly value: RequestPolicyConfig["senderAdapter"];
  readonly label: string;
}[];

export function RequestPolicyForm(props: {
  readonly draft: RequestPolicyConfig;
  readonly onChange: (next: RequestPolicyConfig) => void;
  readonly errors: FieldErrors<RequestPolicyConfig>;
}) {
  const { draft, onChange, errors } = props;
  const set = <K extends keyof RequestPolicyConfig>(key: K, value: RequestPolicyConfig[K]) =>
    onChange({ ...draft, [key]: value });
  return (
    <div className="min-w-0 space-y-4">
      <ToggleField
        label="Send review requests after delivery"
        description="Customers get one email asking for a review, plus reminders if you set them."
        checked={draft.enabled}
        onChange={(enabled) => set("enabled", enabled)}
      />
      <div className="grid min-w-0 gap-4 sm:grid-cols-2">
        <SelectField
          label="Count the delay from"
          value={draft.delayBasis}
          options={[
            { value: "delivered", label: "Delivery" },
            { value: "fulfilled", label: "Fulfilment" },
          ]}
          onChange={(value) => set("delayBasis", value)}
        />
        <NumberField
          label="Days before the first email"
          hint="0 to 365."
          value={draft.delayDays}
          min={0}
          max={365}
          error={errors.delayDays}
          onChange={(value) => set("delayDays", value)}
        />
        <NumberField
          label="Fallback days"
          hint="Used when there is no delivery date. 0 to 365."
          value={draft.fallbackDays}
          min={0}
          max={365}
          error={errors.fallbackDays}
          onChange={(value) => set("fallbackDays", value)}
        />
        <NumberField
          label="Reminders"
          hint="0 to 2 follow-up emails."
          value={draft.reminders}
          min={0}
          max={2}
          error={errors.reminders}
          onChange={(value) => set("reminders", value)}
        />
        <NumberField
          label="Days between reminders"
          hint="1 to 90."
          value={draft.reminderDelayDays}
          min={1}
          max={90}
          error={errors.reminderDelayDays}
          onChange={(value) => set("reminderDelayDays", value)}
        />
        <NumberField
          label="Days before asking the same customer again"
          hint="1 to 90."
          value={draft.dedupWindowDays}
          min={1}
          max={90}
          error={errors.dedupWindowDays}
          onChange={(value) => set("dedupWindowDays", value)}
        />
        <NumberField
          label="Products per email"
          hint="1 to 7."
          value={draft.maxProductsPerRequest}
          min={1}
          max={7}
          error={errors.maxProductsPerRequest}
          onChange={(value) => set("maxProductsPerRequest", value)}
        />
        <SelectField
          label="Who can receive emails"
          value={draft.consentMode}
          options={[
            { value: "subscribed_only", label: "Subscribed customers only" },
            { value: "existing_customer_optout", label: "Existing customers unless they opt out" },
          ]}
          onChange={(value) => set("consentMode", value)}
        />
      </div>
      <div className="grid min-w-0 gap-4 border-t border-ds-line pt-4 sm:grid-cols-2 lg:grid-cols-3">
        <SelectField
          label="Sending method"
          value={draft.senderAdapter}
          options={SENDER_OPTIONS}
          onChange={(value) => set("senderAdapter", value)}
        />
        <Field label="Sender name" hint="The name customers see." error={errors.senderName ?? null}>
          {(id) => (
            <input
              id={id}
              className={inputClass}
              value={draft.senderName ?? ""}
              onChange={(event) =>
                set(
                  "senderName",
                  event.currentTarget.value === "" ? null : event.currentTarget.value,
                )
              }
            />
          )}
        </Field>
        <Field
          label="Sender domain"
          hint="The domain emails come from, for example mail.fieldworkgoods.example.com."
          error={errors.senderDomain ?? null}
        >
          {(id) => (
            <input
              id={id}
              className={inputClass}
              autoComplete="off"
              value={draft.senderDomain ?? ""}
              onChange={(event) =>
                set(
                  "senderDomain",
                  event.currentTarget.value === "" ? null : event.currentTarget.value,
                )
              }
            />
          )}
        </Field>
      </div>
      <Field
        label="Postal address"
        hint="Printed in every email. Required to turn requests on."
        error={errors.postalAddress ?? null}
      >
        {(id) => (
          <textarea
            id={id}
            rows={2}
            className={inputClass}
            value={draft.postalAddress ?? ""}
            onChange={(event) =>
              set(
                "postalAddress",
                event.currentTarget.value === "" ? null : event.currentTarget.value,
              )
            }
          />
        )}
      </Field>
      <ExcludedProductsField
        value={draft.excludedProductIds}
        onChange={(value) => set("excludedProductIds", value)}
      />
    </div>
  );
}

function RequestPolicyEditor(props: { readonly exported: ProfileExport }) {
  const saved = props.exported.profile.requestPolicy;
  const [draft, setDraft] = useState<RequestPolicyConfig>(saved);
  const errors = validateRequestPolicy(draft);
  return (
    <SectionCard
      title="Email schedule"
      description="Changes apply to future orders only. Saving will not send emails right away."
    >
      <RequestPolicyForm draft={draft} onChange={setDraft} errors={errors} />
      <ProfileApplyFlow
        exported={props.exported}
        section="requestPolicy"
        draft={draft}
        invalid={hasErrors(errors)}
        dirty={JSON.stringify(draft) !== JSON.stringify(saved)}
        subject="Request policy"
      />
    </SectionCard>
  );
}

/** Says why no customer is emailed yet, and every step left before one is. */
function RequestsOffNote(props: { readonly saved: RequestPolicyConfig }) {
  const { setup, navigate } = useStudio();
  if (setup.status !== "ready" || emailsReviewRequests(setup.data)) return null;
  const { host, requests } = setup.data;
  const member = isMember(setup.data);
  const sender = requests.deploymentSender;
  const senderLabel = SENDER_OPTIONS.find((option) => option.value === sender)?.label ?? sender;
  const steps = [
    requests.enabled ? null : "turn on Send review requests after delivery",
    props.saved.senderName?.trim() ? null : "add a sender name",
    props.saved.postalAddress?.trim() ? null : "add a postal address",
    requests.senderConfigured && requests.senderAdapter !== "capture"
      ? null
      : senderLabel
        ? `set Sending method to ${senderLabel}`
        : "set Sending method to one other than test mode",
  ].filter((step) => step !== null);
  const next = member
    ? `${ASK_A_LEAD} to ${host.connected ? "set up review requests" : "connect the store"}.`
    : !host.connected
      ? "Orders reach Reviews after your store is connected."
      : sender === null
        ? "Reviews cannot send email here yet. Ask the person who set up Reviews for your organization to set up email sending."
        : steps.length > 0
          ? `To start, ${new Intl.ListFormat("en-US").format(steps)} below. Then choose Review changes, then Approve and apply.`
          : null;
  if (next === null) return null;
  return (
    <FirstRunNote
      title={
        !requests.enabled
          ? "Review requests are off"
          : requests.senderAdapter === "capture"
            ? "Review requests are in test mode"
            : "No review emails go out yet"
      }
      {...(member || host.connected
        ? {}
        : {
            action: {
              label: "Connect your store",
              onClick: () => navigate("settings", { tab: "setup" }),
            },
          })}
    >
      {requests.enabled ? "No customer gets an email." : "No customer is asked for a review."}{" "}
      {next}
    </FirstRunNote>
  );
}

function RequestsTab() {
  const { client } = useStudio();
  const health = useResource<RequestHealthSnapshot>(REQUEST_HEALTH_KEY, () =>
    client.getRequestHealth(),
  );
  const exported = useProfileExport();
  return (
    <>
      <ResourceView resource={health} label="request health">
        {(data) => <RequestHealthCard byState={data.byState} byExitReason={data.byExitReason} />}
      </ResourceView>
      <ResourceView resource={exported} label="request policy">
        {(data) => (
          <>
            <RequestsOffNote saved={data.profile.requestPolicy} />
            <RequestPolicyEditor key={data.version} exported={data} />
          </>
        )}
      </ResourceView>
    </>
  );
}

const CODE_PREFIX = /^[A-Z0-9]{2,12}$/;
const MAX_PERCENT = 95;
const MAX_FIXED_CENTS = 100_000;
const MAX_MIN_ORDER_CENTS = 2_147_483_647;

export function validateIncentive(
  input: AdminIncentiveProgramInput,
): FieldErrors<AdminIncentiveProgramInput> {
  const errors: { -readonly [K in keyof AdminIncentiveProgramInput]?: string } = {};
  if (input.rewardType === "percentage_off") {
    if (
      !Number.isInteger(input.rewardValue) ||
      input.rewardValue < 1 ||
      input.rewardValue > MAX_PERCENT
    )
      errors.rewardValue = `Enter a whole percentage from 1 to ${MAX_PERCENT}.`;
  } else if (input.rewardType === "fixed_amount_off") {
    if (
      !Number.isInteger(input.rewardValue) ||
      input.rewardValue < 1 ||
      input.rewardValue > MAX_FIXED_CENTS
    )
      errors.rewardValue = "Enter an amount from 0.01 to 1,000.00.";
    if (input.currencyCode === null || !isSupportedCurrencyCode(input.currencyCode))
      errors.currencyCode = "Use a supported 3-letter currency code such as USD.";
  }
  if (
    input.minOrderCents !== null &&
    (!Number.isInteger(input.minOrderCents) ||
      input.minOrderCents < 0 ||
      input.minOrderCents > MAX_MIN_ORDER_CENTS)
  )
    errors.minOrderCents = "Enter 0 or more, or leave it empty for no minimum.";
  if (!CODE_PREFIX.test(input.codePrefix))
    errors.codePrefix = "Use 2 to 12 capital letters or numbers.";
  if (
    !Number.isInteger(input.expiresInDays) ||
    input.expiresInDays < 1 ||
    input.expiresInDays > 365
  )
    errors.expiresInDays = "Enter a number of days from 1 to 365.";
  const problem = disclosureProblem(input.disclosureText);
  if (problem === "length") errors.disclosureText = "Write 8 to 240 characters.";
  else if (problem === "markup") errors.disclosureText = "Use plain text without HTML.";
  else if (problem === "rating_gated")
    errors.disclosureText =
      "The disclosure cannot tie the reward to a rating. Every reviewer gets the same reward.";
  return errors;
}

export function rewardLabel(row: {
  readonly rewardType: AdminIncentiveProgramInput["rewardType"];
  readonly rewardValue: number;
  readonly currencyCode: string | null;
}): string {
  if (row.rewardType === "free_shipping") return "Free shipping";
  if (row.rewardType === "percentage_off") return `${row.rewardValue}% off`;
  return `${new Intl.NumberFormat("en-US", { style: "currency", currency: row.currencyCode ?? "USD" }).format(row.rewardValue / 100)} off`;
}

function centsToDollars(cents: number | null): string {
  return cents === null || !Number.isFinite(cents) ? "" : (cents / 100).toFixed(2);
}

function dollarsToCents(text: string): number | null {
  if (text.trim() === "") return null;
  const value = Number(text);
  return Number.isFinite(value) ? Math.round(value * 100) : Number.NaN;
}

export function EqualRewardNotice() {
  return (
    <div
      data-equal-reward=""
      className="flex min-w-0 items-start gap-2 rounded-ds-md border border-ds-line bg-ds-accent-soft px-3 py-2 text-sm text-ds-foreground"
    >
      <Scale aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0">
        <p className="font-medium">{EQUAL_REWARD_NOTICE}</p>
        <p className="text-xs text-ds-muted">
          Offer the same reward regardless of rating. Tying coupons to positive reviews breaks FTC
          rules.
        </p>
      </div>
    </div>
  );
}

export function IncentiveForm(props: {
  readonly draft: AdminIncentiveProgramInput;
  readonly onChange: (next: AdminIncentiveProgramInput) => void;
  readonly errors: FieldErrors<AdminIncentiveProgramInput>;
}) {
  const { draft, onChange, errors } = props;
  const set = <K extends keyof AdminIncentiveProgramInput>(
    key: K,
    value: AdminIncentiveProgramInput[K],
  ) => onChange({ ...draft, [key]: value });
  const changeType = (rewardType: AdminIncentiveProgramInput["rewardType"]) =>
    onChange({
      ...draft,
      rewardType,
      rewardValue:
        rewardType === "percentage_off" ? 10 : rewardType === "fixed_amount_off" ? 500 : 0,
      currencyCode: rewardType === "fixed_amount_off" ? (draft.currencyCode ?? "USD") : null,
    });
  return (
    <div className="min-w-0 space-y-4">
      <ToggleField
        label="Thank reviewers with a coupon"
        description="A coupon is issued after a review is submitted and passes checks."
        checked={draft.enabled}
        onChange={(enabled) => set("enabled", enabled)}
      />
      <div className="grid min-w-0 gap-4 sm:grid-cols-2">
        <SelectField
          label="Reward"
          value={draft.rewardType}
          options={[
            { value: "percentage_off", label: "Percent off" },
            { value: "fixed_amount_off", label: "Amount off" },
            { value: "free_shipping", label: "Free shipping" },
          ]}
          onChange={changeType}
        />
        {draft.rewardType === "percentage_off" ? (
          <NumberField
            label="Percent off"
            hint={`1 to ${MAX_PERCENT}.`}
            value={draft.rewardValue}
            min={1}
            max={MAX_PERCENT}
            error={errors.rewardValue}
            onChange={(value) => set("rewardValue", value)}
          />
        ) : null}
        {draft.rewardType === "fixed_amount_off" ? (
          <>
            <Field
              label="Amount off"
              hint="In the currency below."
              error={errors.rewardValue ?? null}
            >
              {(id) => (
                <input
                  id={id}
                  inputMode="decimal"
                  className={`${inputClass} tabular-nums`}
                  defaultValue={centsToDollars(draft.rewardValue)}
                  onChange={(event) => {
                    const cents = dollarsToCents(event.currentTarget.value);
                    set("rewardValue", cents ?? Number.NaN);
                  }}
                />
              )}
            </Field>
            <Field
              label="Currency"
              hint="3-letter code, for example USD."
              error={errors.currencyCode ?? null}
            >
              {(id) => (
                <input
                  id={id}
                  className={`${inputClass} uppercase`}
                  maxLength={3}
                  value={draft.currencyCode ?? ""}
                  onChange={(event) => set("currencyCode", event.currentTarget.value.toUpperCase())}
                />
              )}
            </Field>
          </>
        ) : null}
        <Field
          label="Minimum order"
          hint="Optional. Leave empty for no minimum."
          error={errors.minOrderCents ?? null}
        >
          {(id) => (
            <input
              id={id}
              inputMode="decimal"
              className={`${inputClass} tabular-nums`}
              defaultValue={centsToDollars(draft.minOrderCents)}
              onChange={(event) => set("minOrderCents", dollarsToCents(event.currentTarget.value))}
            />
          )}
        </Field>
        <Field
          label="Coupon prefix"
          hint="Codes start with this, for example THANKS."
          error={errors.codePrefix ?? null}
        >
          {(id) => (
            <input
              id={id}
              className={`${inputClass} font-mono uppercase`}
              maxLength={12}
              value={draft.codePrefix}
              onChange={(event) => set("codePrefix", event.currentTarget.value.toUpperCase())}
            />
          )}
        </Field>
        <NumberField
          label="Days until the coupon expires"
          hint="1 to 365."
          value={draft.expiresInDays}
          min={1}
          max={365}
          error={errors.expiresInDays}
          onChange={(value) => set("expiresInDays", value)}
        />
      </div>
      <ToggleField
        label="Require a photo or video"
        description="Reviewers must attach media to get the coupon, whatever their rating."
        checked={draft.requireMedia}
        onChange={(requireMedia) => set("requireMedia", requireMedia)}
      />
      <Field
        label="Disclosure shown with the review"
        hint="Shoppers see this next to reviews written by rewarded customers."
        error={errors.disclosureText ?? null}
      >
        {(id) => (
          <textarea
            id={id}
            rows={3}
            className={inputClass}
            value={draft.disclosureText}
            onChange={(event) => set("disclosureText", event.currentTarget.value)}
          />
        )}
      </Field>
    </div>
  );
}

function toInput(program: AdminIncentiveProgram): AdminIncentiveProgramInput {
  return {
    enabled: program.enabled,
    rewardType: program.rewardType,
    rewardValue: program.rewardValue,
    currencyCode: program.currencyCode,
    minOrderCents: program.minOrderCents,
    codePrefix: program.codePrefix,
    expiresInDays: program.expiresInDays,
    requireMedia: program.requireMedia,
    disclosureText: program.disclosureText,
  };
}

/**
 * What saving may send. Turning the program off never needs a valid draft: it saves the stored
 * program, switched off, so a bad edit cannot block it or reach the API.
 */
export function incentiveSubmission(
  draft: AdminIncentiveProgramInput,
  saved: AdminIncentiveProgramInput,
): {
  readonly blocking: FieldErrors<AdminIncentiveProgramInput>;
  readonly payload: AdminIncentiveProgramInput;
} {
  const errors = validateIncentive(draft);
  if (draft.enabled) return { blocking: errors, payload: draft };
  if (saved.enabled) return { blocking: {}, payload: { ...saved, enabled: false } };
  return { blocking: {}, payload: hasErrors(errors) ? { ...saved, enabled: false } : draft };
}

function IncentiveEditor(props: { readonly program: AdminIncentiveProgram }) {
  const { client } = useStudio();
  const saved = toInput(props.program);
  const [draft, setDraft] = useState<AdminIncentiveProgramInput>(saved);
  const errors = validateIncentive(draft);
  const { blocking, payload } = incentiveSubmission(draft, saved);
  const save = useAction(
    (input: AdminIncentiveProgramInput) => client.updateIncentiveProgram(input),
    {
      success: "Incentive program saved.",
    },
  );
  return (
    <SectionCard
      title="Thank-you coupons"
      description="Thank customers for honest reviews with the same reward for every rating."
      badge={<Badge tone={saved.enabled ? "ok" : "neutral"}>{saved.enabled ? "On" : "Off"}</Badge>}
    >
      <EqualRewardNotice />
      <IncentiveForm draft={draft} onChange={setDraft} errors={errors} />
      <ApplyApproval
        summary={
          <p>Save the incentive program for this store. New reviews follow it right away.</p>
        }
        pending={save.pending}
        disabled={hasErrors(blocking) || JSON.stringify(payload) === JSON.stringify(saved)}
        onApprove={() => void save.run(payload)}
      />
    </SectionCard>
  );
}

const STATE_LABELS: Readonly<Record<AdminIncentiveIssuance["state"], string>> = {
  issued: "Issued",
  revoked: "Revoked",
  erased: "Erased",
};

export function IssuancesTable(props: { readonly rows: readonly AdminIncentiveIssuance[] }) {
  const formatTime = useStoreTime();
  if (props.rows.length === 0)
    return (
      <Empty
        title="No coupons issued yet"
        description="Coupons appear here after rewarded reviews are submitted."
      />
    );
  return (
    <div className="overflow-x-auto">
      <table
        data-issuances=""
        className="w-full whitespace-nowrap text-left text-sm tabular-nums [overflow-wrap:normal]"
      >
        <thead>
          <tr className="border-b border-ds-line text-ds-muted">
            <th className="px-2 py-2 font-medium">Coupon</th>
            <th className="px-2 py-2 font-medium">Reward</th>
            <th className="px-2 py-2 font-medium">Status</th>
            <th className="px-2 py-2 font-medium">Issued</th>
            <th className="px-2 py-2 font-medium">Expires</th>
          </tr>
        </thead>
        <tbody>
          {props.rows.map((row) => (
            <tr key={row.id} className="border-b border-ds-line last:border-0">
              <td className="px-2 py-2 font-mono">{row.couponCode ?? "-"}</td>
              <td className="px-2 py-2">{rewardLabel(row)}</td>
              <td className="px-2 py-2">{STATE_LABELS[row.state]}</td>
              <td className="px-2 py-2">{formatTime(row.issuedAt)}</td>
              <td className="px-2 py-2">{formatTime(row.expiresAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function IncentivesTab() {
  const { client } = useStudio();
  const program = useResource<AdminIncentiveProgram>(INCENTIVE_PROGRAM_KEY, () =>
    client.getIncentiveProgram(),
  );
  const issuances = useResource<readonly AdminIncentiveIssuance[]>(INCENTIVE_ISSUANCES_KEY, () =>
    client.listIncentiveIssuances(),
  );
  return (
    <>
      <ResourceView resource={program} label="incentive program">
        {(data) => <IncentiveEditor key={new Date(data.updatedAt).getTime()} program={data} />}
      </ResourceView>
      <SectionCard title="Recent coupons" description="Latest thank-you coupons sent to customers.">
        <ResourceView resource={issuances} label="issued coupons">
          {(rows) => <IssuancesTable rows={rows} />}
        </ResourceView>
      </SectionCard>
    </>
  );
}

export function CollectView(): ReactNode {
  return (
    <Page>
      <PageHeader
        title="Requests"
        description="Send review requests after delivery and manage thank-you coupons."
      />
      <RouteTabs panels={{ requests: <RequestsTab />, incentives: <IncentivesTab /> }} />
    </Page>
  );
}
