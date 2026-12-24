import { Badge, Button, Switch } from "@archwayai/ui";
import { useMemo, useState } from "react";
import { MAX_DECISION_SLA_HOURS } from "../../../../../../src/domain/policy.ts";
import type { ProfileChange, ProfileExport } from "../../../../../../src/domain/reviews-profile.ts";
import type { AdminIntegrityReport } from "../../../client.ts";
import { ReviewsAdminApiError } from "../../../client.ts";
import { useAction, useResource, useStudio } from "../../runtime.tsx";
import { ASK_A_LEAD, hasNoReviews, isMember } from "../../setup.ts";
import {
  ApplyApproval,
  Field,
  FirstRunNote,
  inputClass,
  ResourceView,
  SectionCard,
  TechnicalDetails,
  Mono,
} from "../../ui.tsx";
import {
  ConflictNotice,
  isConflict,
  type PlannedProfile,
  planIsStale,
  sectionProposal,
  useProfilePlanner,
} from "../profile-edit.tsx";

export const PROFILE_KEY = "exportProfile";

const FLAG_CHECKS = ["profanity", "personal_info", "spam_links", "duplicate"] as const;
type FlagCheck = (typeof FLAG_CHECKS)[number];
type PublishPolicy = ProfileExport["profile"]["publishPolicy"];

const CHECK_LABELS: Readonly<Record<FlagCheck, { readonly title: string; readonly hint: string }>> =
  {
    profanity: {
      title: "Profanity",
      hint: "Flag reviews with abusive language for a closer look.",
    },
    personal_info: {
      title: "Personal information",
      hint: "Flag reviews that share phone numbers, emails, or addresses.",
    },
    spam_links: { title: "Spam links", hint: "Flag reviews that push links or promotions." },
    duplicate: { title: "Duplicates", hint: "Flag the same review text sent more than once." },
  };

const MIN_SLA_HOURS = 1;
const MAX_SLA_HOURS = MAX_DECISION_SLA_HOURS;
const MIN_DEADLINE_DAYS = 1;
const MAX_DEADLINE_DAYS = 14;

export interface PolicyDraft {
  readonly checks: Readonly<Record<FlagCheck, boolean>>;
  readonly autoPublishClean: boolean;
  readonly decisionSlaHours: string;
  readonly deadlineDays: string;
}

export function toDraft(policy: PublishPolicy): PolicyDraft {
  return {
    checks: { ...policy.checks },
    autoPublishClean: policy.auto_publish_clean,
    decisionSlaHours: String(policy.decision_sla_hours),
    deadlineDays: String(policy.deadline_days),
  };
}

/** The merchant's edits, but only while they were made against the profile version on screen. */
export function draftForVersion(
  edited: { readonly version: number; readonly draft: PolicyDraft } | null,
  exported: ProfileExport,
): PolicyDraft {
  return edited?.version === exported.version
    ? edited.draft
    : toDraft(exported.profile.publishPolicy);
}

function wholeNumber(raw: string, min: number, max: number): number | null {
  if (!/^\d{1,4}$/.test(raw.trim())) return null;
  const value = Number(raw);
  return value >= min && value <= max ? value : null;
}

function toPolicy(draft: PolicyDraft): PublishPolicy | null {
  const hours = wholeNumber(draft.decisionSlaHours, MIN_SLA_HOURS, MAX_SLA_HOURS);
  const days = wholeNumber(draft.deadlineDays, MIN_DEADLINE_DAYS, MAX_DEADLINE_DAYS);
  if (hours === null || days === null) return null;
  return {
    checks: { ...draft.checks },
    auto_publish_clean: draft.autoPublishClean,
    decision_sla_hours: hours,
    deadline_days: days,
  };
}

const CHANGE_LABELS: Readonly<Record<string, string>> = {
  "publishPolicy.auto_publish_clean": "Auto-publish clean reviews",
  "publishPolicy.decision_sla_hours": "Decision target (hours)",
  "publishPolicy.deadline_days": "Auto-publish deadline (days)",
  "publishPolicy.checks.profanity": "Profanity screening",
  "publishPolicy.checks.personal_info": "Personal information screening",
  "publishPolicy.checks.spam_links": "Spam link screening",
  "publishPolicy.checks.duplicate": "Duplicate screening",
};

function plainValue(value: unknown): string {
  if (value === undefined || value === null) return "not set";
  if (typeof value === "boolean") return value ? "on" : "off";
  return String(value);
}

export function describeProfileChange(change: ProfileChange): string {
  const label = CHANGE_LABELS[change.path] ?? change.path;
  return `${label} changed from ${plainValue(change.before)} to ${plainValue(change.after)}`;
}

export function PolicyChangeList(props: { readonly changes: readonly ProfileChange[] }) {
  if (props.changes.length === 0)
    return <p className="text-sm text-ds-muted">No changes. The policy already matches.</p>;
  return (
    <ul className="min-w-0 list-disc space-y-1 pl-5 text-sm text-ds-foreground">
      {props.changes.map((change) => (
        <li key={change.path}>{describeProfileChange(change)}</li>
      ))}
    </ul>
  );
}

function PolicyEditor(props: { readonly exported: ProfileExport }) {
  const { client, invalidate } = useStudio();
  const { exported } = props;
  const [edited, setEdited] = useState<{
    readonly version: number;
    readonly draft: PolicyDraft;
  } | null>(null);
  const draft = draftForVersion(edited, exported);
  const policy = toPolicy(draft);
  const planner = useProfilePlanner(exported.version, JSON.stringify(draft));
  const update = (next: Partial<PolicyDraft>) =>
    setEdited({ version: exported.version, draft: { ...draft, ...next } });

  const applyAction = useAction(
    (current: PlannedProfile) =>
      client.applyProfile({
        profile: current.proposal,
        expectedVersion: exported.version,
        planHash: current.plan.planHash,
      }),
    {
      success: "Moderation policy applied",
      onSuccess: () => {
        planner.clear();
        setEdited(null);
      },
    },
  );
  const plan = planner.planned;
  const stale = plan !== null && planIsStale(plan.plan, exported);
  const conflict = stale || isConflict(planner.error) || isConflict(applyAction.error);

  return (
    <SectionCard
      title="Moderation policy"
      description="How reviews are screened and when they publish. Screening never looks at star ratings."
    >
      <div className="grid min-w-0 gap-4 sm:grid-cols-2">
        <Field
          label="Decision target (hours)"
          hint={`A person should decide within this time. 1 to ${MAX_SLA_HOURS}.`}
          error={
            wholeNumber(draft.decisionSlaHours, MIN_SLA_HOURS, MAX_SLA_HOURS) === null
              ? `Enter a whole number from ${MIN_SLA_HOURS} to ${MAX_SLA_HOURS}.`
              : null
          }
        >
          {(id) => (
            <input
              id={id}
              type="number"
              inputMode="numeric"
              min={MIN_SLA_HOURS}
              max={MAX_SLA_HOURS}
              className={`${inputClass} tabular-nums`}
              value={draft.decisionSlaHours}
              onChange={(event) => update({ decisionSlaHours: event.target.value })}
            />
          )}
        </Field>
        <Field
          label="Auto-publish deadline (days)"
          hint={`A review that waits this long is published. 1 to ${MAX_DEADLINE_DAYS}.`}
          error={
            wholeNumber(draft.deadlineDays, MIN_DEADLINE_DAYS, MAX_DEADLINE_DAYS) === null
              ? `Enter a whole number from ${MIN_DEADLINE_DAYS} to ${MAX_DEADLINE_DAYS}.`
              : null
          }
        >
          {(id) => (
            <input
              id={id}
              type="number"
              inputMode="numeric"
              min={MIN_DEADLINE_DAYS}
              max={MAX_DEADLINE_DAYS}
              className={`${inputClass} tabular-nums`}
              value={draft.deadlineDays}
              onChange={(event) => update({ deadlineDays: event.target.value })}
            />
          )}
        </Field>
      </div>
      <div className="flex min-w-0 items-start justify-between gap-3 rounded-ds-md border border-ds-line bg-ds-card p-3">
        <div className="min-w-0">
          <label htmlFor="policy-auto-publish" className="text-sm font-medium text-ds-foreground">
            Auto-publish clean reviews
          </label>
          <p className="text-xs text-ds-muted">
            Publish reviews that pass every screening check without waiting for a person.
          </p>
        </div>
        <Switch
          id="policy-auto-publish"
          checked={draft.autoPublishClean}
          onCheckedChange={(checked) => update({ autoPublishClean: checked })}
        />
      </div>
      <fieldset className="min-w-0 space-y-2">
        <legend className="text-[0.8125rem] font-medium text-ds-foreground">Screening rules</legend>
        {FLAG_CHECKS.map((check) => (
          <div
            key={check}
            className="flex min-w-0 items-start justify-between gap-3 rounded-ds-md border border-ds-line bg-ds-card p-3"
          >
            <div className="min-w-0">
              <label
                htmlFor={`policy-check-${check}`}
                className="text-sm font-medium text-ds-foreground"
              >
                {CHECK_LABELS[check].title}
              </label>
              <p className="text-xs text-ds-muted">{CHECK_LABELS[check].hint}</p>
            </div>
            <Switch
              id={`policy-check-${check}`}
              checked={draft.checks[check]}
              onCheckedChange={(checked) =>
                update({ checks: { ...draft.checks, [check]: checked } })
              }
            />
          </div>
        ))}
      </fieldset>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="secondary"
          size="sm"
          disabled={policy === null || planner.planning}
          onClick={() => {
            if (policy) void planner.plan(sectionProposal(exported, "publishPolicy", policy));
          }}
        >
          {planner.planning ? "Checking…" : "Review changes"}
        </Button>
      </div>
      {conflict ? <ConflictNotice onRefresh={invalidate} /> : null}
      {plan ? (
        <div className="min-w-0 space-y-3">
          <PolicyChangeList changes={plan.plan.changes} />
          <TechnicalDetails>
            <p className="text-xs">
              Plan hash: <Mono>{plan.plan.planHash}</Mono>
            </p>
            <p className="text-xs">
              Profile version: <Mono>{String(plan.plan.baseVersion)}</Mono>
            </p>
          </TechnicalDetails>
          {plan.plan.changes.length > 0 ? (
            <ApplyApproval
              summary="Apply this moderation policy to your store."
              pending={applyAction.pending}
              disabled={stale}
              onApprove={() => {
                if (planner.isCurrent(plan)) void applyAction.run(plan);
              }}
            />
          ) : null}
        </div>
      ) : null}
    </SectionCard>
  );
}

const WINDOWS = [7, 30, 60, 90] as const;
type WindowDays = (typeof WINDOWS)[number];
const DAY_MS = 86_400_000;

function percent(value: number | null): string {
  return value === null ? "-" : `${Math.round(value * 100)}%`;
}

function duration(ms: number | null): string {
  if (ms === null) return "-";
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = minutes / 60;
  return hours < 48 ? `${Math.round(hours * 10) / 10} h` : `${Math.round(hours / 24)} days`;
}

const REASON_COPY = {
  published_share_gap: "The share of reviews published differs between the two groups.",
  auto_publish_share_gap: "Rule-based publishing differs between the two groups.",
  decision_time_gap: "Decisions took noticeably longer for one group.",
} as const satisfies Record<AdminIntegrityReport["reasons"][number], string>;

export function IntegrityReportView(props: { readonly report: AdminIntegrityReport }) {
  const { report } = props;
  if (report.countsRedacted)
    return (
      <p className="text-sm text-ds-muted">
        Not enough decided reviews in this period to compare groups. Pick a longer period or check
        back later.
      </p>
    );
  const rows = [
    {
      label: "Reviews decided",
      low: String(report.low.decided),
      high: String(report.high.decided),
    },
    {
      label: "Share published",
      low: percent(report.low.publishedShare),
      high: percent(report.high.publishedShare),
    },
    {
      label: "Published by a rule",
      low: percent(report.low.autoPublishShare),
      high: percent(report.high.autoPublishShare),
    },
    {
      label: "Median time to decide",
      low: duration(report.low.medianDecisionMs),
      high: duration(report.high.medianDecisionMs),
    },
  ];
  return (
    <div className="min-w-0 space-y-3">
      <div className="min-w-0 overflow-x-auto">
        <table className="w-full min-w-[20rem] text-left text-sm">
          <thead>
            <tr className="text-xs text-ds-muted">
              <th scope="col" className="py-1 pr-3 font-medium">
                Decided reviews
              </th>
              <th scope="col" className="py-1 pr-3 font-medium">
                1 to 3 stars
              </th>
              <th scope="col" className="py-1 font-medium">
                4 to 5 stars
              </th>
            </tr>
          </thead>
          <tbody className="tabular-nums">
            {rows.map((row) => (
              <tr key={row.label} className="border-t border-ds-line">
                <th scope="row" className="py-1.5 pr-3 font-normal text-ds-muted">
                  {row.label}
                </th>
                <td className="py-1.5 pr-3">{row.low}</td>
                <td className="py-1.5">{row.high}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {report.sampleRecommended ? (
        <div
          role="note"
          className="rounded-ds-md border border-ds-line bg-ds-accent-soft p-3 text-sm"
        >
          <p className="font-medium text-ds-foreground">A manual sample is recommended.</p>
          <ul className="mt-1 list-disc pl-5 text-ds-muted">
            {report.reasons.map((reason) => (
              <li key={reason}>{REASON_COPY[reason]}</li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="text-sm text-ds-success">
          No gap between the two groups needs a closer look.
        </p>
      )}
    </div>
  );
}

function IntegrityAuditCard() {
  const { client } = useStudio();
  const [days, setDays] = useState<WindowDays>(30);
  const window = useMemo(() => {
    const today = new Date();
    const to = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
    return { from: new Date(to - days * DAY_MS).toISOString(), to: new Date(to).toISOString() };
  }, [days]);
  const resource = useResource(`getIntegrityReport:${JSON.stringify(window)}`, () =>
    client.getIntegrityReport(window),
  );
  const forbidden =
    resource.status === "error" &&
    resource.error instanceof ReviewsAdminApiError &&
    resource.error.status === 403;
  return (
    <SectionCard
      title="Moderation fairness report"
      description="Publish and reject rates by star rating after moderation. Moderators never see ratings while deciding."
      badge={<Badge tone="neutral">Store lead only</Badge>}
    >
      <Field label="Period">
        {(id) => (
          <select
            id={id}
            className={inputClass}
            value={days}
            onChange={(event) => setDays(Number(event.target.value) as WindowDays)}
          >
            {WINDOWS.map((option) => (
              <option key={option} value={option}>
                Last {option} days
              </option>
            ))}
          </select>
        )}
      </Field>
      {forbidden ? (
        <p role="alert" className="text-sm text-ds-muted">
          Only a store lead can view the integrity audit.
        </p>
      ) : (
        <ResourceView resource={resource} label="the integrity audit">
          {(report) => <IntegrityReportView report={report} />}
        </ResourceView>
      )}
    </SectionCard>
  );
}

/** Before the first review, says which reviews the rules on screen will meet. */
function RulesBeforeFirstReview() {
  const { setup } = useStudio();
  if (setup.status !== "ready" || !hasNoReviews(setup.data.counts)) return null;
  return (
    <FirstRunNote title="No reviews yet">
      These rules apply to new reviews.{" "}
      {isMember(setup.data)
        ? `${ASK_A_LEAD} to change them.`
        : "Keep them as they are or change them below."}
    </FirstRunNote>
  );
}

export function ModerationPanel() {
  const { client } = useStudio();
  const resource = useResource(PROFILE_KEY, () => client.exportProfile());
  return (
    <>
      <ResourceView resource={resource} label="moderation policy">
        {(exported) => (
          <>
            <RulesBeforeFirstReview />
            <PolicyEditor key={exported.version} exported={exported} />
          </>
        )}
      </ResourceView>
      <IntegrityAuditCard />
    </>
  );
}
