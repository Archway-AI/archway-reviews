import { Button, SelectField } from "@archwayai/ui";
import { useEffect, useRef, useState } from "react";
import {
  FOLLOW_UP_LIMIT,
  type BulkFollowUpResult,
  type FollowUpAction,
} from "../../../../../../src/domain/bulk-follow-up.ts";
import { validTag } from "../../../../../../src/domain/review-follow-up.ts";
import {
  type AdminDecidedReviewListOptions,
  type AdminDecidedReviewPage,
  ReviewsAdminApiError,
} from "../../../client.ts";
import { canMutate, useStudio, useTenant } from "../../runtime.tsx";
import { Field, inputClass } from "../../ui.tsx";

const actions = [
  { value: "add_tag", label: "Add tag" },
  { value: "remove_tag", label: "Remove tag" },
  { value: "escalate", label: "Escalate" },
  { value: "resolve", label: "Clear escalation" },
] as const;
interface Props {
  options: AdminDecidedReviewListOptions;
  page: AdminDecidedReviewPage | null;
}

export function BulkFollowUp({ options, page }: Props) {
  const tenant = useTenant();
  if (!canMutate(tenant)) return null;
  const { limit, offset, ...filters } = options;
  void limit;
  void offset;
  return (
    <Selection
      key={JSON.stringify([tenant.state === "verified" ? tenant.tenantId : "sample", filters])}
      options={filters}
      page={page}
    />
  );
}

function Selection({ options, page }: Props) {
  const { client, invalidate, notify } = useStudio();
  const [action, setAction] = useState<FollowUpAction>("add_tag");
  const [value, setValue] = useState("");
  const [exclude, setExclude] = useState<string[]>([]);
  const [plan, setPlan] = useState<BulkFollowUpResult>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const epoch = useRef(0);
  useEffect(() => {
    setPlan(undefined);
    setExclude([]);
    setMessage("");
    setBusy(false);
    return () => {
      epoch.current++;
    };
  }, [client]);

  if (!page || !page.total || typeof client.bulkReviewFollowUp !== "function") return null;
  const total = page.total;
  const needsTag = action === "add_tag" || action === "remove_tag";
  const tag = value.trim().normalize("NFC").toLowerCase();
  const invalid = needsTag && !validTag(tag);
  const clear = () => {
    setPlan(undefined);
    setMessage("");
  };
  const run = async (confirm?: string) => {
    if (busy || invalid) return;
    const token = ++epoch.current;
    setBusy(true);
    clear();
    try {
      const result = await client.bulkReviewFollowUp(options, {
        action,
        exclude,
        ...(needsTag ? { tag } : {}),
        ...(confirm ? { confirm } : {}),
      });
      if (token !== epoch.current) return;
      if (result.applied) {
        setExclude([]);
        setMessage("Update saved.");
        notify({ tone: "ok", title: `Updated ${result.changes} reviews` });
        invalidate();
      } else if (result.matched !== total || result.excluded !== exclude.length) {
        setMessage("Matches changed. Refresh the list and preview again.");
        invalidate();
      } else setPlan(result);
    } catch (e) {
      if (token !== epoch.current) return;
      const status = e instanceof ReviewsAdminApiError ? e.status : 0;
      setMessage(
        status === 403
          ? "Only a lead can update multiple reviews."
          : status === 409
            ? "Reviews changed. Refresh and preview again."
            : status === 413
              ? "Narrow the filters before updating."
              : status === 400
                ? "Check the tag and the 12-tag limit per review."
                : confirm
                  ? "Could not confirm the update. Refresh before trying again."
                  : "Could not preview the update.",
      );
      if (status === 409) {
        setExclude([]);
        invalidate();
      }
    } finally {
      if (token === epoch.current) setBusy(false);
    }
  };
  return (
    <details className="rounded-ds-md border border-ds-line p-3 text-sm">
      <summary className="cursor-pointer font-medium">
        Update tags or escalations across pages
      </summary>
      {total > FOLLOW_UP_LIMIT ? (
        <p className="mt-2">
          Narrow the filters to {FOLLOW_UP_LIMIT.toLocaleString()} matches or fewer.
        </p>
      ) : (
        <fieldset className="mt-3 min-w-0 space-y-3" disabled={busy}>
          <p>
            All {total.toLocaleString()} matches across pages are included by default. Changing
            filters resets the selection. Table checkboxes only open reviews and do not limit this
            update. This does not publish reviews or contact shoppers.
          </p>
          <div className="grid max-w-lg gap-3 sm:grid-cols-2">
            <Field label="Team update">
              {(id) => (
                <SelectField
                  id={id}
                  options={actions}
                  value={action}
                  onValueChange={(next) => {
                    const item = actions.find((a) => a.value === next);
                    if (item) {
                      clear();
                      setAction(item.value);
                    }
                  }}
                />
              )}
            </Field>
            {needsTag && (
              <Field
                label="Tag to update"
                error={value && invalid ? "Use a single tag starting with a letter." : null}
              >
                {(id) => (
                  <input
                    id={id}
                    className={inputClass}
                    placeholder="packaging"
                    maxLength={32}
                    value={value}
                    onChange={(e) => {
                      clear();
                      setValue(e.target.value);
                    }}
                  />
                )}
              </Field>
            )}
          </div>
          <details>
            <summary className="cursor-pointer">
              Exclude reviews on this page · {exclude.length} excluded in total
            </summary>
            <div className="mt-2 max-h-56 space-y-1 overflow-y-auto">
              {page.items.map((item) => (
                <label className="flex min-w-0 items-center gap-2" key={item.id}>
                  <input
                    type="checkbox"
                    checked={exclude.includes(item.id)}
                    onChange={(e) => {
                      clear();
                      setExclude(
                        e.target.checked
                          ? [...exclude, item.id]
                          : exclude.filter((id) => id !== item.id),
                      );
                    }}
                  />
                  <span className="truncate">
                    {item.authorDisplayName ?? "Anonymous"} ·{" "}
                    {item.title || item.body || item.rating + " stars"} ·{" "}
                    {item.productName ?? item.productId ?? "Store"}
                  </span>
                </label>
              ))}
            </div>
          </details>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="secondary"
              disabled={invalid || busy || exclude.length >= total}
              onClick={() => void run()}
            >
              Preview update
            </Button>
            {exclude.length > 0 && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  clear();
                  setExclude([]);
                }}
              >
                Reset exclusions
              </Button>
            )}
            {plan && plan.matched === total && (
              <>
                <span role="status" className="basis-full text-[13px] text-ds-muted">
                  {plan.changes} to change · {total - exclude.length - plan.changes} already match ·{" "}
                  {exclude.length} excluded
                </span>
                {plan.changes > 0 && (
                  <>
                    <p className="basis-full text-[13px] text-ds-muted">
                      This does not publish reviews or contact shoppers.
                    </p>
                    <Button size="sm" onClick={() => void run(plan.selection)}>
                      Apply to {plan.changes} {plan.changes === 1 ? "review" : "reviews"}
                    </Button>
                  </>
                )}
              </>
            )}
          </div>
          {(busy || message) && <p role="status">{busy ? "Checking the selection…" : message}</p>}
        </fieldset>
      )}
    </details>
  );
}
