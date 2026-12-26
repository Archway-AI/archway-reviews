import { Button } from "@archwayai/ui";
import { useState } from "react";
import type { ProfileExport } from "../../../../../../src/domain/reviews-profile.ts";
import { useProfilePlanner } from "../profile-edit.tsx";
import { SelectField } from "./BlockEditor.tsx";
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
}) {
  const { exported, experimentId } = props;
  const live = exported.profile.checkoutCro;
  const experiment = live.experiments.find((e) => e.experimentId === experimentId);
  const planner = useProfilePlanner(exported.version, `lifecycle:${experimentId}`);
  const [winner, setWinner] = useState(experiment?.variants[0]?.variantKey ?? "");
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
  return (
    <div data-lifecycle="" className="min-w-0 space-y-3">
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
      {canConclude ? (
        <div className="flex min-w-0 flex-wrap items-end gap-2">
          <div className="min-w-0 sm:w-64">
            <SelectField
              label="Winning variant"
              value={winner}
              options={experiment.variants.map((v) => ({
                value: v.variantKey,
                label: v.variantKey,
              }))}
              onChange={(next) => {
                setWinner(next);
                planner.clear();
              }}
            />
          </div>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => plan({ status: "concluded", winnerVariantKey: winner })}
          >
            Conclude and pick winner
          </Button>
        </div>
      ) : null}
      {startProblem ? (
        <p role="alert" data-start-blocked="" className="text-sm text-ds-muted">
          {startProblem}
        </p>
      ) : null}
      {props.locked ? (
        <p className="text-xs text-ds-muted">Apply or discard your unsaved changes first.</p>
      ) : null}
      <CroPlanResult exported={exported} planner={planner} subject="Experiment" />
    </div>
  );
}
