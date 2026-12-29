import { PATH_LABELS } from "../profile-edit.tsx";
import { TriangleAlert } from "lucide-react";
import { DraftGuard } from "../../DraftGuard.tsx";
import { PageActions } from "@archwayai/ui/frame";
import { Button, Switch, SelectField } from "@archwayai/ui";
import { useMemo, useState } from "react";
import { MAX_DECISION_SLA_HOURS } from "../../../../../../src/domain/policy.ts";
import type { ProfileChange, ProfileExport } from "../../../../../../src/domain/reviews-profile.ts";
import type { AdminIntegrityReport } from "../../../client.ts";
import { ReviewsAdminApiError } from "../../../client.ts";
import { useAction, useResource, useStudio } from "../../runtime.tsx";
import {
  ApplyApproval,
  Field,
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
      title: "Bad language",
      hint: "Common swear words",
    },
    personal_info: {
      title: "Personal details",
      hint: "Phone numbers, email addresses and street addresses",
    },
    spam_links: { title: "Links and ads", hint: "Reviews that push links or offers" },
    duplicate: { title: "Repeats", hint: "The same text sent more than once" },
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

function plainValue(value: unknown): string {
  if (value === undefined || value === null) return "not set";
  if (typeof value === "boolean") return value ? "on" : "off";
  return String(value);
}

export function describeProfileChange(change: ProfileChange): string {
  const label = PATH_LABELS[change.path] ?? change.path;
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

function durations(max: number, unit: string) {
  return Array.from({ length: max }, (_, i) => ({
    value: String(i + 1),
    label: `${i + 1} ${unit}${i ? "s" : ""}`,
  }));
}
const HOURS = durations(MAX_SLA_HOURS, "hour");
const DAYS = durations(MAX_DEADLINE_DAYS, "day");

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
    <div className="min-w-0 space-y-4">
      <SectionCard title="Decisions">
        <div className="grid min-w-0 gap-4 sm:grid-cols-2">
          <Field label="Decide within" hint={`1 to ${MAX_SLA_HOURS} hours`}>
            {(id) => (
              <SelectField
                id={id}
                options={HOURS}
                value={draft.decisionSlaHours}
                onValueChange={(decisionSlaHours) => update({ decisionSlaHours })}
              />
            )}
          </Field>
          <Field label="Publish without a decision after" hint={`1 to ${MAX_DEADLINE_DAYS} days`}>
            {(id) => (
              <SelectField
                id={id}
                options={DAYS}
                value={draft.deadlineDays}
                onValueChange={(deadlineDays) => update({ deadlineDays })}
              />
            )}
          </Field>
        </div>
        <div className="flex min-w-0 items-start justify-between gap-3 border-t border-ds-line py-3">
          <div className="min-w-0">
            <label htmlFor="policy-auto-publish" className="text-sm font-medium text-ds-foreground">
              Publish clean reviews right away
            </label>
            <p className="text-xs text-ds-muted">
              Publish reviews that pass every screening check without waiting for a person. Reviews
              held back by the old app stay unpublished.
            </p>
          </div>
          <Switch
            id="policy-auto-publish"
            checked={draft.autoPublishClean}
            onCheckedChange={(checked) => update({ autoPublishClean: checked })}
          />
        </div>
        <p className="text-xs text-ds-muted">Star ratings are never used to screen a review.</p>
      </SectionCard>
      <SectionCard title="Hold these for a person">
        <fieldset className="min-w-0">
          {FLAG_CHECKS.map((check) => (
            <div
              key={check}
              className="flex min-w-0 items-start justify-between gap-3 border-t border-ds-line py-3"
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
      </SectionCard>
      <DraftGuard
        dirty={JSON.stringify(draft) !== JSON.stringify(draftForVersion(null, exported))}
        discard={() => {
          planner.clear();
          setEdited(null);
        }}
      />
      <PageActions>
        {JSON.stringify(draft) !== JSON.stringify(draftForVersion(null, exported)) ? (
          <Button
            size="sm"
            variant="secondary"
            disabled={applyAction.pending || planner.planning}
            onClick={() => {
              planner.clear();
              setEdited(null);
            }}
          >
            Discard
          </Button>
        ) : null}
        <Button
          variant="primary"
          size="sm"
          disabled={policy === null || planner.planning}
          onClick={() => {
            if (policy) void planner.plan(sectionProposal(exported, "publishPolicy", policy));
          }}
        >
          {planner.planning ? "Checking…" : "Review changes"}
        </Button>
      </PageActions>
      {conflict ? <ConflictNotice onRefresh={invalidate} /> : null}
      {plan ? (
        <div className="min-w-0 space-y-3">
          <PolicyChangeList changes={plan.plan.changes} />
          <TechnicalDetails label="Report details">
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
    </div>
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

function FairnessWarning({ denied = false }: { denied?: boolean }) {
  return (
    <div
      role="alert"
      className="flex items-center gap-2 rounded-ds-md border border-ds-line bg-ds-subtle p-3 text-sm"
    >
      <TriangleAlert
        aria-hidden="true"
        className={denied ? "size-4 shrink-0 text-ds-danger" : "size-4 shrink-0 text-ds-warning"}
      />
      <div>
        <p className="font-medium">{denied ? "Access needed" : "Too few decisions to compare"}</p>
        <p className="mt-1 text-[13px] leading-[18px] text-ds-muted">
          {denied ? "Ask a store admin about access" : "Choose a longer period."}
        </p>
      </div>
    </div>
  );
}

export function IntegrityReportView(props: { readonly report: AdminIntegrityReport }) {
  const { report } = props;
  if (report.countsRedacted) return <FairnessWarning />;
  const rows = [
    {
      label: "Reviews moderated",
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
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="text-xs text-ds-muted">
              <th scope="col" className="py-1 pr-3 font-medium">
                Moderated reviews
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
        <div role="note" className="border-t border-ds-line pt-3 text-sm">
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

function useIntegrityReport(days: WindowDays) {
  const { client } = useStudio();
  const window = useMemo(() => {
    const today = new Date();
    const to = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
    return { from: new Date(to - days * DAY_MS).toISOString(), to: new Date(to).toISOString() };
  }, [days]);
  return useResource(`getIntegrityReport:${JSON.stringify(window)}`, () =>
    client.getIntegrityReport(window),
  );
}

function deniedReport(resource: ReturnType<typeof useIntegrityReport>) {
  return (
    resource.status === "error" &&
    resource.error instanceof ReviewsAdminApiError &&
    resource.error.status === 403
  );
}

function DecisionSummary({ report }: { report: AdminIntegrityReport }) {
  const { low, high } = report;
  const decided = low.decided + high.decided;
  const published =
    low.publishedShare === null || high.publishedShare === null || !decided
      ? null
      : (low.decided * low.publishedShare + high.decided * high.publishedShare) / decided;
  return (
    <SectionCard title="Last 90 days">
      <dl className="space-y-3 text-sm tabular-nums">
        <div className="flex justify-between gap-2">
          <dt>Reviews decided</dt>
          <dd>{decided.toLocaleString("en-US")}</dd>
        </div>
        <div className="flex justify-between gap-2">
          <dt>Published</dt>
          <dd>{percent(published)}</dd>
        </div>
      </dl>
      {report.sampleRecommended ? (
        <p role="note" className="text-sm text-ds-warning">
          A manual sample is recommended for the last 90 days.
        </p>
      ) : null}
    </SectionCard>
  );
}

function LastNinetyDays({ comparisonDenied }: { comparisonDenied: boolean }) {
  const summary = useIntegrityReport(90);
  if (comparisonDenied && deniedReport(summary)) return null;
  return (
    <ResourceView resource={summary} label="90-day decisions">
      {(report) => (report.countsRedacted ? null : <DecisionSummary report={report} />)}
    </ResourceView>
  );
}

function IntegrityAuditCard() {
  const [days, setDays] = useState<WindowDays>(30);
  const [open, setOpen] = useState(false);
  const resource = useIntegrityReport(days);
  const showReport =
    open ||
    resource.status === "error" ||
    (resource.status === "ready" &&
      (resource.data.countsRedacted || resource.data.sampleRecommended));
  return (
    <div className="min-w-0 space-y-4">
      {days !== 90 ? (
        <LastNinetyDays comparisonDenied={deniedReport(resource)} />
      ) : resource.status === "ready" && !resource.data.countsRedacted ? (
        <DecisionSummary report={resource.data} />
      ) : null}
      <SectionCard
        title="Fairness check"
        description="Compares how often each star rating is published. Only store leads can see it."
      >
        {!showReport ? (
          <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
            Open report
          </Button>
        ) : (
          <>
            <Field label="Period">
              {(id) => (
                <SelectField
                  id={id}
                  value={String(days)}
                  onValueChange={(v) => {
                    setOpen(true);
                    setDays(Number(v) as WindowDays);
                  }}
                  options={WINDOWS.map((d) => ({ value: String(d), label: "Last " + d + " days" }))}
                />
              )}
            </Field>
            {deniedReport(resource) ? (
              <FairnessWarning denied />
            ) : (
              <ResourceView resource={resource} label="the integrity audit">
                {(report) => <IntegrityReportView report={report} />}
              </ResourceView>
            )}
          </>
        )}
      </SectionCard>
    </div>
  );
}

export function ModerationPanel() {
  const { client } = useStudio();
  const resource = useResource(PROFILE_KEY, () => client.exportProfile());
  return (
    <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
      <ResourceView resource={resource} label="moderation policy">
        {(exported) => <PolicyEditor key={exported.version} exported={exported} />}
      </ResourceView>
      <IntegrityAuditCard />
    </div>
  );
}
