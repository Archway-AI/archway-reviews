import { Button } from "@archwayai/ui";
import { useState } from "react";
import type { DecidedFilters } from "./reviews/DecidedTab.tsx";
import { useStudio } from "../runtime.tsx";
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

export function ReviewsView() {
  const { location, navigate, setTab, session } = useStudio();
  const [state, setState] = useState<DecidedFilters["state"]>(
    session.shopifyEmbedded ? "published" : "all",
  );
  const qa = location.tab === "qa";
  const header = (
    <PageHeader
      title="Reviews"
      actions={
        <>
          <Button
            size="sm"
            variant="secondary"
            className="hidden sm:inline-flex"
            onClick={() => navigate("catalog", { tab: "importers" })}
          >
            Import
          </Button>
          <Button size="sm" variant="secondary" onClick={() => navigate("collect")}>
            Request reviews
          </Button>
        </>
      }
    />
  );
  return (
    <Page wide>
      {qa ? <PageHeader title="Questions" /> : null}
      {session.embedded && qa ? (
        <Button size="sm" variant="ghost" onClick={() => setTab(qa ? "published" : "qa")}>
          {qa ? "Reviews" : "Questions"}
        </Button>
      ) : null}
      <div data-review-list="" className="min-w-0 space-y-4">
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
