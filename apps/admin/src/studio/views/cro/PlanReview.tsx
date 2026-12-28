import { TriangleAlert } from "lucide-react";
import { PageActions } from "@archwayai/ui/frame";
import { slotLabel, variantName } from "./model.ts";
import {
  SelectField,
  Button,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@archwayai/ui";
import { isCheckoutCroConfig } from "../../../../../../src/domain/checkout-cro-spec.ts";
import type {
  CheckoutCroConfig,
  ProfileExport,
} from "../../../../../../src/domain/reviews-profile.ts";
import { ReviewsAdminApiError } from "../../../client.ts";
import { useAction, useStudio } from "../../runtime.tsx";
import { Field, useDialogFocus, ApplyApproval, Mono, TechnicalDetails } from "../../ui.tsx";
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
  readonly onWinnerChange?: (key: string) => void;
  readonly concludingId?: string | undefined;
}) {
  const { client, invalidate, session } = useStudio();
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
  const focus = useDialogFocus();
  const selected = plan?.desired.checkoutCro.experiments.find(
    (e) => e.experimentId === props.concludingId,
  );
  const winner = selected?.status === "concluded" ? selected.winnerVariantKey : null;
  const holdout = selected?.variants.find((v) => v.variantKey === winner)?.isHoldout;
  const action = holdout
    ? "End with no block"
    : winner === "rating_banner"
      ? "End and keep the banner"
      : winner
        ? "End and keep the " + variantName(winner).toLowerCase()
        : "End experiment";
  const details = plan ? (
    <TechnicalDetails label="For developers">
      {winner ? (
        <>
          <CroChangeList before={exported.profile.checkoutCro} after={plan.desired.checkoutCro} />
          <pre className="overflow-auto">{JSON.stringify(selected, null, 2)}</pre>
        </>
      ) : null}
      <p>
        Plan hash: <Mono>{plan.planHash}</Mono>
      </p>
      <p>Based on version {plan.baseVersion}</p>
    </TechnicalDetails>
  ) : null;
  const content = (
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
          {winner && selected ? (
            <dl className="grid grid-cols-2 gap-2 text-[0.8125rem] leading-[1.125rem] [&_dt]:text-ds-muted">
              <div className="col-span-2">
                <Field label="Winning variant">
                  {(id) => (
                    <SelectField
                      id={id}
                      value={winner}
                      disabled={planner.planning || applyAction.pending || stale}
                      options={selected.variants.map((v) => ({
                        value: v.variantKey,
                        label: variantName(v.variantKey),
                      }))}
                      onValueChange={(key) => props.onWinnerChange?.(key)}
                    />
                  )}
                </Field>
              </div>
              <dt>Before</dt>
              <dd>
                {selected.variants
                  .toSorted((a, b) => Number(!!a.isHoldout) - Number(!!b.isHoldout))
                  .map((v) => (v.isHoldout ? "nothing" : variantName(v.variantKey)))
                  .join(" or ")}
              </dd>
              <dt>After</dt>
              <dd>{holdout ? "No block" : variantName(winner)} for everyone</dd>
            </dl>
          ) : (
            <CroChangeList before={exported.profile.checkoutCro} after={plan.desired.checkoutCro} />
          )}
          <ApplyApproval
            {...(winner
              ? {
                  approveLabel: action,
                  details,
                  cancel: (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={applyAction.pending || planner.planning}
                      onClick={planner.clear}
                    >
                      Cancel
                    </Button>
                  ),
                }
              : {})}
            summary={
              <p>
                {session.mode === "sample"
                  ? `Apply the ${props.subject.toLowerCase()} changes to the sample store.`
                  : `Apply the ${props.subject.toLowerCase()} changes above to this store. They go live right away.`}
              </p>
            }
            pending={applyAction.pending}
            disabled={
              props.invalid === true || !!planner.error || stale || plan.changes.length === 0
            }
            onApprove={() => {
              if (!planner.planning && !planner.error && planner.isCurrent(planned))
                void applyAction.run(planned);
            }}
          />
          {winner ? null : details}
        </>
      ) : null}
    </div>
  );
  if (selected?.status !== "concluded") return content;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !applyAction.pending && !planner.planning) planner.clear();
      }}
    >
      <DialogContent {...focus} className="max-h-[90dvh] w-[calc(100%-1.5rem)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{action}?</DialogTitle>
          <DialogDescription>
            {holdout
              ? "No block will be shown."
              : "The winning block will stay " +
                (selected.slot === "thank_you_after_details"
                  ? "on the thank-you page, after order details"
                  : selected.slot === "order_status_after_details"
                    ? "on the order status page, after order details"
                    : slotLabel(selected.slot).toLowerCase()) +
                "."}
          </DialogDescription>
        </DialogHeader>
        {content}
      </DialogContent>
    </Dialog>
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

  return (
    <div data-cro-draft="">
      <details className="rounded-ds-md bg-ds-subtle p-3 text-sm">
        <summary className="cursor-pointer list-none text-[0.8125rem] leading-[1.125rem] text-ds-muted">
          <TriangleAlert aria-hidden className="mr-2 inline size-4 text-ds-warning" />
          <span className="text-sm font-medium text-ds-foreground">Unsaved changes.</span> Review
          them, then apply them to your checkout.
        </summary>
        <CroChangeList before={live} after={draft} />
      </details>
      <PageActions>
        <Button variant="secondary" size="sm" onClick={props.onDiscard}>
          Discard
        </Button>

        {planner.planned ? null : (
          <Button
            variant="primary"
            size="sm"
            disabled={invalid || planner.planning}
            onClick={() => void planner.plan(croProposal(exported, draft))}
          >
            {planner.planning ? "Checking…" : "Review changes"}
          </Button>
        )}
      </PageActions>
      {invalid ? (
        <p className="text-xs text-ds-muted">Fix the highlighted fields to review your changes.</p>
      ) : null}
      <CroPlanResult exported={exported} planner={planner} subject="Checkout" invalid={invalid} />
    </div>
  );
}
