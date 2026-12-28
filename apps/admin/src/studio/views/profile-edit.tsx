import { TriangleAlert } from "lucide-react";
import { DraftGuard } from "../DraftGuard.tsx";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@archwayai/ui";
import { PageActions } from "@archwayai/ui/frame";
import { useRef, useState } from "react";
import type {
  ProfileChange,
  ProfileExport,
  ProfilePlan,
  RequestPolicyConfig,
  WidgetsConfig,
} from "../../../../../src/domain/reviews-profile.ts";
import { ReviewsAdminApiError } from "../../client.ts";
import { useAction, useReadAction, useResource, useStudio } from "../runtime.tsx";
import { ApplyApproval, Mono, TechnicalDetails } from "../ui.tsx";
import { widgetThemePlanChanges } from "./widget-theme-labels.ts";
import { Button } from "@archwayai/ui";

export const PROFILE_EXPORT_KEY = "exportProfile";

export type ProfileSectionKey = "widgets" | "requestPolicy" | "publishPolicy";
export type ProfileSectionValue = {
  readonly widgets: WidgetsConfig;
  readonly requestPolicy: RequestPolicyConfig;
  readonly publishPolicy: ProfileExport["profile"]["publishPolicy"];
};

/**
 * A domain-scoped proposal: the schema version plus one section. The API merges it onto the live
 * profile, so saving one section never re-sends (and overwrites) the others.
 */
export function sectionProposal<K extends ProfileSectionKey>(
  exported: ProfileExport,
  section: K,
  value: ProfileSectionValue[K],
): { readonly schemaVersion: ProfileExport["profile"]["schemaVersion"] } & {
  readonly [P in K]: ProfileSectionValue[P];
} {
  return { schemaVersion: exported.profile.schemaVersion, [section]: value } as never;
}

export const CONFLICT_COPY = "Settings changed. Reload the latest settings before applying.";

export function isConflict(error: unknown): boolean {
  return error instanceof ReviewsAdminApiError && error.status === 409;
}

export const PATH_LABELS: Readonly<Record<string, string>> = {
  "publishPolicy.auto_publish_clean": "Publish clean reviews right away",
  "publishPolicy.decision_sla_hours": "Decide within (hours)",
  "publishPolicy.deadline_days": "Publish without a decision after (days)",
  "publishPolicy.checks.profanity": "Profanity screening",
  "publishPolicy.checks.personal_info": "Personal information screening",
  "publishPolicy.checks.spam_links": "Spam link screening",
  "publishPolicy.checks.duplicate": "Duplicate screening",

  "widgets.pageSize": "Reviews per page",
  "widgets.showVerifiedBadge": "Verified buyer badge",
  "widgets.showPhotos": "Photos and video",
  "widgets.richSnippetsProductJsonLd": "Product rich snippets",
  "widgets.richSnippetsStoreReviewsJsonLd": "Store review rich snippets",
  "widgets.metafieldSyncEnabled": "Sync ratings to product metafields",
  "widgets.defaultSort": "Default sort order",
  "widgets.autoTranslate": "Translate reviews for shoppers",
  "widgets.defaultLocale": "Default language",
  "requestPolicy.enabled": "Review requests",
  "requestPolicy.delayBasis": "Send timing is counted from",
  "requestPolicy.delayDays": "Days before the first email",
  "requestPolicy.fallbackDays": "Fallback days",
  "requestPolicy.reminders": "Reminders",
  "requestPolicy.reminderDelayDays": "Days between reminders",
  "requestPolicy.dedupWindowDays": "Days before asking the same customer again",
  "requestPolicy.maxProductsPerRequest": "Products per email",
  "requestPolicy.consentMode": "Who can receive emails",
  "requestPolicy.senderAdapter": "Sending method",
  "requestPolicy.senderName": "Sender name",
  "requestPolicy.senderDomain": "Sender domain",
  "requestPolicy.postalAddress": "Postal address",
  "requestPolicy.excludedProductIds": "Products left out",
  "requestPolicy.emailTemplate": "Email template",
  "requestPolicy.emailTemplate.subjectTemplate": "Email subject",
  "requestPolicy.emailTemplate.reminderSubjectTemplate": "Reminder subject",
  "requestPolicy.emailTemplate.heading": "Email heading",
  "requestPolicy.emailTemplate.introBody": "Email message",
  "requestPolicy.emailTemplate.ctaLabel": "Button label",
  "requestPolicy.emailTemplate.logoUrl": "Logo",
  "requestPolicy.emailTemplate.accentColor": "Accent color",
  "requestPolicy.emailTemplate.showProductThumbnails": "Product images in the email",
  "requestPolicy.emailTemplate.showQuickStarLinks": "Star links in the email",
  "requestPolicy.sms": "SMS requests",
  "requestPolicy.sms.enabled": "SMS requests on",
  "requestPolicy.sms.provider": "SMS provider",
  "requestPolicy.sms.senderNumber": "SMS sender number",
  "requestPolicy.sms.quietHoursStart": "Quiet hours start",
  "requestPolicy.sms.quietHoursEnd": "Quiet hours end",
  "requestPolicy.sms.timeZone": "SMS time zone",
  "requestPolicy.sms.messageTemplate": "SMS message",
  "widgets.theme": "Widget theme",
  "widgets.theme.accentColor": "Widget accent color",
  "widgets.theme.starColor": "Star color",
  "widgets.theme.starStyle": "Star style",
  "widgets.theme.layout": "Widget layout",
  "widgets.theme.colorScheme": "Color scheme",
  "widgets.theme.fontFamily": "Widget font",
  "widgets.theme.borderRadiusPx": "Corner radius",
  "widgets.theme.showHistogram": "Rating histogram",
  "widgets.theme.showAiSummary": "AI summary",
  "widgets.theme.showAttributes": "Buyer attributes",
  "widgets.theme.showQa": "Product Q&A",
  "widgets.theme.showMediaStrip": "Media strip",
  "widgets.theme.floatingTabEnabled": "Floating reviews tab",
  "widgets.theme.floatingTabPosition": "Floating tab position",
};

const VALUE_LABELS: Readonly<Record<string, string>> = {
  delivered: "Delivery",
  fulfilled: "Fulfilment",
  subscribed_only: "Subscribed customers only",
  existing_customer_optout: "Existing customers unless they opt out",
  capture: "Test mode, no emails sent",
  campaigns: "Archway Campaigns",
  ses_tenant: "Amazon SES",
  resend: "Resend",
  klaviyo_event: "Klaviyo event",
  twilio: "Twilio",
  shadow_sink: "Shadow sink, nothing delivered",
  most_recent: "Most recent",
};

export function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "Not set";
  if (typeof value === "boolean") return value ? "On" : "Off";
  if (typeof value === "number") return value.toLocaleString("en-US");
  if (typeof value === "string") return value === "" ? "Not set" : (VALUE_LABELS[value] ?? value);
  if (Array.isArray(value)) return value.length === 0 ? "None" : value.map(formatValue).join(", ");
  return JSON.stringify(value);
}

export interface PlainChange {
  readonly path: string;
  readonly label: string;
  readonly before: string;
  readonly after: string;
}

export function describeChange(change: ProfileChange): PlainChange {
  return {
    path: change.path,
    label: PATH_LABELS[change.path] ?? change.path,
    before: formatValue(change.before),
    after: formatValue(change.after),
  };
}

const HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

export function isHostname(value: string): boolean {
  return HOSTNAME.test(value.trim());
}

export type FieldErrors<T> = Partial<Record<keyof T, string>>;

function wholeNumber(value: number, min: number, max: number): string | null {
  if (!Number.isInteger(value)) return "Enter a whole number.";
  if (value < min || value > max) return `Enter a number from ${min} to ${max}.`;
  return null;
}

export function validateRequestPolicy(
  policy: RequestPolicyConfig,
): FieldErrors<RequestPolicyConfig> {
  const errors: { -readonly [K in keyof RequestPolicyConfig]?: string } = {};
  const ranges = [
    ["delayDays", 0, 365],
    ["fallbackDays", 0, 365],
    ["reminders", 0, 2],
    ["reminderDelayDays", 1, 90],
    ["dedupWindowDays", 1, 90],
    ["maxProductsPerRequest", 1, 7],
  ] as const;
  for (const [field, min, max] of ranges) {
    const problem = wholeNumber(policy[field], min, max);
    if (problem) errors[field] = problem;
  }
  const domain = policy.senderDomain?.trim() ?? "";
  if (domain !== "" && !isHostname(domain))
    errors.senderDomain = "Enter a domain like mail.yourstore.com, without https:// or a path.";
  if (policy.enabled) {
    if ((policy.postalAddress?.trim().length ?? 0) < 5)
      errors.postalAddress =
        "A postal address is required before you turn requests on. Email law (CAN-SPAM) requires it in every email.";
    if ((policy.senderName?.trim().length ?? 0) === 0)
      errors.senderName = "Add the name customers will see the email come from.";
  }
  return errors;
}

export function validateWidgets(widgets: WidgetsConfig): FieldErrors<WidgetsConfig> {
  const problem = wholeNumber(widgets.pageSize, 1, 50);
  return problem ? { pageSize: problem } : {};
}

export function hasErrors(errors: object): boolean {
  return Object.keys(errors).length > 0;
}

export function useProfileExport() {
  const { client } = useStudio();
  return useResource<ProfileExport>(PROFILE_EXPORT_KEY, () => client.exportProfile());
}

export function PlanChangeList(props: { readonly plan: ProfilePlan; readonly schedule?: boolean }) {
  if (props.plan.changes.length === 0)
    return (
      <p className="text-sm text-ds-muted">
        Nothing would change. These settings are already live.
      </p>
    );
  return (
    <div className="overflow-hidden rounded-ds-md border border-ds-line [&_td]:px-3 [&_th]:p-3 [&_th]:text-xs [&_th]:font-normal [&_th]:text-ds-muted">
      <table
        data-plan-changes=""
        className="w-full table-fixed text-left text-sm [overflow-wrap:anywhere]"
      >
        <thead>
          <tr>
            <th className="w-1/2">Setting</th>
            <th>Now</th>
            <th>New</th>
          </tr>
        </thead>
        <tbody>
          {props.plan.changes
            .flatMap(widgetThemePlanChanges)
            .map((change) => {
              const row = describeChange(change);
              if (!props.schedule || change.path !== "requestPolicy.delayDays") return row;
              const days = (value: string) =>
                /^\d+$/.test(value) ? value + (value === "1" ? " day" : " days") : value;
              return {
                ...row,
                label: "First email",
                before: days(row.before),
                after: days(row.after),
              };
            })
            .map((c) => (
              <tr key={c.path} className="border-t border-ds-line">
                <td className="py-2">{c.label}</td>
                <td>{c.before}</td>
                <td>{c.after}</td>
              </tr>
            ))}
        </tbody>
      </table>
    </div>
  );
}

export interface PlannedProfile {
  readonly draftKey: string;
  readonly proposal: unknown;
  readonly plan: ProfilePlan;
}

export interface PlanTicket {
  readonly draftKey: string;
  readonly request: number;
}

/**
 * Decides which plan responses may land. A ticket captures the draft key and a monotonic request id
 * before the request goes out. It is honoured only while that draft is still on screen and no newer
 * request has started, so a late response never attaches to a draft it was not made from.
 */
export function createPlanGuard(initialDraftKey: string) {
  let draftKey = initialDraftKey;
  let request = 0;
  return {
    /** Call on every render with the draft on screen. A changed draft supersedes in-flight requests. */
    track(next: string): void {
      if (next === draftKey) return;
      draftKey = next;
      request += 1;
    },
    begin(): PlanTicket {
      request += 1;
      return { draftKey, request };
    },
    accepts(ticket: PlanTicket): boolean {
      return ticket.request === request && ticket.draftKey === draftKey;
    },
    /** At approval time: is this plan still for the draft on screen? */
    isCurrent(entry: { readonly draftKey: string }): boolean {
      return entry.draftKey === draftKey;
    },
  };
}

/** A plan belongs to one draft of one loaded profile version, so a refresh never keeps an old plan. */
export function planDraftKey(version: number, draft: string): string {
  return `${version}:${draft}`;
}

/** Plans a profile proposal and keeps the result bound to the draft it was made from. */
export function useProfilePlanner(version: number, draft: string) {
  const { client } = useStudio();
  const draftKey = planDraftKey(version, draft);
  const [planned, setPlanned] = useState<PlannedProfile | null>(null);
  const guard = useRef<ReturnType<typeof createPlanGuard>>(null);
  guard.current ??= createPlanGuard(draftKey);
  guard.current.track(draftKey);
  const action = useReadAction(
    async (proposal: unknown) => {
      const ticket = guard.current!.begin();
      const plan = await client.planProfile(proposal);
      return { ticket, proposal, plan };
    },
    {
      invalidate: false,
      errorShownInline: isConflict,
      onSuccess: ({ ticket, proposal, plan }) => {
        if (guard.current!.accepts(ticket))
          setPlanned({ draftKey: ticket.draftKey, proposal, plan });
      },
    },
  );
  const current = planned?.draftKey === draftKey ? planned : null;
  return {
    planned: current,
    planning: action.pending,
    error: action.error,
    plan: action.run,
    clear: () => setPlanned(null),
    isCurrent: (entry: PlannedProfile) => guard.current!.isCurrent(entry),
  };
}

/** The live profile moved on after the editor loaded, so the plan was made against newer settings. */
export function planIsStale(plan: ProfilePlan, exported: ProfileExport): boolean {
  return plan.baseVersion !== exported.version;
}

export function ConflictNotice(props: { readonly onRefresh: () => void }) {
  return (
    <div
      role="alert"
      className="min-w-0 flex items-center justify-between gap-2 rounded-ds-md border border-ds-line bg-ds-subtle p-3 text-sm"
    >
      <p className="text-ds-foreground">
        <TriangleAlert className="inline size-4 text-ds-danger" />{" "}
        <strong>Settings changed.</strong> Reload the latest settings before applying.
      </p>
      <Button className="mt-2" size="sm" variant="secondary" onClick={props.onRefresh}>
        Reload
      </Button>
    </div>
  );
}

/**
 * Plan then approve. The plan is bound to the exact draft it was made from, so editing after a
 * plan discards it and the merchant always approves what they see.
 */
export function ProfileApplyFlow<K extends ProfileSectionKey>(props: {
  readonly onDiscard?: () => void;
  readonly headerActions?: import("react").ReactNode;
  readonly exported: ProfileExport;
  readonly section: K;
  readonly draft: ProfileSectionValue[K];
  readonly invalid: boolean;
  readonly dirty: boolean;
  readonly subject: string;
}) {
  const { client, invalidate, session } = useStudio();
  const planner = useProfilePlanner(props.exported.version, JSON.stringify(props.draft));
  const [refused, setRefused] = useState<PlannedProfile | null>(null);
  const applyAction = useAction(
    async (entry: PlannedProfile) => {
      try {
        return await client.applyProfile({
          profile: entry.proposal,
          expectedVersion: props.exported.version,
          planHash: entry.plan.planHash,
        });
      } catch (error) {
        if (isConflict(error) || (error instanceof ReviewsAdminApiError && error.status === 403))
          setRefused(entry);
        throw error;
      }
    },
    {
      errorShownInline: (e) =>
        isConflict(e) || (e instanceof ReviewsAdminApiError && e.status === 403),
      success: `${props.subject} saved.`,
      onSuccess: () => planner.clear(),
    },
  );
  const planned = planner.planned;
  const plan = planned?.plan ?? null;
  const stale = plan !== null && planIsStale(plan, props.exported);
  const held = planned !== null && refused === planned;
  const conflict = stale || isConflict(planner.error) || (held && isConflict(applyAction.error));

  const review = plan ? null : (
    <Button
      variant={props.onDiscard ? "primary" : "secondary"}
      size="sm"
      disabled={props.invalid || !props.dirty || planner.planning}
      onClick={() => void planner.plan(sectionProposal(props.exported, props.section, props.draft))}
    >
      {planner.planning ? "Checking…" : "Review changes"}
    </Button>
  );
  return (
    <div className="min-w-0 space-y-3">
      {props.onDiscard ? (
        <DraftGuard
          dirty={props.dirty}
          discard={() => {
            planner.clear();
            props.onDiscard?.();
          }}
        />
      ) : null}
      {conflict && !plan ? <ConflictNotice onRefresh={invalidate} /> : null}
      {plan && planned ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !applyAction.pending) planner.clear();
          }}
        >
          <DialogContent className="max-h-[90dvh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>What would change</DialogTitle>
            </DialogHeader>
            {conflict ? <ConflictNotice onRefresh={invalidate} /> : null}
            {held && !conflict ? (
              <p
                role="alert"
                className="rounded-ds-md border border-ds-line bg-ds-subtle p-3 text-[13px] leading-[18px]"
              >
                <TriangleAlert className="inline size-4 text-ds-danger" />{" "}
                <strong className="font-semibold">A Reviews lead must apply</strong> these changes.
              </p>
            ) : null}

            <PlanChangeList plan={plan} schedule={props.section === "requestPolicy"} />
            <DialogDescription className="text-[13px] leading-[18px]">
              {props.section === "requestPolicy"
                ? "Applies to future orders."
                : "Check the proposed changes before applying."}
            </DialogDescription>
            <TechnicalDetails label="Change details">
              <p>
                Plan hash: <Mono>{plan.planHash}</Mono>
              </p>
              <p>
                Based on version <span className="tabular-nums">{plan.baseVersion}</span>
              </p>
            </TechnicalDetails>
            <ApplyApproval
              {...(props.section === "requestPolicy" ? { approveLabel: "Apply changes" } : {})}
              cancel={
                <Button disabled={applyAction.pending} onClick={() => planner.clear()}>
                  Cancel
                </Button>
              }
              summary={
                <p>
                  {session.mode === "sample"
                    ? `Apply the ${props.subject.toLowerCase()} changes to the sample store.`
                    : `Apply the ${props.subject.toLowerCase()} changes above to this store. They go live right away.`}
                </p>
              }
              pending={applyAction.pending}
              disabled={props.invalid || held || conflict || plan.changes.length === 0}
              onApprove={() => {
                if (planner.isCurrent(planned)) void applyAction.run(planned);
              }}
            />
          </DialogContent>
        </Dialog>
      ) : null}
      {props.onDiscard ? (
        <PageActions>
          {props.section !== "requestPolicy" ? props.headerActions : null}
          {props.dirty ? (
            <Button
              variant="secondary"
              size="sm"
              disabled={planner.planning || applyAction.pending}
              onClick={() => {
                planner.clear();
                props.onDiscard?.();
              }}
            >
              Discard
            </Button>
          ) : null}
          {props.section === "requestPolicy" ? (
            <span className="text-[13px] leading-[18px] text-ds-muted">
              Changes apply to future orders only
            </span>
          ) : null}
          {props.section === "requestPolicy" && props.headerActions ? (
            <div className="flex max-w-full flex-wrap items-center gap-2">
              {props.headerActions}
              {review}
            </div>
          ) : (
            review
          )}
        </PageActions>
      ) : (
        review
      )}
      {props.invalid ? (
        <p className="text-[13px] leading-[18px] text-ds-muted">
          Fix the highlighted fields to review your changes.
        </p>
      ) : null}
    </div>
  );
}
