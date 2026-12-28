import { Button } from "@archwayai/ui";
import { useLayoutEffect, useRef, useState } from "react";
import {
  type AdminReviewFeature,
  isAdminReviewFeature,
  isReviewFeatureCommand,
  ReviewsAdminApiError,
} from "../../../client.ts";
import { useStudio } from "../../runtime.tsx";
import { SectionCard } from "../../ui.tsx";
import type { DecidedItem } from "./DrawerSections.tsx";

const messages = {
  forbidden: "Only store leads can manage the selection.",
  unavailable: "Store selection is unavailable for this review.",
  changed: "The published revision changed. Refresh the review before selecting it.",
  conflict: "The selection changed. Check it again before making a change.",
  failed: "We couldn’t check the selection. Check again to see the current status.",
  uncertain: "We couldn’t confirm the change. Check the selection before trying again.",
};

type Selection =
  | "idle"
  | "checking"
  | keyof typeof messages
  | { readonly current: AdminReviewFeature; readonly saving: boolean };

/** The lead-only read is the permission check. Never infer access from a decision's author. */
export function ReviewFeature({
  item,
  reloadList,
}: {
  readonly item: DecidedItem;
  readonly reloadList: () => void;
}) {
  const { client } = useStudio();
  const [state, set] = useState<Selection>("idle");
  const active = useRef<symbol | null>(null);
  // The drawer keys this panel by store and published revision. Also discard
  // old permissions when a new authenticated client takes over the same store.
  useLayoutEffect(() => {
    set("idle");
    return () => {
      active.current = null;
    };
  }, [client]);

  async function checkOrChange(current?: AdminReviewFeature) {
    if (active.current !== null) return;
    const request = Symbol();
    active.current = request;
    set(current ? { current, saving: true } : "checking");
    let next: Selection;
    try {
      const result = current
        ? await client.setReviewFeature(item.id, { ...current, featured: !current.featured })
        : await client.getReviewFeature(item.id);
      if (!isAdminReviewFeature(result)) {
        next = current ? "uncertain" : "failed";
      } else if (result.revision !== item.revisionN) {
        next = "changed";
      } else if (
        current &&
        (result.generation !== current.generation ||
          result.version !== current.version + 1 ||
          result.featured === current.featured)
      ) {
        next = "uncertain";
      } else {
        next = { current: result, saving: false };
      }
    } catch (error) {
      const status = error instanceof ReviewsAdminApiError ? error.status : null;
      if (status === 403) next = "forbidden";
      else if (status === 404) next = "unavailable";
      else if (status === 409) next = "conflict";
      else next = current ? "uncertain" : "failed";
    }
    if (active.current !== request) return;
    active.current = null;
    set(next);
  }

  const ready = typeof state === "object" ? state : null;
  const canChange =
    ready && isReviewFeatureCommand({ ...ready.current, featured: !ready.current.featured });
  const busy = state === "checking" || ready?.saving === true;
  return (
    <section aria-label="Store selection" data-review-feature="">
      <SectionCard
        title="Store selection"
        description="Store leads can feature a published review in carousels labeled “Selected by the store”. Selection leaves ratings and moderation unchanged."
      >
        {state === "changed" ? (
          <Button type="button" variant="secondary" size="sm" onClick={reloadList}>
            Refresh review
          </Button>
        ) : (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            aria-disabled={busy}
            onClick={() => void checkOrChange()}
          >
            Check selection
          </Button>
        )}
        {typeof state === "string" && state !== "idle" && state !== "checking" ? (
          <p role="alert" className="text-sm">
            {messages[state]}
          </p>
        ) : (
          <p role="status" className="text-sm">
            {state === "checking"
              ? "Checking selection…"
              : ready?.saving
                ? "Saving selection…"
                : ready
                  ? ready.current.featured
                    ? "Selected by the store."
                    : "Not selected by the store."
                  : null}
          </p>
        )}
        {ready && (
          <>
            <div className="space-y-1 rounded-ds-sm border border-ds-line bg-ds-subtle p-3 text-sm">
              <p className="text-ds-muted">Published revision {item.revisionN}</p>
              {item.title && <p className="font-semibold">{item.title}</p>}
              <p className="whitespace-pre-wrap">{item.body}</p>
            </div>
            {canChange ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                aria-disabled={busy}
                onClick={() => void checkOrChange(ready.current)}
              >
                {ready.current.featured ? "Remove from selection" : "Feature this review"}
              </Button>
            ) : (
              <p className="text-sm">This selection has reached its change limit.</p>
            )}
          </>
        )}
      </SectionCard>
    </section>
  );
}
