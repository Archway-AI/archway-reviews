import { createPortal } from "react-dom";
import { Button } from "@archwayai/ui";
import type {
  ReviewWorkspace,
  SavedReviewView,
} from "../../../../../../src/domain/review-views.ts";
import { useState, useEffect, useRef } from "react";
import type { ReviewsAdminClient } from "../../../client.ts";
import { canMutate, useTenant } from "../../runtime.tsx";
import { Field, inputClass } from "../../ui.tsx";
import type { DecidedFilters, DecidedView } from "./DecidedTab.tsx";

export function SavedViews(props: {
  alertTarget?: HTMLElement | null;
  client: ReviewsAdminClient;
  filters: DecidedFilters;
  layout: DecidedView;
  draft: string;
  apply: (filters: DecidedFilters, layout: DecidedView) => void;
  initial: DecidedFilters;
  onDefault?: (view: SavedReviewView) => void;
}) {
  const tenant = useTenant();
  const { apply: start, layout, initial } = props;
  return (
    <div className="min-w-0 space-y-2">
      <div
        role="group"
        aria-label="Review views"
        className="flex min-w-0 flex-wrap items-center gap-2"
      >
        <Button
          size="sm"
          variant="secondary"
          onClick={() => start({ ...initial, state: "published", reply: "without" }, layout)}
        >
          Published without a reply
        </Button>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => start({ ...initial, subject: "store" }, layout)}
        >
          Store reviews
        </Button>
        {canMutate(tenant) && typeof props.client.getReviewFollowUp === "function" && (
          <Button
            size="sm"
            variant="secondary"
            onClick={() =>
              start({ ...initial, assignment: "unassigned", escalation: "open" }, layout)
            }
          >
            Unassigned escalations
          </Button>
        )}
        {canMutate(tenant) && typeof props.client.getReviewViews === "function" && (
          <StoreViews key={tenant.state === "verified" ? tenant.tenantId : "sample"} {...props} />
        )}
      </div>
    </div>
  );
}

function StoreViews({
  alertTarget,
  client,
  filters,
  layout,
  apply,
  initial,
  onDefault,
}: Parameters<typeof SavedViews>[0]) {
  const [state, setState] = useState<{
    client: ReviewsAdminClient;
    workspace?: ReviewWorkspace;
    busy?: boolean;
    error?: string;
    moved?: { name: string; position: number };
  }>();
  const [edit, setEdit] = useState<{
    index: number;
    name: string;
    shared: boolean;
    pinned: boolean;
    replace: boolean;
  } | null>(null);
  const movedButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // A successful move can remove the control that initiated it. If the
    // operator tabbed elsewhere during the save, leave their focus alone.
    if (state?.moved && document.activeElement === document.body) movedButton.current?.focus();
  }, [state?.moved]);
  const [reload, setReload] = useState(0);
  const epoch = useRef(0);
  useEffect(() => {
    const token = ++epoch.current;
    setEdit(null);
    setState({ client, busy: true });
    void client.getReviewViews().then(
      (workspace) => {
        if (epoch.current !== token) return;
        setState({ client, workspace });
        const preferred = workspace.views.find((v) => v.defaultView);
        if (!reload && preferred) onDefault?.(preferred);
      },
      () => {
        if (epoch.current === token) setState({ client, error: "Could not load saved views." });
      },
    );
    return () => {
      epoch.current++;
    };
  }, [client, reload, onDefault]);
  if (state?.client !== client) return null;
  const warning = state.error && (
    <div role="alert">
      {state.error}{" "}
      <Button size="sm" variant="ghost" onClick={() => setReload((x) => x + 1)}>
        Reload views
      </Button>
    </div>
  );
  if (warning && (!edit || !state.workspace))
    return alertTarget ? createPortal(warning, alertTarget) : warning;
  const workspace = state.workspace;
  if (!workspace) return <span className="text-xs text-ds-muted">Loading views…</span>;
  const { views, version, shared } = workspace;
  const save = (next: SavedReviewView[], moved?: { name: string; position: number }) => {
    if (state.busy || state.error) return;
    const token = ++epoch.current;
    setState({ client, workspace, busy: true });
    void client.setReviewViews({ version, views: next }).then(
      (result) => {
        if (epoch.current === token) {
          setState({ client, workspace: result, ...(moved ? { moved } : {}) });
          setEdit(null);
        }
      },
      () => {
        if (epoch.current === token)
          setState({
            client,
            workspace,
            error: "Could not confirm the change. Reload to see the latest views.",
          });
      },
    );
  };
  const move = (index: number, target: number) => {
    const view = views[index];
    if (!view || target < 0 || target >= views.length || edit) return;
    const next = views.slice();
    next.splice(index, 1);
    next.splice(target, 0, view);
    save(next, { name: view.name, position: target + 1 });
  };
  const open = (v: SavedReviewView) => {
    setEdit(null);
    apply({ ...initial, ...v.filters }, v.layout);
  };
  const name = edit?.name.trim() ?? "";
  const invalid =
    !name ||
    name.includes("@") ||
    views.some((v, i) => i !== edit?.index && v.name.toLowerCase() === name.toLowerCase()) ||
    ["published without a reply", "store reviews"].includes(name.toLowerCase());
  const start = (index: number) => {
    const v = views[index];
    setEdit({
      index,
      name: v?.name ?? "",
      shared: v?.shared ?? false,
      pinned: v?.pinned ?? false,
      replace: !v,
    });
  };
  return (
    <>
      {views
        .filter((v) => v.pinned)
        .map((v) => (
          <Button variant="secondary" key={v.name} size="sm" onClick={() => open(v)}>
            {v.name}
          </Button>
        ))}
      {(views.length > 0 || shared.length > 0) && (
        <details className="basis-full text-sm">
          <summary className="cursor-pointer">
            My views ({views.length}) · Shared with me ({shared.length})
          </summary>
          <div role="status" className="text-xs text-ds-muted">
            {state.moved &&
              `Moved ${state.moved.name} to position ${state.moved.position} of ${views.length}.`}
          </div>
          {views.map((v, i) => (
            <div key={v.name} className="flex flex-wrap items-center gap-1 py-1">
              <Button
                ref={state.moved?.name === v.name ? movedButton : undefined}
                size="sm"
                variant="secondary"
                onClick={() => open(v)}
              >
                {v.name}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={state.busy || !!edit}
                aria-label={
                  v.defaultView ? `Clear default view ${v.name}` : `Make default, ${v.name}`
                }
                aria-pressed={!!v.defaultView}
                onClick={() =>
                  save(views.map((x, j) => ({ ...x, defaultView: j === i && !v.defaultView })))
                }
              >
                {v.defaultView ? "Clear default" : "Make default"}
              </Button>
              {v.shared && <span className="text-xs text-ds-muted">Shared</span>}
              <Button
                size="sm"
                variant="ghost"
                aria-label={`Edit view ${v.name}`}
                disabled={state.busy || !!edit}
                onClick={() => start(i)}
              >
                Edit
              </Button>
              {i > 0 && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={state.busy || !!edit}
                  aria-label={`Move up, ${v.name}`}
                  onClick={() => move(i, i - 1)}
                >
                  Move up
                </Button>
              )}
              {i < views.length - 1 && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={state.busy || !!edit}
                  aria-label={`Move down, ${v.name}`}
                  onClick={() => move(i, i + 1)}
                >
                  Move down
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                disabled={state.busy || !!edit}
                aria-label={"Remove view " + v.name}
                onClick={() => save(views.filter((x) => x !== v))}
              >
                Remove
              </Button>
            </div>
          ))}
          {shared.length > 0 && <p className="my-1 text-xs text-ds-muted">Shared with me</p>}
          {shared.map((v, i) => (
            <Button key={i} variant="secondary" size="sm" onClick={() => open(v)}>
              {v.name}
            </Button>
          ))}
        </details>
      )}
      {!edit && views.length < 12 && (
        <Button size="sm" variant="ghost" disabled={state.busy} onClick={() => start(views.length)}>
          Save view
        </Button>
      )}
      {edit && (
        <form
          className="basis-full space-y-2 text-sm"
          onSubmit={(e) => {
            e.preventDefault();
            if (invalid || state.error) return;
            const {
              state: status,
              rating,
              subject,
              reply,
              productId,
              source,
              media,
              tag,
              assignment,
              escalation,
              buyer,
              from,
              through,
              products,
            } = filters;
            const next = views.slice();
            next[edit.index] = {
              name,
              ...(views[edit.index]?.defaultView ? { defaultView: true } : {}),
              pinned: edit.pinned,
              shared: edit.shared,
              layout: edit.replace ? layout : views[edit.index]!.layout,
              filters: edit.replace
                ? {
                    state: status,
                    rating,
                    subject,
                    reply,
                    productId,
                    ...(source ? { source } : {}),
                    ...(media ? { media } : {}),
                    ...(tag ? { tag } : {}),
                    ...(assignment ? { assignment } : {}),
                    ...(escalation ? { escalation } : {}),
                    ...(buyer ? { buyer } : {}),
                    ...(from ? { from } : {}),
                    ...(through ? { through } : {}),
                    ...(products ? { products } : {}),
                  }
                : views[edit.index]!.filters,
            };
            save(next);
          }}
        >
          <div className="flex flex-wrap items-end gap-3">
            <Field label="View name">
              {(id) => (
                <input
                  id={id}
                  className={inputClass}
                  required
                  maxLength={48}
                  autoComplete="off"
                  value={edit.name}
                  onChange={(e) => setEdit({ ...edit, name: e.target.value })}
                />
              )}
            </Field>
            <label>
              <input
                type="checkbox"
                checked={edit.shared}
                onChange={(e) => setEdit({ ...edit, shared: e.target.checked })}
              />{" "}
              Share with this store
            </label>
            <label>
              <input
                type="checkbox"
                checked={edit.pinned}
                onChange={(e) => setEdit({ ...edit, pinned: e.target.checked })}
              />{" "}
              Pin above reviews
            </label>
            {edit.index < views.length && (
              <label>
                <input
                  type="checkbox"
                  checked={edit.replace}
                  onChange={(e) => setEdit({ ...edit, replace: e.target.checked })}
                />{" "}
                Use current filters and layout
              </label>
            )}
            {warning}
            <Button size="sm" type="submit" disabled={invalid || state.busy || !!state.error}>
              Save changes
            </Button>
            <Button size="sm" type="button" variant="ghost" onClick={() => setEdit(null)}>
              Cancel
            </Button>
          </div>
          {invalid && name && <p role="alert">Choose a unique name without an email address.</p>}
          <p className="text-xs text-ds-muted">
            Search text is excluded. Keep customer details out of view names.
          </p>
        </form>
      )}
    </>
  );
}
