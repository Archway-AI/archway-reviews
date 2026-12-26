import { Badge, Button } from "@archwayai/ui";
import { isCheckoutCroConfig } from "../../../../../../src/domain/checkout-cro-spec.ts";
import type {
  CheckoutCroConfig,
  ProfileExport,
} from "../../../../../../src/domain/reviews-profile.ts";
import { ReviewsAdminApiError } from "../../../client.ts";
import { useAction, useStudio } from "../../runtime.tsx";
import { ApplyApproval, Mono, SectionCard, TechnicalDetails } from "../../ui.tsx";
import {
  ConflictNotice,
  isConflict,
  type PlannedProfile,
  planIsStale,
  useProfilePlanner,
} from "../profile-edit.tsx";
import { describeCroChanges } from "./changes.ts";
import { croProposal, sameConfig, stableJson } from "./draft.ts";

type Planner = ReturnType<typeof useProfilePlanner>;

/** The problems the server listed when it refused a plan, in its own words. */
export function planIssues(error: unknown): readonly string[] {
  if (!(error instanceof ReviewsAdminApiError)) return [];
  const detail = error.detail as { readonly issues?: unknown } | null | undefined;
  return Array.isArray(detail?.issues)
    ? detail.issues.filter((issue): issue is string => typeof issue === "string")
    : [];
}

export function CroChangeList(props: {
  readonly before: CheckoutCroConfig;
  readonly after: CheckoutCroConfig;
}) {
  const lines = describeCroChanges(props.before, props.after);
  if (lines.length === 0)
    return (
      <p className="text-sm text-ds-muted">
        Nothing would change. These settings are already live.
      </p>
    );
  return (
    <ul data-cro-changes="" className="min-w-0 space-y-1.5 text-sm">
      {lines.map((line, index) => (
        <li
          key={`${index}:${line}`}
          className="min-w-0 rounded-ds-sm border border-ds-line bg-ds-card px-3 py-2 text-ds-foreground"
        >
          {line}
        </li>
      ))}
    </ul>
  );
}

/**
 * The plan the server made, and the approval that applies it. The change list comes from the
 * plan's own `desired` profile, so the merchant approves what the server will write.
 */
export function CroPlanResult(props: {
  readonly exported: ProfileExport;
  readonly planner: Planner;
  readonly subject: string;
  readonly invalid?: boolean;
}) {
  const { client, invalidate } = useStudio();
  const { exported, planner } = props;
  const applyAction = useAction(
    (entry: PlannedProfile) =>
      client.applyProfile({
        profile: entry.proposal,
        expectedVersion: exported.version,
        planHash: entry.plan.planHash,
      }),
    { success: `${props.subject} saved.`, onSuccess: () => planner.clear() },
  );
  const planned = planner.planned;
  const plan = planned?.plan ?? null;
  const stale = plan !== null && planIsStale(plan, exported);
  const conflict = stale || isConflict(planner.error) || isConflict(applyAction.error);
  const issues = planIssues(planner.error);
  return (
    <div className="min-w-0 space-y-3">
      {conflict ? <ConflictNotice onRefresh={invalidate} /> : null}
      {issues.length > 0 ? (
        <div
          role="alert"
          data-plan-issues=""
          className="min-w-0 rounded-ds-md border border-ds-danger bg-ds-card p-3 text-sm"
        >
          <p className="font-medium text-ds-foreground">
            The checkout did not accept these changes
          </p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs text-ds-muted">
            {issues.map((issue) => (
              <li key={issue} className="[overflow-wrap:anywhere]">
                {issue}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {plan && planned ? (
        <>
          <CroChangeList before={exported.profile.checkoutCro} after={plan.desired.checkoutCro} />
          <ApplyApproval
            summary={
              <p>
                Apply the {props.subject.toLowerCase()} changes above to this store. They go live
                right away.
              </p>
            }
            pending={applyAction.pending}
            disabled={props.invalid === true || stale || plan.changes.length === 0}
            onApprove={() => {
              if (planner.isCurrent(planned)) void applyAction.run(planned);
            }}
          />
          <TechnicalDetails>
            <p>
              Plan hash: <Mono>{plan.planHash}</Mono>
            </p>
            <p>
              Based on version <span className="tabular-nums">{plan.baseVersion}</span>
            </p>
          </TechnicalDetails>
        </>
      ) : null}
    </div>
  );
}

/** Unsaved block and experiment edits, with the Review changes, then Apply flow. */
export function DraftReview(props: {
  readonly exported: ProfileExport;
  readonly draft: CheckoutCroConfig;
  readonly onDiscard: () => void;
}) {
  const { exported, draft } = props;
  const live = exported.profile.checkoutCro;
  const planner = useProfilePlanner(exported.version, stableJson(draft));
  if (sameConfig(draft, live)) return null;
  const invalid = !isCheckoutCroConfig(draft);
  const count = describeCroChanges(live, draft).length;
  return (
    <div data-cro-draft="">
      <SectionCard
        title="Unsaved changes"
        description="Review your changes, then apply them to your checkout."
        badge={<Badge tone="warn">{count === 1 ? "1 change" : `${count} changes`}</Badge>}
      >
        {planner.planned ? null : <CroChangeList before={live} after={draft} />}
        <div className="flex min-w-0 flex-wrap gap-2">
          {planner.planned ? null : (
            <Button
              variant="secondary"
              size="sm"
              disabled={invalid || planner.planning}
              onClick={() => void planner.plan(croProposal(exported, draft))}
            >
              {planner.planning ? "Checking…" : "Review changes"}
            </Button>
          )}
          <Button variant="ghost" size="sm" onClick={props.onDiscard}>
            Discard changes
          </Button>
        </div>
        {invalid ? (
          <p className="text-xs text-ds-muted">
            Fix the highlighted fields to review your changes.
          </p>
        ) : null}
        <CroPlanResult exported={exported} planner={planner} subject="Checkout" invalid={invalid} />
      </SectionCard>
    </div>
  );
}
