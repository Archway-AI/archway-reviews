import { useEffect, useRef, useState } from "react";
import { Badge, Button } from "@archwayai/ui";
import {
  type OrderBackfillInput,
  type OrderBackfillMode,
  type OrderBackfillResult,
  ReviewsAdminApiError,
} from "../../../client.ts";
import { describeError, useAction, useLeadOnly, useStudio } from "../../runtime.tsx";
import { Field, inputClass, SectionCard, Segmented } from "../../ui.tsx";
import { LeadOnlyNotice, RoleBadge } from "../LeadOnlyNotice.tsx";

export const DEFAULT_LOOKBACK_DAYS = 90;
/** Orders read per request. Small batches keep each call well inside the Studio proxy timeout. */
export const BACKFILL_BATCH_ORDERS = 50;
const MAX_LOOKBACK_DAYS = 365;

interface Totals {
  readonly ordersScanned: number;
  readonly ordersStored: number;
  readonly requestsScheduled: number;
}

/** What the run has read so far. `batches` counts finished batches. */
interface Progress {
  readonly totals: Totals;
  readonly batches: number;
  /** Orders Shopify did not return, summed over the batches. */
  readonly truncatedOrders: number;
  readonly windowTruncated: boolean;
}

const NO_PROGRESS: Progress = {
  totals: { ordersScanned: 0, ordersStored: 0, requestsScheduled: 0 },
  batches: 0,
  truncatedOrders: 0,
  windowTruncated: false,
};

/** One backfill window. Progress covers every batch of the run. */
export type BackfillRun =
  | { readonly phase: "idle" }
  | { readonly phase: "running"; readonly progress: Progress; readonly stopping: boolean }
  | { readonly phase: "paused"; readonly progress: Progress; readonly cursor: string }
  | { readonly phase: "finished"; readonly progress: Progress }
  | {
      readonly phase: "failed";
      readonly error: unknown;
      readonly progress: Progress;
      readonly cursor: string | null;
    };

const MODES: readonly { readonly id: OrderBackfillMode; readonly label: string }[] = [
  { id: "evidence_only", label: "Keep Verified Buyer badges" },
  { id: "schedule_requests", label: "Invite recent buyers" },
];

const MODE_HELP: Readonly<Record<OrderBackfillMode, string>> = {
  evidence_only:
    "Reads the last 730 days of orders and saves them, so imported reviews keep their Verified Buyer badge. Sends nothing to buyers.",
  schedule_requests:
    "Also schedules a first review request for each fulfilled order in the window. Your usual delay, consent, opt-out and suppression rules apply.",
};

function parseDays(text: string): number | null {
  if (!/^\d+$/.test(text.trim())) return null;
  const days = Number(text);
  return days >= 1 && days <= MAX_LOOKBACK_DAYS ? days : null;
}

function add(progress: Progress, result: OrderBackfillResult): Progress {
  return {
    totals: {
      ordersScanned: progress.totals.ordersScanned + result.ordersScanned,
      ordersStored: progress.totals.ordersStored + result.ordersStored,
      requestsScheduled: progress.totals.requestsScheduled + result.requestsScheduled,
    },
    batches: progress.batches + 1,
    truncatedOrders: progress.truncatedOrders + (result.truncatedOrders ?? 0),
    windowTruncated: progress.windowTruncated || result.windowTruncated === true,
  };
}

function failureCopy(error: unknown): { readonly title: string; readonly description: string } {
  if (error instanceof ReviewsAdminApiError) {
    if (error.status === 403 || error.code === "actor_not_allowed")
      return {
        title: "Only a store lead can backfill orders",
        description: "Ask a store lead to run this.",
      };
    if (error.status === 404)
      return {
        title: "Backfill needs a connected Shopify store",
        description: "Open Studio from your Shopify admin, then try again.",
      };
  }
  return describeError(error);
}

type Attempt =
  | { readonly ok: true; readonly result: OrderBackfillResult }
  | { readonly ok: false; readonly error: unknown };

export function BackfillCard() {
  const { client } = useStudio();
  const { role, locked } = useLeadOnly();
  const [mode, setMode] = useState<OrderBackfillMode>("evidence_only");
  const [daysText, setDaysText] = useState(String(DEFAULT_LOOKBACK_DAYS));
  const [run, setRun] = useState<BackfillRun>({ phase: "idle" });
  // Each loop owns a number. A reset, a new run or an unmount moves the counter on, and the loop
  // that no longer owns it stops without touching state.
  const loopId = useRef(0);
  const stopAfterBatch = useRef(false);
  useEffect(
    () => () => {
      loopId.current += 1;
    },
    [],
  );

  const days = parseDays(daysText);
  const daysInvalid = mode === "schedule_requests" && days === null;

  // Only the last batch changes anything a page shows, so the loop does not refresh Studio per batch.
  const action = useAction(
    async (input: OrderBackfillInput): Promise<Attempt> => {
      try {
        return { ok: true, result: await client.runOrderBackfill(input) };
      } catch (error) {
        return { ok: false, error };
      }
    },
    { invalidate: false },
  );

  const reset = () => {
    loopId.current += 1;
    setRun({ phase: "idle" });
  };
  const changeMode = (next: OrderBackfillMode) => {
    setMode(next);
    reset();
  };
  const changeDays = (next: string) => {
    setDaysText(next);
    reset();
  };

  /** Reads batches from `from` until the window ends, a batch fails, or the person stops it. */
  const start = async (from: string | null, before: Progress) => {
    if (daysInvalid || locked) return;
    const id = ++loopId.current;
    stopAfterBatch.current = false;
    let cursor = from;
    let progress = before;
    const previous = run;
    for (;;) {
      setRun({ phase: "running", progress, stopping: stopAfterBatch.current });
      const input: OrderBackfillInput = {
        mode,
        maxOrders: BACKFILL_BATCH_ORDERS,
        ...(mode === "schedule_requests" && days !== null ? { lookbackDays: days } : {}),
        ...(cursor === null ? {} : { cursor }),
      };
      const attempt = await action.run(input);
      if (id !== loopId.current) return;
      if (!attempt) {
        // Refused before sending (the store is not verified): leave things as they were.
        return setRun(
          progress === before || cursor === null ? previous : { phase: "paused", progress, cursor },
        );
      }
      if (!attempt.ok) return setRun({ phase: "failed", error: attempt.error, progress, cursor });
      progress = add(progress, attempt.result);
      const next = attempt.result.nextCursor;
      if (next === null) return setRun({ phase: "finished", progress });
      // A cursor that does not move would loop forever, so pause and let the person decide.
      const stuck = next === cursor;
      cursor = next;
      if (stopAfterBatch.current || stuck) return setRun({ phase: "paused", progress, cursor });
    }
  };

  const stop = () => {
    stopAfterBatch.current = true;
    setRun((current) => (current.phase === "running" ? { ...current, stopping: true } : current));
  };

  const running = run.phase === "running";
  const failure = run.phase === "failed" ? failureCopy(run.error) : null;
  const resumeCursor = run.phase === "paused" || run.phase === "failed" ? run.cursor : null;
  const canResume = resumeCursor !== null;
  const resumeProgress =
    run.phase === "paused" || run.phase === "failed" ? run.progress : NO_PROGRESS;
  const progress = run.phase === "idle" ? null : run.progress;
  const off = action.disabled || daysInvalid || locked;

  return (
    <SectionCard
      title="Backfill past orders"
      description="Read your older Shopify orders. Only a store lead can run this."
      badge={<RoleBadge role={role} />}
    >
      <div className="space-y-4">
        {locked ? <LeadOnlyNotice /> : null}
        <div inert={locked || running} className="space-y-4">
          <Segmented
            label="Backfill mode"
            options={MODES}
            value={mode}
            onChange={locked || running ? () => {} : changeMode}
          />
          <p className="text-[0.8125rem] leading-[1.125rem] text-ds-muted">{MODE_HELP[mode]}</p>
          {mode === "schedule_requests" ? (
            <Field
              label="Days to look back"
              hint="A whole number from 1 to 365."
              error={daysInvalid ? "Enter a whole number from 1 to 365." : null}
            >
              {(id) => (
                <input
                  id={id}
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={MAX_LOOKBACK_DAYS}
                  step={1}
                  value={daysText}
                  disabled={running || locked}
                  aria-invalid={daysInvalid}
                  className={`${inputClass} h-9 max-w-32`}
                  onChange={(event) => changeDays(event.target.value)}
                />
              )}
            </Field>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {running ? (
            <Button variant="secondary" disabled={run.stopping} onClick={stop}>
              {run.stopping ? "Stopping after this batch" : "Stop"}
            </Button>
          ) : (
            <>
              {canResume ? (
                <Button
                  variant="secondary"
                  disabled={off}
                  onClick={() => void start(resumeCursor, resumeProgress)}
                >
                  {run.phase === "failed" ? "Try this batch again" : "Continue next batch"}
                </Button>
              ) : null}
              <Button
                variant={canResume ? "ghost" : "secondary"}
                disabled={off}
                onClick={() => void start(null, NO_PROGRESS)}
              >
                {run.phase === "finished" || canResume ? "Start over" : "Run backfill"}
              </Button>
            </>
          )}
          {running ? (
            <span role="status" className="text-sm text-ds-muted">
              Reading orders… Batch {run.progress.batches + 1}
            </span>
          ) : null}
        </div>
        {failure ? (
          <p role="alert" className="text-sm text-ds-danger">
            <strong className="font-medium">{failure.title}.</strong> {failure.description}
          </p>
        ) : null}
        {progress && (run.phase !== "running" || progress.batches > 0) ? (
          <div role="status" className="space-y-2" data-backfill-phase={run.phase}>
            <dl className="grid max-w-md grid-cols-3 gap-3">
              <Counter label="Orders read" value={progress.totals.ordersScanned} />
              <Counter label="Orders saved" value={progress.totals.ordersStored} />
              <Counter
                label="Review requests scheduled"
                value={progress.totals.requestsScheduled}
              />
            </dl>
            {run.phase === "finished" ? (
              <p className="text-sm text-ds-foreground">
                Done. Every order in the window has been read.
              </p>
            ) : null}
            {run.phase === "paused" ? (
              <p className="text-sm text-ds-muted">
                Paused. More orders are waiting in the window.
              </p>
            ) : null}
            {progress.truncatedOrders > 0 ? (
              <div className="space-y-1">
                <Badge tone="warn">
                  {progress.truncatedOrders.toLocaleString("en-US")}{" "}
                  {progress.truncatedOrders === 1 ? "order" : "orders"} not read
                </Badge>
                <p className="text-[0.8125rem] leading-[1.125rem] text-ds-muted">
                  Shopify returned fewer orders than the window holds, so these were skipped.
                </p>
              </div>
            ) : null}
            {progress.windowTruncated ? (
              <p className="text-[0.8125rem] leading-[1.125rem] text-ds-muted">
                Shopify returned only part of the window you asked for, so older orders were not
                read.
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
    </SectionCard>
  );
}

function Counter(props: { readonly label: string; readonly value: number }) {
  return (
    <div>
      <dt className="text-[0.8125rem] leading-[1.125rem] text-ds-muted">{props.label}</dt>
      <dd className="text-lg font-medium tabular-nums text-ds-foreground">{props.value}</dd>
    </div>
  );
}
