import { ReviewsHeader } from "./reviews/ReviewsHeader.tsx";
import { Button } from "@archwayai/ui";
import { useState } from "react";
import type { DecidedFilters } from "./reviews/DecidedTab.tsx";
import { useSetupCounts, useStudio } from "../runtime.tsx";
import { Page, PageHeader } from "../ui.tsx";
import { DecidedTab } from "./reviews/DecidedTab.tsx";
import { QaTab } from "./reviews/QaTab.tsx";
import { QueueTab } from "./reviews/QueueTab.tsx";

export {
  DecidedList,
  decidedOptions,
  decidedReviewsKey,
  INITIAL_DECIDED_FILTERS,
  PaginationBar,
} from "./reviews/DecidedTab.tsx";
export type { DecidedFilters } from "./reviews/DecidedTab.tsx";
export { AiSummaryCard, qaQueueKey, QuestionList } from "./reviews/QaTab.tsx";
export {
  BlindQueueList,
  moderationAlertsKey,
  moderationQueueKey,
  QUEUE_EMPTY_COPY,
} from "./reviews/QueueTab.tsx";
export {
  allowedEvidenceKinds,
  buildEvidence,
  evidenceContext,
  evidenceIssue,
  selectableFlags,
} from "./reviews/evidence.ts";
export { EvidenceDialog, EvidenceForm } from "./reviews/EvidenceDialog.tsx";
export { reviewTimelineKey } from "./reviews/DrawerSections.tsx";

/** Overlap conflicts are resolved in Import; Reviews only points there. */
function OverlapConflictsBanner() {
  const { navigate } = useStudio();
  const open = useSetupCounts()?.openRemoderationItems ?? 0;
  if (open === 0) return null;
  return (
    <div
      role="status"
      data-overlap-banner=""
      className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-ds-md border border-ds-line bg-ds-subtle px-3 py-2 text-[0.8125rem] leading-[1.125rem]"
    >
      <span className="text-ds-foreground">
        {open.toLocaleString("en-US")} imported {open === 1 ? "review differs" : "reviews differ"}{" "}
        from the latest vendor export. Archway keeps its version until you decide.
      </span>
      <Button
        size="sm"
        variant="secondary"
        onClick={() => navigate("catalog", { tab: "importers" })}
      >
        Resolve overlap conflicts
      </Button>
    </div>
  );
}

export function ReviewsView() {
  const { location, setTab, session } = useStudio();
  const [state, setState] = useState<DecidedFilters["state"]>(
    session.shopifyEmbedded ? "published" : "all",
  );
  const qa = location.tab === "qa";
  const header = session.shopifyEmbedded ? null : <ReviewsHeader />;
  return (
    <Page wide>
      {qa ? <PageHeader title="Questions" /> : null}
      {session.embedded && qa ? (
        <Button size="sm" variant="ghost" onClick={() => setTab(qa ? "published" : "qa")}>
          {qa ? "Reviews" : "Questions"}
        </Button>
      ) : null}
      <div data-review-list="" className="min-w-0 space-y-4">
        {qa ? null : <OverlapConflictsBanner />}
        {qa ? (
          <QaTab />
        ) : location.tab === "queue" ? (
          <QueueTab
            header={header}
            onFilter={(next) => {
              setState(next);
              setTab("published");
            }}
          />
        ) : (
          <DecidedTab header={header} initialState={location.target ? "all" : state} />
        )}
      </div>
    </Page>
  );
}
