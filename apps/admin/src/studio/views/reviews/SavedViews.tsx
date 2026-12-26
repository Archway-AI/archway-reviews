import { Button } from "@archwayai/ui";
import { useState } from "react";
import type { ReviewsAdminClient } from "../../../client.ts";
import { Field, inputClass } from "../../ui.tsx";
import type { DecidedFilters, DecidedView } from "./DecidedTab.tsx";

interface View {
  readonly name: string;
  readonly filters: DecidedFilters;
  readonly layout: DecidedView;
}

// Scope to the signed-in client like import jobs. A search can contain shopper information.
// Never put these views in the URL, analytics events or persistent browser storage.
const sessions = new WeakMap<ReviewsAdminClient, readonly View[]>();
const limit = 12;

export function SavedViews(props: {
  client: ReviewsAdminClient;
  filters: DecidedFilters;
  layout: DecidedView;
  draft: string;
  apply: (filters: DecidedFilters, layout: DecidedView) => void;
  initial: DecidedFilters;
}) {
  const { client, filters, layout, draft, apply, initial } = props;
  const [editing, setEditing] = useState<{ client: ReviewsAdminClient; name: string } | null>(null);
  const [list, setList] = useState(() => ({ client, views: sessions.get(client) ?? [] }));
  const views = list.client === client ? list.views : (sessions.get(client) ?? []);
  const change = (next: readonly View[]) => {
    sessions.set(client, next);
    setList({ client, views: next });
    setEditing(null);
  };
  const name = editing?.client === client ? editing.name.trim() : "";
  const duplicate = [
    "Published without a reply",
    "Store reviews",
    ...views.map((view) => view.name),
  ].some((label) => label.toLowerCase() === name.toLowerCase());
  const start = (next: DecidedFilters, mode: DecidedView) => {
    setEditing(null);
    apply(next, mode);
  };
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
        {views.map((view) => (
          <div key={view.name} className="flex min-w-0 max-w-full items-center gap-1">
            <Button
              size="sm"
              variant="secondary"
              className="min-w-0"
              onClick={() => start(view.filters, view.layout)}
            >
              <span className="truncate">{view.name}</span>
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-label={`Remove view ${view.name}`}
              onClick={() => change(views.filter((item) => item !== view))}
            >
              Remove
            </Button>
          </div>
        ))}
        {editing?.client !== client && views.length < limit && (
          <Button variant="ghost" size="sm" onClick={() => setEditing({ client, name: "" })}>
            Save view
          </Button>
        )}
      </div>
      {editing?.client === client ? (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (name && !duplicate && views.length < limit)
              change([...views, { name, filters: { ...filters, offset: 0 }, layout }]);
          }}
        >
          <div className="flex flex-wrap items-end gap-2">
            <Field label="View name">
              {(id) => (
                <input
                  id={id}
                  className={inputClass}
                  value={editing.name}
                  maxLength={48}
                  required
                  autoComplete="off"
                  onChange={(event) => setEditing({ client, name: event.target.value })}
                />
              )}
            </Field>
            <Button size="sm" type="submit" disabled={!name || duplicate}>
              Save for this session
            </Button>
            <Button size="sm" type="button" variant="ghost" onClick={() => setEditing(null)}>
              Cancel
            </Button>
          </div>
          {duplicate && (
            <p role="alert" className="text-sm">
              This name is already in use.
            </p>
          )}
          <p className="text-xs text-ds-muted">
            Keeps the applied filters and layout until you refresh or sign out.
            {draft !== filters.search ? " Your unsubmitted search is excluded." : ""}
          </p>
        </form>
      ) : views.length > 0 ? (
        <p className="text-xs text-ds-muted">
          Saved for this session. Refreshing or signing out clears your views.
          {views.length >= limit ? " Remove a view to save another." : ""}
        </p>
      ) : null}
    </div>
  );
}
