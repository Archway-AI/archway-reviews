import { SlidersHorizontal } from "lucide-react";
import { useState, type ReactNode } from "react";
import { FilterChips } from "@archwayai/ui";
import { useSetupCounts, useStudio } from "../../runtime.tsx";
import { formatCount } from "../../shell-chrome.ts";
import type { DecidedFilters } from "./DecidedTab.tsx";

export type ReviewFilter = DecidedFilters["state"] | "queue";
export function ReviewFilters({
  value: current,
  onChange,
}: {
  value: ReviewFilter;
  onChange: (value: DecidedFilters["state"]) => void;
}) {
  const counts = useSetupCounts();
  const { setTab, session } = useStudio();
  const options = [
    { value: "queue", label: "Waiting", count: counts?.pendingModeration },
    { value: "all", label: "All", count: counts?.decidedReviews },
    { value: "published", label: "Published", count: counts?.publishedReviews },
    { value: "rejected", label: "Rejected", count: counts?.rejectedReviews },
    { value: "unpublished", label: "Hidden", count: counts?.hiddenReviews },
  ] as const;
  return (
    <FilterChips<ReviewFilter | "qa">
      label="Review status"
      value={current}
      options={[
        ...options.filter(
          (o) =>
            !session.shopifyEmbedded ||
            o.value === "queue" ||
            o.value === "published" ||
            o.value === current,
        ),
        ...(session.embedded
          ? [{ value: "qa" as const, label: "Questions", count: counts?.pendingQuestions }]
          : []),
      ].map(({ value, label, count }) => ({
        value,
        label: (
          <span data-status-chip={value}>
            {label}
            {count != null ? (
              <span data-tab-count={value} className="ml-1.5 tabular-nums">
                {formatCount(count)}
              </span>
            ) : null}
          </span>
        ),
      }))}
      onValueChange={(next) => {
        if (next === "qa") setTab("qa");
        else if (next === "queue") setTab("queue");
        else onChange(next);
      }}
    />
  );
}

export function ReviewTools({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className="sm:hidden inline-flex size-11 items-center justify-center text-ds-muted"
        aria-label="More"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <SlidersHorizontal aria-hidden className="size-4" />
      </button>
      <div className={open ? "min-w-0" : "hidden sm:block min-w-0"}>{children}</div>
    </>
  );
}
