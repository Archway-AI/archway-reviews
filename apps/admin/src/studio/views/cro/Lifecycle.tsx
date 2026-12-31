import type { ReactNode } from "react";
import { variantName } from "./model.ts";
import { Button } from "@archwayai/ui";

import type { ProfileExport } from "../../../../../../src/domain/reviews-profile.ts";
import { useProfilePlanner } from "../profile-edit.tsx";

import { croDraftReducer, croProposal, type StatusChange, statusChangeProblem } from "./draft.ts";
import { CroPlanResult } from "./PlanReview.tsx";

/**
 * Start, Pause and Conclude. Each one plans the live config with one status change and nothing
 * else, so it never carries unsaved edits along. While edits are unsaved, the buttons wait.
 */
export function LifecycleActions(props: {
  readonly exported: ProfileExport;
  readonly experimentId: string;
  readonly locked: boolean;
  readonly layout?: (controls: ReactNode, end: ReactNode) => ReactNode;
}) {
  const { exported, experimentId } = props;
  const live = exported.profile.checkoutCro;
  const experiment = live.experiments.find((e) => e.experimentId === experimentId);
  const planner = useProfilePlanner(exported.version, `lifecycle:${experimentId}`);

  if (!experiment)
    return (
      <p className="text-sm text-ds-muted">
        Apply your changes first. Then you can start this experiment.
      </p>
    );
  const plan = (change: StatusChange) =>
    void planner.plan(
      croProposal(
        exported,
        croDraftReducer(live, { type: "setExperimentStatus", experimentId, change }),
      ),
    );
  const busy = props.locked || planner.planning;
  const canStart = experiment.status === "draft" || experiment.status === "paused";
  const startProblem = canStart
    ? statusChangeProblem(live, experimentId, { status: "running" })
    : null;
  const canConclude = experiment.status === "running" || experiment.status === "paused";
  const controls = (
    <div className="flex min-w-0 flex-wrap items-end gap-2">
      {canStart ? (
        <Button
          size="sm"
          variant="primary"
          disabled={busy || startProblem !== null}
          onClick={() => plan({ status: "running" })}
        >
          {experiment.status === "paused" ? "Resume" : "Start"}
        </Button>
      ) : null}
      {experiment.status === "running" ? (
        <Button
          size="sm"
          variant="secondary"
          disabled={busy}
          onClick={() => plan({ status: "paused" })}
        >
          Pause
        </Button>
      ) : null}
    </div>
  );
  const candidate = experiment.variants.find((v) => !v.isHoldout) ?? experiment.variants[0];
  const end =
    canConclude && candidate ? (
      <Button
        size="sm"
        variant="secondary"
        disabled={busy}
        onClick={() => plan({ status: "concluded", winnerVariantKey: candidate.variantKey })}
      >
        End and keep{" "}
        {candidate.variantKey === "rating_banner"
          ? "the banner"
          : variantName(candidate.variantKey)}
      </Button>
    ) : null;
  return (
    <div data-lifecycle="" className="min-w-0 space-y-3">
      {props.layout ? (
        props.layout(controls, end)
      ) : (
        <>
          {controls}
          {end}
        </>
      )}
      {startProblem ? (
        <p role="alert" data-start-blocked="" className="text-sm text-ds-muted">
          {startProblem}
        </p>
      ) : null}
      {props.locked ? (
        <p className="text-xs text-ds-muted">Apply or discard your unsaved changes first.</p>
      ) : null}
      <CroPlanResult
        exported={exported}
        planner={planner}
        subject="Experiment"
        onWinnerChange={(key) => plan({ status: "concluded", winnerVariantKey: key })}
        invalid={busy}
        concludingId={canConclude ? experimentId : undefined}
      />
    </div>
  );
}
