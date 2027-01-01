import { isConflict, formatValue, PATH_LABELS } from "../profile-edit.tsx";
import { PageActions } from "@archwayai/ui/frame";
import { DraftGuard } from "../../DraftGuard.tsx";
import {
  Badge,
  Button,
  Checkbox,
  Disclosure,
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogHeader,
  DialogFooter,
  DialogTrigger,
} from "@archwayai/ui";
import { useRef, useState } from "react";
import { ReviewsAdminApiError } from "../../../client.ts";
import type {
  AdminConfigApplyReceipt,
  AdminConfigDiffPlan,
  AdminConfigValidation,
} from "../../../client.ts";
import { describeError, useAction, useReadAction, useResource, useStudio } from "../../runtime.tsx";
import {
  ApplyApproval,
  Field,
  Mono,
  ResourceView,
  SectionCard,
  TechnicalDetails,
} from "../../ui.tsx";

export const CONFIG_KEY = "exportConfigV1";

export type ParsedConfig =
  { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly message: string };

export function parseConfigText(text: string): ParsedConfig {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    const raw = error instanceof Error ? error.message : "Invalid JSON";
    const explicit = /line (\d+) column (\d+)/.exec(raw);
    if (explicit)
      return { ok: false, message: `Line ${explicit[1]}, column ${explicit[2]}: ${raw}` };
    const position = /position (\d+)/.exec(raw);
    if (position) {
      const before = text.slice(0, Number(position[1]));
      const line = before.split("\n").length;
      const column = before.length - before.lastIndexOf("\n");
      return { ok: false, message: `Line ${line}, column ${column}: ${raw}` };
    }
    return { ok: false, message: raw };
  }
}

const RISK_TONE = { low: "ok", medium: "warn", high: "err" } as const;
const ACTION_LABEL = {
  create: "Add",
  update: "Change",
  delete: "Remove",
  unchanged: "Unchanged",
} as const;

function humanize(resource: string): string {
  return resource.replaceAll("_", " ");
}

// Only expand switches and counts. Endpoint and credential settings stay redacted.
function changedSettings(
  label: string,
  before: unknown,
  after: unknown,
): { label: string; now: string; next: string }[] {
  const rows: { label: string; now: string; next: string }[] = [];
  let omitted = false;
  function visit(path: string, left: unknown, right: unknown) {
    if (left === right) return;
    if (
      (typeof left === "boolean" && typeof right === "boolean") ||
      (typeof left === "number" && typeof right === "number")
    ) {
      const key = path.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
      const name =
        PATH_LABELS[path] ??
        PATH_LABELS[key] ??
        (path.startsWith("publishPolicy.checks.") ? "Check for " : "") +
          humanize(path.split(".").at(-1)!)
            .replace(/([a-z])([A-Z])/g, "$1 $2")
            .toLowerCase();
      rows.push({ label: capitalize(name), now: formatValue(left), next: formatValue(right) });
      return;
    }
    if (
      left &&
      right &&
      typeof left === "object" &&
      typeof right === "object" &&
      !Array.isArray(left) &&
      !Array.isArray(right)
    ) {
      for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
        if (!Object.hasOwn(left, key) || !Object.hasOwn(right, key)) {
          omitted = true;
          continue;
        }
        visit(
          path + "." + key,
          (left as Record<string, unknown>)[key],
          (right as Record<string, unknown>)[key],
        );
      }
    } else if (JSON.stringify(left) !== JSON.stringify(right)) omitted = true;
  }
  visit(label, before, after);
  if (omitted)
    rows.push({
      label:
        label === "publishPolicy"
          ? "Other review rules"
          : label === "requestPolicy"
            ? "Other request settings"
            : "Other widget settings",
      now: "—",
      next: "Updated",
    });
  return rows;
}

function changeRows(plan: AdminConfigDiffPlan) {
  return plan.operations
    .filter((operation) => operation.action !== "unchanged")
    .flatMap((operation) => {
      const label = humanize(operation.resource);
      const rows =
        operation.action === "update" &&
        (operation.resource === "publish_policy" ||
          operation.resource === "request_policy" ||
          operation.resource === "widgets")
          ? changedSettings(
              operation.resource === "publish_policy"
                ? "publishPolicy"
                : operation.resource === "request_policy"
                  ? "requestPolicy"
                  : "widgets",
              operation.before,
              operation.after,
            )
          : [];
      return rows.length ? rows : [{ label, now: "—", next: ACTION_LABEL[operation.action] }];
    });
}

export function ConfigDiffView(props: { readonly plan: AdminConfigDiffPlan }) {
  const { plan } = props;
  const changes = changeRows(plan);
  return (
    <div className="min-w-0 space-y-3" data-config-diff="">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={RISK_TONE[plan.risk.level]}>{capitalize(plan.risk.level)} risk</Badge>
        <span className="text-sm text-ds-muted">
          {plan.has_changes
            ? `${changes.length} setting${changes.length === 1 ? "" : "s"} would change.`
            : "No changes. Your store already matches."}
        </span>
      </div>
      {plan.risk.reasons.length > 0 ? (
        <ul className="list-disc space-y-1 pl-5 text-sm text-ds-muted">
          {plan.risk.reasons.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      ) : null}
      {changes.length > 0 ? (
        <table className="w-full text-left text-sm [&_tr]:border-b [&_tr]:border-ds-line [&_td]:py-3">
          <thead>
            <tr>
              <th>Setting</th>
              <th>Now</th>
              <th>New</th>
            </tr>
          </thead>
          <tbody>
            {changes.map((row) => (
              <tr key={row.label}>
                <td>{row.label}</td>
                <td>{row.now}</td>
                <td>{row.next}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      <TechnicalDetails label="Plan details">
        <p className="text-xs">
          Plan hash: <Mono>{plan.plan_hash}</Mono>
        </p>
        <p className="text-xs">
          Current revision: <Mono>{plan.base_revision}</Mono>
        </p>
        <p className="text-xs">
          Settings not managed by this file:{" "}
          {plan.unmanaged.length === 0 ? "none" : <Mono>{plan.unmanaged.join(", ")}</Mono>}
        </p>
      </TechnicalDetails>
    </div>
  );
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function ValidationView(props: { readonly result: AdminConfigValidation }) {
  const { result } = props;
  return (
    <div className="min-w-0 space-y-2" data-config-validation="">
      <Badge tone={result.valid ? "ok" : "err"}>{result.valid ? "Valid" : "Needs fixes"}</Badge>
      {[...result.issues, ...result.warnings].length > 0 ? (
        <ul className="min-w-0 list-disc space-y-1 pl-5 text-sm">
          {result.issues.map((issue) => (
            <li key={`e:${issue.path}:${issue.code}`} className="text-ds-danger">
              {issue.message} <Mono>{issue.path}</Mono>
            </li>
          ))}
          {result.warnings.map((issue) => (
            <li key={`w:${issue.path}:${issue.code}`} className="text-ds-warning">
              {issue.message} <Mono>{issue.path}</Mono>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function downloadText(filename: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export interface ConfigDiffState {
  readonly plan: AdminConfigDiffPlan;
  readonly text: string;
}
type DiffState = ConfigDiffState;

export interface SourceBound<T> {
  readonly text: string;
  readonly value: T;
}

/** A result only describes the exact text that produced it, so it is hidden for any other text. */
export function boundTo<T>(bound: SourceBound<T> | null, text: string): T | null {
  return bound && bound.text === text ? bound.value : null;
}

/** A plan hash only vouches for the exact text that produced it, so never pair it with other text. */
export function planFieldsFor(
  diff: ConfigDiffState | null,
  text: string,
): { readonly expectedRevision?: string; readonly planHash?: string } {
  if (!diff || diff.text !== text) return {};
  return { expectedRevision: diff.plan.base_revision, planHash: diff.plan.plan_hash };
}

/** What a plan removes. A plan with any removal needs the person's explicit say-so to apply. */
export function plannedRemovals(plan: AdminConfigDiffPlan): readonly string[] {
  if (plan.summary.delete === 0) return [];
  return plan.operations.filter((op) => op.action === "delete").map((op) => humanize(op.resource));
}

/** The apply fields a plan needs. A removal is sent only with the person's confirmation. */
export function applyFieldsFor(
  plan: AdminConfigDiffPlan,
  removalsConfirmed: boolean,
): { readonly prune?: boolean; readonly authorizeDestructive?: boolean } {
  return plan.summary.delete > 0 && removalsConfirmed
    ? { prune: plan.prune, authorizeDestructive: true }
    : {};
}

export function DryRunResult(props: { readonly receipt: AdminConfigApplyReceipt }) {
  return (
    <div className="min-w-0 space-y-3" role="status" data-config-dry-run="">
      <p className="text-sm text-ds-foreground">
        Check without applying complete. Nothing was changed.
      </p>
      <ConfigDiffView plan={props.receipt.plan} />
    </div>
  );
}

/** After a successful Apply, keep the draft unless it is still exactly what was submitted. */
export function editedAfterApply(
  edited: string | null,
  currentDraft: string,
  submittedText: string,
): string | null {
  return currentDraft === submittedText ? null : edited;
}

export function ConfigTextarea(props: {
  readonly id: string;
  readonly value: string;
  readonly applying: boolean;
  readonly focus: boolean;
  readonly invalid: boolean;
  readonly onChange: (next: string) => void;
}) {
  return (
    <textarea
      id={props.id}
      spellCheck={false}
      readOnly={props.applying}
      aria-invalid={props.invalid}
      className={`block w-full min-w-0 rounded-ds-sm border border-ds-line-strong bg-ds-card p-3 font-mono text-xs leading-relaxed text-ds-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ds-foreground ${props.focus ? "h-[70vh]" : "h-96"}`}
      value={props.value}
      onChange={(event) => props.onChange(event.target.value)}
    />
  );
}

function ConfigEditor(props: { readonly initial: string }) {
  const { client, location, setFocus, invalidate } = useStudio();
  const [edited, setEdited] = useState<string | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [checkError, setCheckError] = useState<SourceBound<unknown> | null>(null);
  const [validation, setValidation] = useState<SourceBound<AdminConfigValidation> | null>(null);
  const [diff, setDiff] = useState<DiffState | null>(null);
  const [dryRun, setDryRun] = useState<SourceBound<AdminConfigApplyReceipt> | null>(null);
  const [removalsConfirmed, setRemovalsConfirmed] = useState<DiffState | null>(null);
  const text = edited ?? props.initial;
  const textRef = useRef(text);
  textRef.current = text;
  const submittedRef = useRef<string | null>(null);
  const requestRef = useRef(0);
  const focus = location.focus;

  const parse = (): unknown => {
    const parsed = parseConfigText(text);
    if (!parsed.ok) {
      setParseError(parsed.message);
      return undefined;
    }
    setParseError(null);
    return parsed.value;
  };
  const discardResults = () => {
    requestRef.current += 1;
    setParseError(null);
    setCheckError(null);
    setValidation(null);
    setDiff(null);
    setDryRun(null);
    setRemovalsConfirmed(null);
  };
  const change = (next: string) => {
    textRef.current = next;
    setEdited(next);
    discardResults();
  };
  const begin = (source: string) => {
    const id = ++requestRef.current;
    return () => id === requestRef.current && textRef.current === source;
  };

  const validate = useReadAction(
    async (doc: unknown, source: string) => {
      const isCurrent = begin(source);
      setCheckError(null);
      const result = await client.validateConfigV1(doc);
      if (isCurrent()) setValidation({ text: source, value: result });
      return result;
    },
    { invalidate: false },
  );
  const diffAction = useReadAction(
    async (doc: unknown, source: string) => {
      const isCurrent = begin(source);
      setCheckError(null);
      const plan = await client.diffConfigV1(doc).catch((error: unknown) => {
        if (isCurrent()) setCheckError({ text: source, value: error });
        throw error;
      });
      if (isCurrent()) {
        setDiff({ plan, text: source });
        setDryRun(null);
      }
      return plan;
    },
    { invalidate: false, errorShownInline: () => true },
  );
  const dryRunAction = useReadAction(
    async (doc: unknown, source: string) => {
      const isCurrent = begin(source);
      const receipt = await client.applyConfigV1({
        config: doc,
        dryRun: true,
        ...planFieldsFor(diff, source),
      });
      if (isCurrent()) setDryRun({ text: source, value: receipt });
      return receipt;
    },
    { invalidate: false },
  );
  const [confirming, setConfirming] = useState<DiffState | null>(null);
  const [failedPlan, setFailedPlan] = useState<DiffState | null>(null);
  const apply = useAction(
    async (doc: unknown, current: DiffState, confirmedRemovals: boolean) => {
      submittedRef.current = current.text;
      try {
        return await client.applyConfigV1({
          config: doc,
          dryRun: false,
          expectedRevision: current.plan.base_revision,
          planHash: current.plan.plan_hash,
          idempotencyKey: crypto.randomUUID(),
          ...applyFieldsFor(current.plan, confirmedRemovals),
        });
      } catch (error) {
        setFailedPlan(current);
        throw error;
      }
    },
    {
      errorShownInline: isConflict,
      success: "Configuration applied",
      onSuccess: () => {
        // Compare against the latest draft, not the one captured when Apply started.
        setEdited((previous) =>
          editedAfterApply(previous, textRef.current, submittedRef.current ?? textRef.current),
        );
        discardResults();
      },
    },
  );

  const rejected = isConflict(apply.error) ? failedPlan : null;
  const checkFailure = boundTo(checkError, text);
  const invalidConfig =
    checkFailure instanceof ReviewsAdminApiError && checkFailure.code === "CONFIG_INVALID";
  const details = invalidConfig ? checkFailure.detail : null;
  const issues =
    details && typeof details === "object" && "issues" in details && Array.isArray(details.issues)
      ? details.issues.filter(
          (i: unknown): i is { message: string; path: string } =>
            !!i &&
            typeof i === "object" &&
            "message" in i &&
            typeof i.message === "string" &&
            "path" in i &&
            typeof i.path === "string",
        )
      : [];
  const shownValidation = boundTo(validation, text);
  const shownDiff = diff && diff.text === text ? diff : null;
  const shownDryRun = boundTo(dryRun, text);
  const busy = validate.pending || diffAction.pending || dryRunAction.pending || apply.pending;

  const editor = (
    <SectionCard
      title="Settings file"
      description="Edit, then check. Nothing changes until you apply."
      actions={
        <>
          {" "}
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => {
              const doc = parse();
              if (doc !== undefined) void diffAction.run(doc, text);
            }}
          >
            Check
          </Button>
          {focus ? null : (
            <Button size="sm" variant="secondary" onClick={() => setFocus(true)}>
              Focus mode
            </Button>
          )}
        </>
      }
    >
      {parseError ? (
        <p role="alert" className="text-sm text-ds-danger">
          {parseError}
        </p>
      ) : null}
      <Disclosure summary="For developers">
        <Field
          label="Settings (JSON)"
          error={parseError}
          hint="Edit the JSON, then choose Check to compare it with this store."
        >
          {(id) => (
            <ConfigTextarea
              id={id}
              value={text}
              applying={apply.pending}
              focus={focus}
              invalid={parseError !== null || invalidConfig || shownValidation?.valid === false}
              onChange={change}
            />
          )}
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => {
              const doc = parse();
              if (doc !== undefined) void validate.run(doc, text);
            }}
          >
            Validate
          </Button>
        </div>
      </Disclosure>
      {checkFailure != null && (
        <div
          role="alert"
          data-check-error=""
          className="text-[13px] text-ds-danger [overflow-wrap:anywhere]"
        >
          <p>
            {describeError(checkFailure).title}. {describeError(checkFailure).description}
          </p>
          {issues.map((issue, index) => (
            <p key={index}>
              {issue.message} <Mono>{issue.path}</Mono>
            </p>
          ))}
        </div>
      )}
      {shownValidation ? <ValidationView result={shownValidation} /> : null}
    </SectionCard>
  );

  const changeCount = shownDiff ? changeRows(shownDiff.plan).length : undefined;
  const removals = shownDiff ? plannedRemovals(shownDiff.plan) : [];
  const results = (
    <>
      <SectionCard
        title="What would change"
        badge={
          shownDiff ? (
            <Badge tone="warn">
              {changeCount} {changeCount === 1 ? "change" : "changes"}
            </Badge>
          ) : null
        }
      >
        {" "}
        {shownDiff ? <ConfigDiffView plan={shownDiff.plan} /> : null}
        {shownDryRun ? <DryRunResult receipt={shownDryRun} /> : null}
        {checkFailure == null && !shownValidation && !shownDiff && !shownDryRun ? (
          <p className="text-sm text-ds-muted">Nothing checked yet.</p>
        ) : null}
        <p className="text-[0.8125rem] leading-[1.125rem] text-ds-dim">
          Addresses for your own systems are under Services and are not in this file.
        </p>{" "}
      </SectionCard>
      <div className="flex items-center justify-between rounded-ds-md border border-ds-line p-4 text-[0.8125rem] leading-[1.125rem] text-ds-muted">
        Check without applying{" "}
        <Button
          size="sm"
          variant="secondary"
          disabled={busy}
          onClick={() => {
            const doc = parse();
            if (doc !== undefined) void dryRunAction.run(doc, text);
          }}
        >
          Check
        </Button>
      </div>
    </>
  );

  return (
    <div
      className="grid min-w-0 items-start gap-6 lg:grid-cols-2"
      data-config-layout={focus ? "focus" : "columns"}
    >
      <DraftGuard dirty={text !== props.initial} discard={() => change(props.initial)} />
      <PageActions>
        {text !== props.initial ? (
          <Button size="sm" disabled={busy} onClick={() => change(props.initial)}>
            Discard
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="secondary"
          onClick={() => downloadText("reviews-config.json", text)}
        >
          Export
        </Button>
        {shownDiff && shownDiff.plan.has_changes ? (
          <Dialog
            open={confirming === shownDiff}
            onOpenChange={(open) => {
              if (!busy) setConfirming(open ? shownDiff : null);
            }}
          >
            <DialogTrigger asChild>
              <Button size="sm" variant="primary" disabled={busy}>
                {rejected === shownDiff ? "Check the settings again" : "Save"}
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>
                  {rejected === shownDiff ? "Check the settings again" : "Apply these settings?"}
                </DialogTitle>
                <DialogDescription>
                  {rejected === shownDiff
                    ? "The file changed after the last check. Reload the latest store settings and check your draft again."
                    : "Apply the same settings file you just checked."}
                </DialogDescription>
              </DialogHeader>
              {rejected === shownDiff ? (
                <DialogFooter>
                  <Button
                    onClick={() => {
                      setConfirming(null);
                      discardResults();
                      invalidate();
                    }}
                  >
                    Reload
                  </Button>
                  <Button variant="primary" disabled>
                    Apply
                  </Button>
                </DialogFooter>
              ) : (
                <>
                  {apply.error && failedPlan === shownDiff ? (
                    <p role="alert">
                      {describeError(apply.error).title}. {describeError(apply.error).description}
                    </p>
                  ) : null}
                  {removals.length > 0 ? (
                    <label
                      data-config-removals=""
                      className="flex items-start gap-2 rounded-ds-md border border-ds-danger p-3 text-sm text-ds-foreground"
                    >
                      <Checkbox
                        checked={removalsConfirmed === shownDiff}
                        disabled={busy}
                        onCheckedChange={(checked) =>
                          setRemovalsConfirmed(checked === true ? shownDiff : null)
                        }
                      />
                      <span>
                        This change removes settings: {removals.join(", ")}. I understand they will
                        be deleted.
                      </span>
                    </label>
                  ) : null}
                  <ApplyApproval
                    approveLabel="Apply"
                    summary="Apply this configuration to your store."
                    pending={apply.pending}
                    disabled={busy || (removals.length > 0 && removalsConfirmed !== shownDiff)}
                    cancel={
                      <Button disabled={busy} onClick={() => setConfirming(null)}>
                        Cancel
                      </Button>
                    }
                    onApprove={() => {
                      const doc = parse();
                      if (doc !== undefined)
                        void apply.run(doc, shownDiff, removalsConfirmed === shownDiff);
                    }}
                  />
                </>
              )}
            </DialogContent>
          </Dialog>
        ) : null}
      </PageActions>
      {editor}
      <div className="min-w-0 space-y-4">{results}</div>
    </div>
  );
}

export function ConfigPanel() {
  const { client } = useStudio();
  const resource = useResource(CONFIG_KEY, () => client.exportConfigV1());
  return (
    <ResourceView resource={resource} label="configuration">
      {(exported) => (
        <>
          {exported.redacted_sections && exported.redacted_sections.length > 0 ? (
            <p className="text-sm text-ds-muted">
              Webhook and retail feed endpoints are hidden here. Manage them under Integrations.
            </p>
          ) : null}
          <ConfigEditor initial={JSON.stringify(exported.config, null, 2)} />
        </>
      )}
    </ResourceView>
  );
}
