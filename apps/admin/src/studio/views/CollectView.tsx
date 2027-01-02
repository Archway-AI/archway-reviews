import { analyticsKey } from "./analytics/words.ts";
import { RequestPreview } from "./RequestPreview.tsx";
import { OneOffRequestCard } from "./OneOffRequest.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@archwayai/ui/ui";
import { Badge, RadioGroup, Disclosure } from "@archwayai/ui";
import { rewardLabel } from "./reward.ts";
export { rewardLabel } from "./reward.ts";
import { DraftGuard } from "../DraftGuard.tsx";
import { catalogName, useCatalogProducts } from "./catalog/products.ts";
import { ProductPicker } from "./reviews/ProductPicker.tsx";
import { Segmented } from "../ui.tsx";
import { PageActions } from "@archwayai/ui/frame";
import {
  Button,
  Switch,
  SelectField,
  Checkbox,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@archwayai/ui";
import { Scale, TriangleAlert } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { trimTrailingSlashes } from "../../../../../src/domain/base-url.ts";
import {
  DEFAULT_EMAIL_TEMPLATE,
  EMAIL_TEXT_FIELDS,
  assembledEmailCopyIsRatingGated,
  type EmailAccentColor,
  type EmailCopyProblem,
  emailCopyProblem,
  type EmailTemplateConfig,
  type EmailTextField,
  isEmailAccentColor,
  previewCollectPath,
  renderReviewRequestEmail,
  safeHttpsUrl,
  SAMPLE_EMAIL_ITEMS,
} from "../../../../../src/domain/email-template.ts";
import { DEFAULT_LOCALE, isLocale, type Locale } from "../../../../../src/domain/locales.ts";
import { LOCALE_OPTIONS, localeOptionLabel } from "../locale-options.ts";
import {
  disclosureProblem,
  INCENTIVIZED_REVIEW_LABEL,
  isDefaultIncentiveDisclosure,
  renderStructuredIncentiveDisclosure,
  vettedIncentiveDisclosureFor,
} from "../../../../../src/domain/incentive-disclosure.ts";
import {
  INCENTIVE_DISCLOSURE_STYLES,
  type IncentiveDisclosureStyle,
  incentiveDisclosureEntryOf,
  DisclosurePreview,
  incentiveDisclosureText,
  MATERIAL_CONNECTION_NOTE,
} from "./disclosure-presets.tsx";
import {
  formatMinorUnitAmount,
  fromMinorUnits,
  isSupportedCurrencyCode,
  minorUnitDigits,
  needsAmountReconciliation,
  parseMinorUnitAmount,
  toMinorUnits,
  withinRewardCap,
  withRewardValue,
} from "../../../../../src/domain/incentive-program.ts";
import type {
  ProfileExport,
  RequestPolicyConfig,
} from "../../../../../src/domain/reviews-profile.ts";
import { isStorefrontPath, STOREFRONT_PATH_MAX } from "../../../../../src/domain/qr-link.ts";
import { isSafeKey } from "../../../../../src/domain/safe-key.ts";
import {
  DEFAULT_SMS_SETTINGS,
  parseSmsSettings,
  renderSmsRequestText,
  SMS_TEMPLATE_MAX,
  type SmsRequestSettings,
} from "../../../../../src/domain/sms-settings.ts";
import {
  type AdminIncentiveIssuance,
  type AdminIncentiveProgram,
  type AdminIncentiveProgramInput,
  type AdminQrCode,
  type RequestEmailStep,
  type RequestEmailTestSendResult,
  type RequestHealthSnapshot,
  ReviewsAdminApiError,
} from "../../client.ts";
import { RequestHealthCard, RequestHealthDetails } from "../../index.tsx";
import { activeTab } from "../routes.ts";
import { CustomQuestionsPanel } from "./settings/CustomQuestionsPanel.tsx";
import {
  describeError,
  useTenant,
  tenantBlock,
  useAction,
  useReadAction,
  useResource,
  useStudio,
} from "../runtime.tsx";
import {
  ApplyApproval,
  CopyField,
  Empty,
  Field,
  inputClass,
  Mono,
  Page,
  PageHeader,
  ResourceView,
  RouteTabs,
  SectionCard,
  useStoreTime,
} from "../ui.tsx";
import {
  type FieldErrors,
  formatValue,
  hasErrors,
  ProfileApplyFlow,
  useProfileExport,
  validateRequestPolicy,
} from "./profile-edit.tsx";

export const REQUEST_HEALTH_KEY = "getRequestHealth";
export const INCENTIVE_PROGRAM_KEY = "getIncentiveProgram";
export const INCENTIVE_ISSUANCES_KEY = "listIncentiveIssuances";

export const EQUAL_REWARD_NOTICE = "Every reviewer gets the same reward whatever their rating.";

function NumberField(props: {
  readonly label: string;
  readonly hint?: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly error: string | undefined;
  readonly onChange: (value: number) => void;
}) {
  return (
    <Field label={props.label} hint={props.hint ?? ""} error={props.error ?? null}>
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

function PolicySelect<T extends string>(props: {
  readonly label: string;
  readonly hint?: string;
  readonly value: T;
  readonly options: readonly { readonly value: T; readonly label: string }[];
  readonly onChange: (value: T) => void;
}) {
  return (
    <Field label={props.label} hint={props.hint ?? ""}>
      {(id) => (
        <SelectField
          id={id}
          value={props.value}
          options={props.options}
          onValueChange={(v) => props.onChange(v as T)}
        />
      )}
    </Field>
  );
}

function ScheduleMenu(props: {
  label: string;
  min: number;
  max: number;
  value: number;
  error?: string | undefined;
  hint: string;
  compact?: boolean;
  format: (n: number) => string;
  onChange: (n: number) => void;
}) {
  const id = useId();
  const options = Array.from({ length: props.max - props.min + 1 }, (_, i) => {
    const n = i + props.min;
    return { value: String(n), label: props.format(n) };
  });
  const selection = {
    value: String(props.value),
    onValueChange: (value: string) => props.onChange(Number(value)),
  };
  if (props.compact)
    return (
      <div className="border-t border-ds-line pt-2">
        <div className="flex items-center justify-between gap-2 text-sm">
          <div>
            <label className="text-[0.8125rem] leading-[1.125rem] text-ds-muted" htmlFor={id}>
              {props.label}
            </label>
            <p className="text-[0.8125rem] leading-[1.125rem] text-ds-muted">{props.hint}</p>
          </div>
          <Select {...selection}>
            <SelectTrigger id={id}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {options.map(({ value, label }) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {props.error ? (
          <p role="alert" className="text-xs text-ds-danger">
            {props.error}
          </p>
        ) : null}
      </div>
    );
  return (
    <Field label={props.label} hint={props.hint} error={props.error ?? null}>
      {(fieldId) => <SelectField id={fieldId} {...selection} options={options} />}
    </Field>
  );
}
function ExcludedProductsField(props: {
  readonly setText: (text: string) => void;
  readonly products?: ReturnType<typeof useCatalogProducts> | undefined;
  readonly value: readonly string[];
  readonly onChange: (value: readonly string[]) => void;
}) {
  const [names, setNames] = useState<Record<string, string>>({});
  return (
    <Field label="Leave out these products" hint="Customers who bought only these get no request.">
      {(id) => (
        <div className="space-y-2">
          <ProductPicker
            id={id}
            placeholder="Choose a product"
            value={null}
            pageReviews={[]}
            onChange={(product) => {
              if (!product) return;
              if (product.name)
                setNames((current) => ({ ...current, [product.id]: product.name! }));
              const next = [...new Set([...props.value, product.id])];
              props.setText(next.join("\n"));
              props.onChange(next);
            }}
          />
          {props.value.map((value, i) => {
            const label =
              names[value] ||
              (props.products && catalogName(props.products, value)) ||
              "Product " + (i + 1);
            return (
              <div key={i} className="flex items-center justify-between text-sm">
                {label}
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={"Remove " + label}
                  onClick={() => {
                    const next = props.value.filter((_, index) => index !== i);
                    props.setText(next.join("\n"));
                    props.onChange(next);
                  }}
                >
                  Remove
                </Button>
              </div>
            );
          })}
        </div>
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

/**
 * Drops the Archway Campaigns option when Archway's own apps are off. A setting already saved as
 * Campaigns stays listed so the select never shows a blank.
 */
function sendingOptions<T extends { readonly value: string }>(
  options: readonly T[],
  archwayIntegrations: boolean,
  current: string,
): readonly T[] {
  return archwayIntegrations
    ? options
    : options.filter((option) => option.value !== "campaigns" || option.value === current);
}

export function RequestPolicyForm(props: {
  /** False hides Archway-only sending methods. Defaults to true. */
  readonly archwayIntegrations?: boolean;
  readonly products?: ReturnType<typeof useCatalogProducts>;
  readonly details?: React.ReactNode;
  readonly seeEmail?: () => void;
  readonly reward?: import("react").ReactNode;
  readonly draft: RequestPolicyConfig;
  readonly onChange: (next: RequestPolicyConfig) => void;
  readonly errors: FieldErrors<RequestPolicyConfig>;
}) {
  const { draft, onChange, errors } = props;
  const [text, setText] = useState(draft.excludedProductIds.join("\n"));
  const set = <K extends keyof RequestPolicyConfig>(key: K, value: RequestPolicyConfig[K]) =>
    onChange({ ...draft, [key]: value });
  return (
    <div className="grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
      <div className="min-w-0 space-y-4">
        <SectionCard title="Who we ask">
          <div>
            <PolicySelect
              label="Customers"
              value={draft.consentMode}
              options={[
                { value: "subscribed_only", label: "Everyone who gets marketing email" },
                {
                  value: "existing_customer_optout",
                  label: "Existing customers unless they opt out",
                },
              ]}
              onChange={(value) => set("consentMode", value)}
            />
          </div>
          <ExcludedProductsField
            setText={setText}
            products={props.products}
            value={draft.excludedProductIds}
            onChange={(value) => set("excludedProductIds", value)}
          />
        </SectionCard>
        <SectionCard
          title="When to ask"
          actions={
            <Switch
              aria-label={
                draft.delayBasis === "delivered"
                  ? "Send review requests after delivery"
                  : "Send review requests after shipping"
              }
              checked={draft.enabled}
              onCheckedChange={(enabled) => set("enabled", enabled)}
            />
          }
        >
          <div className="grid min-w-0 gap-4 sm:grid-cols-2">
            <ScheduleMenu
              format={(n) =>
                n + " days after " + (draft.delayBasis === "delivered" ? "delivery" : "shipping")
              }
              label="First email"
              hint="0 to 365 days"
              value={draft.delayDays}
              min={0}
              max={365}
              error={errors.delayDays}
              onChange={(value) => set("delayDays", value)}
            />
            <ScheduleMenu
              format={(n) => n + " days later"}
              label="Reminder"
              hint="1 to 90 days"
              value={draft.reminderDelayDays}
              min={1}
              max={90}
              error={errors.reminderDelayDays}
              onChange={(value) => set("reminderDelayDays", value)}
            />
            <ScheduleMenu
              format={(n) => n + " days after shipping"}
              label="If delivery is never confirmed"
              hint="0 to 365 days from fulfilment"
              value={draft.fallbackDays}
              min={0}
              max={365}
              error={errors.fallbackDays}
              onChange={(value) => set("fallbackDays", value)}
            />
            <ScheduleMenu
              format={(n) => "After " + n + " days"}
              label="Ask the same person again"
              hint="1 to 90 days"
              value={draft.dedupWindowDays}
              min={1}
              max={90}
              error={errors.dedupWindowDays}
              onChange={(value) => set("dedupWindowDays", value)}
            />
          </div>
          <ScheduleMenu
            compact
            format={(n) => String(n)}
            label="Reminders"
            hint="0 to 2 reminders"
            value={draft.reminders}
            min={0}
            max={2}
            error={errors.reminders}
            onChange={(value) => set("reminders", value)}
          />
        </SectionCard>
        <RequestPreview policy={draft} />
      </div>
      <div className="min-w-0 space-y-4">
        <SectionCard title="Sending settings">
          <PolicySelect
            label="Sending method"
            value={draft.senderAdapter}
            options={sendingOptions(
              SENDER_OPTIONS,
              props.archwayIntegrations !== false,
              draft.senderAdapter,
            )}
            onChange={(value) => set("senderAdapter", value)}
          />
          <PolicySelect
            label="Count the delay from"
            value={draft.delayBasis}
            options={[
              { value: "delivered", label: "Delivery" },
              { value: "fulfilled", label: "Fulfilment" },
            ]}
            onChange={(value) => set("delayBasis", value)}
          />
          <Field
            label="Sender domain"
            hint="Use a verified sender domain for your own address."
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
          <Field label="From" error={errors.senderName ?? null}>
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
          <p className="flex justify-between text-[0.8125rem] leading-[1.125rem] text-ds-muted">
            Sent by{" "}
            <span>{SENDER_OPTIONS.find((o) => o.value === draft.senderAdapter)?.label}</span>
          </p>
          <ScheduleMenu
            format={(n) => String(n)}
            compact
            label="Products in one email"
            hint="1 to 7 products"
            value={draft.maxProductsPerRequest}
            min={1}
            max={7}
            error={errors.maxProductsPerRequest}
            onChange={(value) => set("maxProductsPerRequest", value)}
          />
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
          {props.seeEmail ? (
            <Button size="sm" variant="secondary" onClick={props.seeEmail}>
              See the email
            </Button>
          ) : null}
          <Disclosure open={!!errors.excludedProductIds} openOnError summary="For developers">
            <div className="space-y-3 pt-3">
              <label className="block text-sm">
                Product IDs to leave out, one per line
                {errors.excludedProductIds ? (
                  <span role="alert" className="block text-xs text-ds-danger">
                    {errors.excludedProductIds}
                  </span>
                ) : null}
                <textarea
                  aria-label="Product IDs, one per line"
                  rows={3}
                  className={`${inputClass} text-sm`}
                  value={text}
                  onChange={(event) => {
                    setText(event.currentTarget.value);
                    set(
                      "excludedProductIds",
                      event.currentTarget.value
                        .split(/[\s,]+/)
                        .map((entry) => entry.trim())
                        .filter(Boolean),
                    );
                  }}
                />
              </label>
            </div>
          </Disclosure>
        </SectionCard>
        {props.details}
        {props.reward}
      </div>
    </div>
  );
}
function RequestPolicyEditor(props: {
  readonly exported: ProfileExport;
  readonly health: React.ReactNode;
  readonly details: React.ReactNode;
}) {
  const products = useCatalogProducts();
  const { client, setTab, session } = useStudio();
  const program = useResource(INCENTIVE_PROGRAM_KEY, () => client.getIncentiveProgram());
  const billing = useResource("getBillingSubscription", () => client.getBillingSubscription());
  const saved = props.exported.profile.requestPolicy;
  const [draft, setDraft] = useState<RequestPolicyConfig>(saved);
  const [epoch, reset] = useState(0);
  const errors = validateRequestPolicy(draft);
  return (
    <>
      {!draft.senderDomain ? (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-ds-md border border-ds-line bg-ds-subtle p-3 text-sm lg:col-span-2"
        >
          <span>
            <TriangleAlert aria-hidden className="inline size-4 text-ds-warning" />{" "}
            <strong>No custom sender domain.</strong> Requests use the default domain. Add a
            verified domain to send from your store.
          </span>
          <Button size="sm" onClick={() => setTab("email")}>
            Open Email
          </Button>
        </div>
      ) : null}
      {props.health}
      <RequestPolicyForm
        archwayIntegrations={session.archwayIntegrationsEnabled}
        details={props.details}
        products={products}
        seeEmail={() => setTab("email")}
        reward={
          <ResourceView resource={program} label="thank-you code">
            {(p) => (
              <IncentiveEditor
                key={new Date(p.updatedAt).getTime()}
                program={p}
                writable={
                  billing.status === "ready" &&
                  !billing.stale &&
                  billing.data.entitlements.active &&
                  billing.data.entitlements.capabilities.incentiveCoupons
                }
                openRewards={() => setTab("incentives")}
              />
            )}
          </ResourceView>
        }
        key={epoch}
        draft={draft}
        onChange={setDraft}
        errors={errors}
      />
      <ProfileApplyFlow
        exported={props.exported}
        section="requestPolicy"
        draft={draft}
        invalid={hasErrors(errors)}
        dirty={JSON.stringify(draft) !== JSON.stringify(saved)}
        onDiscard={() => {
          reset((n) => n + 1);
          setDraft(saved);
        }}
        subject="Request policy"
      />
    </>
  );
}

const SMS_PROVIDER_OPTIONS = [
  { value: "capture", label: "Test mode, no texts sent" },
  { value: "twilio", label: "Twilio" },
  { value: "campaigns", label: "Archway Campaigns" },
  { value: "shadow_sink", label: "Shadow mode, recorded only" },
] as const satisfies readonly {
  readonly value: SmsRequestSettings["provider"];
  readonly label: string;
}[];

/** The parser's message for one SMS field, without its `sms.<field>` prefix. */
function smsErrors(sms: SmsRequestSettings): Partial<Record<keyof SmsRequestSettings, string>> {
  const issues: string[] = [];
  parseSmsSettings(sms, undefined, "sms", issues);
  const errors: Partial<Record<keyof SmsRequestSettings, string>> = {};
  for (const issue of issues) {
    const match = /^sms\.([A-Za-z]+) (.*)$/.exec(issue);
    const key = match?.[1] as keyof SmsRequestSettings | undefined;
    if (key && match && !errors[key])
      errors[key] =
        match[2] === "must include {{link}}"
          ? "Add the review link using {{link}}."
          : `This ${match[2]}.`;
  }
  return errors;
}

export function SmsPolicyForm(props: {
  /** False hides Archway-only sending methods. Defaults to true. */
  readonly archwayIntegrations?: boolean;
  readonly sms: SmsRequestSettings;
  readonly children?: ReactNode;
  readonly onChange: (next: SmsRequestSettings) => void;
}) {
  const { sms, onChange } = props;
  const errors = smsErrors(sms);
  const set = <K extends keyof SmsRequestSettings>(key: K, value: SmsRequestSettings[K]) =>
    onChange({ ...sms, [key]: value });
  const text = (
    key: "quietHoursStart" | "quietHoursEnd" | "timeZone",
    label: string,
    hint: string,
  ) => (
    <Field label={label} hint={hint} error={errors[key] ?? null}>
      {(id) => (
        <input
          id={id}
          className={inputClass}
          autoComplete="off"
          value={sms[key]}
          onChange={(event) => set(key, event.currentTarget.value)}
        />
      )}
    </Field>
  );
  return (
    <div className="grid gap-5 items-start lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
      <SectionCard
        title="Send review requests by text"
        description="Only to customers who agreed to texts at checkout. Texts follow the email schedule outside quiet hours. Changes apply to future orders only."
        actions={
          <Switch
            aria-label="Send review requests by text"
            checked={sms.enabled}
            onCheckedChange={(enabled) => set("enabled", enabled)}
          />
        }
      >
        <div className="grid min-w-0 gap-4 sm:grid-cols-2">
          <PolicySelect
            label="Sending method"
            value={sms.provider}
            options={sendingOptions(
              SMS_PROVIDER_OPTIONS,
              props.archwayIntegrations !== false,
              sms.provider,
            )}
            onChange={(value) => set("provider", value)}
          />
          <Field
            label="Sender number"
            hint="In international format, for example +15551234567."
            error={errors.senderNumber ?? null}
          >
            {(id) => (
              <input
                id={id}
                className={`${inputClass} font-mono`}
                inputMode="tel"
                autoComplete="off"
                value={sms.senderNumber ?? ""}
                onChange={(event) =>
                  set(
                    "senderNumber",
                    event.currentTarget.value === "" ? null : event.currentTarget.value,
                  )
                }
              />
            )}
          </Field>
        </div>
        <div className="grid gap-3 md:grid-cols-3">
          {text("quietHoursStart", "Quiet hours start", "24-hour time from 18:00 to 21:00.")}
          {text("quietHoursEnd", "Quiet hours end", "24-hour time from 08:00 to 10:00.")}
          {text("timeZone", "Time zone", "For example America/New_York.")}
        </div>
        <Field
          label="Message"
          hint={`Up to ${SMS_TEMPLATE_MAX} characters. Use {{storeName}} and {{link}}. Invite honest reviews only. We add the STOP line.`}
          error={errors.messageTemplate ?? null}
        >
          {(id) => (
            <textarea
              id={id}
              rows={3}
              className={`${inputClass} aria-invalid:border-ds-danger aria-invalid:focus-visible:outline-ds-danger`}
              aria-invalid={!!errors.messageTemplate}
              value={sms.messageTemplate}
              onChange={(event) => set("messageTemplate", event.currentTarget.value)}
            />
          )}
        </Field>
        {props.children}
      </SectionCard>
      <SectionCard title="Preview">
        <div className="min-w-0 rounded-ds-md bg-ds-subtle px-3 py-2.5">
          <p className="text-sm whitespace-pre-line text-ds-foreground [overflow-wrap:anywhere]">
            {renderSmsRequestText({
              template: sms.messageTemplate,
              storeName: "Your store",
              link: "https://r.example/abc123",
            })}
          </p>
        </div>
      </SectionCard>
    </div>
  );
}
function SmsPolicyEditor(props: { readonly exported: ProfileExport }) {
  const { session } = useStudio();
  const saved = props.exported.profile.requestPolicy;
  const [draft, setDraft] = useState<RequestPolicyConfig>(saved);
  const sms = draft.sms ?? DEFAULT_SMS_SETTINGS;
  const errors = smsErrors(sms);
  return (
    <SmsPolicyForm
      archwayIntegrations={session.archwayIntegrationsEnabled}
      sms={sms}
      onChange={(next) => setDraft({ ...draft, sms: next })}
    >
      {" "}
      <ProfileApplyFlow
        exported={props.exported}
        section="requestPolicy"
        draft={draft}
        invalid={Object.keys(errors).length > 0}
        dirty={JSON.stringify(draft) !== JSON.stringify(saved)}
        onDiscard={() => setDraft(saved)}
        subject="SMS requests"
      />
    </SmsPolicyForm>
  );
}

function SmsTab() {
  const exported = useProfileExport();
  return (
    <ResourceView resource={exported} label="SMS settings">
      {(data) => <SmsPolicyEditor key={data.version} exported={data} />}
    </ResourceView>
  );
}

function RequestsTab() {
  const { client } = useStudio();
  const analytics = useResource(analyticsKey("30d"), () => client.getAnalytics("30d"));
  const health = useResource<RequestHealthSnapshot>(REQUEST_HEALTH_KEY, () =>
    client.getRequestHealth(),
  );
  const exported = useProfileExport();
  const healthCard = (
    <ResourceView resource={health} label="request health">
      {(data) => (
        <RequestHealthCard
          recent={analytics.status === "ready" ? analytics.data.requests : null}
          summaryOnly={exported.status === "ready"}
          byState={data.byState}
          byExitReason={data.byExitReason}
        />
      )}
    </ResourceView>
  );
  return (
    <>
      {exported.status !== "ready" ? healthCard : null}
      <ResourceView resource={exported} label="request policy">
        {(data) => (
          <RequestPolicyEditor
            details={health.status === "ready" ? <RequestHealthDetails {...health.data} /> : null}
            health={healthCard}
            key={data.version}
            exported={data}
          />
        )}
      </ResourceView>
      <OneOffRequestCard />
    </>
  );
}

export const SAME_FORM_NOTICE = "All five stars open the same review form.";

export const RATING_GATED_COPY =
  "Every star leads to the same review form, so this text must invite honest reviews only. Don't ask for a particular rating or tie a reward to one.";

const COPY_PROBLEM_COPY: Readonly<Record<Exclude<EmailCopyProblem, "length">, string>> = {
  control: "Remove hidden characters such as tabs.",
  markup: "Use plain text without HTML.",
  placeholder: "Only {{storeName}} and {{productTitle}} can be filled in.",
  rating_gated: RATING_GATED_COPY,
};

/** The copy fields in form order. Limits and line handling come from `EMAIL_TEXT_FIELDS`. */
const COPY_FIELDS: readonly {
  readonly field: EmailTextField;
  readonly label: string;
  readonly hint: string;
}[] = [
  { field: "subjectTemplate", label: "Subject", hint: "The subject line of the first email." },
  {
    field: "reminderSubjectTemplate",
    label: "Reminder subject",
    hint: "The subject line of each reminder.",
  },
  { field: "heading", label: "Heading", hint: "The large title at the top of the email." },
  {
    field: "introBody",
    label: "Message",
    hint: "A short note under the heading. Leave a blank line to start a new paragraph.",
  },
  { field: "ctaLabel", label: "Button", hint: "The text on the main button." },
];

export function validateEmailTemplate(
  template: EmailTemplateConfig,
  senderName?: string | null,
  incentiveDisclosure?: string | null,
  postalAddress?: string | null,
): FieldErrors<EmailTemplateConfig> {
  const errors: { -readonly [K in keyof EmailTemplateConfig]?: string } = {};
  for (const { field } of COPY_FIELDS) {
    const problem = emailCopyProblem(field, template[field]);
    if (problem === "length")
      errors[field] = `Write 1 to ${EMAIL_TEXT_FIELDS[field].max} characters.`;
    else if (problem) errors[field] = COPY_PROBLEM_COPY[problem];
  }
  if (
    !errors.introBody &&
    assembledEmailCopyIsRatingGated(template, senderName, null, incentiveDisclosure, postalAddress)
  ) {
    errors.introBody = COPY_PROBLEM_COPY.rating_gated;
  }
  if (template.logoUrl !== null && safeHttpsUrl(template.logoUrl) === null)
    errors.logoUrl = "Use an https:// link to an image, without a password or # part.";
  if (!isEmailAccentColor(template.accentColor))
    errors.accentColor = "Use a 6-digit hex color such as #1A2B3C.";
  return errors;
}

export function SameFormNotice() {
  return (
    <p data-same-form="" className="text-[13px] leading-[18px] text-ds-muted">
      {SAME_FORM_NOTICE} A star only pre-fills the rating, and customers can change it. Ask for
      honest reviews, never a particular rating.
    </p>
  );
}

function EmailTemplateForm(props: {
  readonly step: RequestEmailStep;
  readonly onStep: (step: RequestEmailStep) => void;

  readonly draft: EmailTemplateConfig;
  readonly onChange: (next: EmailTemplateConfig) => void;
  readonly errors: FieldErrors<EmailTemplateConfig>;
}) {
  const { draft, onChange, errors } = props;
  const set = <K extends keyof EmailTemplateConfig>(key: K, value: EmailTemplateConfig[K]) =>
    onChange({ ...draft, [key]: value });
  const setAccent = (value: string) =>
    set(
      "accentColor",
      (value.startsWith("#") ? value : `#${value}`).toUpperCase() as EmailAccentColor,
    );
  return (
    <div className="min-w-0 space-y-4">
      <div className="flex items-center gap-2 text-[0.8125rem] leading-[1.125rem] text-ds-muted">
        Email
        <Segmented
          label="Which email"
          options={PREVIEW_STEPS}
          value={props.step}
          onChange={props.onStep}
        />
      </div>
      {COPY_FIELDS.map(({ field, label, hint }) => {
        if (
          (field === "subjectTemplate" && props.step !== "first") ||
          (field === "reminderSubjectTemplate" && props.step !== "reminder")
        ) {
          return errors[field] ? (
            <p key={field} role="alert">
              {label}: {errors[field]}
            </p>
          ) : null;
        }
        const { max, multiline } = EMAIL_TEXT_FIELDS[field];
        return (
          <Field
            key={field}
            label={field === "reminderSubjectTemplate" ? "Subject" : label}
            hint={hint}
            error={errors[field] ?? null}
          >
            {(id) =>
              multiline ? (
                <textarea
                  id={id}
                  rows={4}
                  maxLength={max}
                  className={inputClass}
                  value={draft[field]}
                  onChange={(event) => set(field, event.currentTarget.value)}
                />
              ) : (
                <input
                  id={id}
                  maxLength={max}
                  className={inputClass}
                  value={draft[field]}
                  onChange={(event) => set(field, event.currentTarget.value)}
                />
              )
            }
          </Field>
        );
      })}
      <p className="text-xs text-ds-muted">
        Any text can use {"{{storeName}}"} for your sender name and {"{{productTitle}}"} for the
        first product in the order.
      </p>
      <div className="grid min-w-0 gap-4">
        <Field
          label="Logo address"
          hint="Optional. An https:// link to your logo. Without one, the email shows your sender name."
          error={errors.logoUrl ?? null}
        >
          {(id) => (
            <input
              id={id}
              type="url"
              inputMode="url"
              autoComplete="off"
              placeholder="https://"
              className={inputClass}
              value={draft.logoUrl ?? ""}
              onChange={(event) =>
                set("logoUrl", event.currentTarget.value === "" ? null : event.currentTarget.value)
              }
            />
          )}
        </Field>
        <Field
          label="Accent color"
          hint="Used for the button and the stars. Button text turns black or white to stay readable."
          error={errors.accentColor ?? null}
        >
          {(id) => (
            <div className="flex min-w-0 gap-2">
              <input
                type="color"
                aria-label="Pick the accent color"
                className="h-9 w-12 shrink-0 cursor-pointer rounded-ds-sm border border-ds-line-strong bg-ds-card p-1"
                value={
                  isEmailAccentColor(draft.accentColor)
                    ? draft.accentColor.toLowerCase()
                    : "#000000"
                }
                onChange={(event) => setAccent(event.currentTarget.value)}
              />
              <input
                id={id}
                maxLength={7}
                autoComplete="off"
                spellCheck={false}
                className={`${inputClass} font-mono uppercase`}
                value={draft.accentColor}
                onChange={(event) => setAccent(event.currentTarget.value)}
              />
            </div>
          )}
        </Field>
      </div>
      {(["showProductThumbnails", "showQuickStarLinks"] as const).map((key) => (
        <label key={key} className="flex items-center gap-2 text-sm">
          <Checkbox checked={draft[key]} onCheckedChange={(v) => set(key, v === true)} />
          {key === "showProductThumbnails"
            ? "Show product pictures"
            : "Show stars that open the form"}
        </label>
      ))}
      <SameFormNotice />
    </div>
  );
}

type PreviewDevice = "desktop" | "mobile";

const PREVIEW_DEVICES = [
  { id: "desktop", label: "Desktop" },
  { id: "mobile", label: "Phone" },
] as const satisfies readonly { readonly id: PreviewDevice; readonly label: string }[];

/** Common inbox widths: a 600px desktop email column and a 375px phone screen. */
const FRAME_WIDTH: Readonly<Record<PreviewDevice, string>> = {
  desktop: "w-[600px] max-w-none",
  mobile: "w-[375px] max-w-full",
};

const PREVIEW_STEPS = [
  { id: "first", label: "First" },
  { id: "reminder", label: "Reminder" },
  { id: "reminder_2", label: "Last reminder" },
] as const satisfies readonly { readonly id: RequestEmailStep; readonly label: string }[];

/** The rendered email in a sandboxed frame: no scripts, no same-origin access. */
function EmailPreview(props: {
  readonly subject: string;
  readonly html: string;
  readonly step: RequestEmailStep;
  readonly onStep: (step: RequestEmailStep) => void;
  readonly storeLocale: Locale;
  readonly override: Locale | null;
  readonly onLocale: (language: Locale | null) => void;
}) {
  const [device, setDevice] = useState<PreviewDevice>(() =>
    typeof window !== "undefined" && window.matchMedia?.("(max-width: 639px)").matches
      ? "mobile"
      : "desktop",
  );
  return (
    <SectionCard
      title="Preview"
      actions={
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <Segmented
            label="Screen size"
            options={PREVIEW_DEVICES}
            value={device}
            onChange={setDevice}
          />
        </div>
      }
    >
      <Field
        label="Preview language"
        hint="Applies to this preview and test email only. Customer emails use the store language."
      >
        {(id) => (
          <select
            id={id}
            data-preview-language=""
            className={inputClass}
            value={props.override ?? ""}
            onChange={(event) => {
              const value = event.currentTarget.value;
              props.onLocale(isLocale(value) ? value : null);
            }}
          >
            <option value="">Store language · {localeOptionLabel(props.storeLocale)}</option>
            {LOCALE_OPTIONS.map(({ code, label }) => (
              <option key={code} value={code}>
                {label}
              </option>
            ))}
          </select>
        )}
      </Field>
      <div className="min-w-0 overflow-hidden rounded-ds-md border border-ds-line bg-ds-subtle">
        <p className="border-b border-ds-line bg-ds-card px-3 py-2 text-sm">
          <span className="text-ds-muted">Subject: </span>
          <span
            data-email-subject=""
            dir="auto"
            lang={props.override ?? props.storeLocale}
            className="font-medium text-ds-foreground"
          >
            {props.subject}
          </span>
        </p>
        <div className="overflow-x-auto sm:p-3">
          <iframe
            title="Email preview"
            sandbox=""
            srcDoc={props.html.replace(
              "</head>",
              "<style>body>table>tbody>tr>td>table{max-width:440px!important}td{text-align:center}table{margin-inline:auto}</style></head>",
            )}
            data-preview-device={device}
            className={`mx-auto block h-[920px] sm:h-[820px] shrink-0 rounded-ds-sm border-0 bg-white ${FRAME_WIDTH[device]}`}
          />
        </div>
      </div>
    </SectionCard>
  );
}

const EMAIL_ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface TestSendOutcome {
  readonly locale: Locale;
  readonly to: string;
  readonly result: RequestEmailTestSendResult;
}

function plainCode(code: string): string {
  return code.replaceAll("_", " ");
}

export function testSendMessage(outcome: TestSendOutcome): string {
  const { to, result } = outcome;
  if (result.provider === "capture")
    return `Test mode captured the email to ${to} instead of delivering it. Choose a sending method on the Schedule tab to deliver real emails.`;
  if (result.provider === "klaviyo_event" && result.sent) {
    return result.status === "queued"
      ? `Queued a Klaviyo test event for ${to}. The flow controls delivery.`
      : `Klaviyo accepted the test event for ${to}. The flow controls delivery.`;
  }
  if (result.sent && result.status === "queued")
    return `Queued for ${to} through ${formatValue(result.provider)}. Delivery is pending.`;
  if (result.sent)
    return `Test email sent. Sent to ${to} through ${formatValue(result.provider)}. Look for "${result.subject}".`;
  return `Not sent. ${formatValue(result.provider)} refused it: ${plainCode(result.suppressReason ?? result.status)}.`;
}

export function testSendError(error: unknown): string {
  if (error instanceof ReviewsAdminApiError) {
    if (error.status === 403) return "Only leads and moderators can send test emails.";
    if (error.status === 429) return "Wait a minute before sending another test.";
    if (error.status === 400) return "Check the email address and the template, then try again.";
  }
  const copy = describeError(error);
  if (
    error instanceof ReviewsAdminApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408
  )
    return `${copy.title}. ${copy.description}`;
  return "Test email could not be confirmed";
}

function TestSendCard(props: {
  readonly onStep: (step: RequestEmailStep) => void;
  readonly eventOnly: boolean;
  readonly locale: Locale;
  readonly draft: EmailTemplateConfig;
  readonly step: RequestEmailStep;
  readonly invalid: boolean;
}) {
  const { client } = useStudio();
  const [to, setTo] = useState("");
  const [outcome, setOutcome] = useState<TestSendOutcome | null>(null);
  const send = useAction(
    async (input: {
      readonly to: string;
      readonly emailTemplate: EmailTemplateConfig;
      readonly step: RequestEmailStep;
      readonly locale: Locale;
    }) => ({
      to: input.to,
      locale: input.locale,
      result: await client.sendTestRequestEmail(input),
    }),
    { invalidate: false, errorShownInline: () => true, onSuccess: setOutcome },
  );
  const address = to.trim();
  return (
    <SectionCard
      title="Send a test email"
      description={
        props.eventOnly
          ? "Sends a test event with sample products. The Klaviyo flow controls the final email and language."
          : `Sends the ${props.step === "first" ? "first email" : props.step === "reminder" ? "reminder" : "last reminder"} in ${localeOptionLabel(props.locale)} with sample products. The subject starts with [Test].`
      }
    >
      <Field label="Send to" hint="One email address." error={null}>
        {(id) => (
          <div className="flex min-w-0 flex-wrap gap-2 sm:flex-nowrap">
            <input
              id={id}
              type="email"
              inputMode="email"
              autoComplete="email"
              className={`${inputClass} flex-1`}
              value={to}
              onChange={(event) => setTo(event.currentTarget.value)}
            />
          </div>
        )}
      </Field>
      <PolicySelect
        label="Which email"
        value={props.step}
        options={[
          { value: "first", label: "First request" },
          { value: "reminder", label: "Reminder" },
          { value: "reminder_2", label: "Last reminder" },
        ]}
        onChange={props.onStep}
      />
      {props.invalid ? (
        <p className="text-xs text-ds-muted">Fix the highlighted fields to send a test.</p>
      ) : null}
      {outcome ? (
        <p
          role="status"
          data-test-send-result={outcome.result.sent ? outcome.result.status : "refused"}
          className="min-w-0 rounded-ds-md border border-ds-line bg-ds-card p-3 text-sm text-ds-foreground"
        >
          {outcome.result.provider === "capture" ? (
            <>
              <TriangleAlert aria-hidden className="inline size-4 text-ds-warning" />{" "}
              <strong>Test email captured</strong> The test was recorded. No email was sent.{" "}
              {localeOptionLabel(outcome.locale)}
            </>
          ) : (
            <>
              {outcome.result.status === "sent" &&
              outcome.result.sent &&
              outcome.result.provider !== "klaviyo_event" ? (
                <span
                  aria-hidden
                  className="mr-1 inline-block size-1.5 rounded-full bg-emerald-700"
                />
              ) : null}
              {localeOptionLabel(outcome.locale)} · {testSendMessage(outcome)}
            </>
          )}
        </p>
      ) : null}
      {send.error ? (
        <p
          role="alert"
          data-test-send-result="error"
          className="min-w-0 rounded-ds-md border border-ds-danger bg-ds-card p-3 text-sm text-ds-foreground"
        >
          <TriangleAlert className="mr-1 inline size-4 text-ds-danger" aria-hidden />
          {testSendError(send.error) === "Test email could not be confirmed" ? (
            <>
              <strong>Test email could not be confirmed</strong> Check your inbox and sender before
              you send another.
            </>
          ) : (
            testSendError(send.error)
          )}
        </p>
      ) : null}
      <Button
        variant="secondary"
        size="md"
        disabled={props.invalid || !EMAIL_ADDRESS.test(address) || send.disabled}
        onClick={() => {
          setOutcome(null);
          void send.run({
            to: address,
            emailTemplate: props.draft,
            step: props.step,
            locale: props.locale,
          });
        }}
      >
        {send.pending ? "Sending…" : "Send test"}
      </Button>
    </SectionCard>
  );
}

function EmailTemplateEditor(props: {
  readonly exported: ProfileExport;
  readonly incentiveDisclosure: string | null;
  readonly incentiveRewardType?: string | null;
}) {
  const { session } = useStudio();
  const policy = props.exported.profile.requestPolicy;
  const saved = policy.emailTemplate ?? DEFAULT_EMAIL_TEMPLATE;
  const [draft, setDraft] = useState<EmailTemplateConfig>(saved);
  const [step, setStep] = useState<RequestEmailStep>("first");
  const [override, setOverride] = useState<Locale | null>(null);
  const storeLocale = props.exported.profile.widgets.defaultLocale ?? DEFAULT_LOCALE;
  const locale = override ?? storeLocale;
  const errors = validateEmailTemplate(
    draft,
    policy.senderName,
    props.incentiveDisclosure,
    policy.postalAddress,
  );
  const invalid = hasErrors(errors);
  const email = renderReviewRequestEmail({
    template: draft,
    step,
    locale,
    storeName: policy.senderName ?? "Your store",
    collectUrl: session.publicApiUrl
      ? `${trimTrailingSlashes(session.publicApiUrl)}${previewCollectPath(locale)}`
      : previewCollectPath(locale),
    items: SAMPLE_EMAIL_ITEMS,
    incentiveDisclosure: props.incentiveDisclosure,
    incentiveRewardType: props.incentiveRewardType ?? null,
    postalAddress: policy.postalAddress,
    unsubscribeUrl: null,
  });
  return (
    <div className="grid min-w-0 gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
      <div className="min-w-0 space-y-6">
        <SectionCard
          title="Words and look"
          description="What customers see in review request emails. Changes apply to emails sent after you save."
        >
          <EmailTemplateForm
            step={step}
            onStep={setStep}
            draft={draft}
            onChange={setDraft}
            errors={errors}
          />
          <ProfileApplyFlow
            exported={props.exported}
            section="requestPolicy"
            draft={{ ...policy, emailTemplate: draft }}
            invalid={invalid}
            dirty={JSON.stringify(draft) !== JSON.stringify(saved)}
            onDiscard={() => setDraft(saved)}
            subject="Email template"
            headerActions={
              <Button
                size="sm"
                variant="secondary"
                onClick={() => setDraft(DEFAULT_EMAIL_TEMPLATE)}
              >
                Use defaults
              </Button>
            }
          />
        </SectionCard>
        <TestSendCard
          onStep={setStep}
          eventOnly={policy.senderAdapter === "klaviyo_event"}
          locale={locale}
          draft={draft}
          step={step}
          invalid={invalid}
        />
      </div>
      <div className="min-w-0 space-y-4 lg:self-start">
        <EmailPreview
          storeLocale={storeLocale}
          override={override}
          onLocale={setOverride}
          subject={email.subject}
          html={email.html}
          step={step}
          onStep={setStep}
        />
      </div>
    </div>
  );
}

function EmailTab() {
  const { client } = useStudio();
  const exported = useProfileExport();
  const program = useResource<AdminIncentiveProgram>(INCENTIVE_PROGRAM_KEY, () =>
    client.getIncentiveProgram(),
  );
  // The program can stay enabled after a downgrade. Match the sender's active-plan check.
  const billing = useResource("getBillingSubscription", () => client.getBillingSubscription());
  const activeProgram =
    program.status === "ready" &&
    !program.stale &&
    program.data.enabled &&
    billing.status === "ready" &&
    !billing.stale &&
    billing.data.entitlements.active &&
    billing.data.entitlements.capabilities.incentiveCoupons
      ? program.data
      : null;
  const disclosure = activeProgram ? activeProgram.disclosureText : null;
  const rewardType = activeProgram ? activeProgram.rewardType : null;
  return (
    <ResourceView resource={exported} label="email template">
      {(data) => (
        <EmailTemplateEditor
          key={data.version}
          exported={data}
          incentiveDisclosure={disclosure}
          incentiveRewardType={rewardType}
        />
      )}
    </ResourceView>
  );
}

const CODE_PREFIX = /^[A-Z0-9]{2,12}$/;
const MAX_PERCENT = 95;
const MAX_FIXED_CENTS = 100_000;
const MAX_MIN_ORDER_CENTS = 2_147_483_647;
const MAX_LOYALTY_POINTS = 1_000_000;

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
      errors.rewardValue = amountRangeError(input.currencyCode);
    if (input.currencyCode === null || !isSupportedCurrencyCode(input.currencyCode))
      errors.currencyCode = "Use a supported 3-letter currency code such as USD.";
  } else if (input.rewardType === "loyalty_points") {
    if (
      !Number.isInteger(input.rewardValue) ||
      input.rewardValue < 1 ||
      input.rewardValue > MAX_LOYALTY_POINTS
    )
      errors.rewardValue = "Enter a whole number of points from 1 to 1,000,000.";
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
  const entry = incentiveDisclosureEntryOf(input.disclosureText, input);
  const problem = disclosureProblem(input.disclosureText);
  if (input.requireMedia && !entry)
    errors.disclosureText =
      "Use the Photo/video required disclosure while Ask for a photo or video first is turned on.";
  else if (problem === "length") errors.disclosureText = "Write 8 to 240 characters.";
  else if (problem === "markup") errors.disclosureText = "Use plain text without HTML.";
  else if (problem === "rating_gated")
    errors.disclosureText =
      "The disclosure cannot tie the reward to a rating. Every reviewer gets the same reward.";
  else if (!entry && !isDefaultIncentiveDisclosure(input.disclosureText)) {
    errors.disclosureText =
      vettedIncentiveDisclosureFor(input.disclosureText, { ...input, requireMedia: true })
        ?.presetId === "media_required"
        ? "Turn on Ask for a photo or video first to use the photo/video disclosure."
        : "Choose one of the vetted FTC 16 CFR 465 disclosure presets for this reward.";
  }
  return errors;
}

/** "Enter a whole amount from 1 to 100,000." for JPY, "... from 0.01 to 1,000.00." for USD. */
function amountRangeError(currencyCode: string | null): string {
  const digits = minorUnitDigits(currencyCode);
  const major = new Intl.NumberFormat("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  const range = `from ${major.format(fromMinorUnits(1, currencyCode))} to ${major.format(fromMinorUnits(MAX_FIXED_CENTS, currencyCode))}`;
  return digits === 0
    ? `Enter a whole amount ${range}.`
    : `Enter an amount with up to ${digits} decimals ${range}.`;
}

/** Minor units as the merchant types them: "100" JPY, "5.00" USD, "10.000" KWD. */
function amountText(minorUnits: number | null, currencyCode: string | null): string {
  return minorUnits === null || !Number.isFinite(minorUnits)
    ? ""
    : formatMinorUnitAmount(minorUnits, currencyCode);
}

/** What an amount input shows, with the draft value and currency that text was read as. */
interface TypedAmount {
  readonly text: string;
  readonly value: number | null;
  readonly currencyCode: string | null;
}

/**
 * The text an amount input shows. It is the merchant's own text while that text still reads as
 * the draft's value in the draft's currency, and the draft's value otherwise (a reset, a new reward
 * type), so the input always shows the amount that is saved and sent to the discount provider.
 */
function shownAmount(
  typed: TypedAmount,
  value: number | null,
  currencyCode: string | null,
): string {
  return Object.is(typed.value, value) && typed.currencyCode === currencyCode
    ? typed.text
    : amountText(value, currencyCode);
}

export function EqualRewardNotice() {
  return (
    <div data-equal-reward="" className="flex min-w-0 items-start gap-2 text-xs text-ds-muted">
      <Scale aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0">
        <p className="font-medium">{EQUAL_REWARD_NOTICE}</p>
        <p className="text-xs text-ds-muted">Tying coupons to positive reviews breaks FTC rules.</p>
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
  const [typedAmount, setTypedAmount] = useState<TypedAmount>(() => ({
    text: amountText(draft.rewardValue, draft.currencyCode),
    value: draft.rewardValue,
    currencyCode: draft.currencyCode,
  }));
  const [typedMinOrder, setTypedMinOrder] = useState<TypedAmount>(() => ({
    text: amountText(draft.minOrderCents, draft.currencyCode),
    value: draft.minOrderCents,
    currencyCode: draft.currencyCode,
  }));
  const amountInput = shownAmount(typedAmount, draft.rewardValue, draft.currencyCode);
  const minOrderInput = shownAmount(typedMinOrder, draft.minOrderCents, draft.currencyCode);
  const matched = incentiveDisclosureEntryOf(draft.disclosureText, draft);
  const style: IncentiveDisclosureStyle | null = matched?.presetId ?? null;
  // A preset follows the reward, so a new value, currency or media rule rewrites the disclosure.
  const emit = (next: AdminIncentiveProgramInput) => {
    if (next.requireMedia) {
      onChange({ ...next, disclosureText: incentiveDisclosureText("media_required", next) });
      return;
    }
    if (!matched) {
      onChange(next);
      return;
    }
    const nextPreset: IncentiveDisclosureStyle =
      matched.presetId === "media_required" ? "standard" : matched.presetId;
    const nextText =
      nextPreset === "standard" && !matched.statesValue
        ? renderStructuredIncentiveDisclosure({ ...next, rewardValue: null, presetId: "standard" })
        : renderStructuredIncentiveDisclosure({ ...next, presetId: nextPreset });
    onChange({ ...next, disclosureText: nextText });
  };
  const set = <K extends keyof AdminIncentiveProgramInput>(
    key: K,
    value: AdminIncentiveProgramInput[K],
  ) => emit({ ...draft, [key]: value });
  const pickStyle = (next: IncentiveDisclosureStyle) => {
    const updated = { ...draft, requireMedia: next === "media_required" };
    onChange({ ...updated, disclosureText: incentiveDisclosureText(next, updated) });
  };
  const changeType = (rewardType: AdminIncentiveProgramInput["rewardType"]) => {
    const currencyCode = rewardType === "fixed_amount_off" ? (draft.currencyCode ?? "USD") : null;
    // The minimum keeps its text and is read again in the new currency's decimals: ¥5,000 stays
    // 5000 of the major unit. A points reward has no order threshold, so it keeps none.
    const minOrderText = rewardType === "loyalty_points" ? "" : minOrderInput;
    const minOrderCents = parseMinorUnitAmount(minOrderText, currencyCode);
    setTypedMinOrder({ text: minOrderText, value: minOrderCents, currencyCode });
    emit({
      ...draft,
      rewardType,
      rewardValue:
        rewardType === "percentage_off"
          ? 10
          : rewardType === "fixed_amount_off"
            ? toMinorUnits(5, currencyCode)
            : rewardType === "loyalty_points"
              ? 100
              : 0,
      currencyCode,
      minOrderCents,
    });
  };
  return (
    <div className="min-w-0 space-y-4">
      <PolicySelect
        label="Reward"
        value={draft.rewardType}
        options={[
          { value: "percentage_off", label: "Percent off" },
          { value: "fixed_amount_off", label: "Amount off" },
          { value: "free_shipping", label: "Free shipping" },
          { value: "loyalty_points", label: "Loyalty points" },
        ]}
        onChange={changeType}
      />
      <p className="text-sm">
        {draft.rewardType === "loyalty_points"
          ? "Loyalty points are awarded after a review is submitted and passes checks, one per order."
          : draft.rewardType === "free_shipping"
            ? "A free-shipping reward is issued after a review is submitted and passes checks, one per order."
            : "A coupon is issued after a review is submitted and passes checks, one per order."}
      </p>
      <EqualRewardNotice />
      <div className="grid min-w-0 gap-4 sm:grid-cols-2">
        {draft.rewardType === "loyalty_points" ? (
          <NumberField
            label="Points"
            hint="1 to 1,000,000. Every reviewer gets the same points, whatever the rating. Needs a loyalty connector under Settings, then Integrations."
            value={draft.rewardValue}
            min={1}
            max={MAX_LOYALTY_POINTS}
            error={errors.rewardValue}
            onChange={(value) => set("rewardValue", value)}
          />
        ) : null}
        {draft.rewardType === "percentage_off" ? (
          <NumberField
            label="Percent"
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
                  value={amountInput}
                  onChange={(event) => {
                    const text = event.currentTarget.value;
                    const value = parseMinorUnitAmount(text, draft.currencyCode) ?? Number.NaN;
                    setTypedAmount({ text, value, currencyCode: draft.currencyCode });
                    set("rewardValue", value);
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
                  onChange={(event) => {
                    // The amounts keep their text and are read again in the new currency's
                    // decimals: "100" is ¥100 once the code is JPY, KWD 100.000 once it is KWD.
                    const currencyCode = event.currentTarget.value.toUpperCase();
                    const rewardValue =
                      parseMinorUnitAmount(amountInput, currencyCode) ?? Number.NaN;
                    const minOrderCents = parseMinorUnitAmount(minOrderInput, currencyCode);
                    setTypedAmount({ text: amountInput, value: rewardValue, currencyCode });
                    setTypedMinOrder({ text: minOrderInput, value: minOrderCents, currencyCode });
                    emit({ ...draft, currencyCode, rewardValue, minOrderCents });
                  }}
                />
              )}
            </Field>
          </>
        ) : null}
        {draft.rewardType === "loyalty_points" ? null : (
          <Field
            label="Minimum order"

            error={errors.minOrderCents ?? null}
          >
            {(id) => (
              <input
                id={id}
                inputMode="decimal"
                className={`${inputClass} tabular-nums`}
                placeholder="None"
                value={minOrderInput}
                onChange={(event) => {
                  const text = event.currentTarget.value;
                  const value = parseMinorUnitAmount(text, draft.currencyCode);
                  setTypedMinOrder({ text, value, currencyCode: draft.currencyCode });
                  set("minOrderCents", value);
                }}
              />
            )}
          </Field>
        )}
        <Field label="Code starts with" error={errors.codePrefix ?? null}>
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
          label="Days until it ends"
          hint="1 to 365."
          value={draft.expiresInDays}
          min={1}
          max={365}
          error={errors.expiresInDays}
          onChange={(value) => set("expiresInDays", value)}
        />
      </div>
      <label className="flex items-center gap-2 text-sm">
        <Checkbox
          checked={draft.requireMedia}
          onCheckedChange={(value) => set("requireMedia", value === true)}
        />
        Ask for a photo or video first
      </label>
      {draft.requireMedia ? (
        <p className="text-xs text-ds-muted">
          Reviewers must attach media to earn the reward, whatever their rating.
        </p>
      ) : null}
      <div className="min-w-0 space-y-3" data-incentive-disclosure="">
        <Segmented
          label="Disclosure style"
          options={INCENTIVE_DISCLOSURE_STYLES}
          value={style ?? ""}
          onChange={(next) => {
            if (next) pickStyle(next as IncentiveDisclosureStyle);
          }}
        />
        <DisclosurePreview
          title="Review requests and collection form"
          text={draft.disclosureText}
        />
        <DisclosurePreview
          title="Badge shown beside incentivized reviews"
          text={INCENTIVIZED_REVIEW_LABEL}
        />
        {errors.disclosureText ? (
          <p role="alert" className="text-xs text-ds-danger">
            {errors.disclosureText}
          </p>
        ) : null}
        <p className="text-xs text-ds-muted">{MATERIAL_CONNECTION_NOTE}</p>
      </div>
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
 * A program whose amount off was saved in hundredths before migration 0077, in minor units as
 * Studio showed it then: JPY 10000 was ¥100.00, so it is 100. An amount with no exact reading
 * (¥10.50) is left for the merchant to enter.
 */
function reconciledInput(program: AdminIncentiveProgram): AdminIncentiveProgramInput {
  const saved = toInput(program);
  if (!needsAmountReconciliation(program.amountUnitScale, program.currencyCode)) return saved;
  const digits = minorUnitDigits(program.currencyCode);
  const minorUnits = (hundredths: number) => {
    const value = (hundredths * 10 ** digits) / 100;
    return Number.isSafeInteger(value) ? value : Number.NaN;
  };
  return {
    ...withRewardValue(saved, minorUnits(saved.rewardValue)),
    minOrderCents: saved.minOrderCents === null ? null : minorUnits(saved.minOrderCents),
  };
}

/** "¥100.00": a hundredths amount the way Studio showed it before migration 0077. */
function legacyAmountText(hundredths: number, currencyCode: string): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: currencyCode,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(hundredths / 100);
}

/**
 * What saving may send. Turning the program off never needs a valid draft: it saves the stored
 * program as stored, switched off and within today's caps, so a bad edit, a value saved under an
 * older, higher cap, or a legacy amount with no reading in minor units (¥10.50) cannot block it.
 * `saved` is what the form started from, and `stored` the program as the API returned it.
 */
export function incentiveSubmission(
  draft: AdminIncentiveProgramInput,
  saved: AdminIncentiveProgramInput,
  stored: AdminIncentiveProgramInput = saved,
): {
  readonly blocking: FieldErrors<AdminIncentiveProgramInput>;
  readonly payload: AdminIncentiveProgramInput;
} {
  const errors = validateIncentive(draft);
  if (draft.enabled) return { blocking: errors, payload: draft };
  if (!saved.enabled && !hasErrors(errors)) return { blocking: {}, payload: draft };
  const base = {
    ...stored,
    rewardValue:
      Number.isSafeInteger(stored.rewardValue) && stored.rewardValue >= 1
        ? stored.rewardValue
        : stored.rewardType === "free_shipping"
          ? 0
          : 1,
    minOrderCents:
      stored.minOrderCents !== null &&
      (!Number.isSafeInteger(stored.minOrderCents) || stored.minOrderCents < 0)
        ? null
        : stored.minOrderCents,
  };
  const capped = withinRewardCap(base);
  const disclosureText =
    incentiveDisclosureEntryOf(capped.disclosureText, capped)?.text ??
    incentiveDisclosureText(capped.requireMedia ? "media_required" : "standard", capped);
  return { blocking: {}, payload: { ...capped, enabled: false, disclosureText } };
}

function IncentiveEditor(props: {
  readonly program: AdminIncentiveProgram;
  writable: boolean;
  openRewards?: () => void;
}) {
  const { client } = useStudio();
  const [confirm, setConfirm] = useState(false);
  const block = tenantBlock(useTenant());
  const stored = toInput(props.program);
  // A legacy amount starts as its old reading, so saving it unchanged confirms it.
  const saved = reconciledInput(props.program);
  const legacyCurrency = needsAmountReconciliation(
    props.program.amountUnitScale,
    props.program.currencyCode,
  )
    ? props.program.currencyCode
    : null;
  const [draft, setDraft] = useState<AdminIncentiveProgramInput>(saved);
  const errors = validateIncentive(draft);
  const { blocking, payload } = incentiveSubmission(draft, saved, stored);
  const unchanged = JSON.stringify(payload) === JSON.stringify(stored);
  const save = useAction(
    (input: AdminIncentiveProgramInput) => client.updateIncentiveProgram(input),
    {
      success: "Incentive program saved.",
      onSuccess: () => setConfirm(false),
    },
  );
  return (
    <SectionCard
      title={props.openRewards ? "Thank-you code" : "The reward"}
      {...(!props.openRewards ? { description: "The same for every rating" } : {})}
      actions={
        <Switch
          aria-label="Enable the reward"
          disabled={!props.writable || save.pending}
          checked={draft.enabled}
          onCheckedChange={(enabled) => setDraft({ ...draft, enabled })}
        />
      }
    >
      <DraftGuard
        dirty={JSON.stringify(draft) !== JSON.stringify(saved)}
        discard={() => setDraft(saved)}
      />
      {legacyCurrency ? (
        <div
          role="alert"
          data-legacy-amount=""
          className="rounded-ds-md border border-ds-line bg-ds-subtle p-3 text-sm"
        >
          <TriangleAlert aria-hidden className="inline size-4 text-ds-warning" />{" "}
          <strong>Confirm the amount in {legacyCurrency}.</strong> It was saved before Studio used{" "}
          {legacyCurrency}&apos;s own decimals, when it showed as{" "}
          {legacyAmountText(props.program.rewardValue, legacyCurrency)} off. Check the amount and
          save. No new codes are issued until you do.
        </div>
      ) : null}
      {props.openRewards ? (
        <>
          <p className="text-sm">
            {draft.enabled
              ? rewardLabel(saved) +
                (props.program.requireMedia
                  ? ", for a review with a photo or video."
                  : ", for any review.") +
                (draft.rewardType === "loyalty_points"
                  ? " The review shows that points were given."
                  : " The review shows that a code was given.")
              : "Off"}
          </p>
        </>
      ) : (
        <fieldset disabled={!props.writable || save.pending}>
          <IncentiveForm draft={draft} onChange={setDraft} errors={errors} />
        </fieldset>
      )}
      {block && props.writable ? (
        <div role="alert" className="text-sm">
          <p>{block.title}</p>
          <p>{block.description}</p>
        </div>
      ) : null}
      {props.writable && (!props.openRewards || !unchanged) ? (
        <>
          {props.openRewards ? (
            <Button
              size="sm"
              variant="primary"
              disabled={hasErrors(blocking) || save.disabled || unchanged}
              onClick={() => setConfirm(true)}
            >
              Save reward
            </Button>
          ) : (
            <PageActions>
              <Button
                size="sm"
                variant="primary"
                disabled={hasErrors(blocking) || save.disabled || unchanged}
                onClick={() => setConfirm(true)}
              >
                Save
              </Button>
            </PageActions>
          )}
          <Dialog open={confirm} onOpenChange={setConfirm}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Save the reward?</DialogTitle>
                <DialogDescription>
                  {payload.enabled
                    ? "New reviews follow it right away."
                    : saved.enabled
                      ? "Only the enabled setting will change."
                      : "Rewards will stay off for new reviews."}
                </DialogDescription>
              </DialogHeader>
              <ApplyApproval
                summary={
                  payload.enabled || !saved.enabled ? (
                    <div>
                      <p>{rewardLabel(payload)} for every eligible rating.</p>
                      {payload.minOrderCents !== null ? (
                        <p>
                          Minimum order {amountText(payload.minOrderCents, payload.currencyCode)}{" "}
                          {payload.currencyCode}
                        </p>
                      ) : null}
                      {payload.requireMedia ? <p>Photo or video required.</p> : null}
                      <p>Expires in {payload.expiresInDays} days.</p>
                    </div>
                  ) : (
                    "Turn off rewards for new reviews."
                  )
                }
                cancel={
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={save.pending}
                    onClick={() => setConfirm(false)}
                  >
                    Cancel
                  </Button>
                }
                pending={save.pending}
                disabled={hasErrors(blocking) || unchanged}
                onApprove={() => void save.run(payload)}
              />
              {save.error ? (
                <p role="alert" className="text-sm text-ds-danger">
                  {incentiveSaveError(save.error)}
                </p>
              ) : null}
            </DialogContent>
          </Dialog>
        </>
      ) : null}
    </SectionCard>
  );
}

/** A program refused because no coupon could be made from it names why: no field is wrong. */
function incentiveSaveError(error: unknown): string {
  const detail =
    error instanceof ReviewsAdminApiError && typeof error.detail === "object" && error.detail
      ? (error.detail as { reason?: unknown; shopCurrency?: unknown })
      : {};
  if (detail.reason === "discount_currency_mismatch")
    return typeof detail.shopCurrency === "string"
      ? `An amount off must be in your shop's currency, ${detail.shopCurrency}.`
      : "An amount off must be in your shop's currency.";
  if (detail.reason === "coupon_provider_unavailable")
    return "This store can't create discount codes yet. Offer loyalty points, or connect a store that can.";
  return describeError(error).title;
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
            <th className="px-2 py-2 font-medium">Code</th>
            <th className="px-2 py-2 font-medium">Status</th>
            <th className="px-2 py-2 font-medium">Ends</th>
          </tr>
        </thead>
        <tbody>
          {props.rows.map((row) => (
            <tr key={row.id} className="border-b border-ds-line last:border-0">
              <td className="px-2 py-2 font-mono">
                {row.couponCode ?? rewardLabel(row)}
                <div className="text-xs font-sans text-ds-muted">
                  {row.couponCode ? rewardLabel(row) + " · " : null}
                  {formatTime(row.issuedAt)}
                </div>
                <Disclosure className="text-xs font-sans text-ds-muted" summary="Review ID">
                  Review <code className="whitespace-normal break-all">{row.reviewId}</code>
                </Disclosure>
              </td>
              <td className="px-2 py-2">
                <Badge tone={row.state === "issued" ? "ok" : "idle"}>
                  {STATE_LABELS[row.state]}
                </Badge>
              </td>
              <td className="px-2 py-2">{formatTime(row.expiresAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const CODE_PAGE_SIZE = 5;
function CodeHistory({ first }: { first: readonly AdminIncentiveIssuance[] }) {
  const { client } = useStudio();
  const [rows, setRows] = useState(first);
  const [shown, setShown] = useState(CODE_PAGE_SIZE);
  const more = useReadAction(
    async () => client.listIncentiveIssuances({ offset: rows.length, limit: CODE_PAGE_SIZE }),
    {
      onSuccess: (next) => {
        setRows([...rows, ...next]);
        setShown(shown + CODE_PAGE_SIZE);
      },
    },
  );
  return (
    <div className="min-w-0 space-y-3 rounded-ds-md border border-ds-line p-3">
      <IssuancesTable rows={rows.slice(0, shown)} />
      {rows.length ? (
        <div className="flex items-center justify-between text-sm text-ds-muted">
          <span>{Math.min(shown, rows.length)} shown</span>
          {rows.length > shown ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={more.pending}
              onClick={() => void more.run()}
            >
              {more.pending ? "Loading…" : "Show more"}
            </Button>
          ) : null}
        </div>
      ) : null}
      {more.error ? <p role="alert">{describeError(more.error).title}</p> : null}
    </div>
  );
}

function IncentivesTab() {
  const { client, navigate } = useStudio();
  const billing = useResource("getBillingSubscription", () => client.getBillingSubscription());
  const writable =
    billing.status === "ready" &&
    !billing.stale &&
    billing.data.entitlements.active &&
    billing.data.entitlements.capabilities.incentiveCoupons;
  const program = useResource<AdminIncentiveProgram>(INCENTIVE_PROGRAM_KEY, () =>
    client.getIncentiveProgram(),
  );
  const issuances = useResource<readonly AdminIncentiveIssuance[]>(INCENTIVE_ISSUANCES_KEY, () =>
    client.listIncentiveIssuances({ limit: CODE_PAGE_SIZE + 1 }),
  );
  return (
    <div className="grid min-w-0 items-start gap-5 lg:grid-cols-2">
      <ResourceView resource={billing} label="reward permissions">
        {(snapshot) =>
          snapshot.entitlements.active &&
          snapshot.entitlements.capabilities.incentiveCoupons ? null : (
            <div
              role="alert"
              className="col-span-full flex items-center gap-2 rounded-ds-md border border-ds-line bg-ds-subtle p-3 text-sm"
            >
              <TriangleAlert aria-hidden="true" className="size-4 shrink-0 text-ds-warning" />
              <strong className="mr-auto">Your plan does not include thank-you rewards.</strong>
              <Button variant="secondary" onClick={() => navigate("settings", { tab: "billing" })}>
                Open Billing
              </Button>
            </div>
          )
        }
      </ResourceView>
      <div className="min-w-0">
        <ResourceView resource={program} label="incentive program">
          {(data) => (
            <IncentiveEditor
              key={new Date(data.updatedAt).getTime()}
              program={data}
              writable={writable}
            />
          )}
        </ResourceView>
      </div>
      <ResourceView resource={issuances} label="issued coupons">
        {(rows) => <CodeHistory key={issuances.settledFetchId} first={rows} />}
      </ResourceView>
    </div>
  );
}

export const QR_HELPER_COPY = "Print this on packaging or in store. It opens your review page.";

type QrKind = "store" | "product";

/** A data URL for an `<img>`: the SVG never enters the page's DOM, so it cannot run script. */
export function svgDataUrl(svg: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(svg)) binary += String.fromCharCode(byte);
  return `data:image/svg+xml;base64,${btoa(binary)}`;
}

function downloadSvg(code: AdminQrCode): void {
  const url = URL.createObjectURL(new Blob([code.svg], { type: "image/svg+xml" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = code.filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function qrError(error: unknown): string {
  if (error instanceof ReviewsAdminApiError) {
    if (error.status === 409)
      return "Add your storefront URL or shop domain in Settings first, so the code has a page to open.";
    if (error.status === 400) return "Check the product ID and page path, then try again.";
    if (error.status === 422)
      return "That product ID and page path are too long for a printable code.";
  }
  const copy = describeError(error);
  return `${copy.title}. ${copy.description}`;
}

function QrTab() {
  const products = useCatalogProducts();
  const { client } = useStudio();
  const [kind, setKind] = useState<QrKind>("store");
  const [productId, setProductId] = useState("");
  const [productName, setProductName] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ code: AdminQrCode; alt: string; path: string } | null>(
    null,
  );
  const code = preview?.code;
  const [pagePath, setPagePath] = useState("");
  const selectedName = productName ?? catalogName(products, productId.trim()) ?? null;
  const generate = useReadAction(
    async (subject: {
      readonly kind: QrKind;
      readonly productId: string;
      readonly path: string;
    }) => ({
      code: await (subject.kind === "store"
        ? client.getStoreQrCode()
        : client.getProductQrCode(subject.productId, subject.path || undefined)),
      alt:
        subject.kind === "store"
          ? "QR code for your store"
          : selectedName
            ? `QR code for ${selectedName}`
            : "QR code for the selected product",
      path: subject.path,
    }),
    { onSuccess: setPreview },
  );
  const id = productId.trim();
  const idError = kind === "product" && id !== "" && !isSafeKey(id);
  const path = pagePath.trim();
  const pathError = kind === "product" && path !== "" && !isStorefrontPath(path);
  const choose = (next: QrKind) => {
    setKind(next);
    setPreview(null);
  };
  return (
    <div className="grid min-w-0 gap-6 lg:grid-cols-2">
      <SectionCard
        title="New code"
        description="Shoppers scan it to review your store or a product"
      >
        {products.status === "error" ? (
          <ResourceView resource={products} label="product names">
            {() => null}
          </ResourceView>
        ) : null}
        <div className="[&>fieldset]:flex [&>fieldset]:flex-wrap [&>fieldset]:gap-x-6">
          <RadioGroup
            name="qr-kind"
            legend="What the code is for"
            options={[
              { value: "store", label: "The store" },
              { value: "product", label: "A product" },
            ]}
            value={kind}
            onValueChange={(v) => choose(v === "store" ? "store" : "product")}
          />
        </div>
        {kind === "product" ? (
          <div className="space-y-3">
            <Field label="Product">
              {(inputId) => (
                <ProductPicker
                  id={inputId}
                  value={id ? { id, name: selectedName } : null}
                  pageReviews={[]}
                  onChange={(item) => {
                    setProductId(item?.id ?? "");
                    setProductName(item?.name ?? null);
                    setPreview(null);
                  }}
                />
              )}
            </Field>
            <Field
              label="Product ID or SKU"
              hint="Use this when the product is missing from the list."
              error={idError ? "Use up to 128 letters, numbers and _ : . / - only." : null}
            >
              {(inputId) => (
                <input
                  id={inputId}
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={128}
                  className={`${inputClass} font-mono`}
                  value={productId}
                  onChange={(event) => {
                    setProductId(event.currentTarget.value);
                    setProductName(null);
                    setPreview(null);
                  }}
                />
              )}
            </Field>
          </div>
        ) : null}
        {kind === "product" ? (
          <Field
            label="Product page (optional)"
            hint="Optional. The product's page on your store, so a scan opens it at the reviews. Without it, a scan opens your home page."
            error={
              pathError
                ? `Enter a page on your store, such as /products/stone-mug. Start with /, use up to ${STOREFRONT_PATH_MAX} characters, and leave out //, \\, ?, # and spaces.`
                : null
            }
          >
            {(inputId) => (
              <input
                id={inputId}
                autoComplete="off"
                spellCheck={false}
                maxLength={STOREFRONT_PATH_MAX}
                placeholder="/products/your-product"
                className={`${inputClass} font-mono`}
                value={pagePath}
                onChange={(event) => {
                  setPagePath(event.currentTarget.value);
                }}
              />
            )}
          </Field>
        ) : null}
        <p className="text-sm text-ds-muted">{QR_HELPER_COPY}</p>
        <div>
          <Button
            variant={pathError || idError ? "secondary" : "ink"}
            size="md"
            disabled={
              generate.pending || (kind === "product" && (id === "" || idError || pathError))
            }
            onClick={() => {
              void generate.run({ kind, productId: id, path });
            }}
          >
            {generate.pending ? "Generating…" : "Make code"}
          </Button>
        </div>
        {generate.error ? (
          <p
            role="alert"
            className="min-w-0 rounded-ds-md border border-ds-danger bg-ds-card p-3 text-sm text-ds-foreground"
          >
            {qrError(generate.error)}
          </p>
        ) : null}
      </SectionCard>
      <SectionCard title={preview?.alt.replace(/^QR code for /, "") ?? "Preview"}>
        {code && preview ? (
          <div className="min-w-0 space-y-4">
            {kind === "product" && path !== preview.path ? (
              <p role="status">
                This is the last code you made. Download and copy still use the link below.
              </p>
            ) : null}
            <img
              data-qr-preview=""
              src={svgDataUrl(code.svg)}
              alt={preview.alt}
              className="mx-auto block size-56 rounded-ds-sm border border-ds-line bg-white"
            />
            <CopyField
              copyLabel="Copy link"
              label="Link in the code"
              value={code.targetUrl}
              action={
                <Button
                  variant={pathError || idError ? "primary" : "secondary"}
                  size="md"
                  onClick={() => downloadSvg(code)}
                >
                  Download
                </Button>
              }
            />
            <p className="text-[13px] leading-[18px] text-ds-dim">
              Check the link before printing or changing the product page.
            </p>
            <Mono>{code.filename}</Mono>
          </div>
        ) : products.status !== "ready" ? null : (
          <Empty
            title="No code yet"
            description="Choose the store or a product, then generate a code."
          />
        )}
      </SectionCard>
    </div>
  );
}

export function CollectView(): ReactNode {
  const { location } = useStudio();
  // The email editor sits beside a 600px preview, so that tab uses the full width.
  return (
    <Page wide={activeTab(location) === "email"}>
      <PageHeader title="Requests" />
      <RouteTabs
        panels={{
          requests: <RequestsTab />,
          email: <EmailTab />,
          sms: <SmsTab />,
          incentives: <IncentivesTab />,
          qr: <QrTab />,
          questions: <CustomQuestionsPanel />,
        }}
      />
    </Page>
  );
}
