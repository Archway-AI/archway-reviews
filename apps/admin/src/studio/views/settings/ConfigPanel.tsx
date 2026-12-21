import { Badge, Button } from "@archwayai/ui";
import { useRef, useState } from "react";
import type {
  AdminConfigApplyReceipt,
  AdminConfigDiffPlan,
  AdminConfigValidation,
} from "../../../client.ts";
import { useAction, useReadAction, useResource, useStudio } from "../../runtime.tsx";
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

export function ConfigDiffView(props: { readonly plan: AdminConfigDiffPlan }) {
  const { plan } = props;
  const changes = plan.operations.filter((operation) => operation.action !== "unchanged");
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
        <ul className="min-w-0 list-disc space-y-1 pl-5 text-sm text-ds-foreground">
          {changes.map((operation) => (
            <li key={`${operation.resource}:${operation.action}`}>
              {ACTION_LABEL[operation.action]}: {humanize(operation.resource)}
            </li>
          ))}
        </ul>
      ) : null}
      <TechnicalDetails>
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

export function DryRunResult(props: { readonly receipt: AdminConfigApplyReceipt }) {
  return (
    <div className="min-w-0 space-y-3" role="status" data-config-dry-run="">
      <p className="text-sm text-ds-foreground">Dry run complete. Nothing was changed.</p>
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
  const { client, location, setFocus } = useStudio();
  const [edited, setEdited] = useState<string | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [validation, setValidation] = useState<SourceBound<AdminConfigValidation> | null>(null);
  const [diff, setDiff] = useState<DiffState | null>(null);
  const [dryRun, setDryRun] = useState<SourceBound<AdminConfigApplyReceipt> | null>(null);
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
    setValidation(null);
    setDiff(null);
    setDryRun(null);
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
      const result = await client.validateConfigV1(doc);
      if (isCurrent()) setValidation({ text: source, value: result });
      return result;
    },
    { invalidate: false },
  );
  const diffAction = useReadAction(
    async (doc: unknown, source: string) => {
      const isCurrent = begin(source);
      const plan = await client.diffConfigV1(doc);
      if (isCurrent()) {
        setDiff({ plan, text: source });
        setDryRun(null);
      }
      return plan;
    },
    { invalidate: false },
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
  const apply = useAction(
    (doc: unknown, current: DiffState) => {
      submittedRef.current = current.text;
      return client.applyConfigV1({
        config: doc,
        dryRun: false,
        expectedRevision: current.plan.base_revision,
        planHash: current.plan.plan_hash,
        idempotencyKey: crypto.randomUUID(),
      });
    },
    {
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

  const shownValidation = boundTo(validation, text);
  const shownDiff = diff && diff.text === text ? diff : null;
  const shownDryRun = boundTo(dryRun, text);
  const busy = validate.pending || diffAction.pending || dryRunAction.pending || apply.pending;

  const editor = (
    <SectionCard
      title="Store config JSON"
      description="Validate and preview changes before applying."
      actions={
        focus ? null : (
          <Button size="sm" variant="secondary" onClick={() => setFocus(true)}>
            Focus mode
          </Button>
        )
      }
    >
      <Field
        label="archway.reviews.config.v1"
        error={parseError}
        hint="Edit the JSON, then choose Validate or Diff."
      >
        {(id) => (
          <ConfigTextarea
            id={id}
            value={text}
            applying={apply.pending}
            focus={focus}
            invalid={parseError !== null}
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
        <Button
          size="sm"
          variant="secondary"
          disabled={busy}
          onClick={() => {
            const doc = parse();
            if (doc !== undefined) void diffAction.run(doc, text);
          }}
        >
          Diff
        </Button>
        <Button
          size="sm"
          variant="secondary"
          disabled={busy}
          onClick={() => {
            const doc = parse();
            if (doc !== undefined) void dryRunAction.run(doc, text);
          }}
        >
          Dry run
        </Button>
        <Button size="sm" variant="ghost" onClick={() => downloadText("reviews-config.json", text)}>
          Export JSON
        </Button>
      </div>
    </SectionCard>
  );

  const results = (
    <SectionCard title="Results" description="What Validate, Diff and Dry run found.">
      {shownValidation ? <ValidationView result={shownValidation} /> : null}
      {shownDiff ? <ConfigDiffView plan={shownDiff.plan} /> : null}
      {shownDryRun ? <DryRunResult receipt={shownDryRun} /> : null}
      {!shownValidation && !shownDiff && !shownDryRun ? (
        <p className="text-sm text-ds-muted">Nothing checked yet.</p>
      ) : null}
      {shownDiff && shownDiff.plan.has_changes ? (
        <ApplyApproval
          summary="Apply this configuration to your store."
          pending={apply.pending}
          disabled={busy}
          onApprove={() => {
            const doc = parse();
            if (doc !== undefined) void apply.run(doc, shownDiff);
          }}
        />
      ) : null}
    </SectionCard>
  );

  return (
    <div
      className={`grid min-w-0 gap-6 ${focus ? "lg:grid-cols-2" : ""}`}
      data-config-layout={focus ? "focus" : "stacked"}
    >
      {editor}
      {results}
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
