import { useStudio } from "../runtime.tsx";
import { defaultReviewsTab } from "../shell-chrome.ts";
import { Page, PageHeader, RouteTabs } from "../ui.tsx";
import { DecidedTab } from "./reviews/DecidedTab.tsx";
import { QaTab } from "./reviews/QaTab.tsx";
import { QueueTab } from "./reviews/QueueTab.tsx";

export {
  DecidedList,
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
  const { setup } = useStudio();
  const counts = setup.status === "ready" ? setup.data.counts : null;
  const tabCounts = counts
    ? {
        queue: counts.pendingModeration,
        published: Math.max(counts.decidedReviews, counts.publishedReviews),
        qa: counts.pendingQuestions,
      }
    : undefined;
  return (
    <Page>
      <PageHeader
        title="Reviews"
        description="Moderate new reviews without star ratings, reply to decided reviews, and answer customer questions."
      />
      <RouteTabs
        defaultTab={defaultReviewsTab(counts)}
        tabCounts={tabCounts}
        panels={{
          queue: <QueueTab />,
          published: <DecidedTab />,
          qa: <QaTab />,
        }}
      />
    </Page>
  );
}
